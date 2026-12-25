"""One secret on a child's stdin, one fixed-host TLS GET, and the per-account attempt guard."""
from contextlib import closing, contextmanager
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from runtime.accounts import continuity
from runtime import processes, storage
from runtime.selection import routing

REFUSED = 3
MAX_ACCOUNTS = 8


def fetch(host, path, headers, timeout, *, max_body, refused):
    """Only the disposable child calls this. A cached, redirected, oversized or cut-short reply is no reply."""
    try:
        with closing(http.client.HTTPSConnection(host, timeout=timeout)) as conn:
            conn.request('GET', path, headers=headers)
            with conn.getresponse() as response:
                if response.getheader('Age') not in (None, '0'):
                    return None
                if response.status in refused:
                    raise processes.ReadError('refused')
                if response.status != 200:
                    return None
                raw = bytearray()
                while len(raw) <= max_body:
                    chunk = response.read1(max_body + 1 - len(raw))
                    if not chunk:
                        return bytes(raw) if response.length in (None, 0) else None
                    raw.extend(chunk)
    except (OSError, ValueError, http.client.HTTPException):
        return None
    return None


def serve(fetch_one, timeout, *, max_secret):
    """The child's whole job: the secret comes from stdin and only the body leaves. The parent ends the secret with
    one newline, so an empty, cut-short or oversized write (a parent that died mid-write) is never sent."""
    raw = sys.stdin.buffer.read(max_secret + 2)
    if not 1 < len(raw) <= max_secret + 1 or raw.find(b'\n') != len(raw) - 1:
        return 0
    secret = raw[:-1].decode('ascii')
    try:
        body = fetch_one(secret, timeout)
    except processes.ReadError:
        return REFUSED
    if body is not None:
        sys.stdout.buffer.write(body)
    return 0


def boot_source():
    return 'import sys; sys.path.insert(0, sys.argv[1]); from importlib import import_module; ' \
           'sys.exit(import_module(sys.argv[2]).child(float(sys.argv[3]), *sys.argv[4:]))'


def _unique_pairs(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError('duplicate_field')
        value[key] = item
    return value


def request(secret, deadline, *, env, module, args=(), max_secret, max_body, cancelled=lambda: False):
    """Place the secret on stdin, with the whole exchange including DNS inside the deadline."""
    left = deadline - time.monotonic()
    if cancelled() or left <= 0 or os.environ.get('VCW_TEST_HOME') or type(secret) is not str \
            or not 0 < len(secret) <= max_secret or not secret.isprintable() or not secret.isascii() \
            or any(c.isspace() for c in secret):
        return None
    try:
        with subprocess.Popen([sys.executable, '-I', '-B', '-c', boot_source(),
                               str(Path(__file__).resolve().parents[1]), module, str(left), *args],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              env=env, cwd='/') as worker:
            data = secret.encode('ascii') + b'\n'  # the terminator proves to the child that the write was whole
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
            raise processes.ReadError('refused')
        if worker.returncode == 0 and 0 < len(raw) <= max_body:
            return json.loads(raw, object_pairs_hook=_unique_pairs)
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        pass
    return None


def attempts(store):
    if not os.path.lexists(store):
        return {}, False
    record = storage._read(store)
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


def refused(store, key):
    accounts, overflow = attempts(store)
    return accounts.get(key, {}).get('refused', overflow)


@contextmanager
def guard(store, lock, key, deadline, *, cancelled, spacing, refused_backoff=None, sticky_refusal=True):
    """One reader per store. A reserved but unfinished read starts the failure backoff."""
    with storage._locked(store, block=False, lock=lock) as path:
        if path is None or cancelled() or time.monotonic() >= deadline:
            yield None
            return
        now = int(time.time())
        def waiting(value):
            failed = refused_backoff if refused_backoff is not None and value['refused'] else processes.FAILURE_BACKOFF
            return now - value['at'] < (spacing if value['ok'] else failed)

        accounts, overflow = attempts(path)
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
            overflow = overflow or sticky_refusal and evicted['refused']

        def persist(**options):
            storage._write(path, dict(version=1, accounts=accounts, overflow=overflow), **options)

        @contextmanager
        def reserve():
            def verify():
                if cancelled() or time.monotonic() >= deadline:
                    raise storage.StorageError('usage_read_expired')

            started = int(time.time())
            denied = sticky_refusal and (previous['refused'] if previous is not None else overflow)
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
