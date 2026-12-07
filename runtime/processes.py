"""Shared native-reader lifecycle only; no native Codex protocol or model calls."""
from contextlib import closing, contextmanager
import fcntl
import os
from pathlib import Path
import select
import signal
import stat
import subprocess
import time

from runtime import storage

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


def _exited_without_waitid(pid, seconds):
    end = time.monotonic() + seconds
    if hasattr(select, 'kqueue'):
        try:
            with closing(select.kqueue()) as queue:
                event = select.kevent(pid, filter=select.KQ_FILTER_PROC, fflags=select.KQ_NOTE_EXIT)
                queue.control([event], 0, 0)
                return bool(queue.control(None, 1, max(0, end - time.monotonic())))
        except ProcessLookupError:
            # macOS won't attach to a zombie, but signal 0 can still find it until it is reaped.
            try:
                os.kill(pid, 0)
            except ProcessLookupError as error:
                raise ChildProcessError(error.errno, error.strerror) from error
            except PermissionError:
                pass
            else:
                return True
        except OSError:
            pass
    time.sleep(max(0, end - time.monotonic()))
    return False


def _exited(pid, seconds):
    # Never reap before signaling the group: its id must not be reused.
    if not hasattr(os, 'waitid'):
        return _exited_without_waitid(pid, seconds)
    end = time.monotonic() + seconds
    while True:
        if os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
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
        if process.returncode is None and not (_exited(process.pid, STOP_GRACE) and normal):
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
    except ChildProcessError:
        pass  # Already reaped; its former PID is no longer ours to signal.
    process.wait(timeout=1)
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
