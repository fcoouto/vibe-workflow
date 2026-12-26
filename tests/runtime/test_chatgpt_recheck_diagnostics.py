"""Persisted Codex recheck failure codes and active-pause `recheck_error` cooldown diagnostics."""
import json
import sys
import textwrap
import time
import unittest
from pathlib import Path
from unittest import mock

from runtime.plans.chatgpt import codex as codex_reset, limit as chatgpt_limit
from runtime.selection import selector
from tests.runtime import test_readers


def _fixture(name):
    """One fixture of the reader tests. A test class bound to a module name here would be discovered and run again."""
    return vars(test_readers.ChatgptUsageTest)[name]


class ChatgptRecheckDiagnosticsTest(unittest.TestCase):
    setUp, write = test_readers.ReaderTest.setUp, test_readers.ReaderTest.write
    WEEK, FIVE = _fixture("WEEK"), _fixture("FIVE")
    chatgpt, gpt_route, meters, marker = (_fixture(name) for name in ("chatgpt", "gpt_route", "meters", "marker"))
    mark_quota, usage = _fixture("mark_quota"), _fixture("usage")

    def fake_hanging_codex(self):
        path = self.root / "hanging-codex"
        path.write_text("#!%s\nimport time\ntime.sleep(60)\n" % sys.executable)
        path.chmod(0o700)
        return [str(path)]

    def test_failed_refresh_records_error_and_success_clears_it(self):
        self.chatgpt()
        start = self.now

        def fail_read(*, diagnostics=None, **kwargs):
            if type(diagnostics) is dict:
                diagnostics["error"] = "codex_timeout"
            return {}, None

        with mock.patch("time.time", return_value=start), \
                mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=fail_read):
            self.assertEqual(self.openc.refresh_chatgpt_usage(self.settings, environ=self.environ), "failed")

        stored = self.usage()
        self.assertIs(stored["ok"], False)
        self.assertEqual(stored["error"], "codex_timeout")
        self.assertEqual(self.openc.chatgpt_recheck_failure(self.settings, start), ("codex_timeout", start))

        later = start + self.openc.CHATGPT_COOLDOWN
        self.chatgpt(force=True, at=later)
        ok_meters = self.meters(later, weekly=(10, 518_400), five=None)
        with mock.patch("time.time", return_value=later), \
                mock.patch.object(self.openc.codex_reset, "read_windows", return_value=(ok_meters, ok_meters)):
            self.assertEqual(self.openc.refresh_chatgpt_usage(self.settings, environ=self.environ), "stored")

        stored = self.usage()
        self.assertIs(stored["ok"], True)
        self.assertNotIn("error", stored)
        self.assertIsNone(self.openc.chatgpt_recheck_failure(self.settings, later))

    def test_paused_timeout_past_deadline_still_persists_failure_unless_cancelled(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 60

        # 1. Mocked recheck_chatgpt_limit returning past deadline still persists failure & surfaces recheck_error.
        clock = [100.0]

        def slow_fail(*, diagnostics=None, **kwargs):
            clock[0] = 110.0  # past deadline (105.0)
            if type(diagnostics) is dict:
                diagnostics["error"] = "codex_timeout"
            return {}, None

        with mock.patch("time.time", return_value=at), \
                mock.patch("time.monotonic", side_effect=lambda: clock[0]), \
                mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=slow_fail):
            self.assertFalse(self.openc.recheck_chatgpt_limit(
                self.settings, self.gpt_route, at, marker=self.marker(at)))

        stored = self.usage()
        self.assertIs(stored["ok"], False)
        self.assertEqual(stored["finished"], at)
        self.assertEqual(stored["error"], "codex_timeout")
        detail = self.observations.LocalSource(self.settings).chatgpt_cooldown(at)
        self.assertEqual(detail.get("recheck_error"), "codex_timeout")

        # 2. Real hanging fake codex past deadline via refresh_chatgpt_usage persists finished + codex_timeout.
        fresh_dir = self.root / "real-hang-state"
        fresh_dir.mkdir(mode=0o700)
        fresh_settings = fresh_dir / "router.json"
        real_now = int(time.time())
        fresh_binding = dict(key="a" * 32, generation="b" * 32)
        self.openc._transition(fresh_settings, "chatgpt", lambda part: dict(
            identity=fresh_binding, account=dict(fresh_binding, observed_at=real_now)))
        clean_env = {"PATH": "/usr/bin:/bin", "HOME": str(self.root)}
        state = self.openc.refresh_chatgpt_usage(
            fresh_settings, environ=clean_env, command=self.fake_hanging_codex(),
            deadline=time.monotonic() + 0.4)
        self.assertEqual(state, "failed")
        stored = json.loads(self.openc._store(fresh_settings).read_text())["chatgpt"]["chatgpt_usage"]
        self.assertIs(stored["ok"], False)
        self.assertIsInstance(stored["finished"], int)
        self.assertEqual(stored["error"], "codex_timeout")

        # 3. Cancelled recheck past deadline must NOT publish finished or error.
        at_cancel = at + self.openc.CHATGPT_COOLDOWN
        self.chatgpt(force=True, at=at_cancel)
        stopped = False
        clock[0] = 200.0

        def cancel_fail(*, diagnostics=None, **kwargs):
            nonlocal stopped
            clock[0] = 210.0
            stopped = True
            if type(diagnostics) is dict:
                diagnostics["error"] = "codex_timeout"
            return {}, None

        with mock.patch("time.time", return_value=at_cancel), \
                mock.patch("time.monotonic", side_effect=lambda: clock[0]), \
                mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=cancel_fail):
            self.assertFalse(self.openc.recheck_chatgpt_limit(
                self.settings, self.gpt_route, at_cancel, marker=self.marker(at_cancel), cancelled=lambda: stopped))

        stored = self.usage()
        self.assertIs(stored["ok"], False)
        self.assertIsNone(stored["finished"])
        self.assertNotIn("error", stored)

        # 4. Positive meters returning past deadline must still abort publish and NOT release the pause.
        at_late = at_cancel + self.openc.CHATGPT_COOLDOWN
        self.chatgpt(force=True, at=at_late)
        clock[0] = 300.0
        good = self.meters(at_late, weekly=(0, 518_340), five=None)

        def late_ok(**kwargs):
            clock[0] = 310.0
            return good, good

        with mock.patch("time.time", return_value=at_late), \
                mock.patch("time.monotonic", side_effect=lambda: clock[0]), \
                mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=late_ok):
            self.assertFalse(self.openc.recheck_chatgpt_limit(
                self.settings, self.gpt_route, at_late, marker=self.marker(at_late)))

        stored = self.usage()
        self.assertIs(stored["ok"], False)
        self.assertIsNone(stored["finished"])
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, at_late), "quota_exhausted")

    def test_diagnostic_scopes_recheck_error_to_active_pause_and_relevant_failures(self):
        self.chatgpt()
        start = self.now
        binding = (self.usage_binding())
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        state_dir = self.settings.parent

        # Active pause + failure at marked_at -> included.
        detail = chatgpt_limit.diagnostic(
            state_dir, start + 10, binding=binding, recheck_failure=("codex_timeout", start), cooldown=900)
        self.assertEqual(detail.get("recheck_error"), "codex_timeout")

        # Active pause + failure 60 s before marked_at (still within 900 s cooldown) -> included.
        detail = chatgpt_limit.diagnostic(
            state_dir, start + 10, binding=binding, recheck_failure=("codex_timeout", start - 60), cooldown=900)
        self.assertEqual(detail.get("recheck_error"), "codex_timeout")

        # Active pause + failure 1200 s before marked_at (cooldown already expired) -> omitted.
        detail = chatgpt_limit.diagnostic(
            state_dir, start + 10, binding=binding, recheck_failure=("codex_timeout", start - 1200), cooldown=900)
        self.assertNotIn("recheck_error", detail)

        # Unknown string and unhashable values -> safely ignored, no TypeError.
        for bad in ("raw stderr path", {"a": 1}, ["codex_timeout"], 123, None):
            detail = chatgpt_limit.diagnostic(
                state_dir, start + 10, binding=binding, recheck_failure=(bad, start), cooldown=900)
            self.assertNotIn("recheck_error", detail)

        # Active revised pause (until > now) with failure predating revision's meter latest -> omitted;
        # failure at/after revision's meter latest -> included.
        rev_at = start + 100
        original = chatgpt_limit._valid(state_dir, rev_at)
        shorter = self.meters(rev_at, weekly=(100, 1000), five=None)
        self.assertIsNotNone(chatgpt_limit.apply(
            state_dir, original, binding, shorter, rev_at, time.monotonic() + 5.0))
        detail = chatgpt_limit.diagnostic(
            state_dir, rev_at + 10, binding=binding, recheck_failure=("codex_timeout", rev_at - 1), cooldown=900)
        self.assertEqual(detail.get("source"), "codex")
        self.assertNotIn("recheck_error", detail)
        detail = chatgpt_limit.diagnostic(
            state_dir, rev_at + 10, binding=binding, recheck_failure=("codex_timeout", rev_at), cooldown=900)
        self.assertEqual(detail.get("recheck_error"), "codex_timeout")

        # Released pause (revision until <= now) + subsequent failed refresh -> keeps source='codex', OMITS recheck_error.
        rel_at = rev_at + 20
        original = chatgpt_limit._valid(state_dir, rel_at)
        released = self.meters(rel_at, weekly=(0, 518_000), five=None)
        self.assertIsNotNone(chatgpt_limit.apply(
            state_dir, original, binding, released, rel_at, time.monotonic() + 5.0))
        detail = chatgpt_limit.diagnostic(
            state_dir, rel_at + 5, binding=binding, recheck_failure=("codex_timeout", rel_at + 5), cooldown=900)
        self.assertEqual(detail.get("source"), "codex")
        self.assertEqual(detail.get("estimated_until"), rel_at)
        self.assertNotIn("recheck_error", detail)

    def usage_binding(self):
        account = self.openc._account(self.settings, "chatgpt", self.now)
        return account["key"], account["generation"]

    def test_storable_usage_recovery_preserves_valid_error_and_drops_invalid(self):
        # A non-ranking unstorable field (`reset=inf`) enters `_storable_usage`'s damaged-record recovery branch.
        base = dict(key="a" * 32, generation="b" * 32, started=self.now, finished=self.now + 1,
                    ok=False, reset=float("inf"), ranking=None)

        # Valid error preserved on damaged-record recovery.
        kept = self.openc._storable_usage(dict(base, error="codex_timeout"))
        self.assertEqual(kept.get("error"), "codex_timeout")

        # Bogus string and unhashable dict/list dropped cleanly without TypeError.
        for bad in ("bogus", {"a": float("inf")}, ["codex_timeout"]):
            damaged = dict(base, error=bad)
            recovered = self.openc._storable_usage(damaged)
            self.assertNotIn("error", recovered)
            self.assertTrue(self.openc.storage.storable(recovered))

        # Store-level recovery for unhashable error does not block writes for another family.
        store = {"version": 1, "chatgpt": {"chatgpt_usage": dict(
            key="a" * 32, generation="b" * 32, started=self.now, finished=self.now + 1,
            ok=False, reset=None, ranking=None, error={"a": float("inf")})},
            "antigravity": {"antigravity_usage": dict(
                key="c" * 32, generation="d" * 32, started=self.now, finished=self.now + 1,
                ok=True, reset=self.now + 3600, ranking=None)}}
        cleaned = self.openc._storable(store)
        self.assertTrue(self.openc.storage.storable(cleaned))
        self.assertNotIn("error", cleaned["chatgpt"]["chatgpt_usage"])
        self.assertTrue(cleaned["antigravity"]["antigravity_usage"]["ok"])

    def test_selector_surfaces_recheck_error_on_paused_chatgpt_and_omits_when_healthy(self):
        self.chatgpt()
        start = self.now
        self.mark_quota(start, "1", self.meters(start, weekly=(100, 518_400), five=None))
        score_body = json.dumps(dict(data=[
            dict(id="openai/gpt-6-2-sol", created=40, pricing=dict(prompt="0.000003", completion="0.000015"),
                 benchmarks=dict(artificial_analysis=dict(intelligence_index=78))),
        ])).encode()
        req = dict(
            v=2, work_kind="implementation",
            task=dict(files="1-2", spec="exact", risk="reversible"),
            models=[dict(provider="openai", id="gpt-6-2-sol", model=None, family=None, variants=["high"],
                         context=None, released=start - 1000)],
        )
        source = self.observations.LocalSource(self.settings)

        # Before any failed recheck (mark succeeded via Codex): no recheck_error.
        with mock.patch("time.time", return_value=start + 10):
            first = selector.select(req, state_dir=self.settings.parent, source=source,
                                    fetch=lambda timeout: score_body, now=start + 10)
        self.assertEqual(first["state"], "no_selection")
        self.assertIn("chatgpt_cooldown", first)
        self.assertNotIn("recheck_error", first["chatgpt_cooldown"])

        # After a failed recheck (codex_timeout): chatgpt_cooldown carries recheck_error.
        at = start + 60

        def timeout_read(*, diagnostics=None, **kwargs):
            if type(diagnostics) is dict:
                diagnostics["error"] = "codex_timeout"
            return {}, None

        with mock.patch("time.time", return_value=at), \
                mock.patch.object(self.openc.codex_reset, "read_windows", side_effect=timeout_read):
            second = selector.select(req, state_dir=self.settings.parent, source=source,
                                     fetch=lambda timeout: score_body, now=at)
        self.assertEqual(second["state"], "no_selection")
        self.assertEqual(second["chatgpt_cooldown"].get("recheck_error"), "codex_timeout")


if __name__ == "__main__":
    unittest.main()
