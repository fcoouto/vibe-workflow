"""The opencode-antigravity-auth plugin's models: effort lives in the model id, so the ids of one backend model fold
into one route whose variants are the efforts on offer. The plugin's accounts file, read only for its quota cache and
rate-limit marks, gates each quota group. No network access; the file is read, never written."""
from datetime import datetime
import json
import os
from pathlib import Path
import stat

from runtime.selection import routing
from runtime import storage

PATH = 'opencode-antigravity-subscription'
PREFIX = 'antigravity-'
TIERED = 'tiered'
# Fields that never leave a selector or council answer.
PRIVATE = ('targets', 'members', 'home')
# The pool carries several labs, so the creator comes from the backend id's leading token.
CREATORS = (('claude-', 'anthropic'), ('gemini-', 'google'), ('gemma-', 'google'), ('gpt-oss-', 'openai'))
FILE = 'antigravity-accounts.json'
FRESH = 1800  # the plugin's default cache TTL: an older reading is no current evidence
LOW = 0.10  # the plugin's soft guard skips an account at 90% used
MAX_BYTES = 1 << 20
LIMIT = 1 << 63  # the size bound on JSON numbers the reader keeps: far beyond any epoch, and safe to convert
BILLING_UNVERIFIED = 'billing_unverified'
EXHAUSTED = 'quota_exhausted'
GEMINI_MARK = 'gemini-antigravity'  # the plugin's Gemini rate-limit key; `:<model>` scopes it to one model
HORIZON = 8 * 86400  # a mark or reset further out than this is ignored, as if absent


def split(model_id):
    """`(backend base, effort or None, tiered)` of a plugin model id; None for any other id. The effort is the last
    hyphen segment when it is a known effort. A `tiered` segment just before it belongs to neither. An id that ends
    in a bare `-tiered` is a tier router, which the plugin drops, so it names no model."""
    if type(model_id) is not str or not model_id.startswith(PREFIX):
        return None
    parts = model_id[len(PREFIX):].split('-')
    effort = parts.pop() if len(parts) > 1 and parts[-1] in routing.EFFORTS else None
    tiered = parts[-1] == TIERED
    if tiered:
        if effort is None:
            return None
        parts.pop()
    base = '-'.join(parts)
    return (base, effort, tiered) if base else None


def base_of(model_id):
    """The backend base of any concrete id, or None when it is not one."""
    found = split(model_id)
    return None if found is None else found[0]


def creator_of(base):
    """The lab that made a backend model, or None when its leading token names none."""
    return next((creator for lead, creator in CREATORS if type(base) is str and base.startswith(lead)), None)


def fold(items):
    """One route per backend base, in the order each base first appears. Each keeps `targets` (effort, or '' for
    none, to the concrete id to run) and `members` (every concrete id folded in). A plain id is the target of its
    effort; a tiered id only for an effort the base offers nowhere else."""
    groups = {}
    for item in items:
        found = split(item['model'])
        if found is not None:
            groups.setdefault(found[0], []).append((found[2], found[1] or '', item))
    routes = []
    for base, group in groups.items():
        targets = {}
        for _, effort, item in sorted(group, key=lambda member: member[0]):
            targets.setdefault(effort, item['model'])
        limits = [item['context_limit'] for _, _, item in group]
        model = PREFIX + base
        routes.append(dict(group[0][2], route=f'{PATH}:{model}', model=model, model_id=base, family=None,
                           variants=[effort for effort in routing.EFFORTS if effort in targets],
                           context_limit=None if None in limits else min(limits), released=0, demand=None,
                           targets=targets, members=list(dict.fromkeys(item['model'] for _, _, item in group))))
    return routes


def target(route, effort):
    """The concrete id that runs `route` at `effort`; None names the id without one."""
    return route['targets'][effort or '']


def concrete(route):
    """Every concrete id folded into `route`; none for a route of another path."""
    return list(route.get('members', ()))


def _absolute(value):
    """The setting when it is an absolute path, else None: a relative one counts as unset."""
    return value if type(value) is str and os.path.isabs(value) else None


def accounts_path(environ):
    """The accounts file where the plugin's own `getConfigDir` keeps it: `OPENCODE_CONFIG_DIR`, else
    `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`. A relative setting is skipped for the next source."""
    config = _absolute(environ.get('OPENCODE_CONFIG_DIR')) or os.path.join(
        _absolute(environ.get('XDG_CONFIG_HOME')) or os.path.join(environ.get('HOME') or str(Path.home()), '.config'),
        'opencode')
    return Path(config) / FILE


def group_of(base):
    """The plugin's quota group of a backend model: `claude`, `gemini-flash`, `gemini-pro`, or None."""
    if type(base) is not str:
        return None
    if 'claude' in base:
        return 'claude'
    if 'gemini' in base:
        return 'gemini-flash' if 'flash' in base else 'gemini-pro'
    return None


def _number(value):
    """A JSON number the reader keeps: an int or float under LIMIT in size (so NaN, infinities and huge ints drop out
    before any float conversion); None otherwise."""
    return value if type(value) in (int, float) and abs(value) < LIMIT else None


def _ms(value):
    """Epoch milliseconds as whole seconds, or None."""
    number = _number(value)
    return int(number) // 1000 if number is not None and number >= 0 else None


def _iso(value):
    """An ISO-8601 instant that names a timezone, as whole epoch seconds, or None."""
    if type(value) is not str:
        return None
    try:
        moment = datetime.fromisoformat(value)
        return int(moment.timestamp()) if moment.tzinfo is not None else None
    except (ValueError, OverflowError, OSError):
        return None


def _flag(value):
    return value if type(value) is bool else None


def _quota(entry):
    """One cached group's `fraction` (0..1) and `reset_at`, the reset being `remainingFractionResetTime` else
    `resetTime`. Only the valid fields are kept."""
    if type(entry) is not dict:
        return {}
    fraction = _number(entry.get('remainingFraction'))
    found = {}
    if fraction is not None and 0 <= fraction <= 1:
        found['fraction'] = fraction
    reset = _iso(entry.get('remainingFractionResetTime'))
    reset = _iso(entry.get('resetTime')) if reset is None else reset
    if reset is not None:
        found['reset_at'] = reset
    return found


def _record(raw):
    """The only fields the gate reads from one account; anything malformed is None or absent."""
    cached = raw.get('cachedQuota') if type(raw.get('cachedQuota')) is dict else {}
    marks = raw.get('rateLimitResetTimes') if type(raw.get('rateLimitResetTimes')) is dict else {}
    quota = {name: _quota(entry) for name, entry in cached.items()}
    until = {key: _ms(value) for key, value in marks.items()}
    return dict(enabled=_flag(raw.get('enabled')), verification_required=_flag(raw.get('verificationRequired')),
                quota={name: kept for name, kept in quota.items() if kept},
                updated_at=_ms(raw.get('cachedQuotaUpdatedAt')),
                marks={key: seconds for key, seconds in until.items() if seconds is not None})


def _bytes(path):
    """The bytes of a regular, non-symlink file of at most MAX_BYTES owned by this user, or None. The descriptor is
    closed on every path."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > MAX_BYTES:
            return None
        with os.fdopen(fd, 'rb', closefd=False) as source:
            raw = source.read(MAX_BYTES + 1)
        return raw if len(raw) <= MAX_BYTES else None
    finally:
        os.close(fd)


def read_pool(path):
    """Each account's gate fields from the plugin's accounts file, or None when the path is relative, the file is
    missing, unreadable, a symlink, not a regular file or not this user's, over MAX_BYTES, not JSON, or without an
    `accounts` list of objects."""
    if not os.path.isabs(path):
        return None
    try:
        raw = _bytes(path)
        value = json.loads(raw) if raw is not None else None
    except (OSError, ValueError, RecursionError):
        return None
    accounts = value.get('accounts') if type(value) is dict else None
    if type(accounts) is not list or not all(type(item) is dict for item in accounts):
        return None
    return [_record(item) for item in accounts]


def _scopes(key, base, group):
    """Whether the rate-limit mark `key` covers `base` in `group`: `claude` for Claude; for Gemini the whole family
    (`gemini-antigravity`) or one model (`gemini-antigravity:<model>`) whose backend base is `base`. A model with or
    without the `antigravity-` prefix counts, since the prefix the SDK sends is unverified."""
    if key == 'claude':
        return group == 'claude'
    if group == 'claude' or not (key == GEMINI_MARK or key.startswith(GEMINI_MARK + ':')):
        return False
    if key == GEMINI_MARK:
        return True
    model = key[len(GEMINI_MARK) + 1:]
    return base_of(model if model.startswith(PREFIX) else PREFIX + model) == base


def _blocked(account, base, group, now):
    """Prefer a matching mark. A confirmed zero outlives the soft low-balance guard's freshness window."""
    marks = [until for key, until in account.get('marks', {}).items() if _scopes(key, base, group)]
    active = min((until for until in marks if now < until <= now + HORIZON), default=None)
    if active is not None:
        return active
    entry = account.get('quota', {}).get(group, {})
    updated, fraction, reset = account.get('updated_at'), entry.get('fraction'), entry.get('reset_at')
    if updated is None or updated > now or fraction is None or fraction > LOW:
        return None
    if fraction == 0:
        if reset is not None and reset <= updated + HORIZON:
            return reset if now < reset else None
        # A matching reset since this cached zero already ended its pause.
        if any(updated < until <= now for until in marks):
            return None
        until = updated + storage.QUOTA_FALLBACK_SECONDS
        return until if now < until else None
    if now - updated <= FRESH and reset is not None and now < reset <= now + HORIZON:
        return reset
    return None


def _usable(pool):
    return [account for account in pool if account.get('enabled') is not False
            and account.get('verification_required') is not True]


def meters(pool, route, now):
    """The one usage meter of `route`'s group, for expiry balancing: `{}` unless exactly one usable account has a cache
    younger than `storage.FRESH_SECONDS` (what `usage_balance.fresh_meter` accepts) with a valid fraction and a
    future reset. The plugin does not say which bucket the fraction belongs to, so the window is inferred from the
    time to reset: `5h` up to 18000 s after the reading, else `7d` up to 604800 s, else none. The window is inferred, so
    the meter is not discrete: it may protect headroom but never boost."""
    usable = _usable(pool) if pool is not None else []
    group = group_of(route.get('model_id'))
    if len(usable) != 1 or group is None:
        return {}
    account = usable[0]
    entry, updated = account.get('quota', {}).get(group, {}), account.get('updated_at')
    fraction, reset = entry.get('fraction'), entry.get('reset_at')
    if updated is None or fraction is None or reset is None or not 0 <= now - updated < storage.FRESH_SECONDS \
            or reset <= now:
        return {}
    window = next(((key, length) for key, length in (('5h', 18000), ('7d', 604800)) if reset - updated <= length), None)
    if window is None:
        return {}
    return {window[0]: dict(used_percent=(1 - fraction) * 100, earliest=updated, latest=updated, reset_at=reset,
                            duration=window[1], discrete=False)}


def gate(pool, route, now):
    """`(reason, seconds_left)` for `route`'s quota group. `billing_unverified` when the file reads with no usable
    account; `quota_exhausted` when every usable account is blocked for the group, `seconds_left` to the earliest
    reset; else `(None, None)`. Reads the route's `model_id` only; a missing pool (None) never blocks."""
    if pool is None:
        return None, None
    usable = _usable(pool)
    if not usable:
        return BILLING_UNVERIFIED, None
    base = route.get('model_id')
    group = group_of(base)
    if group is None:
        return None, None
    resets = [_blocked(account, base, group, now) for account in usable]
    if any(reset is None for reset in resets):
        return None, None
    return EXHAUSTED, min(resets) - now
