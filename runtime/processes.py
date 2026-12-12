"""Shared native-reader lifecycle only; no native Codex protocol or model calls."""
from contextlib import contextmanager
import errno
import fcntl
from functools import cache
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time

from runtime import storage

# The ranking read's guard: a short-lived parent of Codex, leader of its own process group. Its alarm kills that group
# when the read's bound passes, whether or not the worker that started it is still alive. It never touches the pipes.
# It outlives the worker's group SIGTERM, so a worker that dies before its SIGKILL leaves the deadline armed. The
# handler is caught, not ignored: Codex starts with the default SIGTERM action, as without a guard. When its child
# exits first, the alarm would die with the guard, so the guard, while it still leads the group, kills the group then
# too: a helper the launcher left there cannot outlive the read. An answer already written stays in the pipe. A
# descendant that left the group is out of its reach.
GUARD = '''import os, signal, subprocess, sys
signal.signal(signal.SIGTERM, lambda *args: None)
signal.signal(signal.SIGALRM, lambda *args: os.killpg(0, signal.SIGKILL))
signal.setitimer(signal.ITIMER_REAL, float(sys.argv[1]))
code = subprocess.call(sys.argv[2:])
if os.getpgrp() == os.getpid():
    os.killpg(0, signal.SIGKILL)
sys.exit(code)
'''

LOCK_POLL = 0.02
LOCK_EXTRA = 1.0
STOP_GRACE = 0.3
FAILURE_BACKOFF = 300


class ReadError(Exception):
    """Fixed transport reason only."""


def _absolute_path(value):
    return ':'.join(item for item in (value or '').split(':') if item.startswith('/'))


def _private_dir(value):
    try:
        info = os.lstat(value)
    except (OSError, ValueError):
        return False
    return value.startswith('/') and stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() \
        and info.st_mode & 0o022 == 0


@cache
def _darwin_exit_observer():
    if sys.platform != 'darwin':
        raise OSError(errno.ENOSYS, 'child exit observation requires waitid')
    try:
        import ctypes
        waitid = ctypes.CDLL(None, use_errno=True).waitid
    except (ImportError, AttributeError) as error:
        raise OSError(errno.ENOSYS, 'Darwin waitid is unavailable') from error

    # Darwin's <sys/signal.h> siginfo_t; only si_pid is read. sigval is pointer-sized.
    class Siginfo(ctypes.Structure):
        _fields_ = [
            ('signo', ctypes.c_int), ('error', ctypes.c_int), ('code', ctypes.c_int), ('pid', ctypes.c_int),
            ('uid', ctypes.c_uint), ('status', ctypes.c_int), ('address', ctypes.c_void_p),
            ('value', ctypes.c_void_p), ('band', ctypes.c_long), ('reserved', ctypes.c_ulong * 7),
        ]

    waitid.argtypes = (ctypes.c_int, ctypes.c_uint, ctypes.POINTER(Siginfo), ctypes.c_int)
    waitid.restype = ctypes.c_int
    # Darwin's <sys/wait.h>; older Python builds don't export these names on macOS.
    p_pid, wexited, wnowait = 1, 0x04, 0x20
    options = os.WNOHANG | wexited | wnowait

    def observe(pid):
        info = Siginfo()
        if waitid(p_pid, pid, ctypes.byref(info), options) != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
        return info.pid == pid

    return observe


def _python_waitid_exited(pid):
    return os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None


def _exited(pid, seconds):
    # Never reap before signaling the group: its id must not be reused.
    observe = _python_waitid_exited if hasattr(os, 'waitid') else _darwin_exit_observer()
    end = time.monotonic() + seconds
    while True:
        if observe(pid):
            return True
        if time.monotonic() >= end:
            return False
        time.sleep(LOCK_POLL)


def _stop(process, normal):
    try:
        process.stdin.close()
    except OSError:
        pass
    try:
        # With automatic reaping the leader can lose its PID before we send the group signal.
        may_signal = process.returncode is None and signal.getsignal(signal.SIGCHLD) != signal.SIG_IGN
        if may_signal and not (_exited(process.pid, STOP_GRACE) and normal):
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except OSError:
                pass
            else:
                # The leader can exit before another group member finishes handling SIGTERM.
                time.sleep(STOP_GRACE)
            _exited(process.pid, 0)
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                pass
            _exited(process.pid, 1)
    except OSError:
        pass  # The leader was already reaped or its ownership could not be established.
    try:
        process.wait(timeout=1)
    finally:
        process.stdout.close()


def _store_dir(settings_path):
    folder = storage._resolved(storage.window_path(settings_path)).parent
    for item in reversed([p for p in (folder, *folder.parents) if not p.exists()]):
        item.mkdir(mode=0o700, exist_ok=True)
    try:
        storage.private(folder, True)
    except storage.StorageError:
        raise ReadError('observation_store_unsafe') from None
    return folder


@contextmanager
def _pool_lock(settings_path, pool, wait=0.0):
    folder = _store_dir(settings_path)
    lock = folder / ('.reader-lock.' + pool)
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        storage.private(lock)
        end = time.monotonic() + wait
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= end:
                    yield False
                    return
                time.sleep(LOCK_POLL)
        yield True
    finally:
        os.close(fd)
