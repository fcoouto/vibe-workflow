"""One bounded read of the Codex login's rate limits (`codex app-server`, `account/rateLimits/read`).

Only `initialize`, `initialized` and the read are sent; a server request is never answered and Codex's auth file is
never opened. `read_reset` gives the reset time a ChatGPT pause uses: any failure is None, and the caller falls back to
a fixed pause. `read_windows` gives the plan windows as ranking meters: any failure is no meter. Neither reads an
account, a credit balance or another method."""
import json
import math
import os
import pwd
import selectors
import stat
import subprocess
import sys
import time

from runtime import processes as lifecycle, storage
from runtime.processes import GUARD

TIMEOUT = 5.0
MAX_CANDIDATES = 3
MACOS_BUNDLE_APP = '/Applications/ChatGPT.app'
MACOS_BUNDLE_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
ERRORS = frozenset({
    'codex_unavailable',
    'codex_home_invalid',
    'codex_timeout',
    'codex_exited',
    'codex_protocol_invalid',
    'codex_protocol_error',
    'codex_protocol_unexpected',
})
BUCKET = 'codex'  # the documented plan-wide limit ID; other buckets and slot names never name a scope
BOOST_MINUTES = {300: '5h', 10_080: '7d'}  # the verified shapes; any other length only protects headroom
MAX_MINUTES = 366 * 1440
MAX_LINE = 256 << 10
MAX_MESSAGES = 64
ENV_ALLOWLIST = ('PATH', 'HOME', 'CODEX_HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR')
HANDSHAKE = dict(id=1, method='initialize', params=dict(clientInfo=dict(
    name='vibe_workflow_reset', title='vibe-workflow reset reader', version='1')))


def _same_user_home(environ):
    home = environ.get('HOME')
    if type(home) is not str or not os.path.isabs(home):
        return False
    try:
        return os.path.realpath(home) == os.path.realpath(pwd.getpwuid(os.getuid()).pw_dir)
    except (OSError, KeyError):
        return False


def _trusted_fallback(path, *, app_root=MACOS_BUNDLE_APP):
    if type(path) is not str or type(app_root) is not str or not os.path.isabs(path) or not os.path.isabs(app_root):
        return False
    try:
        uid = os.getuid()
        root_info = os.lstat(app_root)
        if not stat.S_ISDIR(root_info.st_mode) or root_info.st_uid not in (0, uid) or root_info.st_mode & 0o022:
            return False
        norm_root = os.path.normpath(app_root)
        norm_path = os.path.normpath(path)
        if not norm_path.startswith(norm_root + os.sep):
            return False
        parts = norm_path[len(norm_root) + 1:].split(os.sep)
        if not parts or any(part in ('', '.', '..') for part in parts):
            return False
        current = norm_root
        for part in parts[:-1]:
            current = os.path.join(current, part)
            info = os.lstat(current)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, uid) or info.st_mode & 0o022:
                return False
        leaf = os.lstat(path)
        if not stat.S_ISREG(leaf.st_mode) or leaf.st_uid not in (0, uid) or leaf.st_mode & 0o022 \
                or not os.access(path, os.X_OK):
            return False
        return os.path.realpath(path).startswith(os.path.realpath(app_root) + os.sep)
    except (OSError, ValueError):
        return False


def _commands(environ):
    raw = []
    for folder in lifecycle._absolute_path(environ.get('PATH')).split(':'):
        candidate = os.path.join(folder, 'codex') if folder else ''
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            raw.append(candidate)
    if sys.platform == 'darwin' and _same_user_home(environ) \
            and _trusted_fallback(MACOS_BUNDLE_CODEX, app_root=MACOS_BUNDLE_APP):
        raw.append(MACOS_BUNDLE_CODEX)
    found, seen = [], set()
    for candidate in raw:
        try:
            resolved = os.path.realpath(candidate)
        except OSError:
            continue
        if resolved in seen:
            continue
        seen.add(resolved)
        found.append([candidate, 'app-server'])
        if len(found) >= MAX_CANDIDATES:
            break
    if not found:
        raise lifecycle.ReadError('codex_unavailable')
    return found


def _env(environ):
    env = {key: environ[key] for key in ENV_ALLOWLIST if type(environ.get(key)) is str and environ[key]}
    if 'CODEX_HOME' in env and not os.path.isabs(env['CODEX_HOME']):
        raise lifecycle.ReadError('codex_home_invalid')
    env['PATH'] = lifecycle._absolute_path(env.get('PATH'))
    if 'TMPDIR' in env and not lifecycle._private_dir(env['TMPDIR']):
        del env['TMPDIR']
    return env


def _result(process, deadline, ident, buffer):
    """The `result` of response `ident` (notifications skipped); anything else is a ReadError."""
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        for _ in range(MAX_MESSAGES):
            while b'\n' not in buffer[0]:
                left = deadline - time.monotonic()
                if left <= 0 or not selector.select(left):
                    raise lifecycle.ReadError('codex_timeout')
                chunk = os.read(process.stdout.fileno(), 65536)
                if not chunk or len(buffer[0]) > MAX_LINE:
                    raise lifecycle.ReadError('codex_exited')
                buffer[0] += chunk
            line, buffer[0] = buffer[0].split(b'\n', 1)
            try:
                message = json.loads(line)
            except (ValueError, RecursionError):
                raise lifecycle.ReadError('codex_protocol_invalid') from None
            if type(message) is not dict:
                raise lifecycle.ReadError('codex_protocol_invalid')
            if 'method' in message and 'id' not in message:
                continue
            if 'method' in message or message.get('id') != ident or type(message.get('result')) is not dict:
                raise lifecycle.ReadError('codex_protocol_error')
            return message['result']
    raise lifecycle.ReadError('codex_protocol_unexpected')


def _exchange(command, env, timeout):
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               env=env, cwd='/', start_new_session=True, close_fds=True)
    deadline, buffer, normal = time.monotonic() + timeout, [b''], False
    try:
        os.set_blocking(process.stdout.fileno(), False)
        for message in (HANDSHAKE, None, dict(id=2, method='account/rateLimits/read')):
            if message is None:
                _result(process, deadline, 1, buffer)
                message = dict(method='initialized')
            try:
                process.stdin.write((json.dumps(message) + '\n').encode())
                process.stdin.flush()
            except BrokenPipeError:
                raise lifecycle.ReadError('codex_exited') from None
        result = _result(process, deadline, 2, buffer)
        normal = True
        return result
    finally:
        lifecycle._stop(process, normal)


def _run_candidates(candidates, env, timeout, *, guarded=False):
    overall = time.monotonic() + timeout
    last_error = None
    for index, cmd in enumerate(candidates):
        remaining = overall - time.monotonic()
        if remaining <= 0:
            raise lifecycle.ReadError(last_error or 'codex_timeout')
        share = remaining / (len(candidates) - index)
        target = [sys.executable, '-I', '-B', '-S', '-c', GUARD, repr(share + lifecycle.STOP_GRACE), *cmd] \
            if guarded else cmd
        started = math.floor(time.time())
        try:
            result = _exchange(target, env, share)
            return result, started, math.ceil(time.time())
        except lifecycle.ReadError as error:
            reason = str(error)
            last_error = reason if reason in ERRORS else 'codex_unavailable'
        except (OSError, subprocess.SubprocessError):
            last_error = 'codex_unavailable'
    raise lifecycle.ReadError(last_error or 'codex_unavailable')


def read_reset(*, now, timeout=TIMEOUT, environ=None, command=None):
    """The `resetsAt` (unix seconds) of the Codex window with the highest `usedPercent` that resets after `now`,
    else None. Every failure is None; it refuses whenever the given environ sets `VCW_TEST_HOME` (tests pass an
    explicit environ without it, with a fake command)."""
    environ = os.environ if environ is None else environ
    try:
        if environ.get('VCW_TEST_HOME'):
            return None
        env = _env(environ)
        candidates = [command] if command is not None else _commands(environ)
        result, _, _ = _run_candidates(candidates, env, timeout, guarded=False)
        snapshot = result.get('rateLimits')
        windows = [snapshot.get(key) for key in ('primary', 'secondary')] if type(snapshot) is dict else []
        found = [(item['usedPercent'], item['resetsAt']) for item in windows
                 if type(item) is dict and type(item.get('usedPercent')) in (int, float)
                 and type(item.get('resetsAt')) is int and item['resetsAt'] > now]
        return max(found)[1] if found else None
    except (lifecycle.ReadError, OSError, ValueError, RecursionError, subprocess.SubprocessError):
        return None


def _claim(window, received):
    """`(window minutes, reading or None)` of one slot that states a plausible window length, else None. The reading is
    `(used percent, reset)` when the percentage is valid and the reset lies ahead, within one window of the receipt."""
    minutes = window.get('windowDurationMins') if type(window) is dict else None
    if type(minutes) is not int or not 0 < minutes <= MAX_MINUTES:
        return None
    used, reset = window.get('usedPercent'), window.get('resetsAt')
    valid = type(used) in (int, float) and 0 <= used <= 100 and type(reset) is int \
        and received < reset <= received + minutes * 60 + storage.CLOCK_MARGIN
    return minutes, (used, reset) if valid else None


def _claims(snapshot, received):
    """Every reading a rate-limit snapshot states per window length; the slot a window sits in decides nothing."""
    found = {}
    for slot in ('primary', 'secondary'):
        claim = _claim(snapshot.get(slot), received)
        if claim is not None:
            found.setdefault(claim[0], []).append(claim[1])
    return found


def _windows(result, started, received, *, quota=False):
    """Ranking meters of the `codex` bucket in one answer. Its entry under `rateLimitsByLimitId` decides which meters
    exist; without that entry, the single view does. Either must state `limitId: "codex"` itself: the map key alone
    proves no scope, since it can stand for a missing ID. A window length whose readings disagree, within one view or
    between the two, is dropped alone."""
    listed, single = result.get('rateLimitsByLimitId'), result.get('rateLimits')
    snapshots = []
    if type(listed) is dict and BUCKET in listed:
        entry = listed[BUCKET]
        if type(entry) is not dict or entry.get('limitId') != BUCKET:
            return ({}, None) if quota else {}  # nothing else may stand in for an unnamed preferred entry
        snapshots.append(entry)
    if type(single) is dict and single.get('limitId') == BUCKET:
        snapshots.append(single)
    views = [_claims(snapshot, received) for snapshot in snapshots]
    meters = {}
    for minutes, readings in (views[0] if views else {}).items():
        readings = readings + [reading for view in views[1:] for reading in view.get(minutes, [])]
        if readings[0] is None or any(reading != readings[0] for reading in readings):
            continue
        key = BOOST_MINUTES.get(minutes, 'duration:%d' % (minutes * 60))
        meters[key] = dict(used_percent=readings[0][0], earliest=started, latest=received, reset_at=readings[0][1],
                           duration=minutes * 60, discrete=minutes in BOOST_MINUTES)
    if not quota:
        return meters
    # Ranking may drop a bad or conflicting meter. A quota decision cannot treat its absence as headroom.
    minutes = {meter['duration'] // 60 for meter in meters.values()}
    complete = meters and all(window is None or (_claim(window, received) or (None,))[0] in minutes
                              for snapshot in snapshots for window in (snapshot.get('primary'), snapshot.get('secondary')))
    return meters, dict(meters) if complete else None


def read_windows(*, timeout=TIMEOUT, environ=None, command=None, quota=False, diagnostics=None):
    """The Codex plan windows as ranking meters, keyed `5h`, `7d` or `duration:<seconds>`; empty on every failure.

    `earliest` is stamped just before the bounded exchange and `latest` when it returns: the interval bounds this
    exchange, not the age of the provider's accounting. Only a 5-hour or weekly window has a verified discrete reset.
    It refuses under `VCW_TEST_HOME`, as `read_reset` does. Codex runs under `GUARD`, so a worker killed mid-exchange
    cannot leave it running past the bound, even when it ignores the end of its input, and a launcher that exits
    cannot leave a helper behind in its group. With `quota=True`, also return a strict, complete batch or None.
    When `diagnostics` is a dict, transport/discovery/env failures record a fixed reason in `diagnostics['error']`."""
    environ = os.environ if environ is None else environ
    empty = ({}, None) if quota else {}
    if environ.get('VCW_TEST_HOME'):
        return empty
    try:
        env = _env(environ)
        candidates = [command] if command is not None else _commands(environ)
        result, started, received = _run_candidates(candidates, env, timeout, guarded=True)
    except lifecycle.ReadError as error:
        if type(diagnostics) is dict:
            reason = str(error)
            diagnostics['error'] = reason if reason in ERRORS else 'codex_unavailable'
        return empty
    except (OSError, subprocess.SubprocessError):
        if type(diagnostics) is dict:
            diagnostics['error'] = 'codex_unavailable'
        return empty
    try:
        return _windows(result, started, received, quota=quota)
    except (ValueError, RecursionError):
        return empty
