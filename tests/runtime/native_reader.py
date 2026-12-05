"""Synthetic native transports. Never discovers or calls an installed client."""
import base64
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import signal
import sys
from threading import Thread
import time

data = json.loads(Path(sys.argv[1]).read_text())
trace = Path(data["trace"])


def warmed(port):
    return trace.with_name(f"catalog-{port}")


class Catalog(BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.partition("?")[0]
        fault = data.get("catalog_fault")
        expected = "Basic " + base64.b64encode(f"opencode:{os.environ['OPENCODE_PASSWORD']}".encode()).decode()
        if fault != "no_auth" and self.headers.get("Authorization") != expected:
            self.send_error(401)
            return
        with trace.open("a") as out:
            out.write(path + "\n")
        ready = warmed(self.server.server_port).is_file()
        answer = {"data": []} if data.get("provider_requires_warmup") and not ready else data["answers"][path]
        raw = json.dumps(answer).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(raw) + (100 if fault == "short_body" else 0)))
        if fault == "slow_headers":
            self.wfile.write(self._headers_buffer[0])
            self._headers_buffer = self._headers_buffer[1:]
            for _ in range(35):
                time.sleep(1)
                self.wfile.write(b"X-Wait: synthetic\r\n")
            trace.with_name("slow-headers-complete").touch()
        self.end_headers()
        self.wfile.write(raw)


if data["mode"] == "hang":
    trace.write_text("started")
    sys.stdin.read()  # no response; closing the native transport releases the fake
elif data["mode"] == "opencode":
    if sys.argv[2] == "serve":
        with HTTPServer(("127.0.0.1", 0), Catalog) as server:
            Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
            print(json.dumps({"url": f"http://127.0.0.1:{server.server_port}"}), flush=True)
            sys.stdin.read()
            server.shutdown()
    elif sys.argv[2] == "models":
        if data.get("catalog_fault") == "warmup_hangs":
            marker = trace.with_name("warmup.descendant")
            if os.fork() == 0:
                def stop(_signal, _frame):
                    marker.write_text("stopped")
                    sys.exit(0)
                signal.signal(signal.SIGTERM, stop)
                marker.write_text("started")
                time.sleep(45)
                sys.exit(0)
            time.sleep(45)
        warmed(sys.argv[-1].rsplit(":", 1)[-1]).touch()
    else:
        path = sys.argv[-1]
        with trace.open("a") as out:
            out.write(path + "\n")
        answer = {"data": []} if path == "/api/provider" and data.get("provider_requires_warmup") else data["answers"][path]
        print(json.dumps(answer))
else:
    for i, line in enumerate(sys.stdin):
        request = json.loads(line)
        with trace.open("a") as out:
            out.write(json.dumps(request) + "\n")
        if i == 1 and "release" in data:
            # Test barrier: announce that get_usage is in flight, then wait for the test to open `release`.
            with open(data["reached"], "w") as reached:
                reached.write("1")
            with open(data["release"]) as release:
                release.read()
        print(json.dumps(dict(type="control_response", response=dict(
            request_id=request["request_id"], subtype="success",
            response=data["initialize"] if i == 0 else data["usage"]))), flush=True)
        if i == 1:
            break
    if "interrupt_on_eof" in data:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        sys.stdin.read()  # EOF proves the parent has entered _stop and closed its control pipe.
        os.kill(os.getppid(), data["interrupt_on_eof"])
        time.sleep(5)  # bounded natural exit if cleanup regresses
