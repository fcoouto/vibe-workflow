"""The Google AI plan allowance: one bounded `getUsagePerUserQuota` read after the account proof, turned into a
`monthly` ranking meter and into pauses through `limit`. The OAuth token comes from the rows the proof already read,
lives only in memory and on the child's stdin, and is never refreshed, stored or logged. Any failure is no reading."""
from datetime import datetime
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import time

from runtime import https_reader, processes, storage
from runtime.accounts import opencode_cli, opencode_credentials
from runtime.plans.google import limit
from runtime.selection import usage_balance

HOST = 'generativelanguage.googleapis.com'
PATH = '/v1alpha:getUsagePerUserQuota'
ATTEMPTS = 'google-usage-attempts.json'
LOCK = '.google-usage.lock'
VERSION_FILE = 'opencode-version.json'
SPACING = 60
REFUSED_BACKOFF = 86400  # 401, 403 or 404: at most one request a day once the pilot endpoint is gone
MAX_SECRET = 4096
MAX_BODY = 32 << 10
MIN_LEFT = 2.0
VERSION_OUTPUT = re.compile(r'opencode v?(\d+\.\d+\.\d+)\s*', re.ASCII)
VERSION = re.compile(r'\d+\.\d+\.\d+', re.ASCII)
MAX_VERSION = 32


def child(timeout, user_agent):
    """Only the disposable child uses the token, in one fixed-host TLS GET."""
    def fetch_one(token, left):
        return https_reader.fetch(HOST, PATH, {
            'Authorization': 'Bearer ' + token, 'Accept': 'application/json',
            'Cache-Control': 'no-cache, no-store', 'User-Agent': user_agent},
            left, max_body=MAX_BODY, refused=(401, 403, 404))

    return https_reader.serve(fetch_one, timeout, max_secret=MAX_SECRET)


def _version(value):
    return value if type(value) is str and len(value) <= MAX_VERSION and VERSION.fullmatch(value) else None


def opencode_version(command, environ, deadline, state_dir):
    """The `x.y.z` that `command --version` reports, asked once per binary: only a success is cached, under the
    binary's real path, size and modification time. Any failure is None and is asked again next time."""
    store = Path(state_dir) / VERSION_FILE
    try:
        env = dict(opencode_cli.child_env(environ), **opencode_cli.LAUNCH_FLAGS)
        found = shutil.which(command[0], path=env['PATH'])
        if found is None:
            return None
        binary = os.path.realpath(found)
        info = os.stat(binary)
        key = dict(binary=binary, size=info.st_size, mtime_ns=info.st_mtime_ns)
        try:
            cached = storage._read(store)
        except (OSError, ValueError):
            cached = {}
        known = _version(cached.get('opencode'))
        if known is not None and cached == dict(key, version=1, opencode=known):
            return known
        raw = opencode_cli._read_command([*command, '--version'], env, deadline)
        match = VERSION_OUTPUT.fullmatch(raw.decode('ascii'))
        version = _version(match[1]) if match else None
        if version is None:
            return None
    except (OSError, ValueError, LookupError, TypeError, processes.ReadError):
        return None
    try:
        storage._write(store, dict(key, version=1, opencode=version))
    except (OSError, ValueError):
        pass  # Uncached: the next read asks again.
    return version


def _reset(value):
    if type(value) is not str or len(value) > 40:
        return None
    try:
        stamp = datetime.fromisoformat(value)
        return int(stamp.timestamp()) if stamp.tzinfo is not None else None
    except (ValueError, OverflowError, OSError):
        return None


def within_horizon(reset_at, received):
    """Whether a reset lies after `received` and at most `limit.MAX_PAUSE` ahead of it."""
    return received < reset_at <= received + limit.MAX_PAUSE


def parse(answer, started, received):
    """The reading of one reply fetched between `started` and `received` (epoch seconds), or None. A missing
    `remainingPercentage` is no reading, never 0%. `modelUsages` is ignored."""
    if type(answer) is not dict or type(started) is not int or type(received) is not int \
            or not 0 < started <= received:
        return None
    remaining = answer.get('remainingPercentage')
    # NaN fails the range, and an infinity or an oversized integer lies outside it.
    if type(remaining) not in (int, float) or not 0 <= remaining <= 100:
        return None
    reset_at = _reset(answer.get('resetTime'))
    if reset_at is None or not within_horizon(reset_at, received):
        return None
    return dict(remaining=remaining, reset_at=reset_at, started=started, received=received)


def hints(reading):
    """The standard `monthly` ranking meter. Only an exact 0 remaining reads as 100% used."""
    used = 100 if reading['remaining'] == 0 else min(99, math.floor(100 - reading['remaining']))
    return {'monthly': dict(used_percent=used, earliest=reading['started'], latest=reading['received'],
                            reset_at=reading['reset_at'], duration=None, discrete=True)}


def read_after_proof(settings_path, rows, key, *, command, environ, deadline):
    """One guarded allowance read with the token of the rows the proof just read, for the account `key`. None when
    skipped, spaced, backing off or failed. A skip (no usable token, or too little time) leaves no attempt; a
    reserved read that yields no reading starts the failure backoff, and a refusal the daily one."""
    try:
        token = opencode_credentials.google_token(rows, key, int(time.time() * 1000))
        if token is None or deadline - time.monotonic() < MIN_LEFT:
            return None
        state_dir = Path(settings_path).parent
        with https_reader.guard(state_dir / ATTEMPTS, LOCK, key, deadline, cancelled=lambda: False, spacing=SPACING,
                                refused_backoff=REFUSED_BACKOFF, sticky_refusal=False) as reserve:
            if reserve is None:
                return None
            with reserve() as (finish, refuse):
                version = opencode_version(command, environ, deadline, state_dir)
                if version is None:
                    return None
                started = int(time.time())
                try:
                    answer = https_reader.request(token, deadline, env=opencode_cli.child_env(environ),
                                                  module=__name__, args=('opencode/' + version,),
                                                  max_secret=MAX_SECRET, max_body=MAX_BODY)
                except processes.ReadError as error:
                    if str(error) == 'refused':
                        refuse()
                    raise
                reading = parse(answer, started, int(time.time()))
                if reading is not None:
                    finish(started)
                return reading
    except (OSError, ValueError, processes.ReadError):
        return None


def stored(previous, key, generation, reading):
    """The record to keep for this account: its binding and the ranking batch after `reading`. Only a same-binding
    `previous` orders the batch. None when the batch cannot be built."""
    same = type(previous) is dict and previous.get('key') == key and previous.get('generation') == generation
    try:
        ranking = usage_balance.batch_after(previous.get('ranking') if same else None, earliest=reading['started'],
                                            latest=reading['received'], meters=hints(reading))
    except Exception:
        return None
    return dict(key=key, generation=generation, ranking=ranking)


def apply_pause(state_dir, binding, reading, *, verify=None):
    """An exhausted reading starts or lengthens the pause until Google's reset; any other releases a pause that a
    reading started. `limit` raises `ValueError` for a malformed binding or a reading from the future.
    An exhausted reading is stamped at the end of the read's last second, so a live 200 from before the reply cannot
    clear it; a release is stamped at the read's start, so it ends only a pause older than the whole read."""
    evidence = dict(binding=binding, event_id=secrets.token_hex(16), verify=verify)
    if reading['remaining'] == 0:
        limit.from_reading(state_dir, None, reset_at=reading['reset_at'],
                           observed_at_ms=reading['received'] * 1000 + 999, **evidence)
    else:
        limit.release_reading(state_dir, None, observed_at_ms=reading['started'] * 1000, **evidence)
