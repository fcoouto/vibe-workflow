"""The select CLI keeps a pick alive when its answer is large: UTF-8 output, then a truncated unmatched list."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "select.py"
LIMIT = 65536


def request_bytes(entries):
    request = dict(v=2, work_kind="review", task=dict(files="1-2", spec="exact", risk="reversible"), models=[],
                   constraints=dict(excluded_models=entries))
    return json.dumps(request, ensure_ascii=False).encode()


def run(root, entries):
    raw = request_bytes(entries)
    assert len(raw) <= LIMIT
    done = subprocess.run([sys.executable, "-B", str(SCRIPT), "--state-dir", str(root)], input=raw,
                          capture_output=True, timeout=60)
    return done.stdout, json.loads(done.stdout)


class SelectCliSizeTest(unittest.TestCase):
    def test_selected_route_survives_two_multibyte_diagnostic_lists(self):
        from scripts.select import encode
        entries = ["字" * 250 + str(n) for n in range(100)]
        raw = encode(dict(state="selected", route={"model": "chosen"}, unmatched=entries,
                          unmatched_included=entries))
        answer = json.loads(raw)
        self.assertLessEqual(len(raw), LIMIT)
        self.assertEqual(answer["route"], {"model": "chosen"})
        for field in ("unmatched", "unmatched_included"):
            self.assertEqual(len(answer.get(field, [])) + answer[field + "_more"], 100)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def test_unicode_unmatched_is_echoed_in_full_when_it_fits_as_utf8(self):
        entries = ["字" * 100 + str(n) for n in range(110)]
        out, answer = run(self.root, entries)
        self.assertEqual((answer["state"], answer["reason"]), ("no_selection", "no_models"))
        self.assertEqual(answer["unmatched"], entries)
        self.assertNotIn("unmatched_more", answer)
        self.assertGreater(len(json.dumps(answer).encode()), LIMIT)
        self.assertLessEqual(len(out), LIMIT)

    def test_oversize_unmatched_is_truncated_not_blocked(self):
        entries = []
        while len(entries) < 256:
            more = entries + ["字" * 252 + f"{len(entries):03d}"]
            if len(request_bytes(more)) > LIMIT:
                break
            entries = more
        self.assertGreater(len(entries), 50)
        # Fill the request to the limit, so the larger answer cannot fit.
        while len(entries) < 256:
            room = LIMIT - len(request_bytes(entries + ["0"])) + 1
            if room < 6:
                break
            entries.append(f"{len(entries):03d}" + "x" * (min(250, room - 4) - 3))
        self.assertLessEqual(len(request_bytes(entries)), LIMIT)
        out, answer = run(self.root, entries)
        self.assertEqual((answer["state"], answer["reason"]), ("no_selection", "no_models"))
        kept = answer.get("unmatched", [])
        self.assertEqual(kept, entries[:len(kept)])
        self.assertEqual(len(kept) + answer["unmatched_more"], len(entries))
        self.assertGreater(answer["unmatched_more"], 0)
        self.assertLessEqual(len(out), LIMIT)


ROOT = Path(__file__).resolve().parents[2]
HARNESS = """
import json, runpy, sys
from pathlib import Path
script, state = sys.argv[1], sys.argv[2]
sys.argv = [script, "--state-dir", state, "--claude-limit"]
before = list(sys.path)
try:
    runpy.run_path(script, run_name="__main__")
except SystemExit:
    pass
print(json.dumps(dict(first=before[0], kept=before[0] in sys.path, head=sys.path[0],
                      scripts=str(Path(script).resolve().parent) in sys.path)), file=sys.stderr)
"""
SCRIPT_RUN = "import sys\nfrom pathlib import Path\nsys.path.insert(0, str(Path(sys.argv[1]).resolve().parent))\n"


class SelectPathTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name).resolve() / "state"
        self.state.mkdir(mode=0o700)
        self.request = json.dumps({"reset_at": int(time.time()) + 3600}).encode()

    def run_harness(self, code):
        done = subprocess.run([sys.executable, *code], input=self.request, capture_output=True, timeout=60)
        return done.stdout, json.loads(done.stderr.decode().strip().splitlines()[-1])

    def test_isolated_mode_keeps_its_stdlib_entry_and_runs(self):
        out, path = self.run_harness(["-I", "-c", HARNESS, str(SCRIPT), str(self.state)])
        self.assertTrue(path["kept"], path)
        self.assertEqual(path["head"], str(ROOT))
        self.assertFalse(path["scripts"])
        self.assertEqual(out, b'{"state":"skipped"}\n')

    def test_script_run_drops_its_own_directory_and_answers(self):
        out, path = self.run_harness(["-B", "-c", SCRIPT_RUN + HARNESS, str(SCRIPT), str(self.state)])
        self.assertEqual(path["first"], str(SCRIPT.parent))
        self.assertEqual(path["head"], str(ROOT))
        self.assertFalse(path["scripts"])
        self.assertEqual(out, b'{"state":"skipped"}\n')


CODEX = """#!%s
import json, sys
open(%r, "a").write("entered\\n")
sys.stdin.readline(); print(json.dumps(dict(id=1, result={})), flush=True)
sys.stdin.readline(); sys.stdin.readline()
print(json.dumps(dict(id=2, result=dict(rateLimitsByLimitId=dict(codex=dict(limitId="codex", primary=dict(
    usedPercent=90, windowDurationMins=10080, resetsAt=%d), secondary=None))))), flush=True)
"""


AGY = """#!%s
import json
open(%r, "a").write("agy\\n")
print(json.dumps(dict(status="SUCCESS", usage=dict(total_tokens=0), command=dict(name="usage", data=dict(groups=[dict(
    buckets=[dict(id="3p-weekly", window="weekly", remaining_fraction=0.75, reset_time=%r)])])))))
"""
CHATGPT_ONLY = b'{"plans": ["chatgpt"]}'


class AgySignInCliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.marker = self.root / "entered"
        self.state = self.root / "unused-state"
        self.env = dict(PATH=str(self.bin), HOME=str(self.root))

    def run_status(self, raw=b"{}", *flags):
        done = subprocess.run([sys.executable, "-I", "-B", str(SCRIPT), "--state-dir", str(self.state), *flags,
                               "--agy-sign-in"], input=raw, capture_output=True, timeout=12, env=self.env)
        self.assertEqual(done.returncode, 0, done.stderr.decode())
        self.assertFalse(done.stderr)
        return json.loads(done.stdout)

    def fake(self, reply, *, before_reply=""):
        cli = self.bin / "agy"
        cli.write_text(f"#!{sys.executable}\nimport sys\n"
                       f"with open({str(self.marker)!r}, 'a') as marker:\n"
                       "    marker.write(' '.join(sys.argv[1:]) + '\\n')\n"
                       f"{before_reply}\nprint({reply!r})\n")
        cli.chmod(0o700)

    def test_agy_sign_in_reports_status_without_recording_usage(self):
        from tests.runtime.test_readers import enable_agy

        self.fake('{"status":"UNAUTHENTICATED"}')
        self.assertEqual(self.run_status(), {"state": "off"})
        self.assertFalse(self.marker.exists())
        (self.bin / "agy").unlink()
        grant = enable_agy(self.root)
        self.assertEqual(self.run_status(), {"state": "not_found"})
        self.assertFalse(self.marker.exists())

        success = json.dumps(dict(status="SUCCESS", usage=dict(total_tokens=0),
                                  command=dict(name="usage", data=dict(groups=[dict(buckets=[
                                      dict(id="3p-weekly", window="weekly", remaining_fraction=0.75)
                                  ])])), private="DO NOT RETURN"))
        for reply, state in ((success, "signed_in"), ('{"status":"UNAUTHENTICATED"}', "signed_out"),
                             ("unreadable reply", "unknown")):
            with self.subTest(state=state):
                self.fake(reply)
                self.assertEqual(self.run_status(), {"state": state})
        self.assertEqual(grant.read_bytes(), b"true\n")
        self.fake(success, before_reply=f"open({str(grant)!r}, 'w').write('false\\n')")
        self.assertEqual(self.run_status(), {"state": "off"})
        self.assertEqual(self.marker.read_text().splitlines(), ["usage --json"] * 4)
        self.assertFalse(self.state.exists())

    def test_agy_sign_in_rejects_input_and_combined_modes(self):
        from tests.runtime.test_readers import enable_agy

        grant = enable_agy(self.root)
        self.fake('{"status":"UNAUTHENTICATED"}')
        for raw in (b"", b"[]", b'{"command":["agy"]}', b"{}{}",
                    b"{}" + b" " * 65536):
            with self.subTest(raw=raw[:64]):
                self.assertEqual(self.run_status(raw), {"state": "unknown"})
        for flag in ("--allow-fetch", "--check-setup", "--refresh", "--chatgpt-limit", "--claude-limit",
                     "--council-roster", "--council-pick", "--feedback", "--google-limit", "--google-limit-clear",
                     "--agy-limit"):
            with self.subTest(flag=flag):
                self.assertEqual(self.run_status(b"{}", flag), {"state": "unknown"})
        self.assertEqual(self.run_status(b'{"plans":["antigravity"]}', "--usage-refresh"), {"state": "failed"})
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.state.exists())
        self.assertEqual(grant.read_bytes(), b"true\n")


class UsageRefreshCliTest(unittest.TestCase):
    """The private `--usage-refresh` mode: exactly `{"plans": [...]}` in, one fixed state per plan out, never beside
    another mode."""
    def setUp(self):
        from runtime.accounts import opencode_account
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.state = self.root / "state"
        self.entered = self.root / "entered.log"
        self.tools = self.root / "bin"
        self.tools.mkdir()
        self.tool("codex", CODEX % (sys.executable, str(self.entered), int(time.time()) + 7200))
        # Only the fake commands are on PATH, in a private home, without the test-home refusal: a read would be seen.
        self.env = dict(PATH=str(self.tools), HOME=str(self.root))
        self.account = opencode_account
        self.bind(self.state, "chatgpt")

    def tool(self, name, text):
        (self.tools / name).write_text(text)
        (self.tools / name).chmod(0o700)

    def bind(self, state, family):
        binding = dict(key="a" * 32, generation="b" * 32)
        account = dict(binding, observed_at=int(time.time()))
        if family == "antigravity":
            account["source"] = "agy-acp"
        self.account._transition(state / "router.json", family, lambda part: dict(identity=binding, account=account))

    def run_process(self, raw, *flags, state=None):
        return subprocess.run([sys.executable, "-B", str(SCRIPT), "--state-dir", str(state or self.state), *flags],
                              input=raw, capture_output=True, timeout=60, cwd=self.root, env=self.env)

    def run_cli(self, raw, *flags, state=None):
        return self.run_process(raw, "--usage-refresh", *flags, state=state).stdout

    def usage(self):
        return json.loads((self.state / self.account.STORE_FILE).read_text())["chatgpt"].get("chatgpt_usage")

    def test_malformed_stdin_fails_before_the_codex_reader_is_entered(self):
        for raw in (b"", b"not json", b"[]", b"null", b'{"a": 1}', b'{"wanted": []}', b"{}", b"{}{}", b'{"plans": []}',
                    b'{"plans": ["chatgpt", "chatgpt"]}', b'{"plans": ["go"]}', b'{"plans": ["chatgpt", "go"]}',
                    b'{"plans": "chatgpt"}', b'{"plans": [true]}', b'{"plans": [["chatgpt"]]}', b'{"plans": null}',
                    b'{"plans": ["chatgpt"], "extra": 1}', CHATGPT_ONLY + CHATGPT_ONLY, b"x" * 65537,
                    b'{"plans": ["go"], "plans": ["chatgpt"]}', b'{"plans": ["chatgpt"], "plans": ["chatgpt"]}',
                    CHATGPT_ONLY + b" " * 65536):  # the last is valid but for its size
            with self.subTest(raw=raw[:24]):
                self.assertEqual(self.run_cli(raw), b'{"state":"failed"}\n')
        self.assertFalse(self.entered.exists())
        self.assertIsNone(self.usage())  # not even a start record

    def test_a_combined_mode_fails_and_does_neither_job(self):
        for flags in (["--council-pick"], ["--council-roster"], ["--check-setup"], ["--check-setup", "--allow-fetch"],
                      ["--allow-fetch"], ["--refresh"], ["--chatgpt-limit"], ["--claude-limit"], ["--feedback"],
                      ["--allow-fetch", "--refresh"], ["--allow-fetch", "--council-pick"]):
            with self.subTest(flags=flags):
                done = self.run_process(CHATGPT_ONLY, "--usage-refresh", *flags)  # valid input: only the mode fails
                self.assertEqual((done.returncode, done.stdout), (0, b'{"state":"failed"}\n'))
        self.assertFalse(self.entered.exists())
        self.assertIsNone(self.usage())
        self.assertEqual(sorted(path.name for path in self.state.iterdir() if not path.name.startswith(".")),
                         [self.account.STORE_FILE])  # no limit mark, score cache or other mode's state

    def test_allow_fetch_keeps_its_rule_for_every_call_that_is_not_the_worker(self):
        for flags in (["--allow-fetch"], ["--allow-fetch", "--refresh"], ["--allow-fetch", "--council-pick"],
                      ["--allow-fetch", "--chatgpt-limit"], ["--allow-fetch", "--feedback"]):
            with self.subTest(flags=flags):
                done = self.run_process(b"{}", *flags)
                self.assertEqual((done.returncode, done.stdout), (2, b""))
                self.assertIn(b"--allow-fetch needs --check-setup", done.stderr)
        self.assertFalse(self.entered.exists())
        self.assertIsNone(self.usage())
        self.assertEqual(sorted(path.name for path in self.state.iterdir() if not path.name.startswith(".")),
                         [self.account.STORE_FILE])  # refused before any mode's work, as before

    def test_exact_stdin_runs_one_bound_read_and_answers_only_its_state(self):
        self.assertEqual(self.run_cli(CHATGPT_ONLY), b'{"states":{"chatgpt":"stored"}}\n')
        self.assertEqual(self.entered.read_text().splitlines(), ["entered"])
        self.assertEqual(self.run_cli(CHATGPT_ONLY), b'{"states":{"chatgpt":"not_due"}}\n')
        self.assertEqual(self.entered.read_text().splitlines(), ["entered"])
        self.assertEqual(self.usage()["ok"], True)

    def test_mixed_refresh_without_consent_only_reads_chatgpt(self):
        self.tool("agy", AGY % (sys.executable, str(self.entered), "2100-01-01T00:00:00Z"))
        self.bind(self.state, "antigravity")
        states = json.loads(self.run_cli(b'{"plans":["chatgpt","antigravity"]}'))["states"]
        self.assertEqual(states["chatgpt"], "stored")
        self.assertEqual(self.entered.read_text().splitlines(), ["entered"])

    def test_both_plans_run_once_each(self):
        from tests.runtime.test_readers import enable_agy
        enable_agy(self.root)
        self.tool("agy", AGY % (sys.executable, str(self.entered),
                                time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 86400))))
        self.bind(self.state, "antigravity")
        self.assertEqual(self.run_cli(b'{"plans": ["chatgpt", "antigravity"]}'),
                         b'{"states":{"chatgpt":"stored","antigravity":"stored"}}\n')
        self.assertEqual(self.entered.read_text().splitlines(), ["entered", "agy"])  # ChatGPT first, each once
        stored = json.loads((self.state / self.account.STORE_FILE).read_text())["antigravity"]["antigravity_usage"]
        self.assertEqual((stored["ok"], set(stored["ranking"]["meters"])), (True, {"claude:7d"}))
        self.assertEqual(self.run_cli(b'{"plans": ["antigravity"]}'), b'{"states":{"antigravity":"not_due"}}\n')
        self.assertEqual(self.entered.read_text().splitlines(), ["entered", "agy"])
        # A failed ChatGPT read does not cost the Antigravity one, whatever order the plans are named in.
        other = self.root / "other"
        for family in ("chatgpt", "antigravity"):
            self.bind(other, family)
        self.tool("codex", "#!%s\nopen(%r, 'a').write('entered\\n')\nraise SystemExit(1)\n"
                  % (sys.executable, str(self.entered)))
        self.entered.unlink()
        self.assertEqual(self.run_cli(b'{"plans": ["antigravity", "chatgpt"]}', state=other),
                         b'{"states":{"chatgpt":"failed","antigravity":"stored"}}\n')
        self.assertEqual(self.entered.read_text().splitlines(), ["entered", "agy"])

    def test_a_worker_stopped_during_the_first_read_never_starts_the_second(self):
        self.tool("agy", AGY % (sys.executable, str(self.entered),
                                time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 86400))))
        self.bind(self.state, "antigravity")
        self.tool("codex", "#!%s\nimport time\nopen(%r, 'a').write('entered\\n')\ntime.sleep(60)\n"
                  % (sys.executable, str(self.entered)))
        worker = subprocess.Popen([sys.executable, "-B", str(SCRIPT), "--state-dir", str(self.state), "--usage-refresh"],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  cwd=self.root, env=self.env)
        try:
            worker.stdin.write(b'{"plans": ["chatgpt", "antigravity"]}')
            worker.stdin.close()
            end = time.monotonic() + 20
            while not self.entered.exists() and worker.poll() is None and time.monotonic() < end:
                time.sleep(0.02)
            self.assertEqual(self.entered.read_text().splitlines(), ["entered"])  # the fake `codex` is running
            worker.send_signal(signal.SIGTERM)
            out = worker.stdout.read()
            self.assertEqual(worker.wait(20), 0)
        finally:
            worker.kill()
            worker.wait(10)
            worker.stdout.close()
        self.assertEqual(out, b'{"states":{"chatgpt":"failed","antigravity":"failed"}}\n')
        self.assertEqual(self.entered.read_text().splitlines(), ["entered"])  # the fake `agy` never started
        stored = json.loads((self.state / self.account.STORE_FILE).read_text())["antigravity"]
        self.assertNotIn("antigravity_usage", stored)  # not even a start record

    def test_an_unbound_or_unsafe_state_answers_without_a_read(self):
        from tests.runtime.test_readers import enable_agy
        enable_agy(self.root)
        missing = self.root / "missing"
        self.assertEqual(self.run_cli(CHATGPT_ONLY, state=missing), b'{"states":{"chatgpt":"unbound"}}\n')
        self.assertEqual(self.run_cli(b'{"plans": ["antigravity"]}'), b'{"states":{"antigravity":"unbound"}}\n')
        self.assertFalse(missing.exists())
        link = self.root / "link"
        link.symlink_to(self.state)
        for unsafe in (link, Path("state"), self.state / ".." / "state"):
            with self.subTest(unsafe=unsafe):
                self.assertEqual(self.run_cli(b'{"plans": ["chatgpt", "antigravity"]}', state=unsafe),
                                 b'{"states":{"chatgpt":"failed","antigravity":"failed"}}\n')
        self.assertFalse(self.entered.exists())

    def test_the_test_home_refuses_the_read(self):
        from tests.runtime.test_readers import enable_agy
        enable_agy(self.root)
        self.tool("agy", AGY % (sys.executable, str(self.entered), "2100-01-01T00:00:00Z"))
        self.bind(self.state, "antigravity")
        self.env["VCW_TEST_HOME"] = str(self.root)
        self.assertEqual(self.run_cli(b'{"plans": ["chatgpt", "antigravity"]}'),
                         b'{"states":{"chatgpt":"failed","antigravity":"failed"}}\n')
        self.assertFalse(self.entered.exists())


# The validation clock for every Google case, in-process and in subprocess alike. The subprocess reads it through
# FROZEN_HARNESS, which patches `time` before running the script, so the host clock never decides a result.
FROZEN_NS = 1_800_000_000_123_456_789
FROZEN_MS = FROZEN_NS // 1_000_000  # 1_800_000_000_123
FUTURE_MS = 4_102_444_800_000  # 2100-01-01: never valid under the frozen clock
FROZEN_HARNESS = """
import runpy, sys, time
frozen_ns = int(sys.argv[1])
time.time_ns = lambda: frozen_ns
time.time = lambda: frozen_ns / 1e9
script = sys.argv[2]
sys.argv = [script, *sys.argv[3:]]
runpy.run_path(script, run_name="__main__")
"""


class GoogleLimitCliTest(unittest.TestCase):
    """The private `--google-limit` and `--google-limit-clear` modes: strict JSON in, one fixed state out."""
    SENTINEL = "SENTINEL-ECHO-7f3a"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.state = self.root / "state"
        self.state.mkdir(mode=0o700)
        tools = self.root / "bin"  # no `opencode` here: no account can be proved, so no account read is possible
        tools.mkdir()
        self.env = dict(PATH=str(tools), HOME=str(self.root))

    def run_cli(self, raw, *flags):
        return subprocess.run([sys.executable, "-B", "-c", FROZEN_HARNESS, str(FROZEN_NS), str(SCRIPT),
                               "--state-dir", str(self.state), *flags],
                              input=raw, capture_output=True, timeout=60, cwd=self.root, env=self.env)

    def mark(self, **changes):
        request = dict(observed_at_ms=FROZEN_MS, event_id="a" * 32, kind="quota", retry_after_seconds=600)
        request.update(changes)
        return json.dumps(request).encode()

    def clear(self, **changes):
        request = dict(observed_at_ms=FROZEN_MS, event_id="a" * 32)
        request.update(changes)
        return json.dumps(request).encode()

    def test_valid_payloads_answer_once_and_keep_no_state_without_an_account(self):
        self.assertEqual(self.run_cli(self.mark(), "--google-limit").stdout, b'{"state":"skipped"}\n')
        self.assertEqual(self.run_cli(self.mark(retry_after_seconds=None), "--google-limit").stdout,
                         b'{"state":"skipped"}\n')
        ineligible = self.mark(kind="ineligible", observed_at_ms=FROZEN_MS)
        self.assertEqual(self.run_cli(ineligible, "--google-limit").stdout, b'{"state":"skipped"}\n')
        self.assertEqual(self.run_cli(self.clear(), "--google-limit-clear").stdout, b'{"state":"skipped"}\n')
        self.assertFalse((self.state / "google-limit.json").exists())
        agy_ok = json.dumps(dict(observed_at_ms=FROZEN_MS, event_id="a" * 32, group="gemini-pro",
                                 retry_after_seconds=600)).encode()
        self.assertEqual(self.run_cli(agy_ok, "--agy-limit").stdout, b'{"state":"unbound"}\n')
        agy_bad = json.dumps(dict(observed_at_ms=FROZEN_MS, event_id="a" * 32, group="unknown")).encode()
        self.assertEqual(self.run_cli(agy_bad, "--agy-limit").stdout, b'{"state":"failed"}\n')

    def test_malformed_mark_payloads_fail_without_echoing_input(self):
        bad = [b"", b"not json", b"[]", b"null", self.mark(extra=1), self.mark(kind="burst"),
               self.mark(kind=None), self.mark(observed_at_ms=0),
               self.mark(observed_at_ms=True), self.mark(observed_at_ms=1.5e12),
               self.mark(observed_at_ms=str(FROZEN_MS)), self.mark(event_id="E" * 32),
               self.mark(observed_at_ms=FROZEN_MS + 1), self.mark(observed_at_ms=FUTURE_MS),
               self.mark(event_id=self.SENTINEL), self.mark(retry_after_seconds=600.0),
               self.mark(retry_after_seconds=-1), self.mark(retry_after_seconds=True),
               self.mark(retry_after_seconds=31 * 86400 + 1000), self.mark(retry_after_seconds="600"),
               b"x" * 65537, self.mark(kind=self.SENTINEL)]
        for raw in bad:
            with self.subTest(raw=raw[:40]):
                done = self.run_cli(raw, "--google-limit")
                self.assertEqual((done.returncode, done.stdout), (0, b'{"state":"failed"}\n'))
                self.assertNotIn(self.SENTINEL.encode(), done.stdout + done.stderr)
        self.assertFalse((self.state / "google-limit.json").exists())

    def test_malformed_clear_payloads_fail_without_echoing_input(self):
        bad = [b"", b"not json", b"[]", self.clear(kind="quota"),
               self.clear(observed_at_ms=-5), self.clear(event_id=self.SENTINEL), self.clear(event_id=None),
               self.clear(observed_at_ms=FROZEN_MS + 1), self.clear(observed_at_ms=FUTURE_MS),
               b"x" * 65537]
        for raw in bad:
            with self.subTest(raw=raw[:40]):
                done = self.run_cli(raw, "--google-limit-clear")
                self.assertEqual((done.returncode, done.stdout), (0, b'{"state":"failed"}\n'))
                self.assertNotIn(self.SENTINEL.encode(), done.stdout + done.stderr)

    def test_google_modes_refuse_to_combine_with_the_usage_worker(self):
        for flags in (["--usage-refresh", "--google-limit"], ["--usage-refresh", "--google-limit-clear"]):
            with self.subTest(flags=flags):
                done = self.run_cli(CHATGPT_ONLY, *flags)  # valid worker input: only the combination can fail it
                self.assertEqual((done.returncode, done.stdout), (0, b'{"state":"failed"}\n'))
        self.assertFalse((self.state / "google-limit.json").exists())


def load_select():
    """`scripts/select.py` as a module, so its validation runs in-process where its clock can be frozen."""
    spec = importlib.util.spec_from_file_location("select_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


select_mod = load_select()


class GoogleLimitValidationTest(unittest.TestCase):
    """The `observed_at_ms` boundary, in-process under a frozen `time_ns`: no result depends on the real clock."""
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name).resolve()
        clock = mock.patch.object(select_mod.time, "time_ns", return_value=FROZEN_NS)
        clock.start()
        self.addCleanup(clock.stop)

    def payload(self, **changes):
        request = dict(observed_at_ms=FROZEN_MS, event_id="a" * 32, kind="quota", retry_after_seconds=600)
        request.update(changes)
        return json.dumps(request).encode()

    def clear_payload(self, **changes):
        request = dict(observed_at_ms=FROZEN_MS, event_id="a" * 32)
        request.update(changes)
        return json.dumps(request).encode()

    def test_mark_accepts_the_frozen_instant_and_rejects_one_millisecond_later(self):
        stub = dict(state="marked", kind="quota", until=1, source="google")
        with mock.patch.object(select_mod.google_limit, "record_for_account", return_value=stub) as record:
            self.assertEqual(select_mod.google_limit_mark(self.state, self.payload()), stub)
            record.assert_called_once_with(self.state / "router.json", kind="quota", observed_at_ms=FROZEN_MS,
                                           event_id="a" * 32, retry_after_seconds=600)
            record.reset_mock()
            with self.assertRaises(ValueError):
                select_mod.google_limit_mark(self.state, self.payload(observed_at_ms=FROZEN_MS + 1))
            record.assert_not_called()

    def test_clear_accepts_the_frozen_instant_and_rejects_one_millisecond_later(self):
        with mock.patch.object(select_mod.google_limit, "clear_for_account",
                               return_value=dict(state="cleared")) as clear:
            self.assertEqual(select_mod.google_limit_clear(self.state, self.clear_payload()), dict(state="cleared"))
            clear.assert_called_once_with(self.state / "router.json", observed_at_ms=FROZEN_MS, event_id="a" * 32)
            clear.reset_mock()
            with self.assertRaises(ValueError):
                select_mod.google_limit_clear(self.state, self.clear_payload(observed_at_ms=FROZEN_MS + 1))
            clear.assert_not_called()

    def test_the_boundary_moves_with_the_clock_and_far_future_is_never_valid(self):
        with mock.patch.object(select_mod.time, "time_ns", return_value=FROZEN_NS - 1_000_000):
            with self.assertRaises(ValueError):  # one millisecond earlier, the same instant is now the future
                select_mod.google_limit_mark(self.state, self.payload())
            with self.assertRaises(ValueError):
                select_mod.google_limit_clear(self.state, self.clear_payload())
        with mock.patch.object(select_mod.google_limit, "record_for_account", return_value=dict(state="skipped")):
            with self.assertRaises(ValueError):
                select_mod.google_limit_mark(self.state, self.payload(observed_at_ms=FUTURE_MS))
        with self.assertRaises(ValueError):
            select_mod.google_limit_clear(self.state, self.clear_payload(observed_at_ms=FUTURE_MS))


if __name__ == "__main__":
    unittest.main()
