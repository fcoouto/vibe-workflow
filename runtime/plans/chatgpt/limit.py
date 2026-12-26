"""The ChatGPT limit mark: OpenCode reported a usage limit, or a complete Codex reading showed a full window, so
ChatGPT routes pause until the Codex reset (read from the Codex login, assumed to be the same ChatGPT account) or,
without it, four hours. A new mark never shortens a still-valid pause."""
import secrets
import time

from runtime.plans.chatgpt import codex as codex_reset
from runtime.accounts import continuity
from runtime import storage
from runtime.selection import usage_balance

FILE = 'chatgpt-limit.json'
FALLBACK = storage.QUOTA_FALLBACK_SECONDS
MAX_PAUSE = 8 * 86400  # the longest Codex window plus a margin; a longer reset is a corrupt answer


def mark(state_dir, now, *, reader=codex_reset.read_reset):
    reset = reader(now=now)
    found = type(reset) is int and now < reset <= now + MAX_PAUSE
    record = dict(version=1, marked_at=now, until=reset if found else now + FALLBACK,
                  source='codex' if found else 'fallback')
    with storage._locked(state_dir / FILE, lock='.chatgpt-limit.lock') as path:
        old = _valid(state_dir, now)
        if old is not None and old['until'] > record['until']:
            return old  # never shorten a still-valid pause
        storage._write(path, record)
    return record


def _read(state_dir):
    try:
        value = storage._read(state_dir / FILE)
    except (OSError, ValueError, RecursionError):
        return None
    start, end = value.get('marked_at'), value.get('until')
    return value if type(start) is int and type(end) is int and 0 < end - start <= MAX_PAUSE \
        else None


def _valid(state_dir, now):
    """The stored original pause while active, regardless of optional estimates."""
    value = _read(state_dir)
    return value if value and value['marked_at'] <= now < value['until'] else None


def watermark(value):
    """Distinguish same-timestamp failures; legacy records use their original time pair."""
    if value is None:
        return None
    if 'observed_at_ms' not in value and 'event_id' not in value:
        return [value['marked_at'], value['until']]
    observed, event = value.get('observed_at_ms'), value.get('event_id')
    return [observed, event] if type(observed) is int and continuity._hex(event) else None


def _reference_matches(value, binding):
    legacy = 'binding' not in value and 'reference' not in value
    return legacy or value.get('binding') == list(binding) and _valid_reference(value.get('reference'))


def _revision(value, binding):
    revision = value.get('revision')
    latest = watermark(value)
    return revision if binding is not None and latest is not None and value.get('source') == 'codex' \
        and _reference_matches(value, binding) \
        and type(revision) is dict and revision.get('binding') == list(binding) and revision.get('watermark') == latest \
        and type(revision.get('until')) is int and value['marked_at'] <= revision['until'] < value['until'] \
        and _valid_reference(revision.get('reference')) else None


def limited(state_dir, now):
    return _valid(state_dir, now) is not None


def remaining(state_dir, now, *, binding=None, required=False):
    """Seconds the mark still lasts, or None."""
    value = _read(state_dir)
    if required and (value is None or now < value['marked_at']):
        raise storage.StorageError('chatgpt_pause_unavailable')
    if value is None or not value['marked_at'] <= now < value['until']:
        return None
    revision = _revision(value, binding)
    until = (revision or value)['until']
    return until - now if until > now else None


def diagnostic(state_dir, now, *, binding=None, recheck_failure=None, cooldown=900):
    value = _valid(state_dir, now)
    if value is None:
        return {}
    revision = _revision(value, binding)
    until = (revision or value)['until']
    detail = dict(estimated_until=until, recovery='unverified')
    if revision is not None:
        detail['source'] = 'codex'
    if until > now and isinstance(recheck_failure, tuple) and len(recheck_failure) == 2:
        error, attempt_at = recheck_failure
        if type(error) is str and error in codex_reset.ERRORS \
                and type(attempt_at) is int and attempt_at <= now \
                and (revision is None or attempt_at >= revision['reference']['meter']['latest']) \
                and (attempt_at >= value['marked_at'] or now - attempt_at < cooldown):
            detail['recheck_error'] = error
    return detail


def record(state_dir, now, observed_at_ms, event_id):
    """Publish a failure before reading Codex. Return its record and the old deadline to preserve, if accepted."""
    marked = observed_at_ms // 1000
    with storage._locked(state_dir / FILE, lock='.chatgpt-limit.lock') as path:
        old = _read(state_dir)
        if old is not None:
            watermark = old.get('observed_at_ms')
            previous = watermark if type(watermark) is int else old['marked_at'] * 1000
            if observed_at_ms < previous or event_id == old.get('event_id'):
                return old, None
        floor = old['until'] if old is not None and now < old['until'] else 0
        value = dict(version=1, marked_at=marked, until=marked + FALLBACK, source='fallback')
        if floor >= value['until']:
            value = dict(old)
        value.pop('revision', None)
        value.update(observed_at_ms=observed_at_ms, event_id=event_id)
        storage._write(path, value)
    return value, floor


def _reference(window, meters):
    return dict(window=window, meter=meters[window], siblings=sorted(set(meters) - {window}))


def _valid_reference(reference):
    if type(reference) is not dict or set(reference) != {'window', 'meter', 'siblings'}:
        return False
    meter, window, siblings = reference['meter'], reference['window'], reference['siblings']
    return type(meter) is dict and type(window) is str and window in usage_balance.LENGTHS and type(siblings) is list \
        and all(type(key) is str for key in siblings) and usage_balance.fresh_meter(meter, now=meter.get('latest')) \
        and meter['discrete'] is True and meter['duration'] == usage_balance.LENGTHS.get(window)


def apply(state_dir, original, binding, meters, now, deadline, *, floor=None, cancelled=lambda: False):
    """Publish initial or revised evidence only against the untouched failure, under its private lock."""
    with storage._locked(state_dir / FILE, block=False, lock='.chatgpt-limit.lock') as path:
        if path is None or _valid(state_dir, now) != original:
            return None
        if floor is not None:
            candidates = [(meter['used_percent'], meter['reset_at'], window)
                          for window, meter in meters.items() if window in usage_balance.LENGTHS]
            if not candidates:
                return None
            _, end, window = max(candidates)
            # A retained deadline keeps its provenance, even if a different meter now has the highest usage.
            if end <= floor or end > original['observed_at_ms'] // 1000 + MAX_PAUSE or any(
                    meter['used_percent'] == 100 and meter['reset_at'] > end for meter in meters.values()):
                return None
            updated = dict(original, marked_at=original['observed_at_ms'] // 1000, until=end, source='codex',
                           reference=_reference(window, meters), binding=list(binding))
        else:
            if not _reference_matches(original, binding):
                return None
            revision = _revision(original, binding)
            effective = dict(original, until=revision['until']) if revision else original
            reference = (revision or original).get('reference')
            end = revised_end(effective, reference, meters, now=now)
            if end is None:
                return None
            window = reference['window'] if reference is not None else '7d'
            updated = dict(original, revision=dict(until=end, binding=list(binding), watermark=watermark(original),
                                                   reference=_reference(window, meters)))
        def verify():
            if cancelled() or time.monotonic() >= deadline:
                raise storage.StorageError('chatgpt_recheck_expired')

        storage._write(path, updated, before_replace=verify)
        return updated


def from_reading(state_dir, binding, batch, now, *, block=True):
    """Start or lengthen the pause from one complete Codex batch with a full window. The record written, or None:
    an incomplete batch, no full verified window, an active pause that already lasts as long, a batch no newer than
    the reading that released the pause early, or, with `block=False`, a busy store."""
    meters = usage_balance.batch_meters(batch, now=now, keep=lambda key: True)
    if not meters or len(meters) != len(batch['meters']):
        return None
    full = [(meter['reset_at'], window) for window, meter in meters.items()
            if window in usage_balance.LENGTHS and meter['used_percent'] == 100 and meter['discrete'] is True
            and meter['duration'] == usage_balance.LENGTHS[window]]  # fresh: the reset is ahead and bounded
    if not full:
        return None
    end, window = max(full)
    with storage._locked(state_dir / FILE, block=block, lock='.chatgpt-limit.lock') as path:
        if path is None:
            return None
        left = remaining(state_dir, now, binding=binding)  # the effective deadline: a revision may have released it
        if left is not None and now + left >= end:
            return None
        old = _valid(state_dir, now)
        released = _revision(old, binding) if old else None
        if released is not None and batch['earliest'] <= released['reference']['meter']['latest']:
            return None  # only a reading taken after the release's proof can pause again
        marked = min(batch['latest'], now)  # a read's end is rounded up: never stamp the record ahead of the clock
        observed = max(marked * 1000, old.get('observed_at_ms', 0) if old else 0)
        value = dict(version=1, marked_at=marked, until=end, source='codex',
                     observed_at_ms=observed, event_id=secrets.token_hex(16),
                     reference=_reference(window, meters), binding=list(binding))
        storage._write(path, value)
    return value


def revised_end(mark, reference, meters, *, now):
    """An earlier estimate justified by one strictly newer Codex batch, or None."""
    if not meters or mark['source'] != 'codex':
        return None
    first = next(iter(meters.values()))
    if not usage_balance.fresh_meter(first, now=now):
        return None
    started, received = first['earliest'], first['latest']
    observed = mark.get('observed_at_ms', mark['marked_at'] * 1000)
    if started * 1000 <= observed or any(
            not usage_balance.fresh_meter(meter, now=now) or (meter['earliest'], meter['latest']) != (started, received)
            for meter in meters.values()):
        return None
    until = mark['until']
    if reference is None:
        span = until - mark['marked_at']
        if not (18_000 + storage.CLOCK_MARGIN < span <= 604_800 + storage.CLOCK_MARGIN):
            return None
        window, prior = '7d', None
    else:
        if not _valid_reference(reference):
            return None
        window, prior = reference['window'], reference['meter']
        if prior['latest'] >= started or not all(key in meters for key in reference['siblings']):
            return None
    current = meters.get(window)
    if current is None or current['discrete'] is not True or current['duration'] != usage_balance.LENGTHS.get(window):
        return None
    reset = current['reset_at']
    new_start = reset - current['duration']
    new_window = new_start * 1000 > observed and new_start <= received and new_start < until
    recovered = current['used_percent'] < 100 and (new_window or prior is not None and prior['used_percent'] == 100)
    if not recovered and (prior is None or reset >= until):
        return None
    end = max(now if recovered else reset,
              max((meter['reset_at'] for meter in meters.values() if meter['used_percent'] == 100), default=now))
    return end if end < until else None
