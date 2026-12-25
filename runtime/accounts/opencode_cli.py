"""The `opencode` process helpers: an allowlisted child environment, bounded command reads and the private loopback
catalog read. They sit apart from `opencode_account` so a plan reader can reuse `child_env` without importing the
account proof; this module never imports it."""
import base64
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import subprocess
import sys
import time
from urllib.parse import urlencode

from runtime import processes as lifecycle

ReadError = lifecycle.ReadError
MAX_OUTPUT = 256 << 10
ENV_ALLOWLIST = ('PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL', 'XDG_DATA_HOME')
# The managed launcher's server flags (`opencode_launcher.SERVER_FLAGS`, a test keeps them equal): no project config,
# auto-update or models fetch. User-global config is an unobserved residual, as for launches.
LAUNCH_FLAGS = dict(OPENCODE_DISABLE_AUTOUPDATE='1', OPENCODE_DISABLE_MODELS_FETCH='1',
                    OPENCODE_DISABLE_PROJECT_CONFIG='1')


def child_env(environ):
    """The allowlisted environment (of the XDG set only XDG_DATA_HOME, as the launcher passes; nothing
    credential-like); relative PATH entries are dropped and TMPDIR is kept only when private and absolute."""
    env = {key: value for key, value in environ.items() if type(value) is str and value and key in ENV_ALLOWLIST}
    env['PATH'] = lifecycle._absolute_path(env.get('PATH'))
    if 'TMPDIR' in env and not lifecycle._private_dir(env['TMPDIR']):
        del env['TMPDIR']
    return env


def _remaining(deadline, cancelled):
    if cancelled is not None and cancelled():
        raise KeyboardInterrupt
    left = deadline - time.monotonic()
    if left <= 0:
        raise ReadError('opencode_timeout')
    return left


def _wait_readable(selector, deadline, cancelled):
    while True:
        left = _remaining(deadline, cancelled)
        if selector.select(left if cancelled is None else min(left, 0.1)):
            _remaining(deadline, cancelled)
            return


def read_catalog(command, path, env, deadline, *, directory, max_output=MAX_OUTPUT, wait_for=None, cancelled=None):
    """Wait for plugins and read a catalog on one authenticated loopback server under a single deadline."""
    password = secrets.token_urlsafe(32)
    no_proxy = ','.join(filter(None, (env.get('NO_PROXY') or env.get('no_proxy'), '127.0.0.1')))
    env = dict(env, OPENCODE_PASSWORD=password, NO_PROXY=no_proxy)
    _remaining(deadline, cancelled)
    try:
        server = subprocess.Popen([*command, 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
                                  cwd=directory, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)
    except OSError:
        raise ReadError('opencode_unavailable') from None
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(server.stdout, selectors.EVENT_READ)
            _wait_readable(selector, deadline, cancelled)
            raw = os.read(server.stdout.fileno(), 4096).split(b'\n', 1)[0]
        ready = json.loads(raw)
        url = ready.get('url') if isinstance(ready, dict) else None
        match = re.fullmatch(r'http://127\.0\.0\.1:([1-9][0-9]{0,4})', url) if isinstance(url, str) else None
        if not match or int(match[1]) > 65535:
            raise ReadError('opencode_output_invalid')
        # A cold location can return an empty provider/model listing before its plugins finish loading.
        _read_command([*command, 'models', '--server', url], env, deadline, cwd=directory, cancelled=cancelled)
        path += '?' + urlencode({'location[directory]': directory})
        boot = 'import sys; sys.path.insert(0, sys.argv[1]); from runtime.accounts.opencode_cli import _catalog_child; ' \
               '_catalog_child(int(sys.argv[2]), sys.argv[3], int(sys.argv[4]))'
        http = [sys.executable, '-I', '-B', '-c', boot, str(Path(__file__).resolve().parents[2]),
                match[1], path, str(max_output)]
        while True:
            # A bounded child covers headers and body. A direct HTTP read does not follow redirects.
            body = _read_command(http, {'OPENCODE_PASSWORD': password}, deadline, max_output=max_output,
                                 cancelled=cancelled)
            _remaining(deadline, cancelled)
            value = json.loads(body)
            if wait_for is None or wait_for(value):
                return value
            time.sleep(min(0.5, _remaining(deadline, cancelled)))  # Only development waits for all paths.
    except (OSError, ValueError, RecursionError):
        raise ReadError('opencode_output_invalid') from None
    finally:
        lifecycle._stop(server, True)  # Closes the lease, and can signal only this private process group.


def _catalog_child(port, path, max_output):
    """Write a complete catalog only after the private server proves it requires authentication."""
    try:
        with closing(http.client.HTTPConnection('127.0.0.1', port)) as client:
            client.request('GET', path)
            with client.getresponse() as response:
                if response.status not in (401, 403):
                    return
        auth = base64.b64encode(f"opencode:{os.environ['OPENCODE_PASSWORD']}".encode()).decode('ascii')
        with closing(http.client.HTTPConnection('127.0.0.1', port)) as client:
            client.request('GET', path, headers={'Authorization': f'Basic {auth}'})
            with client.getresponse() as response:
                if response.status != 200:
                    return
                body = response.read(max_output + 1)
                if len(body) <= max_output and response.length in (None, 0):
                    sys.stdout.buffer.write(body)
    except (OSError, ValueError, http.client.HTTPException):
        pass


def _read_command(command, env, deadline, *, cwd='/', max_output=MAX_OUTPUT, cancelled=None):
    _remaining(deadline, cancelled)
    try:
        process = subprocess.Popen(command, stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, cwd=cwd,
                                   start_new_session=True, close_fds=True)
    except OSError:
        raise ReadError('opencode_unavailable') from None
    process.stdin.close()  # nothing is ever sent
    chunks, size, normal = [], 0, False
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                _wait_readable(selector, deadline, cancelled)
                chunk = os.read(process.stdout.fileno(), 65536)
                if not chunk:
                    break
                size += len(chunk)
                if size > max_output:
                    raise ReadError('opencode_output_invalid')
                chunks.append(chunk)
        normal = True
    finally:
        lifecycle._stop(process, normal)  # signals only the still-unreaped group, then reaps it
    if process.returncode != 0:
        raise ReadError('opencode_exited')
    return b''.join(chunks)
