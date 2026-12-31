"""Headless passes: the subscription pass says when a paid pass may run; the metered passes name one tier only."""
from pathlib import Path
import tempfile
import time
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

    def answer(self, found, source=None, confirm=None):
        """`confirm` is the source the paid gate's fresh local read gets; the selection pass gets `source`."""
        source = Facts() if source is None else source
        kwargs = dict(return_value=source) if confirm is None else dict(side_effect=[source, confirm])
        with mock.patch.object(routing_observations, "LocalSource", **kwargs):
            return headless.select_subscription(found, state_dir=self.root)

    def test_paid_eligible_false_on_mixed_exclusions(self):
        # Claude is exhausted (passing); ChatGPT is billing_unverified and not refused: one passing and one
        # non-passing entry must stay shut.
        source = Unbilled(CHATGPT_PATH)
        source.exhausted.add(CLAUDE_PATH)
        found = self.answer(request([CLAUDE, CHATGPT]), source)
        self.assertEqual(found["reason"], "no_eligible_route")
        self.assertEqual({entry["reason"] for entry in found["excluded"]}, {"quota_exhausted", "billing_unverified"})
        self.assertIs(found["paid_eligible"], False)

    def test_paid_eligible_false_on_account_changed(self):
        source = Facts()
        source.change = True  # the confirm-time billing read names another account
        found = self.answer(request([CLAUDE]), source)
        self.assertIn(dict(route=CLAUDE_ROUTE, reason="account_changed"), found["excluded"])
        self.assertIs(found["paid_eligible"], False)

    def test_paid_eligible_true_when_no_subscription_model_reads_images(self):
        unscored = dict(model("openai", "no-such-model-1"), images=False)
        found = self.answer(request([dict(CLAUDE, images=False), unscored]))
        self.assertEqual({entry["reason"] for entry in found["excluded"]}, {"no_image_input"})
        self.assertIs(found["paid_eligible"], True)
        unknown = self.answer(request([dict(CLAUDE, images=None), unscored]))
        self.assertIs(unknown["paid_eligible"], False)

    def test_paid_eligible_true_on_constraint_and_context_limit(self):
        for name, extra, task in (("constraint", dict(), dict()),
                                  ("context_limit", dict(context=10), dict(context_tokens=100))):
            with self.subTest(reason=name):
                source = Facts()
                source.exhausted.add(CHATGPT_PATH)
                claude = model("claude-agent", "claude-sonnet-5-5", **extra)
                found = dict(request([claude, CHATGPT]), task=dict(TASK, **task))
                if name == "constraint":
                    found["constraints"] = dict(excluded_models=["claude-sonnet-5-5"])
                answer = self.answer(found, source)
                self.assertIn(dict(route=CLAUDE_ROUTE, reason=name), answer["excluded"])
                self.assertIs(answer["paid_eligible"], True)

    def test_paid_eligible_false_on_unscored(self):
        source = Facts()
        source.exhausted.add(CLAUDE_PATH)
        found = self.answer(request([CLAUDE, model("openai", "gpt-unknown-9")]), source)
        self.assertIn(dict(route=CHATGPT_PATH + ":gpt-unknown-9", reason="unscored"), found["excluded"])
        self.assertIs(found["paid_eligible"], False)

    def test_passing_members_are_pinned(self):
        self.assertEqual(headless.PASSING, frozenset({"quota_exhausted", "constraint", "context_limit", "no_image_input"}))

    def test_paid_eligible_false_when_the_confirm_read_raises(self):
        # Selection labels the route quota_exhausted; the fresh local read then raises. A failed reading never opens.
        class Raising(Facts):
            def quota(self, route, now):
                raise OSError("confirm read failed")

        source = Facts()
        source.exhausted.add(CLAUDE_PATH)
        found = self.answer(request([CLAUDE]), source, confirm=Raising())
        self.assertEqual(found["excluded"], [dict(route=CLAUDE_ROUTE, reason="quota_exhausted")])
        self.assertIs(found["paid_eligible"], False)

    def test_paid_eligible_false_when_the_confirm_read_keeps_the_route(self):
        # Selection says exhausted, the fresh read says the route is usable: the labels disagree, so the gate stays shut.
        source = Facts()
        source.exhausted.add(CLAUDE_PATH)
        found = self.answer(request([CLAUDE]), source, confirm=Facts())
        self.assertIs(found["paid_eligible"], False)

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

    def test_paid_eligible_false_for_an_unprovable_claude_even_after_a_stored_refusal(self):
        # Only a ChatGPT sign-in OpenCode cannot serve passes the gate; every other refusal keeps paid tiers shut.
        source = Unbilled(CLAUDE_PATH)
        source.exhausted.add(CHATGPT_PATH)
        for reason in ('opencode_claude_unsupported', 'opencode_claude_unproved'):
            opencode_account._transition(self.settings, "claude",
                                         lambda part, reason=reason: dict(part, failure=dict(at=NOW, reason=reason)))
            found = self.answer(request([CLAUDE, CHATGPT]), source)
            self.assertEqual({entry["reason"] for entry in found["excluded"]}, {"quota_exhausted", "billing_unverified"})
            self.assertIs(found["paid_eligible"], False, reason)

    def test_paid_eligible_true_for_chatgpt_unsupported_with_the_others_exhausted(self):
        opencode_account._transition(self.settings, "chatgpt",
                                     lambda part: dict(part, failure=dict(at=NOW, reason="opencode_chatgpt_unsupported")))
        source = Unbilled(CHATGPT_PATH)
        source.exhausted.add(CLAUDE_PATH)
        found = self.answer(request([CLAUDE, CHATGPT]), source)
        self.assertEqual({entry["reason"] for entry in found["excluded"]}, {"quota_exhausted", "billing_unverified"})
        self.assertIs(found["paid_eligible"], True)

    def test_paid_eligible_false_for_agy_unavailable_and_other_refusals_on_chatgpt(self):
        for reason in ('agy_unavailable', 'opencode_go_unsupported', 'opencode_google_unsupported',
                       'opencode_chatgpt_unproved', 'opencode_timeout'):
            opencode_account._transition(self.settings, "chatgpt",
                                         lambda part, reason=reason: dict(part, failure=dict(at=NOW, reason=reason)))
            self.assertIs(self.answer(request([CHATGPT]), Unbilled(CHATGPT_PATH))["paid_eligible"], False, reason)

    def test_a_chatgpt_refusal_does_not_open_a_claude_route(self):
        opencode_account._transition(self.settings, "chatgpt",
                                     lambda part: dict(part, failure=dict(at=NOW, reason="opencode_chatgpt_unsupported")))
        self.assertIs(self.answer(request([CLAUDE]), Unbilled(CLAUDE_PATH))["paid_eligible"], False)

    def sign_in(self, family, **change):
        """Store a complete, proved, fresh account record for `family`, as the account reader writes it."""
        key, generation = "a" * 32, "b" * 32
        record = dict(key=key, generation=generation, observed_at=int(time.time()))
        opencode_account._transition(self.settings, family, lambda part: dict(
            part, identity=dict(key=key, generation=generation), account=record, failure=None, **change))

    def exhausted(self, *paths):
        source = Facts()
        source.exhausted.update(paths)
        return source

    def test_paid_eligible_false_when_a_signed_in_family_lists_no_model(self):
        self.sign_in("claude")
        found = self.answer(request([CHATGPT]), self.exhausted(CHATGPT_PATH))
        self.assertEqual((found["reason"], found["paid_eligible"]), ("no_eligible_route", False))
        # A failed (not refused) read still counts as signed in; so does a record that aged out.
        aged = dict(key="a" * 32, generation="b" * 32, observed_at=1)
        for family, change in (("claude", dict(failure=dict(at=NOW, reason="opencode_timeout"), account=None)),
                               ("claude", dict(failure=None, account=aged))):
            opencode_account._transition(self.settings, family, lambda part, change=change: dict(part, **change))
            self.assertIs(self.answer(request([CHATGPT]), self.exhausted(CHATGPT_PATH))["paid_eligible"], False)

    def test_paid_eligible_true_when_every_signed_in_family_lists_a_model(self):
        self.sign_in("claude")
        found = self.answer(request([CLAUDE, CHATGPT]), self.exhausted(CLAUDE_PATH, CHATGPT_PATH))
        self.assertIs(found["paid_eligible"], True)

    def test_a_family_the_store_never_recorded_does_not_block(self):
        found = self.answer(request([CHATGPT]), self.exhausted(CHATGPT_PATH))
        self.assertIs(found["paid_eligible"], True)
        opencode_account._transition(self.settings, "google",
                                     lambda part: dict(part, failure=dict(at=NOW, reason="opencode_google_unsupported")))
        self.assertIs(self.answer(request([CHATGPT]), self.exhausted(CHATGPT_PATH))["paid_eligible"], True)

    def test_a_google_account_with_no_listed_model_blocks(self):
        self.sign_in("google")
        found = self.answer(request([CHATGPT]), self.exhausted(CHATGPT_PATH))
        self.assertIs(found["paid_eligible"], False)

    def test_chatgpt_unsupported_needs_no_listed_openai_model(self):
        opencode_account._transition(self.settings, "chatgpt",
                                     lambda part: dict(part, failure=dict(at=NOW, reason="opencode_chatgpt_unsupported")))
        found = self.answer(request([CLAUDE]), self.exhausted(CLAUDE_PATH))
        self.assertEqual((found["state"], found["paid_eligible"]), ("no_selection", True))

    def test_paid_eligible_false_when_the_account_store_read_raises(self):
        self.sign_in("claude")
        with mock.patch.object(routing_observations, "_read", side_effect=OSError("boom")):
            self.assertIs(self.answer(request([CLAUDE, CHATGPT]), self.exhausted(CLAUDE_PATH, CHATGPT_PATH))
                          ["paid_eligible"], False)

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

    def test_paid_only_needs_no_refused_subscription_and_a_review_gets_another_lab(self):
        models = [model("openai", "gpt-6-2-sol"), model("anthropic", "claude-sonnet-5-5")]
        answer = headless.select_metered(request([models[0]]), "api", state_dir=self.root, paid_only=True)
        self.assertEqual((answer["state"], answer["route"]["route"]), ("selected", "metered-openai-api:gpt-6-2-sol"))
        for author, other in (("anthropic/claude-sonnet-5-5", "openai"), ("openai/gpt-6-2-sol", "anthropic")):
            found = dict(request(models), work_kind="review", reviewing=author)
            answer = headless.select_metered(found, "api", state_dir=self.root, paid_only=True)
            self.assertEqual((answer["state"], answer["route"]["provider"], answer["reviewer_independent"]), ("selected", other, True))

    def test_a_stored_chatgpt_sign_in_keeps_the_openai_api_shut_with_paid_only(self):
        found = request([model("openai", "gpt-6-2-sol")])
        with mock.patch.object(headless.routing_observations, "signed_in_families", return_value=frozenset({"chatgpt"})):
            answer = headless.select_metered(found, "api", state_dir=self.root, paid_only=True)
        self.assertEqual(answer["reason"], "no_models")
        opencode_account._transition(self.settings, "chatgpt",
                                     lambda part: dict(part, failure=dict(at=NOW, reason="opencode_timeout")))
        self.assertEqual(headless.select_metered(found, "api", state_dir=self.root, paid_only=True)["state"], "selected")
        both = request([model("openai", "gpt-6-2-sol"), model("anthropic", "claude-sonnet-5-5")])
        with mock.patch.object(headless.routing_observations, "signed_in_families", side_effect=ValueError):
            answer = headless.select_metered(both, "api", state_dir=self.root, paid_only=True)
        self.assertEqual((answer["state"], answer["route"]["provider"]), ("selected", "anthropic"))

    def test_metered_google_counts_with_paid_only_alone(self):
        state = self.root / "google"
        state.mkdir(mode=0o700)
        rows = body(("google/gemini-4-neon", 30, 4, 20, 61.4), *fillers(61.4))
        self.assertEqual(scores.refresh(state, [], NOW, fetch=Fetch(rows)), "stored")
        found = request([model("google", "gemini-4-neon")])
        self.assertEqual(headless.select_metered(found, "api", state_dir=state)["reason"], "no_models")
        answer = headless.select_metered(found, "api", state_dir=state, paid_only=True)
        self.assertEqual((answer["state"], answer["route"]["route"], answer["billing"]),
                         ("selected", "metered-google-api:gemini-4-neon", "metered"))

    def test_metered_answer_marks_billing_and_tier(self):
        found = request([model("openrouter", "openai/gpt-6-2-sol")])
        answer = headless.select_metered(found, "aggregator", state_dir=self.root)
        self.assertEqual((answer["state"], answer["billing"], answer["paid_tier"]), ("selected", "metered", "aggregator"))
        self.assertEqual(answer["route"]["billing_class"], "metered")
        self.assertIs(answer["spend_permit"], False)
        self.assertEqual(headless.select_metered(found, "api", state_dir=self.root)["reason"], "no_models")


if __name__ == "__main__":
    unittest.main()
