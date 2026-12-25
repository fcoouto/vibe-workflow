"""The shared stdin-secret HTTPS reader and its per-account attempt guard."""
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock

from runtime import https_reader, processes
from runtime.plans.go import usage as go_usage

ROOT = Path(__file__).resolve().parents[2]
STUB = "tests.runtime.https_child_stub"
NOW = 1_800_000_000
ARITY = ("import sys, inspect; sys.path.insert(0, sys.argv[1]); from importlib import import_module; "
         "f = import_module(sys.argv[2]).child; "
         "assert len(inspect.signature(f).parameters) == 1 + int(sys.argv[3])")


class RequestTest(unittest.TestCase):
    def request(self, secret, **options):
        options = dict(dict(module=STUB, max_secret=4096, max_body=1024), **options)
        with mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""}):
            return https_reader.request(secret, time.monotonic() + 30, env=dict(os.environ), **options)

    def test_real_child_boots_and_returns_the_body(self):
        # 264 characters is the observed Google token length, past Go's 256-character cap.
        self.assertEqual(self.request("S" * 264), {"ok": 1})

    def test_plan_children_boot(self):
        # The child discards stderr, so a wrong module name or `child` arity would otherwise fail silently.
        for module, extra in (("runtime.plans.go.usage", 0), ("runtime.plans.google.usage", 1)):
            with self.subTest(module=module):
                done = subprocess.run([sys.executable, "-I", "-B", "-c", ARITY, str(ROOT), module, str(extra)],
                                      capture_output=True, text=True, timeout=60)
                self.assertEqual(done.returncode, 0, done.stderr)

    def test_the_secret_is_written_with_one_terminator(self):
        with mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""}), \
                mock.patch.object(https_reader.subprocess, "Popen") as start:
            worker = start.return_value.__enter__.return_value
            worker.communicate.return_value = b'{"ok": 1}', None
            worker.returncode = 0
            self.assertEqual(https_reader.request("SECRET", time.monotonic() + 30, env={}, module=STUB,
                                                  max_secret=8, max_body=1024), {"ok": 1})
        worker.communicate.assert_called_once()
        self.assertEqual(worker.communicate.call_args.args[0], b"SECRET\n")

    def test_secret_over_the_cap_is_never_sent(self):
        with mock.patch.object(https_reader.subprocess, "Popen") as start:
            self.assertIsNone(self.request("S" * 257, max_secret=256))
            start.assert_not_called()

    def test_refused_exit_raises_refused(self):
        with self.assertRaises(processes.ReadError) as caught:
            self.request("R")
        self.assertEqual(str(caught.exception), "refused")

    def test_go_relabels_only_the_refused_exit(self):
        with mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""}), \
                mock.patch.object(https_reader.subprocess, "Popen") as start:
            worker = start.return_value.__enter__.return_value
            worker.communicate.return_value = b"", None
            worker.returncode = https_reader.REFUSED
            with self.assertRaises(processes.ReadError) as caught:
                go_usage.request("SYNTHETIC-KEY", time.monotonic() + 10, env={})
        self.assertEqual(str(caught.exception), "opencode_go_unsupported")
        with mock.patch.object(https_reader, "request", side_effect=processes.ReadError("other")), \
                self.assertRaises(processes.ReadError) as caught:
            go_usage.request("SYNTHETIC-KEY", time.monotonic() + 10, env={})
        self.assertEqual(str(caught.exception), "other")


class ServeTest(unittest.TestCase):
    def serve(self, sent):
        fetch_one, out = mock.Mock(return_value=b"BODY"), io.BytesIO()
        with mock.patch.object(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(sent))), \
                mock.patch.object(sys, "stdout", SimpleNamespace(buffer=out)):
            code = https_reader.serve(fetch_one, 5.0, max_secret=8)
        return code, fetch_one, out.getvalue()

    def test_serve_passes_a_terminated_secret_at_the_cap(self):
        code, fetch_one, written = self.serve(b"S" * 8 + b"\n")
        self.assertEqual((code, written), (0, b"BODY"))
        fetch_one.assert_called_once_with("S" * 8, 5.0)

    def test_serve_fetches_nothing_without_one_whole_terminated_secret(self):
        cases = dict(empty=b"", only_the_terminator=b"\n", no_terminator=b"S" * 8,  # a parent that died mid-write
                     cut_short=b"SSS", over_the_cap=b"S" * 9 + b"\n", far_over_the_cap=b"S" * 64 + b"\n",
                     two_terminators=b"SSS\n\n", terminator_inside=b"SS\nS\n")
        for name, sent in cases.items():
            with self.subTest(name):
                code, fetch_one, written = self.serve(sent)
                self.assertEqual((code, written), (0, b""))
                fetch_one.assert_not_called()


class FetchTest(unittest.TestCase):
    def test_fetch_maps_listed_statuses_to_refused(self):
        def fetch(status):
            with mock.patch("http.client.HTTPSConnection") as connect:
                reply = connect.return_value.getresponse.return_value.__enter__.return_value
                reply.status = status
                reply.getheader.return_value = None
                try:
                    return https_reader.fetch("example.invalid", "/usage", {"Accept": "application/json"}, 5,
                                              max_body=1024, refused=(401, 403, 404))
                finally:
                    reply.read1.assert_not_called()

        with self.assertRaises(processes.ReadError) as caught:
            fetch(404)
        self.assertEqual(str(caught.exception), "refused")
        self.assertIsNone(fetch(500))


class GuardTest(unittest.TestCase):
    def test_guard_refused_backoff_waits_a_day_and_is_not_sticky(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch("time.time") as clock:
            store, key = Path(folder).resolve() / "state" / "attempts.json", "a" * 32

            def guard(after):
                clock.return_value = NOW + after
                return https_reader.guard(store, ".attempts.lock", key, time.monotonic() + 10, cancelled=lambda: False,
                                          spacing=60, refused_backoff=86400, sticky_refusal=False)

            with guard(0) as reserve, reserve() as (_, refuse):
                refuse()
            self.assertIs(https_reader.refused(store, key), True)
            for after in (301, 86399):
                with guard(after) as reserve:
                    self.assertIsNone(reserve)
            with guard(86401) as reserve, reserve():
                pass  # A plain failure: neither finished nor refused.
            self.assertIs(https_reader.refused(store, key), False)
            with guard(86401 + 301) as reserve:
                self.assertIsNotNone(reserve)

    def test_evicting_a_refusal_sets_overflow_only_when_refusal_is_sticky(self):
        for sticky in (False, True):
            with self.subTest(sticky=sticky), tempfile.TemporaryDirectory() as folder, \
                    mock.patch("time.time") as clock:
                store = Path(folder).resolve() / "state" / "attempts.json"

                def guard(number, after):
                    clock.return_value = NOW + after
                    return https_reader.guard(store, ".attempts.lock", "%032x" % number, time.monotonic() + 10,
                                              cancelled=lambda: False, spacing=60, refused_backoff=86400,
                                              sticky_refusal=sticky)

                for number in range(https_reader.MAX_ACCOUNTS):
                    with guard(number, 0) as reserve, reserve() as (_, refuse):
                        refuse()
                with guard(https_reader.MAX_ACCOUNTS, 86401) as reserve, reserve():
                    pass  # A ninth account evicts one expired refusal.
                accounts, overflow = https_reader.attempts(store)
                self.assertEqual(len(accounts), https_reader.MAX_ACCOUNTS)
                self.assertIs(overflow, sticky)
                self.assertIs(accounts["%032x" % https_reader.MAX_ACCOUNTS]["refused"], sticky)

    def test_a_deeply_nested_attempts_file_is_an_invalid_store(self):
        with tempfile.TemporaryDirectory() as folder:
            store = Path(folder).resolve() / "attempts.json"
            store.parent.chmod(0o700)
            store.write_text('{"version": 1, "accounts": ' + "[" * 400000 + "]" * 400000 + "}")
            store.chmod(0o600)
            for read in (lambda: https_reader.attempts(store), lambda: https_reader.refused(store, "a" * 32)):
                with self.assertRaises(ValueError) as caught:  # never a RecursionError
                    read()
                self.assertEqual(str(caught.exception), "observation_store_invalid")
            with self.assertRaises(ValueError), \
                    https_reader.guard(store, ".attempts.lock", "a" * 32, time.monotonic() + 10,
                                       cancelled=lambda: False, spacing=60):
                self.fail("a store that cannot be decoded reserves nothing")

    def test_an_expired_reservation_names_no_plan(self):
        with tempfile.TemporaryDirectory() as folder:
            store, state = Path(folder).resolve() / "state" / "attempts.json", {"cancelled": False}
            with https_reader.guard(store, ".attempts.lock", "a" * 32, time.monotonic() + 10,
                                    cancelled=lambda: state["cancelled"], spacing=60) as reserve:
                state["cancelled"] = True
                with self.assertRaises(ValueError) as caught, reserve():
                    pass
            self.assertEqual(str(caught.exception), "usage_read_expired")
            self.assertFalse(store.exists())


if __name__ == "__main__":
    unittest.main()
