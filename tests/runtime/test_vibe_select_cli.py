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
        environ = {"PATH": os.environ.get("PATH", "")}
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
        for session in (None, ""):
            with self.subTest(session=session):
                run = self.run_launcher("{}", session=session)
                self.assertEqual((run.returncode, self.answer(run)),
                                 (2, {"state": "refused", "reason": "no_session"}))
        self.assertEqual(server.requests, [])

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
        for setup in ("missing folder", "empty folder", "refused connection"):
            with self.subTest(setup=setup):
                self.reset_endpoints()
                if setup == "empty folder":
                    self.endpoints.mkdir()
                elif setup == "refused connection":
                    self.publish(closed_port(), 0)
                run = self.run_launcher("{}")
                self.assertEqual((run.returncode, self.answer(run)),
                                 (1, {"state": "refused", "reason": "no_endpoint"}))


if __name__ == "__main__":
    unittest.main()
