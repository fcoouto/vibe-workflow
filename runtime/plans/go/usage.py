"""Go workspace meters and their private, bounded usage exchange."""
from datetime import datetime
from pathlib import Path
import subprocess  # noqa: F401  Kept importable: tests intercept the child start through this module's name.
import time

from runtime import https_reader, processes, storage
from runtime.selection import routing, usage_balance

WINDOWS = dict(rolling=5 * 3600, weekly=7 * 86400, monthly=31 * 86400)
ALIAS = dict(rolling='5h', weekly='7d')
NATIVE = {ALIAS.get(name, name): name for name in WINDOWS}
MAX_BODY = 32 << 10
ATTEMPTS = 'go-quota-attempts.json'
LOCK = '.go-quota-usage.lock'
SPACING = 60


def http_usage(key, timeout):
    """Only the disposable child uses the key in one fixed-host TLS GET."""
    return https_reader.fetch('opencode.ai', '/inference/go/v1/usage', {
        'Authorization': 'Bearer ' + key, 'Accept': 'application/json', 'Cache-Control': 'no-cache, no-store'},
        timeout, max_body=MAX_BODY, refused=(401, 403))


def child(timeout):
    return https_reader.serve(http_usage, timeout, max_secret=routing.MAX_ID)


def request(key, deadline, *, env, cancelled=lambda: False):
    """Place the key on stdin, with the whole exchange including DNS inside the deadline."""
    try:
        return https_reader.request(key, deadline, env=env, module=__name__, max_secret=routing.MAX_ID,
                                    max_body=MAX_BODY, cancelled=cancelled)
    except processes.ReadError as error:
        if str(error) != 'refused':
            raise
        raise processes.ReadError('opencode_go_unsupported') from None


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


def _store(settings_path):
    return Path(settings_path).parent / ATTEMPTS


def _attempts(path):
    return https_reader.attempts(path)


def refused(settings_path, key):
    return https_reader.refused(_store(settings_path), key)


def guard(settings_path, key, deadline, *, cancelled):
    """One reader per store. A reserved but unfinished read starts the failure backoff."""
    return https_reader.guard(_store(settings_path), LOCK, key, deadline, cancelled=cancelled, spacing=SPACING)
