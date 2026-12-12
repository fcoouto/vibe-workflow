"""One bounded, zero-token read of named Antigravity quota windows."""
import json
import math
import os
import selectors
import subprocess
import sys
import time

from runtime import processes, storage
from runtime.plans.antigravity import route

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
