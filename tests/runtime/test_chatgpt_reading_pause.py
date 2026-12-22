"""A ChatGPT pause that starts from, or is lengthened by, a stored Codex reading, through the real entry points."""
import json
import time
import unittest
from unittest import mock

from runtime.plans.chatgpt import reading_pause
from tests.runtime import test_readers


def _fixture(name):
    """One fixture of the reader tests. A test class bound to a module name here would be discovered and run again."""
    return vars(test_readers.ChatgptUsageTest)[name]


class ChatgptReadingPauseTest(unittest.TestCase):
    setUp, write = test_readers.ReaderTest.setUp, test_readers.ReaderTest.write
    WEEK, FIVE = _fixture("WEEK"), _fixture("FIVE")
    chatgpt, gpt_route, meters, marker = (_fixture(name) for name in ("chatgpt", "gpt_route", "meters", "marker"))
    mark_quota = _fixture("mark_quota")

    def background(self, at, meters):
        self.chatgpt(force=True, at=at)  # the account proof stays current, as billing keeps it
        with mock.patch("time.time", return_value=at), mock.patch.object(
                self.openc.codex_reset, "read_windows", return_value=(meters, meters or None)) as reader:
            return reading_pause.background(self.settings, environ=self.environ), reader.call_count

    def recheck_quota(self, at, meters):
        with mock.patch("time.time", return_value=at), mock.patch.object(
                self.openc.codex_reset, "read_windows", return_value=(meters, meters or None)) as reader:
            released = reading_pause.recheck(self.settings, self.gpt_route, at, marker=self.marker(at))
        return released, reader.call_count

    def pause(self):
        return json.loads((self.settings.parent / "chatgpt-limit.json").read_text())

    def left(self, at):
        return self.openc.quota_retry_after(self.settings, self.gpt_route, at)

    def test_a_full_background_reading_pauses_the_route_until_its_reset(self):
        start = self.now
        self.assertEqual(self.background(start, self.meters(start, weekly=(100, 518_400), five=None)), ("stored", 1))
        self.assertEqual(self.pause()["source"], "codex")
        self.assertEqual(self.left(start), 518_400)
        kept, excluded = self.observations.eligible([self.gpt_route], self.observations.LocalSource(self.settings),
                                                    start)
        self.assertEqual((kept, excluded), ([], [dict(route=self.gpt_route["route"], reason="quota_exhausted")]))

    def test_a_newer_reading_releases_a_reading_started_pause_early(self):
        start = self.now
        self.background(start, self.meters(start, weekly=(100, 518_400), five=None))
        at = start + 60
        self.assertEqual(self.recheck_quota(at, self.meters(at, weekly=(100, 518_340), five=None)), (False, 1))
        self.assertEqual(self.left(at), 518_340)
        at += 900  # a success allows the next background read 900 seconds after its start
        self.assertEqual(self.background(at, self.meters(at, weekly=(0, self.WEEK), five=None)), ("stored", 1))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.gpt_route, at))

    def test_a_full_reading_turns_a_fallback_pause_into_a_codex_pause(self):
        self.chatgpt()
        start = self.now
        self.assertEqual(self.mark_quota(start, "1")["source"], "fallback")
        at = start + 900  # the failed Codex read has cooled down
        self.assertEqual(self.background(at, self.meters(at, weekly=None, five=(100, 3600))), ("stored", 1))
        self.assertEqual((self.pause()["source"], self.left(at)), ("fallback", 13_500))  # shorter: the fallback stays
        at += 900
        self.assertEqual(self.background(at, self.meters(at, weekly=(100, 518_400), five=None)), ("stored", 1))
        self.assertEqual((self.pause()["source"], self.left(at)), ("codex", 518_400))

    def test_an_inline_recheck_lengthens_a_pause_to_a_later_full_window(self):
        self.chatgpt()
        start = self.now
        first = self.mark_quota(start, "1", self.meters(start, weekly=None, five=(100, 7200)))
        self.assertEqual(first["until"], start + 7200)
        at = start + 60
        both = self.meters(at, weekly=(100, 518_340), five=(100, 7140))
        self.assertEqual(self.recheck_quota(at, both), (False, 1))
        self.assertEqual(self.left(at), 518_340)

    def test_an_unwritable_limit_store_leaves_the_read_stored(self):
        start = self.now
        with mock.patch.object(self.openc.chatgpt_limit, "from_reading", side_effect=OSError):
            self.assertEqual(self.background(start, self.meters(start, weekly=(100, 518_400), five=None)),
                             ("stored", 1))
        self.assertIsNone(self.openc.quota_problem(self.settings, self.gpt_route, start))

    def test_a_recheck_that_may_not_act_writes_no_pause(self):
        """A stored full batch is applied only inside the recheck's own bounds: not once it is cancelled or out
        of time, and not for another account's candidate."""
        start = self.now
        full = self.meters(start, weekly=(100, 518_400), five=None)
        with mock.patch.object(self.openc.chatgpt_limit, "from_reading", side_effect=OSError):
            self.assertEqual(self.background(start, full), ("stored", 1))  # the batch is stored, no pause yet
        marker = self.marker(start)

        def recheck(**bounds):
            with mock.patch("time.time", return_value=start), \
                    mock.patch.object(self.openc.codex_reset, "read_windows", return_value=({}, None)):
                return reading_pause.recheck(self.settings, self.gpt_route, start, **bounds)

        for bounds in (dict(marker=marker, cancelled=lambda: True), dict(marker=marker, deadline=time.monotonic() - 1),
                       dict(marker="0" * 64)):
            with self.subTest(bounds=sorted(bounds)):
                self.assertFalse(recheck(**bounds))
                self.assertIsNone(self.openc.quota_problem(self.settings, self.gpt_route, start))
        self.assertFalse(recheck(marker=marker))
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, start), "quota_exhausted")

    def test_an_account_rotation_keeps_a_reading_started_pause(self):
        start = self.now
        self.background(start, self.meters(start, weekly=(100, 518_400), five=None))
        self.chatgpt(sub="another-invented-subject", force=True, at=start + 2)
        self.assertEqual(self.openc.quota_problem(self.settings, self.gpt_route, start + 2), "quota_exhausted")
