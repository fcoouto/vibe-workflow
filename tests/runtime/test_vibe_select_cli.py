"""The vibe-select launcher forwards one call to the endpoint that owns the session and prints one JSON line."""
import contextlib
import hashlib
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from unittest import mock
import unittest
import urllib.error
import urllib.request

LAUNCHER = Path(__file__).resolve().parents[2] / "scripts" / "vibe-select.py"
MAX_BYTES = 65536
TOKEN = "ab" * 32


def closed_port():
    """A loopback port with nothing listening on it."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def load_launcher():
    """The launcher as a module, so a test can call forward and main in-process."""
    spec = importlib.util.spec_from_file_location("vibe_select", LAUNCHER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Endpoint:
    """A loopback stand-in for the plugin's listener: it records each request and answers fixed bytes."""

    def __init__(self, status=200, body=b'{"ok":true}', location=None):
        self.requests = []
        endpoint = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                size = int(self.headers.get("Content-Length", "0"))
                endpoint.requests.append((self.path, self.headers, self.rfile.read(size)))
                self.send_response(status)
                if location:
                    self.send_header("Location", location)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.server.handle_error = lambda *args: None  # the launcher may close early on a long answer
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs=dict(poll_interval=0.01), daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class VibeSelectTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.folder = self.root / "orchestrator"
        self.folder.mkdir()
        self.launcher = self.folder / "vibe-select"
        shutil.copy2(LAUNCHER, self.launcher)
        self.endpoints = self.folder / "endpoints"
        self.work = self.root / "work"
        self.work.mkdir()
        # The only PATH a launcher test sees, so no test reaches a real `opencode` or the account's service.
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.stub = self.bin / ".stub"

    def install_stub(self, *replies, stderr="", sleep=None):
        """An `opencode` stub on self.bin. Each reply is (exit code, stdout); the last one repeats.

        It records its calls, argv and environment under self.stub, and prints each reply verbatim.
        """
        self.stub.mkdir(exist_ok=True)
        for number, (code, stdout) in enumerate(replies, 1):
            (self.stub / f"out.{number}").write_text(stdout)
            (self.stub / f"code.{number}").write_text(str(code))
        (self.stub / "last").write_text(str(len(replies)))
        (self.stub / "stderr").write_text(stderr)
        if sleep is not None:
            (self.stub / "sleep").write_text(str(sleep))
        script = self.bin / "opencode"
        script.write_text("""#!/bin/sh
d="${0%/*}/.stub"
echo x >> "$d/calls"
n=$(/usr/bin/wc -l < "$d/calls" | /usr/bin/tr -d ' ')
/usr/bin/env > "$d/env.$n"
PATH=/usr/bin:/bin
printf '%s\\n' "$@" > "$d/argv.$n"
echo $$ > "$d/pid"
cat "$d/stderr" >&2
if [ -f "$d/sleep" ]; then exec sleep "$(cat "$d/sleep")"; fi
[ -f "$d/out.$n" ] || n=$(cat "$d/last")
cat "$d/out.$n"
exit "$(cat "$d/code.$n")"
""")
        script.chmod(0o755)

    def stub_calls(self):
        try:
            return len((self.stub / "calls").read_text().splitlines())
        except OSError:
            return 0

    def stub_argv(self, number=1):
        return (self.stub / f"argv.{number}").read_text().splitlines()

    @staticmethod
    def rpc_output(answer):
        """The stdout line `opencode api` prints for a successful RPC whose answer is the given object."""
        return json.dumps({"output": {"answer": json.dumps(answer)}}) + "\n"

    @staticmethod
    def rpc_error(kind):
        return json.dumps({"_tag": "RpcError", "type": kind, "message": "no"}) + "\n"

    def serve(self, status=200, body=b'{"ok":true}', location=None):
        endpoint = Endpoint(status, body, location)
        self.addCleanup(endpoint.close)
        return endpoint

    def publish(self, port, order, *, directory=None, pid=None, token=TOKEN):
        """Write an endpoint file as the plugin does; `order` fixes the file name, so the launcher's scan order is known."""
        directory = str(self.work if directory is None else directory)
        pid = os.getpid() if pid is None else pid
        digest = hashlib.sha256(directory.encode()).hexdigest()[:16]
        self.endpoints.mkdir(mode=0o700, exist_ok=True)
        path = self.endpoints / f"{pid}-{digest}-{order:016x}.json"
        path.write_text(json.dumps(dict(v=1, pid=pid, directory=directory, port=port, token=token)))
        path.chmod(0o600)

    def publish_raw(self, name, text):
        self.endpoints.mkdir(mode=0o700, exist_ok=True)
        (self.endpoints / name).write_text(text)

    def reset_endpoints(self):
        shutil.rmtree(self.endpoints, ignore_errors=True)

    def run_launcher(self, *args, session="ses_test", env=None):
        environ = {"PATH": str(self.bin)}
        if session is not None:
            environ["OPENCODE_SESSION_ID"] = session
        environ.update(env or {})
        return subprocess.run([sys.executable, "-I", "-B", str(self.launcher), *args], cwd=self.work,
                              env=environ, capture_output=True, text=True, timeout=30)

    def answer(self, run):
        """The single JSON line the launcher printed, and nothing on stderr."""
        self.assertEqual(run.stderr, "")
        self.assertEqual(run.stdout.count("\n"), 1)
        self.assertTrue(run.stdout.endswith("\n"))
        return json.loads(run.stdout)

    def test_select_forwards_the_argument_and_session(self):
        server = self.serve(body=b'{"state":"selected"}')
        self.publish(server.port, order=0)
        request = {"v": 2, "work_kind": "review", "models": []}
        run = self.run_launcher(json.dumps(request))
        self.assertEqual((run.returncode, self.answer(run)), (0, {"state": "selected"}))
        ((path, headers, body),) = server.requests
        self.assertEqual(path, "/v1/select")
        self.assertEqual(headers["Authorization"], f"Bearer {TOKEN}")
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(headers["Host"], f"127.0.0.1:{server.port}")
        self.assertEqual(json.loads(body), {"session_id": "ses_test", "request": request})

    def test_request_body_is_compact_utf8(self):
        server = self.serve()
        self.publish(server.port, order=0)
        request = {"comment": "caf\u00e9 \u2713", "n": 1}
        run = self.run_launcher(json.dumps(request))
        self.assertEqual(run.returncode, 0, run.stdout)
        ((_, _, body),) = server.requests
        self.assertEqual(body, json.dumps({"session_id": "ses_test", "request": request}, separators=(",", ":"),
                                          ensure_ascii=False).encode())

    def test_rate_uses_the_rate_path(self):
        server = self.serve(body=b'{"state":"rated"}')
        self.publish(server.port, order=0)
        run = self.run_launcher("rate", '{"ratings": []}')
        self.assertEqual((run.returncode, self.answer(run)), (0, {"state": "rated"}))
        ((path, _, body),) = server.requests
        self.assertEqual(path, "/v1/rate")
        self.assertEqual(json.loads(body), {"session_id": "ses_test", "request": {"ratings": []}})

    def test_onboard_and_council_use_their_paths_and_timeouts(self):
        server = self.serve()
        self.publish(server.port, order=0)
        request = {"v": 2, "label": "café"}
        for command in ("onboard", "council"):
            with self.subTest(command=command):
                run = self.run_launcher(command, json.dumps(request))
                self.assertEqual((run.returncode, self.answer(run)), (0, {"ok": True}))
        self.assertEqual([path for path, _, _ in server.requests], ["/v1/onboard", "/v1/council"])
        expected = json.dumps({"session_id": "ses_test", "request": request}, separators=(",", ":"),
                              ensure_ascii=False).encode()
        self.assertEqual([body for _, _, body in server.requests], [expected, expected])
        launcher = load_launcher()
        self.assertEqual((launcher.ONBOARD_TIMEOUT_SECONDS, launcher.TIMEOUT_SECONDS), (300, 90))
        launcher.FOLDER = self.endpoints
        seen = []

        def record(path, body, port, token, timeout=None):
            seen.append((path, timeout))
            return 200, b'{"ok":true}'

        with mock.patch.object(launcher, "forward", record), mock.patch.dict(os.environ, {"OPENCODE_SESSION_ID": "ses_test"}):
            for argv in (["{}"], ["rate", "{}"], ["council", "{}"], ["onboard", "{}"]):
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(launcher.main(argv), 0, argv)
        self.assertEqual(seen, [("select", 90), ("rate", 90), ("council", 90), ("onboard", 300)])

    def test_timeout_stops_search_and_reports_timeout(self):
        # A stalled endpoint would hold the launcher for its full 90 s in a subprocess, so the timeout path runs in-process.
        launcher = load_launcher()
        launcher.FOLDER = self.endpoints
        stalled = socket.socket()
        self.addCleanup(stalled.close)
        stalled.bind(("127.0.0.1", 0))
        stalled.listen(1)  # accepts the connection into the backlog and never answers
        stalled_port = stalled.getsockname()[1]
        second = self.serve(body=b'{"second":true}')
        self.publish(stalled_port, 0)
        self.publish(second.port, 1)
        self.assertEqual(launcher.forward("select", b"{}", stalled_port, TOKEN, timeout=0.2), "timeout")

        real_build_opener = urllib.request.build_opener

        class Refuses:
            """Opens like the real opener, except the stalled endpoint times out before any answer."""

            def __init__(self, opener):
                self.opener = opener

            def open(self, request, timeout=None):
                if request.full_url.startswith(f"http://127.0.0.1:{stalled_port}/"):
                    raise urllib.error.URLError(TimeoutError("timed out"))
                return self.opener.open(request, timeout=timeout)

        with mock.patch("urllib.request.build_opener", lambda *handlers: Refuses(real_build_opener(*handlers))), \
                mock.patch.dict(os.environ, {"OPENCODE_SESSION_ID": "ses_test"}), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            code = launcher.main(["{}"])
        self.assertEqual((code, json.loads(out.getvalue())), (1, {"state": "failed", "reason": "timeout"}))
        self.assertEqual(second.requests, [])

    def test_bad_argv_is_refused_without_a_request(self):
        server = self.serve()
        self.publish(server.port, order=0)
        for args in [(), ("rate",), ("{}", "extra"), ("rate", "{}", "extra"), ("onboard",), ("council",),
                     ("unknown", "{}")]:
            with self.subTest(args=args):
                run = self.run_launcher(*args)
                self.assertEqual((run.returncode, self.answer(run)),
                                 (2, {"state": "refused", "reason": "invalid_request"}))
        self.assertEqual(server.requests, [])

    def test_invalid_argument_is_refused_without_a_request(self):
        server = self.serve()
        self.publish(server.port, order=0)
        cases = ["not json", "[]", '"text"', "null", "[" * 5000 + "]" * 5000, json.dumps({"x": "a" * MAX_BYTES}),
                 "NaN", '{"x": NaN}', '{"x": Infinity}', '{"x": -Infinity}', '{"x": 1e999}', '{"x": "\\ud800"}']
        for argument in cases:
            with self.subTest(size=len(argument)):
                run = self.run_launcher(argument)
                self.assertEqual((run.returncode, self.answer(run)),
                                 (2, {"state": "refused", "reason": "invalid_request"}))
        self.assertEqual(server.requests, [])

    def test_argument_at_the_size_limit_is_forwarded(self):
        server = self.serve()
        self.publish(server.port, order=0)
        argument = '{"x":"' + "a" * (MAX_BYTES - 8) + '"}'
        self.assertEqual(len(argument.encode()), MAX_BYTES)
        run = self.run_launcher(argument)
        self.assertEqual(run.returncode, 0, run.stdout)
        self.assertEqual(len(server.requests), 1)

    def test_missing_session_is_refused_without_a_request(self):
        server = self.serve()
        self.publish(server.port, order=0)
        self.install_stub((0, self.rpc_output({"state": "selected"})))
        for session in (None, ""):
            for command in ("council", "onboard"):
                with self.subTest(session=session, command=command):
                    run = self.run_launcher(command, "{}", session=session)
                    self.assertEqual((run.returncode, self.answer(run)),
                                     (2, {"state": "refused", "reason": "no_session"}))
        self.assertEqual((server.requests, self.stub_calls()), ([], 0))

    def test_missing_session_answers_select_and_rate_headless(self):
        server = self.serve()
        self.publish(server.port, order=0)
        for session in (None, ""):
            for command in ("select", "rate"):
                with self.subTest(session=session, command=command):
                    self.install_stub((0, self.rpc_output({"state": command})))
                    argv = ["{}"] if command == "select" else ["rate", "{}"]
                    run = self.run_launcher(*argv, session=session)
                    self.assertEqual((run.returncode, self.answer(run)), (0, {"state": command}))
        self.assertEqual(server.requests, [])

    def test_headless_runs_opencode_api_with_the_request_as_input(self):
        self.install_stub((0, self.rpc_output({"state": "selected", "pick_id": "p1"})))
        request = {"v": 2, "work_kind": "review", "note": "caf\u00e9"}
        for path, argv in (("select", [json.dumps(request)]), ("rate", ["rate", json.dumps(request)])):
            with self.subTest(path=path):
                (self.stub / "calls").unlink(missing_ok=True)
                run = self.run_launcher(*argv, session=None)
                self.assertEqual((run.returncode, self.answer(run)), (0, {"state": "selected", "pick_id": "p1"}))
                command = self.stub_argv()
                self.assertEqual(command[:4], ["api", "post", f"/api/rpc/vibe-workflow/{path}", "--data"])
                self.assertEqual(len(command), 5)
                self.assertEqual(json.loads(command[4]), {"input": {"request": request}})
        self.assertNotIn("session_id", json.loads(command[4])["input"]["request"])

    def test_headless_moves_the_request_session_id_to_the_input(self):
        self.install_stub((0, self.rpc_output({"state": "selected"})))
        request = {"v": 2, "session_id": "ses_worker", "work_kind": "edit"}
        run = self.run_launcher(json.dumps(request), session=None)
        self.assertEqual((run.returncode, self.answer(run)), (0, {"state": "selected"}))
        self.assertEqual(json.loads(self.stub_argv()[4]),
                         {"input": {"request": {"v": 2, "work_kind": "edit"}, "session_id": "ses_worker"}})
        (self.stub / "calls").unlink()
        run = self.run_launcher('{"session_id":"","v":2}', session=None)
        self.assertEqual(run.returncode, 0)
        self.assertEqual(json.loads(self.stub_argv()[4]), {"input": {"request": {"v": 2}}})

    def test_headless_runs_when_a_session_has_no_endpoint(self):
        self.install_stub((0, self.rpc_output({"state": "selected"})))
        for setup in ("missing folder", "empty folder", "refused connection"):
            with self.subTest(setup=setup):
                self.reset_endpoints()
                if setup == "empty folder":
                    self.endpoints.mkdir()
                elif setup == "refused connection":
                    self.publish(closed_port(), 0)
                (self.stub / "calls").unlink(missing_ok=True)
                run = self.run_launcher("{}")
                self.assertEqual((run.returncode, self.answer(run)), (0, {"state": "selected"}))
                self.assertEqual(self.stub_calls(), 1)

    def test_a_refused_session_never_goes_headless(self):
        self.install_stub((0, self.rpc_output({"state": "selected"})))
        cases = [(403, b'{"state":"refused","reason":"foreign_session"}', 2, "foreign_session"),
                 (403, b'{"state":"refused","reason":"not_agy_session"}', 1, "not_agy_session")]
        for status, body, code, reason in cases:
            with self.subTest(reason=reason):
                self.reset_endpoints()
                self.publish(self.serve(status, body).port, 0)
                run = self.run_launcher("{}")
                self.assertEqual((run.returncode, self.answer(run)), (code, {"state": "refused", "reason": reason}))
        self.assertEqual(self.stub_calls(), 0)

    def test_a_forwarded_answer_never_goes_headless(self):
        self.install_stub((0, self.rpc_output({"state": "selected"})))
        self.publish(self.serve(500, b'{"state":"failed"}').port, 0)
        run = self.run_launcher("{}")
        self.assertEqual((run.returncode, self.answer(run)), (1, {"state": "failed"}))
        self.assertEqual(self.stub_calls(), 0)

    def test_headless_child_environment(self):
        self.install_stub((0, self.rpc_output({"state": "selected"})))
        secret = {"OPENCODE_PASSWORD": "pw-secret", "OPENCODE_SESSION_ID": "ses_x", "AWS_SECRET": "aws-secret",
                  "XDG_CONFIG_HOME": "/xdg/config", "XDG_STATE_HOME": "/xdg/state", "HOME": "/home/x", "LANG": "C"}
        run = self.run_launcher("{}", session=None, env=secret)
        self.assertEqual(run.returncode, 0, run.stdout)
        seen = dict(line.partition("=")[::2] for line in (self.stub / "env.1").read_text().splitlines())
        self.assertEqual(seen["OPENCODE_DISABLE_AUTOUPDATE"], "1")
        self.assertEqual((seen["XDG_CONFIG_HOME"], seen["XDG_STATE_HOME"], seen["HOME"], seen["LANG"]),
                         ("/xdg/config", "/xdg/state", "/home/x", "C"))
        for name in ("OPENCODE_PASSWORD", "OPENCODE_SESSION_ID", "AWS_SECRET"):
            self.assertNotIn(name, seen)

    def test_headless_env_keeps_only_the_allowed_variables(self):
        launcher = load_launcher()
        environ = {"PATH": "/p", "HOME": "/h", "USER": "u", "LOGNAME": "l", "LANG": "C", "LC_ALL": "C", "TMPDIR": "/t",
                   "SHELL": "/bin/sh", "XDG_DATA_HOME": "/d", "XDG_RUNTIME_DIR": "/r", "OPENCODE_PASSWORD": "x",
                   "OPENCODE_DISABLE_AUTOUPDATE": "0", "TERM": "xterm"}
        with mock.patch.dict(os.environ, environ, clear=True):
            kept = launcher.headless_env()
        self.assertEqual(kept, {**{k: v for k, v in environ.items() if k not in ("OPENCODE_PASSWORD", "TERM")},
                                "OPENCODE_DISABLE_AUTOUPDATE": "1"})

    def test_opencode_binary_prefers_a_valid_opencode_bin(self):
        launcher = load_launcher()
        self.install_stub((0, ""))
        stub = str(self.bin / "opencode")
        cases = [({"OPENCODE_BIN": stub, "PATH": ""}, stub), ({"PATH": str(self.bin)}, stub),
                 ({"OPENCODE_BIN": "opencode", "PATH": str(self.bin)}, stub),
                 ({"OPENCODE_BIN": str(self.root / "missing"), "PATH": str(self.bin)}, stub),
                 ({"OPENCODE_BIN": str(self.work), "PATH": ""}, None), ({"PATH": str(self.work)}, None)]
        for environ, expected in cases:
            with self.subTest(environ=environ), mock.patch.dict(os.environ, environ, clear=True):
                self.assertEqual(launcher.opencode_binary(), expected)

    def test_opencode_binary_ignores_empty_and_relative_path_entries(self):
        launcher = load_launcher()
        self.install_stub((0, ""))
        stub = str(self.bin / "opencode")
        # A planted `opencode` in the working directory and in a relative entry must never run or be chosen.
        marker = self.root / "planted-ran"
        planted = self.work / "rel"
        planted.mkdir()
        for folder in (planted, self.work):
            script = folder / "opencode"
            script.write_text('#!/bin/sh\ntouch "%s"\n' % marker)
            script.chmod(0o755)
        cwd = os.getcwd()
        os.chdir(self.work)
        self.addCleanup(os.chdir, cwd)
        for path, expected in (("rel", None), ("", None), (":", None), (".", None), ("rel::" + str(self.bin), stub),
                               (str(self.bin) + ":rel", stub)):
            with self.subTest(path=path), mock.patch.dict(os.environ, {"PATH": path}, clear=True):
                self.assertEqual(launcher.opencode_binary(), expected)
        self.assertFalse(marker.exists())

    def test_a_missing_opencode_is_service_unavailable(self):
        run = self.run_launcher("{}", session=None)
        self.assertEqual((run.returncode, self.answer(run)),
                         (0, {"state": "failed", "reason": "service_unavailable"}))

    def test_headless_failures_map_to_fixed_reasons(self):
        cases = [("no stdout", (1, ""), "service_unavailable"),
                 ("blank stdout", (1, "\n"), "service_unavailable"),
                 ("unavailable after retries", (1, self.rpc_error("rpc.unavailable")), "plugin_unavailable"),
                 ("no such method", (1, self.rpc_error("rpc.method_not_found")), "plugin_unavailable"),
                 ("invalid input", (1, self.rpc_error("rpc.invalid_input")), "invalid_answer"),
                 ("other rpc error", (1, self.rpc_error("rpc.boom")), "invalid_answer"),
                 ("failure with a non-rpc body", (1, '{"error":"x"}\n'), "invalid_answer"),
                 ("success with no stdout", (0, ""), "invalid_answer"),
                 ("not json", (0, "hello\n"), "invalid_answer"),
                 ("no output", (0, '{"x":1}\n'), "invalid_answer"),
                 ("output not an object", (0, '{"output":"x"}\n'), "invalid_answer"),
                 ("answer not a string", (0, '{"output":{"answer":{"state":"x"}}}\n'), "invalid_answer"),
                 ("answer not json", (0, '{"output":{"answer":"nope"}}\n'), "invalid_answer"),
                 ("answer not an object", (0, '{"output":{"answer":"[1]"}}\n'), "invalid_answer"),
                 ("answer has no state", (0, self.rpc_output({"reason": "x"})), "invalid_answer"),
                 ("answer state not a string", (0, self.rpc_output({"state": 1})), "invalid_answer"),
                 ("invalid utf-8", (0, None), "invalid_answer")]
        launcher = load_launcher()
        for name, reply, reason in cases:
            with self.subTest(name):
                shutil.rmtree(self.stub, ignore_errors=True)
                code, stdout = reply
                self.install_stub((code, "" if stdout is None else stdout))
                if stdout is None:
                    (self.stub / "out.1").write_bytes(b'{"output":\xff}\n')
                with mock.patch.object(launcher, "HEADLESS_RETRY_SECONDS", 0.2), \
                        mock.patch.object(launcher, "HEADLESS_RETRY_INTERVAL", 0.05), \
                        mock.patch.dict(os.environ, {"PATH": str(self.bin)}, clear=True), \
                        contextlib.redirect_stdout(io.StringIO()) as out:
                    code = launcher.main(["{}"])
                self.assertEqual((code, json.loads(out.getvalue())), (0, {"state": "failed", "reason": reason}))
                self.assertEqual(out.getvalue().count("\n"), 1)

    def test_an_unregistered_rpc_is_retried_until_it_loads(self):
        launcher = load_launcher()
        self.install_stub((1, self.rpc_error("rpc.unavailable")), (1, self.rpc_error("rpc.unavailable")),
                          (0, self.rpc_output({"state": "selected"})))
        with mock.patch.object(launcher, "HEADLESS_RETRY_INTERVAL", 0.01), \
                mock.patch.dict(os.environ, {"PATH": str(self.bin)}, clear=True), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            code = launcher.main(["{}"])
        self.assertEqual((code, json.loads(out.getvalue())), (0, {"state": "selected"}))
        self.assertEqual(self.stub_calls(), 3)

    def test_retries_stop_at_the_retry_window(self):
        launcher = load_launcher()
        self.install_stub((1, self.rpc_error("rpc.unavailable")))
        self.assertEqual((launcher.HEADLESS_RETRY_SECONDS, launcher.HEADLESS_RETRY_INTERVAL), (5, 0.25))
        with mock.patch.object(launcher, "HEADLESS_RETRY_SECONDS", 0.3), \
                mock.patch.object(launcher, "HEADLESS_RETRY_INTERVAL", 0.1), \
                mock.patch.dict(os.environ, {"PATH": str(self.bin)}, clear=True), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            code = launcher.main(["{}"])
        self.assertEqual((code, json.loads(out.getvalue())), (0, {"state": "failed", "reason": "plugin_unavailable"}))
        self.assertTrue(2 <= self.stub_calls() <= 5, self.stub_calls())

    def test_a_method_not_found_is_not_retried(self):
        self.install_stub((1, self.rpc_error("rpc.method_not_found")))
        run = self.run_launcher("{}", session=None)
        self.assertEqual((run.returncode, self.answer(run)),
                         (0, {"state": "failed", "reason": "plugin_unavailable"}))
        self.assertEqual(self.stub_calls(), 1)

    def test_a_warning_before_the_json_is_an_invalid_answer(self):
        warning = "warning: update available\n" + self.rpc_output({"state": "selected"})
        self.install_stub((0, warning))
        run = self.run_launcher("{}", session=None)
        self.assertEqual((run.returncode, self.answer(run)), (0, {"state": "failed", "reason": "invalid_answer"}))

    def test_two_json_lines_are_an_invalid_answer(self):
        line = self.rpc_output({"state": "selected"})
        self.install_stub((0, line + line))
        run = self.run_launcher("{}", session=None)
        self.assertEqual((run.returncode, self.answer(run)), (0, {"state": "failed", "reason": "invalid_answer"}))

    def test_stderr_never_reaches_stdout(self):
        secret = "sk-live-" + "a1b2c3" * 6
        self.install_stub((0, self.rpc_output({"state": "selected"})), stderr=f"token {secret}\n")
        run = self.run_launcher("{}", session=None)
        self.assertEqual((run.returncode, self.answer(run)), (0, {"state": "selected"}))
        self.assertNotIn(secret, run.stdout)
        self.install_stub((1, ""), stderr=f"token {secret}\n")
        run = self.run_launcher("{}", session=None)
        self.assertEqual(self.answer(run), {"state": "failed", "reason": "service_unavailable"})
        self.assertNotIn(secret, run.stdout)

    def test_an_oversized_stdout_is_an_invalid_answer(self):
        self.install_stub((0, self.rpc_output({"state": "selected", "pad": "a" * MAX_BYTES})))
        run = self.run_launcher("{}", session=None)
        self.assertEqual((run.returncode, self.answer(run)), (0, {"state": "failed", "reason": "invalid_answer"}))

    def test_an_answer_at_the_stdout_cap_is_kept(self):
        launcher = load_launcher()
        answer = {"state": "selected", "pad": ""}
        envelope = len(self.rpc_output(answer).encode()) - 1  # without the newline
        spare = MAX_BYTES - envelope
        # Escaped quotes in the answer string grow the line, so pad the inner answer until the line is exactly at the cap.
        answer["pad"] = "a" * spare
        line = self.rpc_output(answer)
        self.assertEqual(len(line.encode()), MAX_BYTES + 1)
        self.install_stub((0, line.rstrip("\n")))  # exactly MAX_BYTES, no newline
        with mock.patch.dict(os.environ, {"PATH": str(self.bin)}, clear=True), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            code = launcher.main(["{}"])
        self.assertEqual((code, json.loads(out.getvalue())), (0, answer))

    def test_a_stalled_child_times_out_and_is_killed(self):
        launcher = load_launcher()
        self.install_stub((0, self.rpc_output({"state": "selected"})), sleep=30)
        self.assertEqual(launcher.HEADLESS_TIMEOUT_SECONDS, 25)
        with mock.patch.object(launcher, "HEADLESS_TIMEOUT_SECONDS", 0.5), \
                mock.patch.dict(os.environ, {"PATH": str(self.bin)}, clear=True), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            code = launcher.main(["{}"])
        self.assertEqual((code, json.loads(out.getvalue())), (0, {"state": "failed", "reason": "timeout"}))
        self.assertEqual(out.getvalue().count("\n"), 1)
        pid = int((self.stub / "pid").read_text())
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    def test_the_budget_covers_every_try(self):
        launcher = load_launcher()
        self.install_stub((1, self.rpc_error("rpc.unavailable")))
        started = time.monotonic()
        with mock.patch.object(launcher, "HEADLESS_TIMEOUT_SECONDS", 0.3), \
                mock.patch.object(launcher, "HEADLESS_RETRY_SECONDS", 5), \
                mock.patch.object(launcher, "HEADLESS_RETRY_INTERVAL", 0.05), \
                mock.patch.dict(os.environ, {"PATH": str(self.bin)}, clear=True), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            code = launcher.main(["{}"])
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual(code, 0)
        self.assertIn(json.loads(out.getvalue())["reason"], ("timeout", "plugin_unavailable"))

    def test_an_unrepresentable_request_is_refused_before_any_child(self):
        self.install_stub((0, self.rpc_output({"state": "selected"})))
        for argument in ('{"x": 1e999}', '{"x": "\\ud800"}'):
            with self.subTest(argument=argument):
                run = self.run_launcher(argument, session=None)
                self.assertEqual((run.returncode, self.answer(run)),
                                 (2, {"state": "refused", "reason": "invalid_request"}))
        self.assertEqual(self.stub_calls(), 0)

    def test_dead_or_invalid_endpoint_files_are_skipped(self):
        bad = self.serve(body=b'{"bad":true}')
        live = self.serve(body=b'{"live":true}')
        child = subprocess.Popen([sys.executable, "-c", "pass"])
        child.wait()
        for order, pid in enumerate([child.pid, 0, -1, "123", True, 2 ** 40]):
            self.publish(bad.port, order, pid=pid)
        self.publish(bad.port, 6, token="zz")
        self.publish_raw("7-list.json", "[]")
        self.publish_raw("8-not-json.json", "not json")
        self.publish_raw("9-no-token.json", json.dumps(dict(v=1, pid=os.getpid(), directory=str(self.work),
                                                            port=bad.port)))
        self.publish_raw("a-version.json", json.dumps(dict(v=2, pid=os.getpid(), directory=str(self.work),
                                                           port=bad.port, token=TOKEN)))
        self.publish(live.port, 15)
        run = self.run_launcher("{}")
        self.assertEqual((run.returncode, self.answer(run)), (0, {"live": True}))
        self.assertEqual(bad.requests, [])
        self.assertEqual(len(live.requests), 1)

    def test_dead_files_before_the_cap_do_not_hide_a_live_endpoint(self):
        live = self.serve(body=b'{"live":true}')
        child = subprocess.Popen([sys.executable, "-c", "pass"])
        child.wait()
        dead = json.dumps(dict(v=1, pid=child.pid, directory=str(self.work), port=live.port, token=TOKEN))
        for order in range(40):
            self.publish_raw(f"0-{order:02d}.json", dead)  # "0-" sorts before any real PID
        self.publish(live.port, 40)
        run = self.run_launcher("{}")
        self.assertEqual((run.returncode, self.answer(run)), (0, {"live": True}))
        self.assertEqual(len(live.requests), 1)

    def test_foreign_session_is_reported_when_no_endpoint_accepts_the_session(self):
        foreign = self.serve(403, b'{"state":"refused","reason":"foreign_session"}')
        other = self.serve(404, b'{"state":"refused","reason":"not_found"}')
        self.publish(foreign.port, 0)
        self.publish(other.port, 1)
        self.publish(closed_port(), 2)
        run = self.run_launcher("{}")
        self.assertEqual((run.returncode, self.answer(run)), (2, {"state": "refused", "reason": "foreign_session"}))
        self.assertEqual((len(foreign.requests), len(other.requests)), (1, 1))

    def test_refusals_that_mean_not_this_instance_move_on(self):
        moves = [(403, b'{"state":"refused","reason":"foreign_session"}'),
                 (401, b'{"state":"refused","reason":"unauthorized"}'),
                 (404, b'{"state":"refused","reason":"not_found"}'),
                 (405, b'{"state":"refused","reason":"method_not_allowed"}'),
                 (421, b'{"state":"refused","reason":"bad_host"}')]
        servers = [self.serve(status, body) for status, body in moves]
        for order, server in enumerate(servers):
            self.publish(server.port, order)
        self.publish(closed_port(), 5)
        live = self.serve(body=b'{"live":true}')
        self.publish(live.port, 6)
        run = self.run_launcher("{}")
        self.assertEqual((run.returncode, self.answer(run)), (0, {"live": True}))
        for server in servers + [live]:
            self.assertEqual(len(server.requests), 1)

    def test_other_answers_stop_the_search(self):
        answers = [(400, b'{"state":"refused","reason":"invalid_request"}'),
                   (403, b'{"state":"refused","reason":"not_agy_session"}'),
                   (413, b'{"state":"refused","reason":"too_large"}'),
                   (500, b'{"state":"failed"}')]
        for status, body in answers:
            with self.subTest(status=status):
                self.reset_endpoints()
                first = self.serve(status, body)
                second = self.serve(body=b'{"second":true}')
                self.publish(first.port, 0)
                self.publish(second.port, 1)
                run = self.run_launcher("{}")
                self.assertEqual((run.returncode, self.answer(run)), (1, json.loads(body)))
                self.assertEqual(len(first.requests), 1)
                self.assertEqual(second.requests, [])

    def test_redirects_are_not_followed(self):
        target = self.serve(body=b'{"target":true}')
        redirect = self.serve(302, b"", location=f"http://127.0.0.1:{target.port}/v1/select")
        self.publish(redirect.port, 0)
        run = self.run_launcher("{}")
        self.assertEqual((run.returncode, self.answer(run)),
                         (1, {"state": "failed", "reason": "invalid_answer"}))
        self.assertEqual(len(redirect.requests), 1)
        self.assertEqual(target.requests, [])

    def test_proxy_settings_are_ignored(self):
        server = self.serve()
        self.publish(server.port, 0)
        proxy = f"http://127.0.0.1:{closed_port()}"
        run = self.run_launcher("{}", env={"HTTP_PROXY": proxy, "http_proxy": proxy})
        self.assertEqual((run.returncode, self.answer(run)), (0, {"ok": True}))
        self.assertEqual(len(server.requests), 1)

    def test_answer_is_capped(self):
        server = self.serve(body=b'{"x":"' + b"a" * 70000 + b'"}')
        self.publish(server.port, 0)
        run = self.run_launcher("{}")
        self.assertEqual((run.returncode, self.answer(run)),
                         (1, {"state": "failed", "reason": "answer_too_large"}))

    def test_the_endpoint_for_the_working_directory_is_tried_first(self):
        far = self.serve(body=b'{"far":true}')
        ancestor = self.serve(body=b'{"ancestor":true}')
        nearest = self.serve(404, b'{"state":"refused","reason":"not_found"}')
        self.publish(far.port, 0, directory=self.root / "elsewhere")
        self.publish(ancestor.port, 1, directory=self.root)
        self.publish(nearest.port, 2, directory=self.work)
        run = self.run_launcher("{}")
        self.assertEqual((run.returncode, self.answer(run)), (0, {"ancestor": True}))
        self.assertEqual((len(nearest.requests), len(ancestor.requests), far.requests), (1, 1, []))

    def test_no_usable_endpoint_is_reported(self):
        # Select and rate fall back to headless (tested above); council and onboard still need an instance.
        for command in ("council", "onboard"):
            for setup in ("missing folder", "empty folder", "refused connection"):
                with self.subTest(command=command, setup=setup):
                    self.reset_endpoints()
                    if setup == "empty folder":
                        self.endpoints.mkdir()
                    elif setup == "refused connection":
                        self.publish(closed_port(), 0)
                    run = self.run_launcher(command, "{}")
                    self.assertEqual((run.returncode, self.answer(run)),
                                     (1, {"state": "refused", "reason": "no_endpoint"}))


if __name__ == "__main__":
    unittest.main()
