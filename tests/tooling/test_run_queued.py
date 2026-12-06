"""Exercise the queue with isolated state and real child processes."""
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/run_queued.py"
RUN_SCRIPT = """
import runpy, sys
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""
FROZEN = "import time; time.time_ns=lambda:1\n" + RUN_SCRIPT
EXEC_WRAPPER = "import os, sys; os.execv(sys.executable, [sys.executable, '-B', *sys.argv[1:]])"
IGNORE_SIGCHLD = "import signal; signal.signal(signal.SIGCHLD, signal.SIG_IGN)\n" + EXEC_WRAPPER
CHILD = """
import os,sys,time
from pathlib import Path
root=Path(sys.argv[1]); name=sys.argv[2]; release=sys.argv[3]
with (root/'log').open('a') as f: f.write('start '+name+' '+str(time.monotonic_ns())+'\\n')
(root/(name+'.pid')).write_text(str(os.getpid()))
while release and not (root/release).exists(): time.sleep(.02)
with (root/'log').open('a') as f: f.write('end '+name+' '+str(time.monotonic_ns())+'\\n')
"""


class QueueTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.processes = []
        self.pidfiles = {}
        self.releases = set()
        self.orphaned = set()
        self.addCleanup(self.cleanup_processes)

    def cleanup_processes(self):
        for path in self.releases:
            path.touch()
        for proc, path in self.pidfiles.items():
            if (proc.poll() is None or proc in self.orphaned) and path.exists():
                for value in path.read_text().split():
                    try:
                        os.kill(int(value), signal.SIGKILL)
                    except (ProcessLookupError, ValueError):
                        pass
        for proc in self.processes:
            if proc.poll() is None:
                proc.kill()
            proc.communicate(timeout=10)

    def start(self, command, options=(), launcher=None):
        prefix = [sys.executable, "-B"]
        if launcher:
            prefix += ["-c", launcher]
        proc = subprocess.Popen(prefix + [str(SCRIPT), "--state-dir", str(self.root), *options, "--", *command],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.processes.append(proc)
        return proc

    def child(self, name, release="", launcher=None):
        proc = self.start([sys.executable, "-c", CHILD, str(self.root), name, release], launcher=launcher)
        self.pidfiles[proc] = self.root / (name + ".pid")
        if release:
            self.releases.add(self.root / release)
        return proc

    def wait_for(self, predicate, timeout=20):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if predicate():
                return
            time.sleep(.02)
        self.fail("timed out waiting for fixture")

    def sleeper(self, options=(), launcher=None):
        pidfile = self.root / "hung.pid"
        p = self.start(["sh", "-c", 'echo $$ > "$1"; exec sleep 60', "sh", str(pidfile)],
                       options, launcher=launcher)
        self.pidfiles[p] = pidfile
        self.orphaned.add(p)
        self.wait_for(lambda: pidfile.exists() and pidfile.read_text().strip())
        return p, int(pidfile.read_text())

    def finish(self, proc):
        result = proc.communicate(timeout=20)
        self.pidfiles.pop(proc, None)
        return result

    def assert_no_tickets(self):
        self.assertEqual([p.name for p in (self.root / "test-queue").iterdir()
                          if p.name != "run.lock"], [])

    def wait_stderr(self, proc):
        ready, _, _ = select.select([proc.stderr], [], [], 20)
        self.assertTrue(ready, "timed out waiting for queue message")
        return proc.stderr.readline()

    def lines(self):
        return (self.root / "log").read_text().splitlines()

    def test_passes_exit_code_and_output(self):
        p = self.start([sys.executable, "-c", "print('hello'); raise SystemExit(3)"])
        out, _ = self.finish(p)
        self.assertEqual((p.returncode, out), (3, "hello\n"))

    def test_second_run_waits_for_first(self):
        a = self.child("a", "release")
        self.wait_for(lambda: (self.root / "a.pid").exists())
        b = self.child("b")
        first = self.wait_stderr(b)
        (self.root / "release").touch()
        self.finish(a)
        _, err = self.finish(b)
        self.assertIn("waiting, 1 run(s) ahead", first)
        self.assertIn("started after waiting", err)
        self.assertEqual([x.split()[:2] for x in self.lines()], [["start", "a"], ["end", "a"], ["start", "b"], ["end", "b"]])

    def test_closed_stdin_never_aliases_run_lock(self):
        code = ("import os, sys; from pathlib import Path; "
                "alias = os.path.samestat(os.fstat(0), os.stat(sys.argv[1])); "
                "Path(sys.argv[2]).write_text('aliased' if alias else 'clean')")
        marker = self.root / "stdin"
        p = self.start([sys.executable, "-c", code, str(self.root / "test-queue/run.lock"), str(marker)],
                       launcher="import os; os.close(0)\n" + EXEC_WRAPPER)
        _, err = self.finish(p)
        self.assertEqual(p.returncode, 0, err)
        self.assertEqual(marker.read_text(), "clean")

    def test_arrival_order(self):
        a = self.child("a", "release")
        self.wait_for(lambda: (self.root / "a.pid").exists())
        b = self.child("b")
        self.assertIn("waiting", self.wait_stderr(b))
        c = self.child("c")
        self.assertIn("waiting", self.wait_stderr(c))
        (self.root / "release").touch()
        for p in (a, b, c):
            self.finish(p)
        self.assertEqual([x.split()[1] for x in self.lines() if x.startswith("start")], ["a", "b", "c"])

    def test_simultaneous_runs_never_overlap(self):
        code = CHILD.replace("while release and not (root/release).exists(): time.sleep(.02)", "time.sleep(.3)")
        ps = [self.start([sys.executable, "-c", code, str(self.root), str(i), ""]) for i in range(3)]
        for p in ps:
            self.finish(p)
        self.assertEqual([x.split()[0] for x in self.lines()], ["start", "end"] * 3)

    def test_early_ticket_never_preempts_running_slot(self):
        a = self.child("a", "release")
        self.wait_for(lambda: (self.root / "a.pid").exists())
        c = self.child("c", launcher=FROZEN)
        first = self.wait_stderr(c)
        self.assertFalse((self.root / "c.pid").exists())
        (self.root / "release").touch()
        self.finish(a)
        _, err = self.finish(c)
        self.assertIn("waiting for the running slot", first)
        self.assertEqual([x.split()[:2] for x in self.lines()], [["start", "a"], ["end", "a"], ["start", "c"], ["end", "c"]])

    def test_sigkilled_wrapper_keeps_slot_until_command_exits(self):
        a = self.child("a", "release")
        self.wait_for(lambda: (self.root / "a.pid").exists())
        a.kill()
        self.orphaned.add(a)
        a.wait(timeout=10)
        b = self.child("b")
        self.assertIn("waiting for the running slot", self.wait_stderr(b))
        self.assertFalse((self.root / "b.pid").exists())
        (self.root / "release").touch()
        self.finish(a)
        self.finish(b)
        self.assertEqual([x.split()[:2] for x in self.lines()], [["start", "a"], ["end", "a"], ["start", "b"], ["end", "b"]])

    def test_dead_ticket_is_reclaimed(self):
        queue = self.root / "test-queue"
        queue.mkdir()
        ticket = queue / "00000000000000000001-1"
        ticket.touch()
        p = self.start([sys.executable, "-c", "pass"])
        self.finish(p)
        self.assertEqual(p.returncode, 0)
        self.assertFalse(ticket.exists())

    def test_deadline_stops_hung_run(self):
        pidfile = self.root / "hung.pid"
        code = ("import os,sys,time; from pathlib import Path; "
                "Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(60)")
        p = self.start([sys.executable, "-c", code, str(pidfile)], ["--deadline-minutes", "0.01"])
        self.pidfiles[p] = pidfile
        self.wait_for(lambda: pidfile.exists() and pidfile.read_text().strip())
        pid = int(pidfile.read_text())
        _, err = self.finish(p)
        self.assertEqual(p.returncode, 124)
        self.assertIn("stopped after 0.01 minutes as a hang", err)
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    def test_failing_command_fails_when_parent_ignores_sigchld(self):
        # Some kernels preserve SIG_IGN across exec without enabling auto-reap.
        ignore_in_wrapper = "import signal; signal.signal(signal.SIGCHLD, signal.SIG_IGN)\n" + RUN_SCRIPT
        for launcher in (IGNORE_SIGCHLD, ignore_in_wrapper):
            with self.subTest(launcher=launcher):
                p = self.start(["sh", "-c", "exit 3"], launcher=launcher)
                _, err = self.finish(p)
                self.assertEqual(p.returncode, 3, err)

    def test_deadline_stops_command_when_parent_ignores_sigchld(self):
        p, pid = self.sleeper(["--deadline-minutes", "0.01"], launcher=IGNORE_SIGCHLD)
        _, err = self.finish(p)
        self.assertEqual(p.returncode, 124, err)
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    def test_children_handling_term_finish_cleanup_within_grace(self):
        child = """
trap 'sleep 1; echo cleaned > marker; exit 0' TERM
echo ready > marker
while :; do sleep 0.1; done
"""
        leader = 'cd "$1" || exit 1; echo $$ > group.pid; sh -c "$2"; echo after'
        p = self.start(["sh", "-c", leader, "sh", str(self.root), child], ["--deadline-minutes", "0.01"])
        pidfile = self.root / "group.pid"
        self.wait_for(lambda: pidfile.exists() and pidfile.read_text().strip())
        group = int(pidfile.read_text())
        try:
            _, err = self.finish(p)
            self.assertEqual(p.returncode, 124, err)
            self.assertEqual((self.root / "marker").read_text().strip(), "cleaned")
            with self.assertRaises(ProcessLookupError):
                os.killpg(group, 0)
        except BaseException:
            try:
                os.killpg(group, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            raise

    def test_deadline_kills_term_ignoring_group(self):
        code = ("import os,signal,subprocess,sys,time; from pathlib import Path; "
                "signal.signal(signal.SIGTERM,signal.SIG_IGN); "
                "child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); "
                "Path(sys.argv[1]).write_text(str(os.getpid())+' '+str(child.pid)); time.sleep(60)")
        pidfile = self.root / "group-pids"
        started = time.monotonic()
        p = self.start([sys.executable, "-c", code, str(pidfile)], ["--deadline-minutes", "0.01"])
        self.pidfiles[p] = pidfile
        self.wait_for(lambda: pidfile.exists() and len(pidfile.read_text().split()) == 2, timeout=15)
        pids = [int(value) for value in pidfile.read_text().split()]
        _, err = p.communicate(timeout=max(0.01, 15 - (time.monotonic() - started)))
        self.pidfiles.pop(p, None)
        self.assertLess(time.monotonic() - started, 15)
        self.assertEqual(p.returncode, 124)
        self.assertIn("stopped after 0.01 minutes", err)
        for pid in pids:
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)
        q = self.start([sys.executable, "-c", "pass"])
        _, err = self.finish(q)
        self.assertEqual(q.returncode, 0)
        self.assertNotIn("waiting", err)

    def test_signal_stops_child_and_frees_slot(self):
        a = self.child("a", "release")
        self.wait_for(lambda: (self.root / "a.pid").exists())
        a.send_signal(signal.SIGTERM)
        self.finish(a)
        self.assertEqual(a.returncode, 128 + signal.SIGTERM)
        with self.assertRaises(ProcessLookupError):
            os.kill(int((self.root / "a.pid").read_text()), 0)
        self.assert_no_tickets()
        b = self.start([sys.executable, "-c", "pass"])
        _, err = self.finish(b)
        self.assertEqual(b.returncode, 0)
        self.assertNotIn("waiting", err)

    def test_missing_command(self):
        p = self.start(["vibe-no-such-command-xyz"])
        _, err = self.finish(p)
        self.assertEqual(p.returncode, 127)
        self.assertIn("command not found: vibe-no-such-command-xyz", err)
        self.assert_no_tickets()

    def test_cancel_racing_command_exit_returns_signal_status(self):
        launcher = """
import os, signal, subprocess, time
poll = subprocess.Popen.poll
def cancel_before_reaping(process):
    subprocess.Popen.poll = poll
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        state = subprocess.check_output(["ps", "-o", "stat=", "-p", str(process.pid)], timeout=5)
        if state.strip().startswith(b"Z"):
            break
        time.sleep(0.02)
    else:
        raise RuntimeError("command did not exit")
    os.kill(os.getpid(), signal.SIGTERM)
    return None
subprocess.Popen.poll = cancel_before_reaping
""" + RUN_SCRIPT
        p = self.start(["sh", "-c", "exit 0"], launcher=launcher)
        _, err = self.finish(p)
        self.assertEqual(p.returncode, 128 + signal.SIGTERM, err)
        self.assertNotIn("Traceback", err)
        self.assert_no_tickets()
        following = self.start(["true"])
        _, err = self.finish(following)
        self.assertEqual(following.returncode, 0, err)
        self.assertNotIn("waiting", err)

    def test_inherited_blocked_signals_still_cancel(self):
        launcher = "import signal; signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})\n" + EXEC_WRAPPER
        p, pid = self.sleeper(launcher=launcher)
        p.send_signal(signal.SIGTERM)
        self.assertEqual(p.wait(timeout=15), 128 + signal.SIGTERM)
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)
        self.finish(p)

    def test_finished_command_releases_inherited_lock(self):
        helper = self.root / "helper.pid"
        script = f"sleep 30 >/dev/null 2>&1 & echo $! > '{helper}'"
        a = self.start(["sh", "-c", script])
        self.finish(a)
        self.wait_for(lambda: helper.exists() and helper.read_text().strip())
        pid = int(helper.read_text())
        try:
            b = self.start([sys.executable, "-c", "pass"])
            _, err = b.communicate(timeout=3)
            self.assertEqual(b.returncode, 0)
            self.assertNotIn("waiting", err)
        finally:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def test_repeated_signal_does_not_interrupt_cleanup(self):
        marker = self.root / "term-seen"
        pidfile = self.root / "ignore.pid"
        code = ("import os,signal,sys,time; from pathlib import Path; "
                "signal.signal(signal.SIGTERM,lambda *_: Path(sys.argv[2]).touch()); "
                "Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(60)")
        p = self.start([sys.executable, "-c", code, str(pidfile), str(marker)])
        self.pidfiles[p] = pidfile
        self.wait_for(lambda: pidfile.exists() and pidfile.read_text().strip())
        pid = int(pidfile.read_text())
        p.send_signal(signal.SIGTERM)
        self.wait_for(marker.exists)
        p.send_signal(signal.SIGTERM)
        self.finish(p)
        self.assertEqual(p.returncode, 128 + signal.SIGTERM)
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)
        self.assert_no_tickets()
        q = self.start([sys.executable, "-c", "pass"])
        _, err = self.finish(q)
        self.assertEqual(q.returncode, 0)
        self.assertNotIn("waiting", err)

    def test_repeated_signals_during_launch_and_stop_never_release_a_live_run(self):
        # Standard signals can coalesce. Deliver another TERM at the old exception-to-mask gap.
        launcher = """
import os, signal, sys
mask = signal.pthread_sigmask
def mask_during_cleanup(how, signals):
    if how == signal.SIG_BLOCK and sys.exception() is not None:
        signal.pthread_sigmask = mask
        os.kill(os.getpid(), signal.SIGTERM)
    return mask(how, signals)
signal.pthread_sigmask = mask_during_cleanup
""" + RUN_SCRIPT
        pidfile = self.root / "a.pid"
        a = self.start(["sh", "-c", """trap '' TERM; echo $$ > "$1"; exec sleep 60""", "sh", str(pidfile)],
                       launcher=launcher)
        self.pidfiles[a] = pidfile
        self.orphaned.add(a)
        self.wait_for(lambda: pidfile.exists() and pidfile.read_text().strip())
        pid = int(pidfile.read_text())
        for _ in range(3):
            os.kill(a.pid, signal.SIGTERM)
        check_pid = """
import os, sys
try:
    os.kill(int(sys.argv[1]), 0)
except ProcessLookupError:
    print("gone")
else:
    print("alive")
"""
        b = self.start([sys.executable, "-c", check_pid, str(pid)])
        out, err = self.finish(b)
        self.assertEqual(out.strip(), "gone", err)
        self.assertIn("waiting", err)
        self.assertEqual(b.returncode, 0)
        self.finish(a)
        self.assertEqual(a.returncode, 128 + signal.SIGTERM)
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)
        self.assert_no_tickets()

    def test_signal_before_command_registered(self):
        a = self.child("a", "release")
        self.wait_for(lambda: (self.root / "a.pid").exists())
        b = self.child("b")
        self.assertIn("waiting", self.wait_stderr(b))
        b.send_signal(signal.SIGTERM)
        (self.root / "release").touch()
        self.finish(b)
        self.finish(a)
        self.assertEqual(b.returncode, 128 + signal.SIGTERM)
        self.assertFalse((self.root / "b.pid").exists())
        self.assertEqual(a.returncode, 0)
        self.assert_no_tickets()

    def test_sighup_stops_child_and_frees_slot(self):
        a = self.child("a", "release")
        self.wait_for(lambda: (self.root / "a.pid").exists() and (self.root / "a.pid").read_text().strip())
        pid = int((self.root / "a.pid").read_text())
        a.send_signal(signal.SIGHUP)
        self.finish(a)
        self.assertEqual(a.returncode, 128 + signal.SIGHUP)
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)
        self.assert_no_tickets()

    def test_non_ticket_entries_survive(self):
        queue = self.root / "test-queue"
        queue.mkdir()
        (queue / "notes.txt").write_text("keep")
        (queue / "folder").mkdir()
        (queue / "00000000000000000001-1").symlink_to(queue / "notes.txt")
        p = self.start([sys.executable, "-c", "pass"])
        self.finish(p)
        self.assertEqual(p.returncode, 0)
        self.assertEqual((queue / "notes.txt").read_text(), "keep")
        self.assertTrue((queue / "folder").is_dir())
        self.assertTrue((queue / "00000000000000000001-1").is_symlink())

    def test_holder_message_includes_process_ids(self):
        a = self.child("a", "release")
        self.wait_for(lambda: (self.root / "a.pid").exists() and (self.root / "a.pid").read_text().strip())
        pid = int((self.root / "a.pid").read_text())
        b = self.child("b", launcher=FROZEN)
        line = self.wait_stderr(b)
        self.assertIn(f"(holder: wrapper={a.pid} command={pid})", line)
        (self.root / "release").touch()
        self.finish(a)
        self.finish(b)

    def test_holder_record_failure_keeps_slot_and_runs(self):
        launcher = """
import errno, os
def no_space(*args):
    raise OSError(errno.ENOSPC, "No space left on device")
os.pwrite = no_space
""" + RUN_SCRIPT
        a = self.child("a", "release", launcher=launcher)
        self.wait_for(lambda: (self.root / "a.pid").exists() or a.poll() is not None)
        b = self.child("b", launcher=FROZEN)
        first = self.wait_stderr(b)
        (self.root / "release").touch()
        _, err = self.finish(a)
        self.finish(b)
        self.assertEqual(a.returncode, 0, err)
        self.assertEqual(b.returncode, 0)
        self.assertIn("waiting for the running slot", first)
        self.assertEqual([x.split()[:2] for x in self.lines()],
                         [["start", "a"], ["end", "a"], ["start", "b"], ["end", "b"]])

    def test_compound_command_keeps_slot_for_second_part(self):
        start = self.root / "compound-start"
        release = self.root / "release"
        marker = self.root / "compound-end"
        self.releases.add(release)
        command = f"touch '{start}' && while [ ! -f '{release}' ]; do sleep 0.02; done && touch '{marker}'"
        a = self.start(["sh", "-c", command])
        self.wait_for(start.exists)
        b = self.child("b")
        self.assertIn("waiting", self.wait_stderr(b))
        self.assertFalse(marker.exists())
        release.touch()
        self.finish(a)
        self.finish(b)
        self.assertTrue(marker.exists())
        self.assertLessEqual(marker.stat().st_mtime_ns, (self.root / "b.pid").stat().st_mtime_ns)

    def test_signal_while_waiting_does_not_disturb_holder(self):
        a = self.child("a", "release")
        self.wait_for(lambda: (self.root / "a.pid").exists())
        b = self.child("b")
        self.assertIn("waiting", self.wait_stderr(b))
        b.send_signal(signal.SIGTERM)
        self.finish(b)
        self.assertEqual(b.returncode, 128 + signal.SIGTERM)
        self.assertIsNone(a.poll())
        self.assertEqual(len([p for p in (self.root / "test-queue").iterdir()
                              if p.name != "run.lock"]), 1)
        (self.root / "release").touch()
        self.finish(a)
        self.assertEqual(a.returncode, 0)
        self.assert_no_tickets()

    def test_unsafe_state_dir_refused(self):
        for kind in ("queue-link", "queue-mode", "root-link", "root-mode"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as tmp:
                parent = Path(tmp)
                state = parent / "state"
                target = parent / "target"
                target.mkdir(mode=0o700)
                if kind == "root-link":
                    state.symlink_to(target, target_is_directory=True)
                else:
                    state.mkdir(mode=0o700)
                if kind == "root-mode":
                    state.chmod(0o777)
                if kind == "queue-link":
                    (state / "test-queue").symlink_to(target, target_is_directory=True)
                if kind == "queue-mode":
                    (state / "test-queue").mkdir(mode=0o777)
                    (state / "test-queue").chmod(0o777)
                p = subprocess.run([sys.executable, "-B", str(SCRIPT), "--state-dir", str(state), "--", "true"],
                                   capture_output=True, text=True, timeout=20)
                self.assertEqual(p.returncode, 2)
                self.assertIn("unsafe state directory", p.stderr)
                self.assertEqual(list(target.iterdir()), [])
                if kind in ("root-link", "root-mode"):
                    self.assertFalse((state / "test-queue").exists())
                    self.assertEqual(list(state.iterdir()), [])
                else:
                    self.assertEqual([p.name for p in state.iterdir()], ["test-queue"])
                    self.assertEqual(list((state / "test-queue").iterdir()), [])

    def test_usage_errors(self):
        for value in ("0", "-1", "inf", "nan", "1e308"):
            p = self.start(["true"], ["--deadline-minutes", value])
            self.finish(p)
            self.assertEqual(p.returncode, 2)
        p = subprocess.run([sys.executable, "-B", str(SCRIPT), "--state-dir", str(self.root)],
                           capture_output=True, timeout=20)
        self.assertEqual(p.returncode, 2)
        p = subprocess.run([sys.executable, "-B", str(SCRIPT), "--state-dir", str(self.root), "--"],
                           capture_output=True, timeout=20)
        self.assertEqual(p.returncode, 2)
