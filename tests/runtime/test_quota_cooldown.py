"""Every shipped subscription must exercise its real unknown-reset gate."""
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from runtime.plans.antigravity import agy
from runtime.plans.chatgpt import limit as chatgpt
from runtime.plans.claude import quota as claude
from runtime.plans.go import usage as go
from runtime.plans.google import limit as google
from runtime.selection import routing_paths
from tests.runtime.test_claude_quota import usage, window


class QuotaCooldownTest(unittest.TestCase):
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
