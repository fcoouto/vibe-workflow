"""Headless passes: the subscription pass says when a paid pass may run; the metered passes name one tier only."""
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from runtime.accounts import opencode_account, routing_observations
from runtime.selection import headless, scores, selector
from tests.runtime.test_selector import BODY, NOW, TASK, Facts, Fetch, body, fillers, model

CLAUDE = model("claude-agent", "claude-sonnet-5-5")
CHATGPT = model("openai", "gpt-6-2-sol")
CLAUDE_ROUTE = "opencode-claude-subscription:claude-sonnet-5-5"
CLAUDE_PATH = "opencode-claude-subscription"
CHATGPT_PATH = "opencode-chatgpt-subscription"


class Unbilled(Facts):
    """A source whose billing never verifies for the named paths, so their routes stay billing_unverified."""
    def __init__(self, *paths):
        super().__init__()
        self.unbilled = set(paths)

    def billing(self, route, now):
        return None if route["path"] in self.unbilled else super().billing(route, now)


def request(models, reviewing=None):
    found = dict(v=2, work_kind="implementation", task=dict(TASK), models=models)
    if reviewing is not None:
        found.update(work_kind="review", reviewing=reviewing)
    return found


class HeadlessSubscriptionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.settings = self.root / "router.json"
        self.fetches = []

        def no_network(state_dir, wanted, now, fetch):
            self.fetches.append(wanted)  # a test never reaches the public scores endpoint
            return scores.load(state_dir)

        patcher = mock.patch.object(selector, "_fetch_first", no_network)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.assertEqual(scores.refresh(self.root, [], NOW, fetch=Fetch(BODY)), "stored")

    def answer(self, found, source=None):
        source = Facts() if source is None else source
        with mock.patch.object(routing_observations, "LocalSource", return_value=source):
            return headless.select_subscription(found, state_dir=self.root)

    def test_paid_eligible_true_when_all_exhausted(self):
        source = Facts()
        source.exhausted.update({CLAUDE_PATH, CHATGPT_PATH})
        found = self.answer(request([CLAUDE, CHATGPT]), source)
        self.assertEqual((found["state"], found["reason"], found["paid_eligible"]),
                         ("no_selection", "no_eligible_route", True))
        self.assertIs(found["spend_permit"], False)

    def test_paid_eligible_false_on_billing_unverified_not_refused(self):
        found = self.answer(request([CLAUDE]), Unbilled(CLAUDE_PATH))
        self.assertEqual(found["excluded"], [dict(route=CLAUDE_ROUTE, reason="billing_unverified")])
        self.assertIs(found["paid_eligible"], False)
        opencode_account._transition(self.settings, "claude",
                                     lambda part: dict(part, failure=dict(at=NOW, reason="opencode_timeout")))
        self.assertIs(self.answer(request([CLAUDE]), Unbilled(CLAUDE_PATH))["paid_eligible"], False)

    def test_paid_eligible_true_when_unverified_family_refused(self):
        opencode_account._transition(self.settings, "chatgpt",
                                     lambda part: dict(part, failure=dict(at=NOW, reason="opencode_chatgpt_unsupported")))
        found = self.answer(request([CHATGPT]), Unbilled(CHATGPT_PATH))
        self.assertEqual(found["excluded"], [dict(route=CHATGPT_PATH + ":gpt-6-2-sol", reason="billing_unverified")])
        self.assertIs(found["paid_eligible"], True)

    def test_paid_eligible_false_on_scores_unavailable(self):
        (self.root / scores.CACHE).unlink()
        found = self.answer(request([CLAUDE]))
        self.assertEqual(found["reason"], "scores_unavailable")
        self.assertIs(found["paid_eligible"], False)

    def test_paid_eligible_false_on_no_models(self):
        found = self.answer(request([]))
        self.assertEqual(found["reason"], "no_models")
        self.assertIs(found["paid_eligible"], False)

    def test_paid_eligible_false_when_a_routed_route_is_not_excluded(self):
        # The request includes only the exhausted Claude route; the ChatGPT route it routes is live and unchosen,
        # and the included-models filter drops it from `excluded`, so no paid pass may open.
        source = Facts()
        source.exhausted.add(CLAUDE_PATH)
        found = dict(request([CLAUDE, CHATGPT]), constraints=dict(included_models=["claude-agent/claude-sonnet-5-5"]))
        answer = self.answer(found, source)
        self.assertEqual((answer["reason"], [entry["route"] for entry in answer["excluded"]]), ("no_eligible_route", [CLAUDE_ROUTE]))
        self.assertIs(answer["paid_eligible"], False)

    def test_paid_eligible_false_on_only_author(self):
        found = self.answer(request([CLAUDE], reviewing="claude-agent/claude-sonnet-5-5"))
        self.assertEqual((found["state"], found["reason"]), ("no_selection", "only_author"))
        self.assertIs(found["paid_eligible"], False)

    def test_selected_below_level_has_no_paid_eligible(self):
        # Fillers at 80 set the anchor high and cross-system critical work sets level 3 (bar 64): the 50-point Haiku
        # is below level and still the only pick.
        (self.root / scores.CACHE).unlink()
        scores.refresh(self.root, [], NOW, fetch=Fetch(body(("anthropic/claude-haiku-5-5", 30, 1, 5, 50), *fillers(80))))
        found = self.answer(dict(request([model("claude-agent", "claude-haiku-5-5")]),
                                 task=dict(files="cross-system", spec="open", risk="critical")))
        self.assertEqual(found["state"], "selected")
        self.assertIs(found["below_level"], True)
        self.assertNotIn("paid_eligible", found)


class HeadlessMeteredTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.settings = self.root / "router.json"
        self.assertEqual(scores.refresh(self.root, [], NOW, fetch=Fetch(BODY)), "stored")

    def test_metered_openai_only_when_chatgpt_refused(self):
        found = request([model("openai", "gpt-6-2-sol")])
        self.assertEqual(headless.select_metered(found, "api", state_dir=self.root)["reason"], "no_models")
        opencode_account._transition(self.settings, "chatgpt",
                                     lambda part: dict(part, failure=dict(at=NOW, reason="opencode_chatgpt_unsupported")))
        answer = headless.select_metered(found, "api", state_dir=self.root)
        self.assertEqual((answer["state"], answer["route"]["route"]), ("selected", "metered-openai-api:gpt-6-2-sol"))

    def test_metered_answer_marks_billing_and_tier(self):
        found = request([model("openrouter", "openai/gpt-6-2-sol")])
        answer = headless.select_metered(found, "aggregator", state_dir=self.root)
        self.assertEqual((answer["state"], answer["billing"], answer["paid_tier"]), ("selected", "metered", "aggregator"))
        self.assertEqual(answer["route"]["billing_class"], "metered")
        self.assertIs(answer["spend_permit"], False)
        self.assertEqual(headless.select_metered(found, "api", state_dir=self.root)["reason"], "no_models")


if __name__ == "__main__":
    unittest.main()
