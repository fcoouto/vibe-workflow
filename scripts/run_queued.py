"""Serialize one user's local full test runs and stop hung ones."""
import argparse
import fcntl
import math
import os
from pathlib import Path
import signal
import sys
sys.path = [entry for entry in sys.path if Path(entry or ".").resolve() != Path(__file__).resolve().parent]
import stat
import subprocess
import time

GRACE = 5
PREFIX = "vibe-workflow queue: "


class Interrupted(Exception):
    def __init__(self, signum):
        self.signum = signum


def interrupt(signum, _frame):
    raise Interrupted(signum)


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
    except ProcessLookupError:
        process.wait()
        return
    deadline = time.monotonic() + GRACE
    while time.monotonic() < deadline:
        process.poll()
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
    parser = argparse.ArgumentParser()
    parser.add_argument("--deadline-minutes", type=float, default=60)
    parser.add_argument("--state-dir", type=Path, default=Path.home() / ".local/state/vibe-workflow")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    if not math.isfinite(args.deadline_minutes) or args.deadline_minutes <= 0:
        parser.error("--deadline-minutes must be finite and positive")
    if not args.command or args.command[0] != "--" or len(args.command) < 2:
        parser.error("expected -- COMMAND [ARGS...]")
    command = args.command[1:]
    queue = args.state_dir / "test-queue"
    run_fd = ticket_fd = None
    ticket = None
    process = None
    try:
        signal.signal(signal.SIGINT, interrupt)
        signal.signal(signal.SIGTERM, interrupt)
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
            ahead = 0
            for entry in sorted(queue.iterdir()):
                if entry.name.startswith(".") or entry.name in ("run.lock", name):
                    continue
                try:
                    fd = os.open(entry, os.O_RDWR | os.O_NOFOLLOW)
                except FileNotFoundError:
                    continue
                try:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        if entry.name < name:
                            ahead += 1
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
                    break
                except BlockingIOError:
                    if not slot_reported:
                        print(f"{PREFIX}waiting for the running slot ({run_path})", file=sys.stderr, flush=True)
                        slot_reported = True
            if wait_started is None:
                wait_started = time.monotonic()
            time.sleep(0.2)
        if wait_started is not None:
            print(f"{PREFIX}started after waiting {time.monotonic() - wait_started:.0f}s", file=sys.stderr, flush=True)
        try:
            process = subprocess.Popen(command, start_new_session=True, pass_fds=(run_fd,))
        except FileNotFoundError:
            print(f"{PREFIX}command not found: {command[0]}", file=sys.stderr)
            return 127
        try:
            result = process.wait(timeout=args.deadline_minutes * 60)
        except subprocess.TimeoutExpired:
            stop_group(process)
            print(f"{PREFIX}stopped after {args.deadline_minutes:g} minutes as a hang", file=sys.stderr)
            return 124
        return 128 - result if result < 0 else result
    except Interrupted as exc:
        if process is not None:
            stop_group(process)
        return 128 + exc.signum
    finally:
        if ticket is not None:
            try:
                ticket.unlink()
            except FileNotFoundError:
                pass
        if ticket_fd is not None:
            os.close(ticket_fd)
        if run_fd is not None:
            os.close(run_fd)


if __name__ == "__main__":
    sys.exit(main())
