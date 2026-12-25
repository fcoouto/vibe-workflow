"""The Google AI plan pause: OpenCode reported a quota or ineligible-account failure, so `google-ai-plan` routes wait
for Google's reset countdown (or four hours) or one hour for ineligibility. A live HTTP 200 clears the pause.
An allowance reading also writes it: `from_reading` starts a `reading` pause until Google's reset or lengthens an
active quota pause (keeping its source), and `release_reading` ends only a `reading` pause. A limit event landing on
a `reading` pause takes over its source, so no reading can release it afterwards.
A pause binds to one account, never shortens a still-valid pause of the same kind, and a cleared tombstone
blocks older stale marks."""
from contextlib import contextmanager
from pathlib import Path
import time

from runtime.accounts import continuity
from runtime.selection import routing
from runtime import storage

FILE = 'google-limit.json'
LOCK = '.google-limit.lock'
MIN_RESET = 300  # matches OpenCode's threshold separating burst retries from monthly or daily pauses
FALLBACK = {'quota': storage.QUOTA_FALLBACK_SECONDS, 'ineligible': 3600}  # Google omitted a usable countdown, or the account is ineligible
MAX_PAUSE = 31 * 86400 + storage.CLOCK_MARGIN
KINDS = ('quota', 'ineligible')
PAUSE_FIELDS = {'version', 'cleared', 'kind', 'source', 'marked_at', 'until', 'observed_at_ms', 'event_id', 'binding'}
CLEARED_FIELDS = {'version', 'cleared', 'observed_at_ms', 'event_id', 'binding'}
PAIRS = (('quota', 'google'), ('quota', 'fallback'), ('ineligible', 'fallback'), ('quota', 'reading'))


def _binding(value):
    if type(value) not in (tuple, list) or len(value) != 2 or not all(continuity._hex(part) for part in value):
        raise ValueError('google_binding_invalid')
    return list(value)


def _observed(observed_at_ms, now):
    if type(observed_at_ms) is not int or observed_at_ms <= 0 or observed_at_ms // 1000 > now:
        raise ValueError('google_observed_invalid')
    return observed_at_ms


def _event(event_id):
    if not continuity._hex(event_id):
        raise ValueError('google_event_invalid')
    return event_id


@contextmanager
def _guarded(state_dir, now):
    """Lock the store and use a fresh wall clock to judge stored watermarks."""
    with storage._locked(state_dir / FILE, lock=LOCK) as path:
        wall_now = int(time.time())
        yield path, wall_now if now is None else max(now, wall_now)


def _stored(value, now):
    """The record only when it has exactly the fields that `record` or `clear` write, and no watermark from the future,
    else None. A future watermark would otherwise suppress every legitimate later `record` or `clear`."""
    if type(value) is not dict or type(value.get('version')) is not int or value['version'] != 1:
        return None
    if type(value.get('binding')) is not list or len(value['binding']) != 2 \
            or not all(continuity._hex(part) for part in value['binding']):
        return None
    observed = value.get('observed_at_ms')
    if type(observed) is not int or observed <= 0 or observed // 1000 > now \
            or not continuity._hex(value.get('event_id')):
        return None
    if set(value) == CLEARED_FIELDS and value.get('cleared') is True:
        return value
    if set(value) != PAUSE_FIELDS or value.get('cleared') is not False \
            or (value.get('kind'), value.get('source')) not in PAIRS:
        return None
    marked, until = value.get('marked_at'), value.get('until')
    # `marked_at` is the observed second of the pause's first mark, or an earlier one kept by a longer deadline.
    # `from_reading` moves it to the reading's second when keeping the old one would stretch the span past MAX_PAUSE.
    if type(marked) is not int or type(until) is not int or marked > observed // 1000:
        return None
    span = until - marked
    reset_span = MIN_RESET <= span <= MAX_PAUSE
    if value['source'] in ('google', 'reading') and not reset_span:
        return None
    # Older releases wrote one-hour quota pauses. Honour their original deadlines. A reading may lengthen a quota
    # fallback pause to the real reset, and a limit event keeps a reading's longer deadline under its own source, so
    # a quota fallback pause may also run longer than its fallback, up to MAX_PAUSE.
    if value['source'] == 'fallback' and span not in (3600, FALLBACK[value['kind']]) \
            and not (value['kind'] == 'quota' and FALLBACK['quota'] < span <= MAX_PAUSE):
        return None
    return value


def _read(state_dir, now, *, strict=False):
    """The valid stored record, or None. Only `strict` callers see an unsafe store as an error."""
    try:
        return _stored(storage._read(state_dir / FILE), now)
    except storage.StorageError as error:
        if strict and str(error) == 'observation_store_unsafe':
            raise
        return None
    except (OSError, ValueError, RecursionError):
        return None


def _active(value, now):
    return value is not None and value.get('cleared') is False and value['marked_at'] <= now < value['until']


def active_pause(state_dir, now):
    """Whether any unexpired pause is stored, whatever its binding. A local read only."""
    return _active(_read(state_dir, now), now)


def status(state_dir, now, *, binding):
    """`('quota', seconds_left)` or `('ineligible', None)` for this binding's active pause, else `(None, None)`."""
    value = _read(state_dir, now)
    if binding is None or not _active(value, now) or type(binding) not in (tuple, list) \
            or value['binding'] != list(binding):
        return None, None
    if value['kind'] == 'ineligible':
        return 'ineligible', None
    return 'quota', value['until'] - now


def record(state_dir, now, *, kind, observed_at_ms, event_id, binding, retry_after_seconds=None, verify=None):
    """Publish a quota or ineligible failure and return the stored state. `now=None` reads the clock under the lock.
    A stale or duplicate mark for the same binding leaves the store unchanged and returns it. `verify()`, when given,
    runs under the lock just before a write; False writes nothing and returns None."""
    if kind not in KINDS:
        raise ValueError('google_kind_invalid')
    event_id, binding = _event(event_id), _binding(binding)
    reset = kind == 'quota' and routing._amount(retry_after_seconds) and MIN_RESET <= retry_after_seconds <= MAX_PAUSE
    duration, source = (retry_after_seconds, 'google') if reset else (FALLBACK[kind], 'fallback')
    with _guarded(state_dir, now) as (path, current):
        observed_at_ms = _observed(observed_at_ms, current if now is None else now)
        marked = observed_at_ms // 1000
        value = dict(version=1, cleared=False, kind=kind, source=source, marked_at=marked, until=marked + duration,
                     observed_at_ms=observed_at_ms, event_id=event_id, binding=binding)
        old = _read(state_dir, current, strict=True)
        if old is not None and old['binding'] == binding:
            if observed_at_ms <= old['observed_at_ms'] or event_id == old['event_id']:
                return old
            if _active(old, current) and old['kind'] == kind and old['until'] > value['until']:
                # Keep the longer deadline. A reading's pause turns into the event's own, so no reading releases it.
                value = dict(old, observed_at_ms=observed_at_ms, event_id=event_id,
                             source=source if old['source'] == 'reading' else old['source'])
        if verify is not None and not verify():
            return None
        storage._write(path, value)
    return value


def clear(state_dir, now, *, observed_at_ms, event_id, binding, verify=None, replace_stale_binding=False):
    """Clear this binding's active pause after a newer live success. `now=None` reads the clock under the lock.
    Return the tombstone, or None if nothing changed or `verify()` (run under the lock before the write) refuses.
    `replace_stale_binding` also tombstones another binding's pause, only when `verify()` proves `binding` current:
    a rotated generation never returns, so its watermark orders nothing."""
    event_id, binding = _event(event_id), _binding(binding)
    with _guarded(state_dir, now) as (path, current):
        observed_at_ms = _observed(observed_at_ms, current if now is None else now)
        old = _read(state_dir, current, strict=True)
        if not _active(old, current) or event_id == old['event_id']:
            return None
        if old['binding'] == binding:
            if observed_at_ms <= old['observed_at_ms']:
                return None
        elif not replace_stale_binding or verify is None:
            return None
        value = dict(version=1, cleared=True, observed_at_ms=observed_at_ms, event_id=event_id, binding=binding)
        if verify is not None and not verify():
            return None
        storage._write(path, value)
    return value


def from_reading(state_dir, now, *, binding, observed_at_ms, reset_at, event_id, verify=None):
    """Publish an exhausted allowance reading and return the stored state. An active quota pause for this binding
    keeps its source and is lengthened, never shortened. An active ineligible pause stays. Anything else becomes a
    `reading` pause until `reset_at`. A stale or duplicate reading, or a clear tombstone at least as new, returns the
    stored record unchanged. A span outside `MIN_RESET..MAX_PAUSE` or a `verify()` refusal (run under the lock just
    before the write) writes nothing and returns None, as does a result `_stored` would reject, so a stored pause is
    never erased. Another binding's record is replaced only after `verify()`. `reset_at` must be an int."""
    event_id, binding = _event(event_id), _binding(binding)
    if type(reset_at) is not int:
        raise ValueError('google_reset_invalid')
    with _guarded(state_dir, now) as (path, current):
        observed_at_ms = _observed(observed_at_ms, current if now is None else now)
        marked = observed_at_ms // 1000
        old = _read(state_dir, current, strict=True)
        same = old is not None and old['binding'] == binding
        if same and (observed_at_ms <= old['observed_at_ms'] or event_id == old['event_id']):
            return old
        if same and _active(old, current) and old['kind'] == 'ineligible':
            return old
        if not MIN_RESET <= reset_at - marked <= MAX_PAUSE:
            return None
        if same and _active(old, current):
            since = old['marked_at'] if reset_at - old['marked_at'] <= MAX_PAUSE else marked
            value = dict(old, marked_at=since, until=max(old['until'], reset_at),
                         observed_at_ms=observed_at_ms, event_id=event_id)
        else:
            if old is not None and not same and verify is None:
                return None
            value = dict(version=1, cleared=False, kind='quota', source='reading', marked_at=marked, until=reset_at,
                         observed_at_ms=observed_at_ms, event_id=event_id, binding=binding)
        if _stored(value, current) is None or (verify is not None and not verify()):
            return None
        storage._write(path, value)
    return value


def release_reading(state_dir, now, *, binding, observed_at_ms, event_id, verify=None):
    """Tombstone this binding's active `reading` pause after a newer reading with allowance left. Return the
    tombstone, or None when the pause is another source, another binding, not older, or `verify()` refuses."""
    event_id, binding = _event(event_id), _binding(binding)
    with _guarded(state_dir, now) as (path, current):
        observed_at_ms = _observed(observed_at_ms, current if now is None else now)
        old = _read(state_dir, current, strict=True)
        if not _active(old, current) or old['source'] != 'reading' or old['binding'] != binding \
                or observed_at_ms <= old['observed_at_ms'] or event_id == old['event_id']:
            return None
        value = dict(version=1, cleared=True, observed_at_ms=observed_at_ms, event_id=event_id, binding=binding)
        if verify is not None and not verify():
            return None
        storage._write(path, value)
    return value


def _account_record(settings_path, now, command, environ):
    """The proved `google-ai-plan` account, after at most one bounded credential read when none is proved."""
    from runtime.accounts import opencode_account
    account = opencode_account._account(settings_path, 'google', now)
    if account is None:
        opencode_account.refresh(settings_path, families=('google',), command=command, environ=environ)
        account = opencode_account._account(settings_path, 'google', int(time.time()))
    return account


def _still_proved(settings_path, binding):
    """Whether the proved `google-ai-plan` account is still `binding`. Called under the pause lock, just before a
    write, so a rotation that happened while this writer waited for the lock stops the write."""
    from runtime.accounts import opencode_account
    found = opencode_account._account(settings_path, 'google', int(time.time()))
    return found is not None and (found['key'], found['generation']) == binding


def record_for_account(settings_path, *, kind, observed_at_ms, event_id, retry_after_seconds=None, command=None,
                       environ=None):
    """`record` bound to the proved account. `skipped` when none is proved, when the proof rotated before the write,
    or when a newer clear tombstone won."""
    account = _account_record(settings_path, int(time.time()), command, environ)
    if account is None:
        return dict(state='skipped')
    binding = (account['key'], account['generation'])
    saved = record(Path(settings_path).parent, None, kind=kind, observed_at_ms=observed_at_ms, event_id=event_id,
                   binding=binding, retry_after_seconds=retry_after_seconds,
                   verify=lambda: _still_proved(settings_path, binding))
    if saved is None or saved['cleared'] is True:
        return dict(state='skipped')
    return dict(state='marked', kind=saved['kind'], until=saved['until'], source=saved['source'])


def clear_for_account(settings_path, *, observed_at_ms, event_id, command=None, environ=None):
    """`clear` bound to the proved account. Without an active pause nothing is read, so no account read is spent."""
    state_dir, now = Path(settings_path).parent, int(time.time())
    if not active_pause(state_dir, now):
        return dict(state='skipped')
    account = _account_record(settings_path, now, command, environ)
    if account is None:
        return dict(state='skipped')
    binding = (account['key'], account['generation'])
    tombstone = clear(state_dir, None, observed_at_ms=observed_at_ms, event_id=event_id, binding=binding,
                      verify=lambda: _still_proved(settings_path, binding), replace_stale_binding=True)
    return dict(state='cleared' if tombstone is not None else 'skipped')
