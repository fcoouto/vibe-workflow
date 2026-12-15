"""Bounded, zero-token account proof, quota gating and ranking meters from local `agy usage --json`."""
from datetime import datetime
import json
import math
import os
from pathlib import Path
import selectors
import stat
import subprocess
import sys
import time

from runtime import processes, storage
from runtime.plans.antigravity import route
from runtime.selection import usage_balance

TIMEOUT = 5.0
MAX_OUTPUT = 256 << 10
LOCK = '.antigravity-usage.lock'
FIELD = 'antigravity_usage'
LIMIT_FIELD = 'agy_limit'
EXHAUSTED = 'quota_exhausted'
MAX_PAUSE = 8 * 86400
GROUPS = (('3p-', 'claude'), ('gemini-', 'gemini-pro'))
WINDOWS = {'5h': ('5h', 18000), 'weekly': ('7d', 604800)}
ENV_ALLOWLIST = ('PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR')


def _iso(value):
    """An ISO-8601 instant that names a timezone, as whole epoch seconds, or None."""
    if type(value) is not str:
        return None
    try:
        moment = datetime.fromisoformat(value)
        return int(moment.timestamp()) if moment.tzinfo is not None else None
    except (ValueError, OverflowError, OSError):
        return None


def enabled(environ=None):
    """Read the same private grant as src/agy-consent.js, never the project's router state."""
    env = os.environ if environ is None else environ
    try:
        root = Path(env.get('XDG_STATE_HOME') or Path(env.get('HOME', '')) / '.local/state')
        if not root.is_absolute() or '..' in root.parts:
            return False
        folder = root / 'vibe-workflow'
        for parent in (root, folder):
            info = parent.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
                return False
        path = folder / 'agy-cli/enabled.json'
        if stat.S_IMODE(storage.private(path.parent, True).st_mode) != 0o700:
            return False
        info = storage.private(path)
        if stat.S_IMODE(info.st_mode) != 0o600 or info.st_size != 5:
            return False
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            actual = os.fstat(fd)
            return os.path.samestat(info, actual) and actual.st_nlink == 1 and os.read(fd, 7) == b'true\n'
        finally:
            os.close(fd)
    except (OSError, ValueError, TypeError, RuntimeError):
        return False


def _command(environ):
    for folder in processes._absolute_path(environ.get('PATH')).split(':'):
        candidate = os.path.join(folder, 'agy') if folder else ''
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return [candidate, 'usage', '--json']
    raise processes.ReadError('agy_unavailable')


def _env(environ):
    env = {key: environ[key] for key in ENV_ALLOWLIST if type(environ.get(key)) is str and environ[key]}
    env['PATH'] = processes._absolute_path(env.get('PATH'))
    if 'TMPDIR' in env and not processes._private_dir(env['TMPDIR']):
        del env['TMPDIR']
    return env


def parse_usage(answer, started, received):
    """`(proven, meters, exhausted, confirmed)` from a zero-token `agy usage --json` reply.

    `proven` is True only when `status == 'SUCCESS'`, `usage.total_tokens == 0`, `command.name == 'usage'`,
    and at least one recognized quota bucket carried a valid fraction in `[0, 1]`. `meters` holds only
    unambiguous buckets with a valid future reset time. `exhausted` maps a zero balance to the window's
    reset or the shared fallback deadline. An elapsed reset never starts a fallback.
    `confirmed` contains only groups whose reported windows all have unambiguous positive quota."""
    if type(answer) is not dict or answer.get('status') != 'SUCCESS':
        error = answer.get('error') if type(answer) is dict else None
        signed_out = type(answer) is dict and (answer.get('status') == 'UNAUTHENTICATED' or
                                               type(error) is dict and error.get('code') == 'UNAUTHENTICATED')
        return False if signed_out else None, {}, {}, set()
    usage, command = answer.get('usage'), answer.get('command')
    if type(usage) is not dict or type(usage.get('total_tokens')) is not int or usage['total_tokens'] != 0 \
            or type(command) is not dict or command.get('name') != 'usage':
        return None, {}, {}, set()
    data = command.get('data')
    groups = data.get('groups') if type(data) is dict else None
    if type(groups) is not list:
        return None, {}, {}, set()
    # A valid usage reply with no recognized balance is inconclusive, not a sign-out.
    proven = None
    claims = {}
    for group in groups:
        buckets = group.get('buckets') if type(group) is dict else None
        if type(buckets) is not list:
            continue
        for bucket in buckets:
            if type(bucket) is not dict:
                continue
            ident, window = bucket.get('id'), bucket.get('window')
            name = next((name for prefix, name in GROUPS if type(ident) is str and ident.startswith(prefix)), None)
            if name is None or type(window) is not str or window not in WINDOWS:
                continue
            key, duration = WINDOWS[window]
            fraction = bucket.get('remaining_fraction')
            valid_fraction = type(fraction) in (int, float) and 0 <= fraction <= 1
            if valid_fraction:
                proven = True
            reset = _iso(bucket.get('reset_time'))
            valid = valid_fraction and reset is not None \
                and received < reset <= received + duration + storage.CLOCK_MARGIN
            claim = ((1 - fraction) * 100, reset) if valid else None
            if valid_fraction and fraction == 0 and (reset is None or reset > received + duration + storage.CLOCK_MARGIN):
                claim = (100, None)
            claims.setdefault(name + ':' + key, []).append((claim, duration))
    meters = {}
    exhausted = {}
    confirmed = {key.split(':', 1)[0] for key in claims}
    for key, entries in claims.items():
        group_name = key.split(':', 1)[0]
        claim, duration = entries[0]
        if claim is None or any(other != claim for other, _ in entries):
            confirmed.discard(group_name)
            continue
        if claim[0] >= 100:
            confirmed.discard(group_name)
            exhausted[key] = claim[1] or received + storage.QUOTA_FALLBACK_SECONDS
        if claim[1] is not None:
            meters[key] = dict(used_percent=claim[0], earliest=started, latest=received, reset_at=claim[1],
                               duration=duration, discrete=True)
    return proven, meters, exhausted, confirmed


def parse(answer, started, received):
    """Return only valid, unambiguous named meters from a successful usage answer."""
    return parse_usage(answer, started, received)[1]


def _exchange(command, env, timeout):
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               env=env, cwd='/', start_new_session=True, close_fds=True)
    deadline, output, normal = time.monotonic() + timeout, bytearray(), False
    try:
        process.stdin.close()
        os.set_blocking(process.stdout.fileno(), False)
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                left = deadline - time.monotonic()
                if left <= 0 or not selector.select(left):
                    raise processes.ReadError('agy_timeout')
                chunk = os.read(process.stdout.fileno(), min(65536, MAX_OUTPUT + 1 - len(output)))
                if not chunk:
                    normal = True
                    return json.loads(output)
                output.extend(chunk)
                if len(output) > MAX_OUTPUT:
                    raise processes.ReadError('agy_output_too_large')
    finally:
        processes._stop(process, normal)


def read_usage(*, timeout=TIMEOUT, environ=None, command=None):
    """`(proven, meters, exhausted, confirmed, started, finished)`; None means inconclusive evidence."""
    environ = os.environ if environ is None else environ
    started = math.floor(time.time())
    try:
        if not enabled(environ):
            return None, {}, {}, set(), started, started
        if 'VCW_TEST_HOME' in environ:
            return False, {}, {}, set(), started, started
        command, env = command or _command(environ), _env(environ)
        guarded = [sys.executable, '-I', '-B', '-S', '-c', processes.GUARD,
                   repr(timeout + processes.STOP_GRACE), *command]
        started = math.floor(time.time())
        if not enabled(environ):
            return None, {}, {}, set(), started, started
        answer = _exchange(guarded, env, timeout)
        received = math.ceil(time.time())
        proven, meters, exhausted, confirmed = parse_usage(answer, started, received)
        return proven, meters, exhausted, confirmed, started, received
    except (processes.ReadError, OSError, ValueError, RecursionError, subprocess.SubprocessError) as error:
        refused = isinstance(error, processes.ReadError) and str(error) == 'agy_unavailable'
        return False if refused else None, {}, {}, set(), started, math.ceil(time.time())


def sign_in_status(*, environ=None):
    """Report only sign-in status, without updating account or quota state."""
    env = os.environ if environ is None else environ
    if not enabled(env):
        return 'off'
    if 'VCW_TEST_HOME' in env:
        return 'unknown'
    try:
        command = _command(env)
    except processes.ReadError:
        return 'not_found'
    proven, *_ = read_usage(environ=env, command=command)
    if not enabled(env):
        return 'off'
    return {True: 'signed_in', False: 'signed_out', None: 'unknown'}[proven]


def read_meters(*, timeout=TIMEOUT, environ=None, command=None):
    """Read named meters, or return an empty batch on failure."""
    return read_usage(timeout=timeout, environ=environ, command=command)[1]


def _bound(usage, record):
    return usage if type(usage) is dict and record is not None and usage.get('key') == record['key'] \
        and usage.get('generation') == record['generation'] else None


def usage_record(record, *, started, finished, meters, exhausted=None, previous=None):
    """Build a stored `antigravity_usage` record bound to `record`."""
    previous = previous or {}
    prev_ranking = previous.get('ranking')
    # Ranking snapshots expire independently. Only a newer reading of the same window proves recovery.
    pauses = dict(exhausted or {})
    prior = previous.get('exhausted')
    if type(prior) is dict:
        last = previous.get('finished')
        for key, until in prior.items():
            if type(until) is int and finished < until <= finished + MAX_PAUSE and (
                    key in pauses or key not in meters or type(last) is not int or started <= last):
                pauses[key] = max(until, pauses.get(key, 0))
    change = dict(key=record['key'], generation=record['generation'], started=started, finished=finished,
                  ok=True, reset=None, ranking=prev_ranking, exhausted=pauses)
    if meters:
        first = next(iter(meters.values()))
        change.update(started=max(started, first['earliest']),
                      reset=min(meter['reset_at'] for meter in meters.values()),
                      ranking=usage_balance.batch_after(prev_ranking, earliest=first['earliest'],
                                                         latest=first['latest'], meters=meters))
    return change


def meters(usage, record, candidate, now):
    """Fresh group meters bound to the current proved `agy` account."""
    group = route.group_of(candidate.get('model_id'))
    usage = _bound(usage, record)
    if usage is None or group not in ('claude', 'gemini-pro'):
        return {}
    found = usage_balance.batch_meters(usage.get('ranking'), now=now,
                                       keep=lambda key: key in (group + ':5h', group + ':7d'))
    return {key.split(':', 1)[1]: value for key, value in found.items()}


def gate(part, record, candidate, now, *, earliest=False):
    """`(reason, seconds_left)` for `candidate`'s quota group from fresh `agy` meters or a live pause mark."""
    group = route.group_of(candidate.get('model_id'))
    if group not in ('claude', 'gemini-pro') or record is None or type(part) is not dict:
        return None, None
    resets = []
    usage = _bound(part.get(FIELD), record)
    for meter in meters(usage, record, candidate, now).values():
        if meter['used_percent'] >= 100 and now < meter['reset_at'] <= now + MAX_PAUSE:
            resets.append(meter['reset_at'])
    if usage and type(usage.get('exhausted')) is dict:
        for key, until in usage['exhausted'].items():
            if key.partition(':')[0] == group and type(until) is int and now < until <= now + MAX_PAUSE:
                resets.append(until)
    limit = _bound(part.get(LIMIT_FIELD), record)
    if limit is not None:
        marks = limit.get('groups') if type(limit.get('groups')) is dict else {}
        entry = marks.get(group)
        until = entry.get('until') if type(entry) is dict else entry
        if type(until) is int and now < until <= now + MAX_PAUSE:
            resets.append(until)
    if not resets:
        return None, None
    target = min(resets) if earliest else max(resets)
    return EXHAUSTED, target - now


def record_limit(settings_path, *, group, observed_at_ms, retry_after_seconds=None):
    """Record a live ACP quota pause for `group` on the current proved `agy` account."""
    from runtime.accounts import continuity, opencode_account as account
    try:
        if group not in ('claude', 'gemini-pro') or not isinstance(settings_path, Path) \
                or not settings_path.is_absolute():
            return dict(state='failed')
        now = int(time.time())
        observed = observed_at_ms // 1000
        if observed <= 0 or observed > now + storage.CLOCK_MARGIN:
            return dict(state='failed')
        delay = retry_after_seconds if type(retry_after_seconds) is int and 0 < retry_after_seconds <= MAX_PAUSE \
            else storage.QUOTA_FALLBACK_SECONDS
        until = observed + delay
        result = {}

        def apply(part):
            record = account._billable(part, now)
            if record is None or continuity._proved(part, record['key']) != record['generation']:
                result['state'] = 'unbound'
                return {}
            prev = _bound(part.get(LIMIT_FIELD), record)
            groups = dict(prev['groups']) if prev and type(prev.get('groups')) is dict else {}
            prev_entry = groups.get(group)
            prev_until = prev_entry.get('until') if type(prev_entry) is dict else prev_entry
            next_until = max(prev_until, until) if type(prev_until) is int else until
            groups[group] = dict(until=next_until, marked_at=max(now, observed))
            result.update(state='marked', until=next_until)
            return {LIMIT_FIELD: dict(key=record['key'], generation=record['generation'], groups=groups)}

        account._transition(settings_path, 'antigravity', apply)
        return result if result else dict(state='failed')
    except Exception:
        return dict(state='failed')


def _keep_marks(limit, confirmed, read_started):
    """Keep live pause marks unless a read that started after the mark confirmed the group has quota."""
    if not limit or type(limit.get('groups')) is not dict:
        return None
    kept = {}
    for grp, entry in limit['groups'].items():
        marked_at = entry.get('marked_at') if type(entry) is dict else None
        cleared = grp in confirmed and (marked_at is None or read_started > marked_at)
        if not cleared:
            kept[grp] = entry
    return kept


def record_account(settings_path, held, environ, timeout, *, agy_command=None):
    """Prove local `agy` sign-in via zero-token `agy usage --json` and store its bound usage batch."""
    from runtime.accounts import continuity, opencode_account as account
    try:
        proven, found, exhausted, confirmed, started, finished = read_usage(
            timeout=min(TIMEOUT, timeout), environ=environ, command=agy_command)
        if proven is None:
            raise processes.ReadError('agy_read_failed')
        if not proven:
            raise processes.ReadError('agy_unavailable')
        home = environ.get('HOME') if type(environ.get('HOME')) is str and environ.get('HOME') else str(Path.home())
        key = account._digest('agy-acp', home)
        account._transition(settings_path, 'antigravity', continuity._observe(key, held))
        generation = held['observed']
        record = dict(key=key, generation=generation, observed_at=int(time.time()), source=route.PROVIDER)

        def publish(part):
            if continuity._proved(part, key) != generation:
                raise ValueError('observation_store_invalid')
            change = dict(account=record, failure=None)
            change[FIELD] = usage_record(record, started=started, finished=finished, meters=found,
                                         exhausted=exhausted, previous=_bound(part.get(FIELD), record))
            kept = _keep_marks(_bound(part.get(LIMIT_FIELD), record), confirmed, started)
            if kept is not None:
                change[LIMIT_FIELD] = dict(key=key, generation=generation, groups=kept)
            return change

        account._transition(settings_path, 'antigravity', publish)
        return None
    except (processes.ReadError, OSError, ValueError) as error:
        reason = str(error) if str(error) in account.REASONS else 'observation_store_invalid'
        ended = dict(account=None, identity=None) if reason in account.REFUSED else None
        account._transition(settings_path, 'antigravity', lambda part: dict(
            ended if ended is not None else continuity._settle(part, held),
            failure=dict(at=int(time.time()), reason=reason)))
        return reason


def due(settings_path, candidate, now, *, marker):
    """Whether a current Antigravity candidate needs a background `agy usage --json` read."""
    from runtime.accounts import opencode_account as account, routing_observations as observations, subscription_billing
    try:
        if not enabled() or account.family(candidate) != 'antigravity' or candidate.get('pool') != account.POOLS['antigravity'] \
                or type(marker) is not str or route.group_of(candidate.get('model_id')) not in ('claude', 'gemini-pro'):
            return False
        part = account._part(observations._read(account._store(settings_path)), 'antigravity')
        record = account._billable(part, now)
        if record is None or subscription_billing.marker(account._fact('antigravity', record, candidate, 'unknown'),
                                                         candidate, now) != marker:
            return False
        return account._usage_due(_bound(part.get(FIELD), record), now)
    except (OSError, ValueError, TypeError):
        return False


def refresh(settings_path, *, environ=None, command=None, paused=False, deadline=None,
            cancelled=lambda: False, candidate=None, marker=None):
    """Store one bounded `agy usage --json` attempt for the current proved binding."""
    from runtime.accounts import continuity, opencode_account as account, routing_observations as observations, subscription_billing
    try:
        if not enabled(environ) or cancelled() or (deadline is not None and time.monotonic() >= deadline):
            return 'failed'
        if not isinstance(settings_path, Path) or not settings_path.is_absolute():
            return 'failed'
        store = account._store(settings_path)
        if account._billable(account._part(observations._read(store), 'antigravity'), int(time.time())) is None:
            return 'unbound'
        with storage._locked(store, block=False, lock=LOCK) as held:
            if held is None:
                return 'busy'
            bound, skip, previous = {}, [], None

            def start(part):
                nonlocal previous
                now = int(time.time())
                record = account._billable(part, now)
                previous = usage = _bound(part.get(FIELD), record)
                mismatch = record is not None and candidate is not None and marker is not None and \
                    subscription_billing.marker(account._fact('antigravity', record, candidate, 'unknown'),
                                                candidate, now) != marker
                if record is None or mismatch or not account._usage_due(usage, now, paused=paused):
                    skip.append('unbound' if record is None or mismatch else 'not_due')
                    raise ValueError('skipped')
                if cancelled() or not enabled(environ) or (deadline is not None and time.monotonic() >= deadline):
                    skip.append('failed')
                    raise ValueError('skipped')
                bound.update(key=record['key'], generation=record['generation'], started=now, finished=None,
                             ok=False, reset=None, ranking=usage.get('ranking') if usage else None,
                             exhausted=usage.get('exhausted') if usage else None)
                return {FIELD: dict(bound)}
            try:
                account._transition(settings_path, 'antigravity', start)
            except ValueError:
                if skip:
                    return skip[0]
                raise
            read_timeout = TIMEOUT if deadline is None else min(TIMEOUT, deadline - time.monotonic())
            if cancelled() or read_timeout <= 0:
                return 'failed'
            proven, found, exhausted, confirmed, read_started, finished = read_usage(
                timeout=read_timeout, environ=environ, command=command)
            # Revocation is not a failed sign-in. Keep the binding for turns still reporting quota.
            if cancelled() or not enabled(environ):
                return 'failed'

            def publish(part):
                record = account._billable(part, int(time.time()))
                usage = _bound(part.get(FIELD), record)
                if usage is None or continuity._proved(part, bound['key']) != bound['generation'] \
                        or usage.get('started') != bound['started'] or usage.get('ok') is not False:
                    skip.append('unbound')
                    raise ValueError('skipped')
                change = dict(bound, finished=finished)
                updates = {}
                if proven:
                    change = usage_record(record, started=read_started, finished=finished, meters=found,
                                          exhausted=exhausted, previous=previous)
                    kept = _keep_marks(_bound(part.get(LIMIT_FIELD), record), confirmed, read_started)
                    if kept is not None:
                        updates[LIMIT_FIELD] = dict(key=record['key'], generation=record['generation'], groups=kept)
                elif proven is False:
                    updates.update(account=None, identity=None, failure=dict(at=finished, reason='agy_unavailable'))
                else:
                    updates['account'] = dict(pending=True, generation=bound['generation'])
                updates[FIELD] = change
                return updates
            try:
                account._transition(settings_path, 'antigravity', publish)
            except ValueError:
                if skip:
                    return skip[0]
                raise
            return 'stored' if proven else 'failed'
    except Exception:
        return 'failed'
