"""Serialize one user's local full test runs and stop hung ones."""
import argparse
import fcntl
import math
import os
from pathlib import Path
import re
import signal
import sys
sys.path = [entry for entry in sys.path if Path(entry or ".").resolve() != Path(__file__).resolve().parent]
import stat
import subprocess
import time

GRACE = 5
PREFIX = "vibe-workflow queue: "
SIGNALS = {signal.SIGINT, signal.SIGTERM, signal.SIGHUP}
TICKET = re.compile(r"[0-9]{20}-[0-9]+\Z")
cancel_signal = None


def interrupt(signum, _frame):
    global cancel_signal
    if cancel_signal is None:
        cancel_signal = signum


def private_directory(path):
    try:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise OSError("unsafe directory")
    except OSError:
        print(f"{PREFIX}unsafe state directory: {path}", file=sys.stderr)
        raise


def stop_group(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        process.wait()
        return
    deadline = time.monotonic() + GRACE
    while time.monotonic() < deadline:
        if hasattr(os, "waitid"):
            try:
                exited = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                if exited is not None and exited.si_pid == process.pid:
                    break
            except ChildProcessError:
                pass
        try:
            os.killpg(process.pid, 0)
        except (ProcessLookupError, PermissionError):
            break
        time.sleep(0.05)
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    process.wait()


def main(argv: list[str] | None = None) -> int:
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    for fd in range(3):
        try:
            os.fstat(fd)
        except OSError:
            os.set_inheritable(os.open(os.devnull, os.O_RDWR), True)
    parser = argparse.ArgumentParser()
    parser.add_argument("--deadline-minutes", type=float, default=60)
    parser.add_argument("--state-dir", type=Path, default=Path.home() / ".local/state/vibe-workflow")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    if not math.isfinite(args.deadline_minutes) or args.deadline_minutes <= 0:
        parser.error("--deadline-minutes must be finite and positive")
    seconds = args.deadline_minutes * 60
    if not math.isfinite(seconds):
        parser.error("--deadline-minutes is too large to represent in seconds")
    if not args.command or args.command[0] != "--" or len(args.command) < 2:
        parser.error("expected -- COMMAND [ARGS...]")
    command = args.command[1:]
    queue = args.state_dir / "test-queue"
    run_fd = ticket_fd = None
    ticket = None
    process = None
    acquired = False
    timed_out = False
    try:
        for sig in SIGNALS:
            signal.signal(sig, interrupt)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, SIGNALS)
        try:
            private_directory(args.state_dir)
            private_directory(queue)
        except OSError:
            return 2
        run_path = queue / "run.lock"
        run_fd = os.open(run_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        name = f"{time.time_ns():020d}-{os.getpid()}"
        ticket = queue / f".{name}.new"
        ticket_fd = os.open(ticket, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        fcntl.flock(ticket_fd, fcntl.LOCK_EX)
        os.rename(ticket, queue / name)
        ticket = queue / name
        wait_started = None
        last_ahead = None
        slot_reported = False
        while True:
            if cancel_signal is not None:
                return 128 + cancel_signal
            ahead = 0
            for entry in sorted(queue.iterdir()):
                if entry.name == name or not TICKET.fullmatch(entry.name):
                    continue
                try:
                    fd = os.open(entry, os.O_RDWR | os.O_NOFOLLOW)
                except OSError:
                    continue
                try:
                    if not stat.S_ISREG(os.fstat(fd).st_mode):
                        continue
                    try:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        if entry.name < name:
                            ahead += 1
                    except OSError:
                        continue
                    else:
                        try:
                            entry.unlink()
                        except FileNotFoundError:
                            pass
                finally:
                    os.close(fd)
            if ahead:
                if ahead != last_ahead:
                    print(f"{PREFIX}waiting, {ahead} run(s) ahead", file=sys.stderr, flush=True)
                last_ahead = ahead
            else:
                last_ahead = 0
                try:
                    fcntl.flock(run_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    acquired = True
                    break
                except BlockingIOError:
                    if not slot_reported:
                        try:
                            holder = os.pread(run_fd, 256, 0).decode().strip()
                        except (OSError, UnicodeError):
                            holder = ""
                        suffix = f" (holder: {holder})" if holder else ""
                        print(f"{PREFIX}waiting for the running slot ({run_path}){suffix}", file=sys.stderr, flush=True)
                        slot_reported = True
            if wait_started is None:
                wait_started = time.monotonic()
            time.sleep(0.2)
        if wait_started is not None:
            print(f"{PREFIX}started after waiting {time.monotonic() - wait_started:.0f}s", file=sys.stderr, flush=True)
        try:
            old_mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
            try:
                if cancel_signal is not None:
                    return 128 + cancel_signal
                process = subprocess.Popen(command, start_new_session=True, pass_fds=(run_fd,),
                                           preexec_fn=lambda: signal.pthread_sigmask(signal.SIG_SETMASK, old_mask))
                deadline = time.monotonic() + seconds
            finally:
                signal.pthread_sigmask(signal.SIG_SETMASK, old_mask)
        except FileNotFoundError:
            print(f"{PREFIX}command not found: {command[0]}", file=sys.stderr)
            return 127
        try:
            os.ftruncate(run_fd, 0)
            os.pwrite(run_fd, f"wrapper={os.getpid()} command={process.pid}".encode(), 0)
        except OSError:
            pass
        while True:
            if cancel_signal is not None:
                return 128 + cancel_signal
            result = process.poll()
            if result is not None:
                process = None
                return 128 - result if result < 0 else result
            if time.monotonic() >= deadline:
                timed_out = True
                return 124
            time.sleep(0.05)
    finally:
        if process is not None:
            stop_group(process)
        if ticket is not None:
            try:
                ticket.unlink()
            except FileNotFoundError:
                pass
        if ticket_fd is not None:
            os.close(ticket_fd)
        if run_fd is not None:
            if acquired:
                fcntl.flock(run_fd, fcntl.LOCK_UN)
            os.close(run_fd)
        if timed_out:
            print(f"{PREFIX}stopped after {args.deadline_minutes:g} minutes as a hang", file=sys.stderr)


if __name__ == "__main__":
    status = main()
    sys.exit(128 + cancel_signal if cancel_signal is not None else status)
