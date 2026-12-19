#!/usr/bin/env -S python3 -I -B
"""Forward one vibe-select call to the OpenCode instance that owns the session.

Usage: vibe-select '<json>' selects; vibe-select rate '<json>' rates; vibe-select council '<json>'
convenes the council; vibe-select onboard '<json>' runs onboarding. Prints one JSON object and a newline.
Exit 0 on a 200 answer, 2 on a bad argument or session (including a session no endpoint accepts,
`foreign_session`), 1 on any other answer (including no usable endpoint and a timed-out answer).
Endpoint files sit in `endpoints` beside this script; the script reads them and nothing else.
"""
import http.client
import json
import os
from pathlib import Path
import re
import socket
import sys
import urllib.error
import urllib.request

FOLDER = Path(__file__).resolve().parent / "endpoints"
MAX_BYTES = 65536
MAX_ENDPOINTS = 32
# Endpoint files read at most, live or not, so a pile of stale files cannot stall the launcher.
MAX_FILES = 1024
TIMEOUT_SECONDS = 90
# Onboarding waits on a person reviewing an edit, so it gets longer than a model call.
ONBOARD_TIMEOUT_SECONDS = 300
SUBCOMMANDS = frozenset({"rate", "council", "onboard"})
# Returned by forward when an endpoint stalled: stop the search, since a stalled answer is not a missing one.
TIMED_OUT = "timeout"
TOKEN = re.compile(r"[0-9a-f]{64}")
# Answers that mean this instance does not hold the session or the token: try the next endpoint.
MOVE_ON = {401, 404, 405, 421}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Hands a redirect back unfollowed, so the token never goes to another address."""

    def redirect_request(self, *args):
        return None


def emit(answer, code):
    sys.stdout.write(json.dumps(answer, separators=(",", ":")) + "\n")
    return code


def refuse(reason, code):
    return emit({"state": "refused", "reason": reason}, code)


def reject_constant(name):
    raise ValueError(f"non-finite number {name}")


def parse_object(raw):
    try:
        value = json.loads(raw, parse_constant=reject_constant)
    except (ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:  # PermissionError: the process exists under another user
        return True
    return True


def load(path):
    """(port, token, directory) from an endpoint file, or None when unreadable, malformed or from a dead process."""
    try:
        data = json.loads(path.read_bytes())
        pid, port, token, directory = data["pid"], data["port"], data["token"], data["directory"]
        if type(data["v"]) is not int or data["v"] != 1 or type(pid) is not int or not 0 < pid < 2 ** 31:
            return None
        if type(port) is not int or not 0 < port < 65536 or not isinstance(token, str):
            return None
        if not TOKEN.fullmatch(token) or not isinstance(directory, str) or not os.path.isabs(directory):
            return None
        if not alive(pid):
            return None
        return port, token, Path(directory).resolve()
    except (OSError, ValueError, KeyError, TypeError, RecursionError, RuntimeError):
        return None


def candidates():
    """Live endpoints, nearest working directory first, then the rest in file-name order."""
    try:
        names = sorted(name for name in os.listdir(FOLDER) if name.endswith(".json"))
    except OSError:
        return []
    found = []
    for name in names[:MAX_FILES]:
        entry = load(FOLDER / name)
        if entry:
            found.append(entry)
            if len(found) == MAX_ENDPOINTS:
                break
    try:
        cwd = Path.cwd().resolve()
    except OSError:
        return found

    def rank(entry):
        directory = entry[2]
        return (0, -len(directory.parts)) if cwd.is_relative_to(directory) else (1, 0)

    return sorted(found, key=rank)


def read_limited(stream):
    data = b""
    while len(data) <= MAX_BYTES:
        chunk = stream.read(MAX_BYTES + 1 - len(data))
        if not chunk:
            break
        data += chunk
    return data


def forward(path, body, port, token, timeout=TIMEOUT_SECONDS):
    """(status, body bytes) for an answer, TIMED_OUT when the endpoint stalled, or None when no HTTP answer came back."""
    request = urllib.request.Request(f"http://127.0.0.1:{port}/v1/{path}", data=body, method="POST", headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, read_limited(response)
    except urllib.error.HTTPError as error:
        with error:
            return error.code, read_limited(error)
    except (TimeoutError, socket.timeout):  # a read past the limit; caught before OSError, which it subclasses
        return TIMED_OUT
    except urllib.error.URLError as error:  # a connect or send past the limit arrives wrapped in URLError
        if isinstance(error.reason, (TimeoutError, socket.timeout)):
            return TIMED_OUT
        return None
    except (OSError, http.client.HTTPException):
        return None


def foreign(status, raw):
    return status == 403 and (parse_object(raw) or {}).get("reason") == "foreign_session"


def judge(status, raw):
    """(answer, exit code) for an HTTP answer, or None when the next endpoint should be tried."""
    if status in MOVE_ON or foreign(status, raw):
        return None
    if len(raw) > MAX_BYTES:
        return {"state": "failed", "reason": "answer_too_large"}, 1
    answer = parse_object(raw)
    if answer is None:
        return {"state": "failed", "reason": "invalid_answer"}, 1
    return answer, 0 if status == 200 else 1


def main(argv):
    if len(argv) == 1:
        path, raw = "select", argv[0]
    elif len(argv) == 2 and argv[0] in SUBCOMMANDS:
        path, raw = argv
    else:
        return refuse("invalid_request", 2)
    timeout = ONBOARD_TIMEOUT_SECONDS if path == "onboard" else TIMEOUT_SECONDS
    if len(os.fsencode(raw)) > MAX_BYTES:
        return refuse("invalid_request", 2)
    request = parse_object(raw)
    if request is None:
        return refuse("invalid_request", 2)
    session = os.environ.get("OPENCODE_SESSION_ID", "")
    if not session:
        return refuse("no_session", 2)
    try:
        body = json.dumps({"session_id": session, "request": request}, separators=(",", ":"), ensure_ascii=False,
                          allow_nan=False).encode()
    except ValueError:  # a number too large for a float, such as 1e999, parses as infinity
        return refuse("invalid_request", 2)
    refused_session = False
    for port, token, _ in candidates():
        result = forward(path, body, port, token, timeout)
        if result is None:
            continue
        if result == TIMED_OUT:
            return emit({"state": "failed", "reason": "timeout"}, 1)
        refused_session = refused_session or foreign(*result)
        verdict = judge(*result)
        if verdict is not None:
            return emit(*verdict)
    # An instance that answered foreign_session saw the session and refused it; say so rather than no_endpoint.
    return refuse("foreign_session", 2) if refused_session else refuse("no_endpoint", 1)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
