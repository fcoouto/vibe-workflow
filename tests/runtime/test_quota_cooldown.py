"""Every shipped subscription must exercise its real unknown-reset gate."""
from pathlib import Path
import secrets
import tempfile
import time
import unittest
from unittest import mock

from runtime.plans.antigravity import agy
from runtime.plans.chatgpt import limit as chatgpt
from runtime.plans.claude import quota as claude
from runtime.plans.go import usage as go
from runtime.plans.google import limit as google
from runtime.plans.google import usage as google_usage
from runtime.selection import routing_paths
from tests.runtime.test_claude_quota import stamp, usage, window

NOW, DAY = 1_800_000_000, 86_400
BINDING = ("a" * 32, "b" * 32)
ACCOUNT = dict(key=BINDING[0], generation=BINDING[1])
EXEMPT = {}


class Plans:
    """Each plan's real adapter as `read(at, percent, reset, previous)` and `blocked(state, at)`."""
    def __init__(self, state):
        self.state = state

    def claude(self, at, percent, reset, previous=None):
        answer = usage(seven=window(percent, stamp(reset) if reset else None))
        return claude.merge(previous or {}, claude.evidence(answer, [], started=at, received=at), now=at)

    def go(self, at, percent, reset, previous=None):
        meter = dict(status="rate-limited" if percent == 100 else "ok", percent=percent)
        if reset:
            meter["resetsAt"] = stamp(reset)
        with mock.patch("time.time", return_value=at):
            reading = go.sample("unused", 0, reader=lambda *_: dict(usage=dict(weekly=meter)))
        return go.merge(previous or {}, reading, at, strictly_newer=True)

    def antigravity(self, at, percent, reset, previous=None):
        bucket = dict(id="3p-weekly", window="weekly", remaining_fraction=(100 - percent) / 100)
        if reset:
            bucket["reset_time"] = stamp(reset)
        answer = dict(status="SUCCESS", usage=dict(total_tokens=0),
                      command=dict(name="usage", data=dict(groups=[dict(buckets=[bucket])])))
        _, meters, exhausted, _ = agy.parse_usage(answer, at, at)
        return {agy.FIELD: agy.usage_record(ACCOUNT, started=at, finished=at, meters=meters, exhausted=exhausted,
                                            previous=previous[agy.FIELD] if previous else None)}

    def chatgpt(self, at, percent, reset, previous=None):
        if reset is None:  # ChatGPT's fallback starts from its limit event, not from a reading
            chatgpt.record(self.state, at, at * 1000, "2" * 32)
            return self.state
        meter = dict(used_percent=percent, earliest=at, latest=at, reset_at=reset, duration=7 * DAY, discrete=True)
        batch = dict(earliest=at, latest=at, meters={"7d": meter})
        with mock.patch("time.time", return_value=at):
            if chatgpt.from_reading(self.state, BINDING, batch, at) is None and percent < 100:
                original = chatgpt._valid(self.state, at)
                chatgpt.apply(self.state, original, BINDING, batch["meters"], at, time.monotonic() + 5)
        return self.state

    def google(self, at, percent, reset, previous=None):
        with mock.patch("time.time", return_value=at):
            if reset is None:  # Google's fallback starts from its limit event, not from a reading
                google.record(self.state, at, kind="quota", observed_at_ms=at * 1000, event_id=secrets.token_hex(16),
                              binding=BINDING)
            else:
                reading = google_usage.parse(dict(remainingPercentage=100 - percent, resetTime=stamp(reset)), at, at)
                google_usage.apply_pause(self.state, BINDING, reading)
        return self.state

    BLOCKED = {
        "opencode-claude-subscription": ("claude", lambda s, at: claude.remaining(s, "example", [], now=at) is not None),
        "opencode-go-subscription": ("go", lambda s, at: bool(go.active(s, at))),
        "agy-acp-subscription": ("antigravity", lambda s, at: agy.gate(
            s, ACCOUNT, dict(model_id="claude-example"), at)[0] == "quota_exhausted"),
        "opencode-chatgpt-subscription": ("chatgpt", lambda s, at: chatgpt.remaining(s, at, binding=BINDING) is not None),
        "opencode-google-subscription": ("google", lambda s, at: google.status(s, at, binding=BINDING)[0] == "quota"),
    }


class QuotaCooldownTest(unittest.TestCase):
    def for_each_plan(self, check):
        """Run `check(read, blocked)` per conforming path, each in a fresh state folder. Every configured path
        conforms or is exempt by name."""
        paths = [rule["path"] for rule in routing_paths.load_rules()["paths"]]
        self.assertCountEqual(paths, [*Plans.BLOCKED, *EXEMPT])
        for path, (name, blocked) in Plans.BLOCKED.items():
            with self.subTest(path=path), tempfile.TemporaryDirectory() as root:
                check(getattr(Plans(Path(root).resolve()), name), blocked)

    def test_a_full_reading_pauses_each_plan_until_its_reset(self):
        def check(read, blocked):
            state = read(NOW, 100, NOW + DAY)
            self.assertTrue(blocked(state, NOW + DAY - 1))
            self.assertFalse(blocked(state, NOW + DAY))
        self.for_each_plan(check)

    def test_only_a_newer_reading_releases_each_plan_early(self):
        def check(read, blocked):
            state = read(NOW, 100, NOW + DAY)
            self.assertTrue(blocked(read(NOW, 10, NOW + DAY, state), NOW + 120))  # same time: proves nothing
            self.assertFalse(blocked(read(NOW + 120, 10, NOW + DAY, state), NOW + 120))
        self.for_each_plan(check)

    def test_a_later_full_reading_lengthens_a_fallback_pause(self):
        def check(read, blocked):
            state = read(NOW, 100, None)
            self.assertFalse(blocked(state, NOW + 14_400))
            longer = read(NOW + 120, 100, NOW + 2 * DAY, state)
            self.assertTrue(blocked(longer, NOW + 2 * DAY - 1))
            self.assertFalse(blocked(longer, NOW + 2 * DAY))
        self.for_each_plan(check)

    def test_a_shorter_full_reading_never_shortens_a_fallback_pause(self):
        def check(read, blocked):
            shorter = read(NOW + 120, 100, NOW + 3600, read(NOW, 100, None))
            self.assertTrue(blocked(shorter, NOW + 14_399))
        self.for_each_plan(check)

    def test_each_path_expires_at_four_hours(self):
        now = 1_800_000_000
        binding = ("a" * 32, "b" * 32)
        account = dict(key=binding[0], generation=binding[1])
        bucket = dict(id="3p-5h", window="5h", remaining_fraction=0)
        answer = dict(status="SUCCESS", usage=dict(total_tokens=0),
                      command=dict(name="usage", data=dict(groups=[dict(buckets=[bucket])])))
        _, meters, exhausted, _ = agy.parse_usage(answer, now, now)
        part = {agy.FIELD: agy.usage_record(account, started=now, finished=now, meters=meters, exhausted=exhausted)}
        sample = claude.evidence(usage(five=window(100, None)), [], started=now, received=now)
        record = claude.merge({}, sample, now=now)
        with tempfile.TemporaryDirectory() as root, mock.patch("time.time", return_value=now):
            state = Path(root).resolve()
            google.record(state, now, kind="quota", observed_at_ms=now * 1000, event_id="1" * 32, binding=binding)
            chatgpt.record(state, now, now * 1000, "2" * 32)
            limited = dict(usage=dict(weekly=dict(status="rate-limited", percent=100)))
            _, meters, _ = go.sample("unused", 0, reader=lambda *_: limited)
            blocked = {
                "opencode-google-subscription": lambda at: google.status(state, at, binding=binding)[0] == "quota",
                "opencode-chatgpt-subscription": lambda at: chatgpt.remaining(state, at) is not None,
                "opencode-go-subscription": lambda at: bool(go.active(meters, at)),
                "opencode-claude-subscription": lambda at: claude.remaining(record, "example", [], now=at) is not None,
                "agy-acp-subscription": lambda at: agy.gate(
                    part, account, dict(model_id="claude-example"), at)[0] == "quota_exhausted",
            }
            self.assertCountEqual(blocked, [rule["path"] for rule in routing_paths.load_rules()["paths"]])
            for path, check in blocked.items():
                with self.subTest(path=path):
                    self.assertTrue(check(now + 14399))
                    self.assertFalse(check(now + 14400))
