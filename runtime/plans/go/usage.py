"""Go workspace meters and their private, bounded usage exchange."""
from contextlib import closing, contextmanager
from datetime import datetime
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from runtime.accounts import continuity
from runtime import processes, storage
from runtime.selection import routing, usage_balance

WINDOWS = dict(rolling=5 * 3600, weekly=7 * 86400, monthly=31 * 86400)
ALIAS = dict(rolling='5h', weekly='7d')
NATIVE = {ALIAS.get(name, name): name for name in WINDOWS}
MAX_BODY = 32 << 10
REFUSED = 3
ATTEMPTS = 'go-quota-attempts.json'
LOCK = '.go-quota-usage.lock'
MAX_ACCOUNTS = 8
SPACING = 60


def http_usage(key, timeout):
    """Only the disposable child uses the key in one fixed-host TLS GET."""
    try:
        with closing(http.client.HTTPSConnection('opencode.ai', timeout=timeout)) as conn:
            conn.request('GET', '/inference/go/v1/usage', headers={'Authorization': 'Bearer ' + key,
                         'Accept': 'application/json', 'Cache-Control': 'no-cache, no-store'})
            with conn.getresponse() as response:
                if response.getheader('Age') not in (None, '0'):
                    return None
                if response.status in (401, 403):
                    raise processes.ReadError('opencode_go_unsupported')
                if response.status != 200:
                    return None
                raw = bytearray()
                while len(raw) <= MAX_BODY:
                    chunk = response.read1(MAX_BODY + 1 - len(raw))
                    if not chunk:
                        return bytes(raw) if response.length in (None, 0) else None
                    raw.extend(chunk)
    except (OSError, ValueError, http.client.HTTPException):
        return None
    return None


def child(timeout):
    key = sys.stdin.buffer.read(routing.MAX_ID + 1).decode('ascii')
    try:
        body = http_usage(key, timeout)
    except processes.ReadError:
        return REFUSED
    if body is not None:
        sys.stdout.buffer.write(body)
    return 0


def _unique_pairs(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError('duplicate_go_usage_field')
        value[key] = item
    return value


def request(key, deadline, *, env, cancelled=lambda: False):
    """Place the key on stdin, with the whole exchange including DNS inside the deadline."""
    left = deadline - time.monotonic()
    if cancelled() or left <= 0 or os.environ.get('VCW_TEST_HOME') or not routing._text(key) or not key.isascii() \
            or any(c.isspace() for c in key):
        return None
    boot = 'import sys; sys.path.insert(0, sys.argv[1]); from runtime.plans.go.usage import child; ' \
           'sys.exit(child(float(sys.argv[2])))'
    try:
        with subprocess.Popen([sys.executable, '-I', '-B', '-c', boot, str(Path(__file__).resolve().parents[3]),
                               str(left)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              env=env, cwd='/') as worker:
            data = key.encode('ascii')
            try:
                while not cancelled() and (left := deadline - time.monotonic()) > 0:
                    try:
                        raw, _ = worker.communicate(data, timeout=min(left, 0.1))
                        break
                    except subprocess.TimeoutExpired:
                        data = None
                else:
                    return None
            finally:
                if worker.poll() is None:
                    worker.kill()
                    worker.wait()
        if cancelled() or time.monotonic() >= deadline:
            return None
        if worker.returncode == REFUSED:
            raise processes.ReadError('opencode_go_unsupported')
        if worker.returncode == 0 and 0 < len(raw) <= MAX_BODY:
            return json.loads(raw, object_pairs_hook=_unique_pairs)
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        pass
    return None


def valid(name, entry):
    return type(entry) is dict and set(entry) == {'exhausted', 'reset_at', 'observed_at'} \
        and type(entry['exhausted']) is bool and routing._amount(entry['reset_at']) \
        and routing._amount(entry['observed_at']) \
        and 0 < entry['reset_at'] - entry['observed_at'] <= WINDOWS[name] + storage.CLOCK_MARGIN


def _reset(reset):
    if not routing._text(reset) or len(reset) > 40:
        return None
    try:
        stamp = datetime.fromisoformat(reset.replace('Z', '+00:00'))
        return int(stamp.timestamp()) if stamp.tzinfo is not None else None
    except (ValueError, OverflowError, OSError):
        return None


def sample(key, deadline, *, reader, refused=None):
    """(Start time, usable entitlement meters, optional ranking batch)."""
    started = int(time.time())
    try:
        answer = reader(key, deadline)
    except processes.ReadError as error:
        if refused is not None and str(error) == 'opencode_go_unsupported':
            refused()
        raise
    received = int(time.time())
    usage = answer.get('usage') if type(answer) is dict else None
    if type(usage) is not dict or not 0 <= started <= received:
        return started, {}, None
    meters, hints = {}, {}
    for name in WINDOWS:
        meter = usage.get(name)
        if type(meter) is not dict:
            continue
        status, percent = meter.get('status'), meter.get('percent')
        if status not in ('ok', 'rate-limited') or type(percent) is not int or not 0 <= percent <= 100 \
                or status == 'ok' and percent == 100:
            continue
        reset = _reset(meter.get('resetsAt'))
        entry = dict(exhausted=status == 'rate-limited', reset_at=reset, observed_at=received)
        if not valid(name, entry):
            if entry['exhausted'] and (reset is None or reset > received):
                meters[name] = dict(entry, reset_at=received + storage.QUOTA_FALLBACK_SECONDS)
            continue  # An estimated deadline is neither a ranking hint nor entitlement proof.
        meters[name] = entry
        hints[ALIAS.get(name, name)] = dict(
            used_percent=100 if entry['exhausted'] else percent,
            earliest=started, latest=received, reset_at=reset,
            duration=None if name == 'monthly' else WINDOWS[name], discrete=True)
    return started, meters, (received, hints)


def bound(part, key, generation):
    quota = part.get('go_quota')
    if type(quota) is dict and quota.get('key') == key and quota.get('generation') == generation \
            and type(quota.get('meters')) is dict:
        return quota['meters']
    return {}


def ranked(part, key, generation, reading):
    quota = part.get('go_quota')
    previous = quota.get('ranking') if type(quota) is dict and quota.get('key') == key \
        and quota.get('generation') == generation else None
    if reading[2] is None:
        return previous
    received, hints = reading[2]
    try:
        return usage_balance.batch_after(previous, earliest=reading[0], latest=received, meters=hints)
    except Exception:
        return None


def merge(previous, reading, now, *, strictly_newer=False):
    """An ordinary proof read can hold a same-second exhaustion; rechecks require clear temporal order."""
    started, meters = reading[:2]
    found = {name: previous[name] for name in WINDOWS if valid(name, previous.get(name))}
    for name, entry in meters.items():
        old = found.get(name)
        tie = not strictly_newer and old is not None and started == old['observed_at'] \
            and entry['exhausted'] and not old['exhausted']
        if entry['observed_at'] <= now and (old is None or started > old['observed_at'] or tie):
            if old and old['exhausted'] and entry['exhausted']:
                entry = dict(entry, reset_at=max(old['reset_at'], entry['reset_at']))
            found[name] = entry
    return found


def active(meters, now, *, original=None):
    remaining = {name: meters[name] for name in WINDOWS if valid(name, meters.get(name)) and meters[name]['exhausted']
                 and meters[name]['observed_at'] <= now < meters[name]['reset_at']}
    # A withheld route stays blocked if its original meter disappears without newer evidence.
    for name, prior in (original or {}).items():
        latest = meters.get(name)
        if now < prior['reset_at'] and (not valid(name, latest)
                                       or not prior['observed_at'] < latest['observed_at'] <= now):
            remaining[name] = prior
    return remaining


def _attempts(path):
    if not os.path.lexists(path):
        return {}, False
    record = storage._read(path)
    accounts = record.get('accounts')
    overflow = record.get('overflow', False)
    if set(record) - {'version', 'accounts', 'overflow'} or type(overflow) is not bool \
            or type(accounts) is not dict or len(accounts) > MAX_ACCOUNTS \
             or any(not continuity._hex(key) or type(value) is not dict or set(value) != {'at', 'ok', 'refused'}
                    or not routing._amount(value['at']) or type(value['ok']) is not bool
                    or type(value['refused']) is not bool or value['refused'] and value['ok']
                    for key, value in accounts.items()):
        raise storage.StorageError('observation_store_invalid')
    return accounts, overflow


def refused(settings_path, key):
    accounts, overflow = _attempts(Path(settings_path).parent / ATTEMPTS)
    return accounts.get(key, {}).get('refused', overflow)


@contextmanager
def guard(settings_path, key, deadline, *, cancelled):
    """One reader per store. A reserved but unfinished read starts the failure backoff."""
    with storage._locked(Path(settings_path).parent / ATTEMPTS, block=False, lock=LOCK) as path:
        if path is None or cancelled() or time.monotonic() >= deadline:
            yield None
            return
        now = int(time.time())
        def waiting(value):
            return now - value['at'] < (SPACING if value['ok'] else processes.FAILURE_BACKOFF)

        accounts, overflow = _attempts(path)
        previous = accounts.get(key)
        if previous is not None and waiting(previous):
            yield None
            return
        if previous is None and len(accounts) >= MAX_ACCOUNTS:
            expired = {k: entry for k, entry in accounts.items() if not waiting(entry)}
            if not expired:
                yield None
                return
            oldest = min(expired, key=lambda k: (expired[k]['refused'], expired[k]['at']))
            # An evicted refusal makes an untracked binding require fresh entitlement proof.
            evicted = accounts.pop(oldest)
            overflow = overflow or evicted['refused']

        def persist(**options):
            storage._write(path, dict(version=1, accounts=accounts, overflow=overflow), **options)

        @contextmanager
        def reserve():
            def verify():
                if cancelled() or time.monotonic() >= deadline:
                    raise storage.StorageError('go_recheck_expired')

            started = int(time.time())
            denied = previous['refused'] if previous is not None else overflow
            accounts[key] = dict(at=started, ok=False, refused=denied)
            persist(before_replace=verify)

            completed_start = None

            def finish(read_started):
                nonlocal completed_start
                completed_start = max(started, read_started)

            def refuse():
                nonlocal denied
                denied = True

            try:
                yield finish, refuse
            finally:
                ok = completed_start is not None
                accounts[key] = dict(at=completed_start if ok else max(started, int(time.time())), ok=ok,
                                     refused=denied and not ok)
                try:
                    persist()
                except (OSError, ValueError):
                    pass  # The failed-by-default reservation still holds.

        yield reserve
