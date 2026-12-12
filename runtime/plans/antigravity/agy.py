"""One bounded, zero-token read of named Antigravity quota windows."""
import json
import math
import os
from pathlib import Path
import selectors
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
GROUPS = (('3p-', 'claude'), ('gemini-', 'gemini-pro'))
WINDOWS = {'5h': ('5h', 18000), 'weekly': ('7d', 604800)}
ENV_ALLOWLIST = ('PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR')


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


def parse(answer, started, received):
    """Return only valid, unambiguous named meters from a successful usage answer."""
    if type(answer) is not dict or answer.get('status') != 'SUCCESS':
        return {}
    usage, command = answer.get('usage'), answer.get('command')
    if type(usage) is not dict or type(usage.get('total_tokens')) is not int or usage['total_tokens'] != 0 \
            or type(command) is not dict or command.get('name') != 'usage':
        return {}
    data = command.get('data')
    groups = data.get('groups') if type(data) is dict else None
    if type(groups) is not list:
        return {}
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
            fraction, reset = bucket.get('remaining_fraction'), route._iso(bucket.get('reset_time'))
            valid = type(fraction) in (int, float) and 0 <= fraction <= 1 and reset is not None \
                and received < reset <= received + duration + storage.CLOCK_MARGIN
            claim = ((1 - fraction) * 100, reset) if valid else None
            claims.setdefault(name + ':' + key, []).append((claim, duration))
    meters = {}
    for key, entries in claims.items():
        claim, duration = entries[0]
        if claim is None or any(other != claim for other, _ in entries):
            continue
        meters[key] = dict(used_percent=claim[0], earliest=started, latest=received, reset_at=claim[1],
                           duration=duration, discrete=True)
    return meters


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


def read_meters(*, timeout=TIMEOUT, environ=None, command=None):
    """Read named meters, or return an empty batch on failure."""
    environ = os.environ if environ is None else environ
    try:
        if 'VCW_TEST_HOME' in environ:
            return {}
        command, env = command or _command(environ), _env(environ)
        guarded = [sys.executable, '-I', '-B', '-S', '-c', processes.GUARD,
                   repr(timeout + processes.STOP_GRACE), *command]
        started = math.floor(time.time())
        answer = _exchange(guarded, env, timeout)
        return parse(answer, started, math.ceil(time.time()))
    except (processes.ReadError, OSError, ValueError, RecursionError, subprocess.SubprocessError):
        return {}


def _bound(usage, record):
    return usage if type(usage) is dict and record is not None and usage.get('key') == record['key'] \
        and usage.get('generation') == record['generation'] else None


def meters(usage, record, pool, candidate, now):
    """Fresh group meters bound to the current account and a single plugin account."""
    group = route.group_of(candidate.get('model_id'))
    usage = _bound(usage, record)
    if pool is None or len(route._usable(pool)) != 1 or usage is None or group not in ('claude', 'gemini-pro'):
        return {}
    found = usage_balance.batch_meters(usage.get('ranking'), now=now,
                                       keep=lambda key: key in (group + ':5h', group + ':7d'))
    return {key.split(':', 1)[1]: value for key, value in found.items()}


def due(settings_path, candidate, now, *, marker):
    """Whether a current Antigravity candidate needs a background read."""
    from runtime.accounts import opencode_account as account, routing_observations as observations, subscription_billing
    try:
        if account.family(candidate) != 'antigravity' or candidate.get('pool') != account.POOLS['antigravity'] \
                or type(marker) is not str or route.group_of(candidate.get('model_id')) not in ('claude', 'gemini-pro'):
            return False
        pool = route.read_pool(route.accounts_path(os.environ))
        if pool is None or len(route._usable(pool)) != 1:
            return False
        part = account._part(observations._read(account._store(settings_path)), 'antigravity')
        record = account._billable(part, now)
        if record is None or subscription_billing.marker(account._fact('antigravity', record, candidate, 'unknown'),
                                                         candidate, now) != marker:
            return False
        return account._usage_due(_bound(part.get(FIELD), record), now)
    except (OSError, ValueError, TypeError):
        return False


def refresh(settings_path, *, environ=None, command=None):
    """Store one bounded usage attempt for the current proved binding."""
    from runtime.accounts import continuity, opencode_account as account, routing_observations as observations
    try:
        if not isinstance(settings_path, Path) or not settings_path.is_absolute():
            return 'failed'
        store = account._store(settings_path)
        if account._billable(account._part(observations._read(store), 'antigravity'), int(time.time())) is None:
            return 'unbound'
        with storage._locked(store, block=False, lock=LOCK) as held:
            if held is None:
                return 'busy'
            bound, skip = {}, []

            def start(part):
                now = int(time.time())
                record = account._billable(part, now)
                usage = _bound(part.get(FIELD), record)
                if record is None or not account._usage_due(usage, now):
                    skip.append('unbound' if record is None else 'not_due')
                    raise ValueError('skipped')
                bound.update(key=record['key'], generation=record['generation'], started=now, finished=None,
                             ok=False, reset=None, ranking=usage.get('ranking') if usage else None)
                return {FIELD: dict(bound)}
            try:
                account._transition(settings_path, 'antigravity', start)
            except ValueError:
                if skip:
                    return skip[0]
                raise
            found = read_meters(environ=environ, command=command)
            finished = int(time.time())

            def publish(part):
                record = account._billable(part, int(time.time()))
                usage = _bound(part.get(FIELD), record)
                if usage is None or continuity._proved(part, bound['key']) != bound['generation'] \
                        or usage.get('started') != bound['started'] or usage.get('ok') is not False:
                    skip.append('unbound')
                    raise ValueError('skipped')
                change = dict(bound, finished=finished)
                if found:
                    first = next(iter(found.values()))
                    change.update(ok=True, started=max(bound['started'], first['earliest']),
                                  reset=min(meter['reset_at'] for meter in found.values()),
                                  ranking=usage_balance.batch_after(bound['ranking'], earliest=first['earliest'],
                                                                     latest=first['latest'], meters=found))
                return {FIELD: change}
            try:
                account._transition(settings_path, 'antigravity', publish)
            except ValueError:
                if skip:
                    return skip[0]
                raise
            return 'stored' if found else 'failed'
    except Exception:
        return 'failed'
