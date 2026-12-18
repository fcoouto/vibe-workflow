"""Protect ranked selection, caller-owned classification and the no-launch boundary."""
import contextlib
import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import time
import unittest

from runtime.selection import routing
from runtime.selection import routing_paths
from runtime.plans.antigravity import route as antigravity
from runtime.plans.chatgpt import limit as chatgpt_limit
from runtime.selection import council, feedback, review, scores, selector, usage_balance
from runtime.plans.claude import catalog as native_catalog
from runtime.accounts import opencode_account, routing_observations, subscription_billing
from unittest import mock
try:
    from runtime.selection.selector import select
except ImportError:
    select = None


PATHS = ["opencode-claude-subscription", "opencode-chatgpt-subscription", "opencode-go-subscription"]


class Facts:
    def __init__(self):
        self.calls = []
        self.states = {}
        self.exhausted = set()
        self.change = False
        self.reads = {}

    def acquire_billing(self, routes, now):
        self.calls.append(("acquire", len(routes)))

    def billing(self, route, now):
        path = route["path"]
        self.reads[path] = self.reads.get(path, 0) + 1
        extra = self.states.get(path, {})
        return dict(producer="invented:" + ("changed" if self.change and self.reads[path] > 1 else "first"),
                    path=path, account=route["account"], pool=route["pool"],
                    observed_at=now, valid_until=now + 900, paid_crossover="provider_blocked", **extra)

    def quota(self, route, now):
        return "quota_exhausted" if route["path"] in self.exhausted else None


class RecheckFacts(Facts):
    def __init__(self, *, published_elsewhere=False):
        super().__init__()
        self.exhausted.add(PATHS[1])
        self.rechecks = []
        self.published_elsewhere = published_elsewhere

    def quota_recheck_key(self, route):
        return route["path"] if route["path"] == PATHS[1] else None

    def recheck_quota(self, route, *, marker, deadline, cancelled):
        self.rechecks.append(route["route"])
        self.exhausted.remove(PATHS[1])
        return not self.published_elsewhere


class DueRecheckFacts(RecheckFacts):
    """A paused ChatGPT source that also answers whether its background usage read is due."""
    def __init__(self, *, due=True, revisable=True):
        super().__init__()
        self.due, self.due_reads, self.revisable = due, [], revisable

    def chatgpt_pause_revisable(self, now):
        return self.revisable

    def usage_refresh_due(self, route, now):
        self.due_reads.append((route["route"], route.get("account_marker")))
        return self.due


NOW = 2_000_000
TASK = dict(files="1-2", spec="exact", risk="reversible")


def iso(second):
    """An epoch second as the UTC ISO-8601 text returned by `agy usage`."""
    return datetime.fromtimestamp(second, timezone.utc).isoformat().replace("+00:00", "Z")


def body(*rows):
    data = [dict(id=name, created=made, pricing=dict(prompt=str(i * 1e-6), completion=str(o * 1e-6)),
                 benchmarks=dict(artificial_analysis=dict(intelligence_index=score)))
            for name, made, i, o, score in rows]
    return json.dumps(dict(data=data)).encode()


def fillers(anchor):
    """Five catalog entries from labs no test routes, all at `anchor`. Under the five-version rule they keep the anchor at
    the third lab's best that the fixture was built around. They are never candidates, so they cannot be picked."""
    return [(f"filler{n}/filler-model-{n}", 1, 0.1, 0.5, anchor) for n in range(5)]


BODY = body(("anthropic/claude-opus-5-5", 10, 5, 25, 80), ("anthropic/claude-sonnet-5-5", 20, 3, 15, 76),
            ("anthropic/claude-haiku-5-5", 30, 1, 5, 50), ("openai/gpt-6-2-sol", 40, 3, 15, 78),
            ("openai/gpt-6-3-sol", 50, 3, 15, None))
BODY3 = body(("anthropic/claude-fable-5-2", 10, 8, 40, 64.6), ("openai/gpt-6-2-astra", 20, 8, 40, 62.1),
             ("google/gemini-4-neon", 30, 4, 20, 61.4), ("anthropic/claude-haiku-5-5", 40, 0.1, 0.5, 36.5),
             ("z-ai/glm-5-3-flash", 50, 0.03, 0.11, 27.8), *fillers(61.4))


# Anchor 61.4 (third lab). glm-5.3-flash is the cheap 34.8 candidate, kimi-x-1 the pricier 40.
FEEDBACK_BODY = body(("anthropic/claude-fable-5-2", 10, 8, 40, 64.6), ("openai/gpt-6-2-astra", 20, 8, 40, 62.1),
                     ("google/gemini-4-neon", 30, 4, 20, 61.4), ("z-ai/glm-5-3-flash", 40, 0.1, 0.5, 34.8),
                     ("moonshot/kimi-x-1", 50, 3, 15, 40), *fillers(61.4))


def model(provider, name, **extra):
    return dict(dict(provider=provider, id=name, model=None, family=None, variants=["low", "high"],
                     context=None, released=5), **extra)


class StampedFacts(Facts):
    """Like the real readers: acquisition takes time and stamps facts with the clock after it."""
    def __init__(self, clock):
        super().__init__()
        self.clock, self.acquired = clock, None

    def acquire_billing(self, routes, now):
        super().acquire_billing(routes, now)
        self.clock[0] += 5
        self.acquired = int(time.time())

    def billing(self, route, now):
        # opencode_account._account's check: facts from after `now` are not fresh.
        return super().billing(route, self.acquired) if 0 <= now - self.acquired <= 900 else None


class Fetch:
    def __init__(self, raw=BODY):
        self.raw, self.calls = raw, []

    def __call__(self, timeout):
        self.calls.append(timeout)
        if self.raw is None:
            raise OSError("down")
        return self.raw


class SelectionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.source = Facts()
        self.fetch = Fetch()
        self.models = [model("claude-agent", "claude-opus-5-5"), model("claude-agent", "claude-sonnet-5-5"),
                       model("openai", "gpt-6-2-sol")]

    def request(self, **extra):
        return dict(dict(v=2, work_kind="review", task=dict(TASK), models=self.models), **extra)

    def run_select(self, request=None, now=NOW, fetch=None):
        return select(request or self.request(), state_dir=self.root, source=self.source,
                      fetch=fetch or self.fetch, now=now)

    def warm(self):
        self.assertEqual(scores.refresh(self.root, [], NOW, fetch=self.fetch), "stored")
        self.fetch.calls.clear()

    def test_chatgpt_recheck_reconsiders_the_same_pick_even_when_another_worker_published(self):
        self.warm()
        for concurrent in (False, True):
            with self.subTest(concurrent=concurrent):
                self.source = RecheckFacts(published_elsewhere=concurrent)
                result = self.run_select(self.request(models=self.models[2:]))
                self.assertEqual(result["state"], "selected")
                self.assertEqual(result["route"]["provider"], "openai")
                self.assertEqual(self.source.rechecks, [PATHS[1] + ":gpt-6-2-sol"])
                self.assertEqual(self.source.calls, [("acquire", 1)])
                self.assertFalse(result["spend_permit"])
                self.assertEqual(self.fetch.calls, [])

    def test_chatgpt_recheck_can_supply_a_missing_independent_reviewer(self):
        self.warm()
        self.source = RecheckFacts()
        result = self.run_select(self.request(reviewing="claude-agent/claude-opus-5-5"))
        self.assertIs(result["reviewer_independent"], True)
        self.assertEqual(result["route"]["provider"], "openai")
        self.assertEqual(len(self.source.rechecks), 1)

    def test_future_adapter_uses_default_policy_to_fill_an_independent_review_gap(self):
        self.warm()
        source = self.source
        source.exhausted.add(PATHS[0])
        seen = []

        def recheck(route, *, marker, deadline, cancelled):
            seen.append((route["account_marker"], marker, cancelled()))
            source.exhausted.remove(PATHS[0])

        source.quota_recheck_key = lambda route: "future-client-claude" if route["path"] == PATHS[0] else None
        source.recheck_quota = recheck
        result = self.run_select(self.request(reviewing="openai/gpt-6-2-sol"))
        self.assertEqual(result["route"]["provider"], "claude-agent")
        self.assertTrue(result["reviewer_independent"])
        self.assertEqual(seen, [(result["route"]["account_marker"], result["route"]["account_marker"], False)])

    def test_quota_rechecks_share_one_deadline_across_plans_and_aliases(self):
        routes = list(routing_paths.routes(self.models))
        source = self.source
        source.exhausted.update((PATHS[0], PATHS[1]))
        source.quota_recheck_key = lambda route: route["path"]
        clock, attempts = [100.0], []

        def recheck(route, *, marker, deadline, cancelled):
            self.assertEqual(marker, route["account_marker"])
            self.assertEqual(deadline, 110.0)
            attempts.append(route["path"])
            if route["path"] == PATHS[0]:
                clock[0] += 4
            else:
                clock[0] += 3  # credential and workspace checks
                self.assertEqual(deadline - clock[0], 3.0)
                source.exhausted.remove(route["path"])

        source.recheck_quota = recheck
        paused = []
        routing_observations.eligible(routes, source, NOW, paused=paused)
        with mock.patch("time.monotonic", side_effect=lambda: clock[0]):
            kept = routing_observations.reconsider_quota(
                source, paused, paused, lambda: NOW, needs_more=lambda items: int(not items))
        self.assertEqual(attempts, PATHS[:2])
        self.assertEqual([item["path"] for item in kept], [PATHS[1]])

    def test_go_gets_only_the_decision_time_left_after_claude(self):
        routes = list(routing_paths.routes([model("claude-agent", "opus"), model("opencode-go", "glm-5.3-flash")]))
        for claude_seconds, expected in ((4.0, PATHS[::2]), (10.0, PATHS[:1])):
            with self.subTest(claude_seconds=claude_seconds):
                source = Facts()
                source.exhausted.update(PATHS[::2])
                source.quota_recheck_key = lambda route: route["path"]
                clock, attempts = [100.0], []

                def recheck(route, *, deadline, **kwargs):
                    attempts.append(route["path"])
                    if route["path"] == PATHS[0]:
                        clock[0] += claude_seconds
                    else:
                        self.assertEqual(deadline - clock[0], 6.0)
                        source.exhausted.remove(route["path"])

                source.recheck_quota = recheck
                paused = []
                routing_observations.eligible(routes, source, NOW, paused=paused)
                with mock.patch("time.monotonic", side_effect=lambda: clock[0]):
                    reopened = routing_observations.reconsider_quota(
                        source, paused, paused, lambda: NOW, needs_more=lambda items: int(not items))
                self.assertEqual(attempts, expected)
                self.assertEqual([item["path"] for item in reopened], expected[1:])

    def test_a_near_floor_recovery_does_not_skip_the_qualifying_plan(self):
        source = self.source
        source.exhausted.update((PATHS[1], PATHS[2]))
        source.quota_recheck_key = lambda route: route["path"]
        attempts = []

        def recheck(route, **kw):
            attempts.append(route["path"])
            source.exhausted.remove(route["path"])

        source.recheck_quota = recheck
        self.fetch = Fetch(body(("anthropic/claude-fable-5-2", 10, 8, 40, 64.6),
                                ("openai/gpt-6-2-astra", 20, 8, 40, 62.1),
                                ("google/gemini-4-neon", 30, 4, 20, 61.4),
                                ("anthropic/claude-haiku-5-5", 40, 0.1, 0.5, 25),
                                ("z-ai/glm-5-3-flash", 50, 0.03, 0.11, 60), *fillers(61.4)))
        self.warm()
        models = [model("claude-agent", "claude-haiku-5-5"), model("openai", "gpt-6-2-astra"),
                  model("opencode-go", "glm-5.3-flash")]
        result = self.run_select(self.request(work_kind="planning", models=models, task=dict(TASK, risk="critical")))
        self.assertIn(PATHS[1], attempts)
        self.assertFalse(result["below_level"])

    def test_chatgpt_recheck_only_trades_a_below_level_fallback_for_a_qualifying_route(self):
        models = [model("claude-agent", "claude-haiku-5-5"), model("openai", "gpt-6-2-astra")]
        request = self.request(work_kind="planning", models=models, task=dict(TASK, risk="critical"))
        root = self.root
        for gpt, expected in ((62.1, "openai"), (30, "claude-agent")):
            with self.subTest(gpt=gpt):
                self.root = root / str(gpt)
                self.root.mkdir(mode=0o700)
                self.source = RecheckFacts()
                self.fetch = Fetch(body(("anthropic/claude-fable-5-2", 10, 8, 40, 64.6),
                                        ("openai/gpt-6-2-astra", 20, 8, 40, gpt),
                                        ("google/gemini-4-neon", 30, 4, 20, 61.4),
                                        ("moonshot/kimi-x-1", 35, 3, 15, 59),
                                        ("anthropic/claude-haiku-5-5", 40, 0.1, 0.5, 25),
                                        *fillers(61.4 if gpt > 61.4 else 59)))  # third lab: gpt above 61.4, else 59
                self.warm()
                result = self.run_select(request)
                self.assertEqual(result["route"]["provider"], expected)
                self.assertEqual(result["below_level"], expected == "claude-agent")
                self.assertEqual(len(self.source.rechecks), int(expected == "openai"))

    def test_chatgpt_recheck_needs_a_route_that_could_meet_an_unmet_requirement(self):
        self.warm()
        for request in (self.request(),
                        self.request(models=self.models[2:], constraints={"excluded_models": ["gpt-6-2-sol"]}),
                        self.request(models=[dict(self.models[2], context=5)], task=dict(TASK, context_tokens=10))):
            with self.subTest(request=request):
                self.source = RecheckFacts()
                self.run_select(request)
                self.assertEqual(self.source.rechecks, [])
        self.source = RecheckFacts()
        self.source.exhausted.clear()
        self.assertEqual(self.run_select(self.request(models=self.models[2:]))["state"], "selected")
        self.assertEqual(self.source.rechecks, [])
        self.source = RecheckFacts()
        self.source.billing = lambda route, now: None
        self.assertEqual(self.run_select(self.request(models=self.models[2:]))["reason"], "no_eligible_route")
        self.assertEqual(self.source.rechecks, [])

    def test_a_paused_chatgpt_route_the_pick_does_not_need_asks_for_a_background_read(self):
        """An early plan reset must be noticed even while other plans cover every pick: no inline recheck runs, so
        a due background read is requested for the paused route's own binding."""
        self.warm()
        paused = PATHS[1] + ":gpt-6-2-sol"
        for due in (True, False):
            with self.subTest(due=due):
                source = self.source = DueRecheckFacts(due=due)
                result = self.run_select()
                self.assertEqual((result["state"], result["route"]["provider"]), ("selected", "claude-agent"))
                self.assertEqual(source.rechecks, [])
                self.assertIn(dict(route=paused, reason="quota_exhausted"), result["excluded"])
                self.assertEqual([route for route, _ in source.due_reads], [paused])
                self.assertIsInstance(source.due_reads[0][1], str)  # asked for the paused binding's marker
                self.assertEqual(result.get("usage_refresh"), ["chatgpt"] if due else None)
        source = self.source = DueRecheckFacts()
        result = self.run_select(self.request(constraints={"excluded_models": ["gpt-6-2-sol"]}))
        self.assertNotIn("usage_refresh", result)  # a route the caller excluded is never read for
        self.assertEqual(source.due_reads, [])
        source = self.source = DueRecheckFacts(revisable=False)
        self.assertNotIn("usage_refresh", self.run_select())  # a fallback pause: no batch could end it
        self.assertEqual(source.due_reads, [])

    def test_chatgpt_recheck_still_refuses_a_new_limit_at_final_confirmation(self):
        self.warm()
        source = self.source = RecheckFacts()
        after = []
        quota = source.quota

        def renewed(route, now):
            if source.rechecks:
                after.append(now)
                if len(after) > 1:
                    return "quota_exhausted"
            return quota(route, now)

        source.quota = renewed
        result = self.run_select(self.request(models=self.models[2:]))
        self.assertEqual(len(source.rechecks), 1)
        self.assertIsNone(result["route"])
        self.assertEqual(result["excluded"], [dict(route=PATHS[1] + ":gpt-6-2-sol", reason="quota_exhausted")])

    def test_selects_cheapest_qualifying_and_two_alternatives(self):
        result = self.run_select()
        self.assertEqual(result["state"], "selected")
        self.assertEqual(result["level"], 2)
        self.assertEqual(result["route"]["model"], "gpt-6-2-sol")
        self.assertEqual(result["route"]["provider"], "openai")
        self.assertEqual((result["route"]["effort"], result["route"]["score"], result["route"]["price"],
                          result["route"]["score_source"], result["route"]["paid_overflow"]),
                         ("high", 78.0, 6.0, "openrouter", "blocked"))
        self.assertEqual([item["model"] for item in result["alternatives"]],
                         ["claude-sonnet-5-5", "claude-opus-5-5"])
        self.assertEqual(result["attribution"], "Scores: Artificial Analysis via OpenRouter")
        self.assertIs(result["below_level"], False)
        for field in ("admission", "reservation", "spend_permit"):
            self.assertIs(result[field], False)

    def test_estimated_hours_of_four_or_more_raise_effort_one_step(self):
        self.models = [model(provider, name, variants=["low", "medium", "high", "xhigh"])
                       for provider, name in (("claude-agent", "claude-opus-5-5"),
                                              ("claude-agent", "claude-sonnet-5-5"), ("openai", "gpt-6-2-sol"))]
        self.warm()
        short = self.run_select(self.request(work_kind="review"))
        self.assertEqual(short["route"]["effort"], "high")
        long = self.run_select(self.request(work_kind="review", task=dict(TASK, estimate_agentic_effort_hours=6)))
        self.assertEqual(long["route"]["effort"], "xhigh")
        edge = self.run_select(self.request(work_kind="review", task=dict(TASK, estimate_agentic_effort_hours=4)))
        self.assertEqual((edge["route"]["effort"], edge["size_group"]), ("xhigh", "long"))
        under = self.run_select(self.request(work_kind="review", task=dict(TASK, estimate_agentic_effort_hours=3.9)))
        self.assertEqual((under["route"]["effort"], under["size_group"]), ("high", "short"))
        writing = self.run_select(self.request(work_kind="writing"))
        self.assertEqual((writing["level"], writing["route"]["effort"]), (1, "medium"))

    def test_huge_hour_estimate_is_invalid_request_not_an_exception(self):
        self.warm()
        for bad in (10**400, -10**400, float('nan')):
            result = self.run_select(self.request(task=dict(TASK, estimate_agentic_effort_hours=bad)))
            self.assertEqual((result["state"], result["reason"]), ("blocked", "invalid_request"))

    def test_cheap_model_below_the_bar_is_not_picked(self):
        self.fetch = Fetch(BODY3)
        result = self.run_select(self.request(work_kind="implementation", models=[
            model("opencode-go", "glm-5.3-flash"), model("opencode-go", "claude-haiku-5-5")]))
        self.assertEqual(result["route"]["model"], "claude-haiku-5-5")
        self.assertIs(result["below_level"], False)
        self.assertNotIn("glm-5.3-flash", [item["model"] for item in result["alternatives"]])

    def test_nothing_at_the_level_returns_the_strongest_marked(self):
        self.fetch = Fetch(BODY3)
        result = self.run_select(self.request(work_kind="implementation",
                                              models=[model("opencode-go", "glm-5.3-flash")]))
        self.assertEqual((result["state"], result["route"]["model"], result["below_level"], result["level"]),
                         ("selected", "glm-5.3-flash", True, 1))

    def test_constraints_leaving_only_low_candidates_fall_back(self):
        self.fetch = Fetch(BODY3)
        result = self.run_select(self.request(work_kind="implementation", constraints=dict(
            excluded_models=["claude-haiku-5-5"]), models=[model("opencode-go", "glm-5.3-flash"),
                                                           model("opencode-go", "claude-haiku-5-5")]))
        self.assertEqual((result["state"], result["route"]["model"], result["below_level"]),
                         ("selected", "glm-5.3-flash", True))

    def test_below_level_recheck_failure_keeps_the_empty_reason(self):
        self.fetch = Fetch(BODY3)
        self.source.change = True
        result = self.run_select(self.request(work_kind="implementation",
                                              models=[model("opencode-go", "glm-5.3-flash")]))
        self.assertEqual((result["state"], result["reason"], result["route"], result["below_level"]),
                         ("no_selection", "no_eligible_route", None, False))

    def test_failed_recheck_never_leaves_an_unmarked_below_bar_pick(self):
        class OnePath(Facts):
            def billing(self, route, now):
                fact = super().billing(route, now)
                if route["path"] == "opencode-claude-subscription" and self.reads[route["path"]] > 1:
                    fact["producer"] = "invented:changed"
                return fact
        self.source = OnePath()
        self.fetch = Fetch(body(("openai/gpt-6-2-sol", 10, 3, 15, 80), ("google/gemini-4-neon", 20, 3, 15, 70),
                                ("anthropic/claude-opus-5-5", 30, 4, 20, 60), ("z-ai/glm-5-3-flash", 40, 0.1, 0.5, 59),
                                 *fillers(60)))
        result = self.run_select(self.request(task=dict(files="1-2", spec="exact", risk="critical"), models=[
            model("claude-agent", "claude-opus-5-5"), model("opencode-go", "glm-5.3-flash")]))
        self.assertEqual((result["state"], result["route"], result["below_level"], result["level"]),
                         ("no_selection", None, False, 3))

    def test_a_qualifying_route_is_confirmed_past_three_near_picks(self):
        self.fetch = Fetch(body(("openai/gpt-6-2-sol", 10, 3, 15, 80), ("google/gemini-4-neon", 20, 3, 15, 70),
                                ("anthropic/claude-opus-5-5", 30, 4, 20, 60), ("z-ai/glm-5-3-flash", 40, 0.1, 0.5, 59),
                                ("z-ai/glm-5-3-air", 50, 0.1, 0.5, 59), ("z-ai/glm-5-3-lite", 60, 0.1, 0.5, 59),
                                *fillers(60)))
        result = self.run_select(self.request(task=dict(files="1-2", spec="exact", risk="critical"), models=[
            model("claude-agent", "claude-opus-5-5"), model("opencode-go", "glm-5.3-flash"),
            model("opencode-go", "glm-5.3-air"), model("opencode-go", "glm-5.3-lite")]))
        picks = [result["route"]] + result["alternatives"]
        self.assertEqual((result["state"], result["below_level"], len(picks)), ("selected", False, 3))
        self.assertIn("claude-opus-5-5", [item["model"] for item in picks])

    def test_only_openrouter_scores_fall_back_without_an_anchor(self):
        self.fetch = Fetch(body(("openrouter/openai/gpt-6-2-sol", 10, 3, 15, 78)))
        result = self.run_select(self.request(work_kind="implementation",
                                              models=[model("opencode-go", "gpt-6-2-sol")]))
        self.assertEqual((result["state"], result["reason"], result["below_level"]), ("selected", None, True))
        self.assertEqual(result["route"]["model"], "gpt-6-2-sol")

    def test_live_facts_stamped_after_the_clock_was_first_read_stay_eligible(self):
        clock = [NOW]
        self.source = StampedFacts(clock)
        with mock.patch.object(selector.time, "time", lambda: clock[0]):
            result = self.run_select(now=None)
        self.assertEqual((result["state"], result["reason"]), ("selected", None), result.get("excluded"))

    def test_first_run_fetches_once_without_a_first_fetch_flag(self):
        first = self.run_select()
        self.assertEqual(self.fetch.calls, [scores.FIRST_TIMEOUT])
        self.assertNotIn("refresh", first)
        self.assertNotIn("first_fetch", first)
        second = self.run_select()
        self.assertEqual(len(self.fetch.calls), 1)
        self.assertNotIn("first_fetch", second)

    def test_first_run_failure_is_scores_unavailable(self):
        self.fetch.raw = None
        for _ in range(2):
            result = self.run_select()
            self.assertEqual((result["state"], result["reason"], result["route"]),
                             ("no_selection", "scores_unavailable", None))
        self.assertEqual(len(self.fetch.calls), 1)

    def test_refresh_due_is_reported_not_performed(self):
        self.warm()
        result = self.run_select(now=NOW + 8 * 86400)
        self.assertEqual(result["state"], "selected")
        self.assertEqual(result["refresh"], dict(wanted=[]))
        self.assertEqual(self.fetch.calls, [])

    def test_claude_alias_maps_through_native_catalog(self):
        native_catalog.store_snapshot(self.root / "router.json", "claude-code", dict(
            binding=dict(client_version="1", connection="c", controls="x"),
            models=[dict(alias="sonnet", resolved="claude-sonnet-5-5", efforts=[])]))
        result = self.run_select(self.request(models=[model("claude-agent", "sonnet")]))
        self.assertEqual((result["route"]["model"], result["route"]["score"], result["route"]["score_source"]),
                         ("sonnet", 76.0, "openrouter"))

    def test_old_haiku_never_borrows_from_the_newer_one(self):
        # Live: both report released 0 and tied on borrowed score and price; route order picked the old one.
        native_catalog.store_snapshot(self.root / "router.json", "claude-code", dict(
            binding=dict(client_version="1", connection="c", controls="x"),
            models=[dict(alias="haiku", resolved="claude-haiku-5-5", efforts=[])]))
        result = self.run_select(self.request(work_kind="implementation", models=[
            model("claude-agent", "haiku", released=0), model("claude-agent", "claude-haiku-4-5-20251001", released=0)]))
        self.assertEqual((result["state"], result["level"], result["route"]["model"], result["route"]["score_source"]),
                         ("selected", 1, "haiku", "openrouter"))
        self.assertEqual(result["alternatives"], [])
        self.assertIn(dict(route="opencode-claude-subscription:claude-haiku-4-5-20251001", reason="unscored"),
                      result["excluded"])

    def test_unscored_without_family_is_excluded(self):
        self.models.append(model("opencode-go", "mystery-model"))
        result = self.run_select()
        self.assertIn(dict(route="opencode-go-subscription:mystery-model", reason="unscored"), result["excluded"])
        self.assertEqual(result["state"], "selected")

    def test_family_score_is_borrowed(self):
        result = self.run_select(self.request(models=[model("openai", "gpt-6-3-sol")]))
        self.assertEqual((result["route"]["score"], result["route"]["score_source"]), (78.0, "family"))

    def test_duplicate_routes_appear_once(self):
        self.models.append(dict(self.models[0]))
        result = self.run_select()
        routes = [result["route"]] + result["alternatives"]
        self.assertEqual(len({item["route"] for item in routes}), len(routes))

    def test_context_and_constraints_only_narrow(self):
        self.models[2] = model("openai", "gpt-6-2-sol", context=500)
        result = self.run_select(self.request(task=dict(TASK, context_tokens=600)))
        self.assertIn(dict(route="opencode-chatgpt-subscription:gpt-6-2-sol", reason="context_limit"),
                      result["excluded"])
        self.assertEqual(result["route"]["model"], "claude-sonnet-5-5")
        result = self.run_select(self.request(constraints=dict(excluded_models=["claude-sonnet-5-5"])))
        self.assertIn(dict(route="opencode-claude-subscription:claude-sonnet-5-5", reason="constraint"),
                      result["excluded"])
        everything = ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6-2-sol"]
        result = self.run_select(self.request(constraints=dict(excluded_models=everything)))
        self.assertEqual((result["state"], result["reason"], {e["reason"] for e in result["excluded"]}),
                         ("no_selection", "no_recommendation", {"constraint"}))

    def included(self, entries, excluded=(), **kw):
        return self.run_select(self.request(constraints=dict(included_models=entries, excluded_models=list(excluded)), **kw))

    def test_inclusion_is_a_union_with_route_exclusions(self):
        native = dict(self.models[0], name="Bright Bird 5.5")
        copy = dict(model("opencode-go", "org/alias"), model=native["id"], name="Alias")
        for models in ([native, copy, self.models[1]], [copy, self.models[1], native]):
            for entry in ("BRIGHT_bird", "Bright Bird 5.5", native["id"], "alias"):
                result = self.included([entry, entry, "missing"], ["claude-agent/" + native["id"] + "#high", "absent"],
                                       models=models)
                self.assertEqual(result["state"], "selected", result)
                self.assertEqual(result["route"]["provider"], "opencode-go")
                self.assertEqual(result["alternatives"], [])
                self.assertEqual(result["unmatched_included"], ["missing"])
                self.assertEqual(result["unmatched"], ["absent"])
                self.assertFalse(any(result[k] for k in ("admission", "reservation", "spend_permit")))
            result = self.included(["Bright Bird"], ["opencode-go/org/alias#low"], models=models)
            self.assertEqual((result["route"]["provider"], result["alternatives"]), ("claude-agent", []))
            self.assertIsNone(self.included(["opencode-go/org/alias"], ["opencode-go/org/alias"], models=models)["route"])
        self.assertEqual(len(self.fetch.calls), 1)

    def test_inclusion_keeps_distinct_organizations_separate(self):
        ident = self.models[2]["id"]
        rows = [model("opencode-go", org + "/" + ident) for org in ("first", "second")]
        ref = "opencode-go/first/" + ident
        self.assertIsNone(self.included([ref], [ref], models=rows)["route"])
        self.assertEqual(self.included([ident], models=rows)["reason"], "ambiguous_model")

    def test_failed_provider_ref_does_not_exclude_a_namespaced_copy(self):
        native = self.models[2]
        ref = "openai/" + native["id"]
        rows = [native, model("opencode-go", ref)]
        answer = self.included([native["id"]], [ref], models=rows)
        self.assertEqual(answer["state"], "selected", answer)
        self.assertEqual(answer["route"]["provider"], "opencode-go")
        # Discovery can lose the failed subscription before the next request.
        answer = self.included([native["id"]], [ref], models=rows[1:])
        self.assertEqual(answer["state"], "selected", answer)
        self.assertEqual(answer["unmatched"], [ref])

    def test_agy_effort_is_named_by_hash_within_its_variants(self):
        ident = self.models[0]["id"]
        rows = ag_models(ident + "-low", ident + "-high")
        answer = self.included(["agy-client/" + ident + "#low"], models=rows)
        self.assertEqual((answer["state"], answer["route"]["effort"]), ("selected", "low"))
        self.assertEqual(self.included(["agy-client/" + ident + "#xhigh"], models=rows)["reason"], "unsupported_effort")
        self.assertEqual(self.included(["agy-client/" + ident + "-low"], models=rows)["reason"], "model_not_found")

    def test_versionless_agy_effort_keeps_and_rejects_conflict(self):
        ident = self.models[0]["id"]
        rows = ag_models(ident + "-low")
        self.assertEqual(self.included(["agy-client/claude-opus#low"], models=rows)["route"]["effort"], "low")
        self.assertEqual(self.included(["agy-client/claude-opus#high"], models=rows)["reason"], "unsupported_effort")

    def test_inclusion_does_not_guess_versions_labs_or_partial_names(self):
        versions = [model("openai", f"bright-{n}-bird") for n in range(1, 7)]
        self.source.exhausted.add(PATHS[1])
        for given in (versions, versions[::-1]):
            answer = self.included(["bright bird", self.models[0]["id"]], models=given + self.models)
            self.assertEqual((answer["reason"], answer["route"]), ("ambiguous_model", None))
            self.assertEqual(answer["candidates"], [f"openai/bright-{n}-bird" for n in range(1, 6)])
        for entry in ("bright 7 bird", "bird", "unknown/bright-1-bird"):
            self.assertEqual(self.included([entry], models=versions)["reason"], "model_not_found")
        clash = [model(provider, "same") for provider in ("openai", "claude-agent", "opencode-go")]
        self.assertEqual(self.included(["same"], models=clash)["reason"], "ambiguous_model")
        held = [model("openai", "bright-1-bird"), model("claude-agent", "bright-2-bird")]
        self.assertEqual(self.included(["bright bird"], models=held)["reason"], "ambiguous_model")

    def test_inclusion_efforts_and_provider_are_never_dropped(self):
        ident = self.models[0]["id"]
        rows = [dict(self.models[0], variants=["quick", "slow", "high"]), *ag_models(ident + "-low")]
        answer = self.included([ident + "#slow", ident + "#quick", ident + "#missing"], models=rows)
        self.assertEqual(answer["state"], "selected", answer)
        self.assertEqual((answer["route"]["effort"], answer["alternatives"]), ("slow", []))
        self.assertEqual(answer["unmatched_included"], [ident + "#missing"])
        answer = self.included([ident + "#slow", "claude-agent/" + ident, "agy-client/" + ident + "#low"], models=rows)
        self.assertEqual({r["provider"]: r["effort"] for r in [answer["route"], *answer["alternatives"]]},
                         {"claude-agent": "high", "agy-client": "low"})
        self.assertEqual(self.included(["agy-client/" + ident + "#high"], models=rows)["reason"], "unsupported_effort")
        self.source.exhausted.add(PATHS[0])
        result = self.included([ident + "#high"], models=rows)
        self.assertEqual((result["reason"], result["excluded"][0]["reason"]), ("no_eligible_route", "quota_exhausted"))

    def test_inclusion_keeps_excluded_and_unrequested_pauses_out_of_recovery(self):
        self.source = DueRecheckFacts()
        for entries, excluded in ((["unknown"], []), ([self.models[2]["id"]], ["openai/gpt-6-2-sol#high"])):
            result = self.included(entries, excluded)
            self.assertEqual(result["state"], "no_selection")
            self.assertNotIn("usage_refresh", result)
        self.assertEqual(self.source.rechecks, [])
        self.assertEqual(self.included([self.models[2]["id"]])["route"]["provider"], "openai")
        self.assertEqual(len(self.source.rechecks), 1)

    def test_inclusion_reports_only_in_scope_failures(self):
        self.fetch = Fetch(body(("anthropic/other", 10, 1, 1, 62), ("openai/blank", 20, 1, 1, None)))
        outsider = model("claude-agent", "other")
        rows = [model("openai", "blank"), model("opencode-go", "blank"), outsider]
        self.assertEqual(self.included(["blank"], models=rows)["reason"], "unscored")
        self.assertEqual(self.included(["unlisted"], models=[model("openai", "unlisted"),
                                                           model("opencode-go", "unlisted"), outsider])["reason"], "unscored")
        target = dict(outsider, context=10)
        result = self.included(["other"], models=[target, *self.models], task=dict(TASK, context_tokens=20))
        self.assertEqual((result["route"], result["excluded"][0]["reason"]), (None, "context_limit"))
        self.source.states[PATHS[1]] = dict(unverified=True)
        result = self.included(["blank"], models=[rows[0], outsider])
        self.assertEqual((result["route"], result["excluded"][0]["reason"]), (None, "billing_unverified"))

    def test_inclusion_missing_price_never_substitutes_an_outsider(self):
        data = json.loads(BODY)
        del data["data"][0]["pricing"]
        self.fetch = Fetch(json.dumps(data).encode())
        self.assertEqual(self.included([self.models[0]["id"]])["reason"], "unscored")

    def test_excluded_models_matches_every_format(self):
        self.fetch = Fetch(FEEDBACK_BODY)
        glm = model("opencode-go", "glm-5.3-flash")
        request = self.request(work_kind="implementation", models=[glm, model("opencode-go", "kimi-x-1")])
        self.assertEqual(self.run_select(request)["route"]["route"], "opencode-go-subscription:glm-5.3-flash")
        for entry in ("glm-5.3-flash", "opencode-go/glm-5.3-flash#high", "opencode-go-subscription:glm-5.3-flash",
                      "glm-5-3-flash"):
            with self.subTest(entry=entry):
                result = self.run_select(self.request(work_kind="implementation", models=[glm, model(
                    "opencode-go", "kimi-x-1")], constraints=dict(excluded_models=[entry])))
                self.assertEqual((result["state"], result["route"]["model"], "unmatched" in result),
                                 ("selected", "kimi-x-1", False))
                self.assertIn(dict(route="opencode-go-subscription:glm-5.3-flash", reason="constraint"),
                              result["excluded"])

    def test_unmatched_entries_are_reported_once_in_request_order(self):
        result = self.run_select(self.request(constraints=dict(
            excluded_models=["nope", "claude-sonnet-5-5", "nope", "also-nope"])))
        self.assertEqual(result["state"], "selected")
        self.assertEqual(result["unmatched"], ["nope", "also-nope"])

    def test_unmatched_is_absent_when_every_entry_matches(self):
        result = self.run_select(self.request(constraints=dict(excluded_models=["claude-sonnet-5-5"])))
        self.assertNotIn("unmatched", result)

    def test_unmatched_is_reported_on_early_answers(self):
        result = self.run_select(self.request(models=[], constraints=dict(excluded_models=["nope"])))
        self.assertEqual((result["state"], result["reason"], result["unmatched"]),
                         ("no_selection", "no_models", ["nope"]))
        self.assertEqual(self.source.calls, [])
        self.source.exhausted.add("opencode-claude-subscription")
        result = self.run_select(self.request(models=[model("claude-agent", "claude-opus-5-5")],
                                              constraints=dict(excluded_models=["nope"])))
        self.assertEqual((result["state"], result["reason"], result["unmatched"]),
                         ("no_selection", "no_eligible_route", ["nope"]))

    def test_variant_suffix_counts_only_on_provider_model(self):
        self.fetch = Fetch(FEEDBACK_BODY)
        request = self.request(work_kind="implementation", models=[
            model("opencode-go", "glm-5.3-flash"), model("opencode-go", "kimi-x-1")])
        result = self.run_select(self.request(work_kind="implementation", models=request["models"],
                                              constraints=dict(excluded_models=["glm-5.3-flash#high"])))
        self.assertEqual((result["state"], result["route"]["model"]), ("selected", "glm-5.3-flash"))
        self.assertEqual(result["unmatched"], ["glm-5.3-flash#high"])
        result = self.run_select(self.request(work_kind="implementation", models=request["models"],
                                              constraints=dict(excluded_models=["opencode-go/glm-5.3-flash#high"])))
        self.assertEqual((result["state"], result["route"]["model"]), ("selected", "kimi-x-1"))
        self.assertNotIn("unmatched", result)

    def test_unmatched_survives_selector_unavailable(self):
        def unavailable(routes, now):
            raise OSError("down")
        self.source.acquire_billing = unavailable
        result = self.run_select(self.request(constraints=dict(excluded_models=["nope", "claude-sonnet-5-5"])))
        self.assertEqual((result["state"], result["reason"], result["unmatched"]),
                         ("blocked", "selector_unavailable", ["nope"]))

    def test_unmatched_survives_an_unreadable_catalog(self):
        for models in ([model("opencode-go", "glm-5.3-flash")], [model("claude-agent", "claude-opus-5-5")]):
            with self.subTest(models=models):
                result = select(self.request(models=models, constraints=dict(excluded_models=["nope"])),
                                state_dir="relative-state", source=self.source, fetch=self.fetch, now=NOW)
                self.assertEqual((result["state"], result["reason"], result["unmatched"]),
                                 ("blocked", "selector_unavailable", ["nope"]))
        self.assertEqual((self.source.calls, self.fetch.calls), ([], []))

    def test_quota_excluded_route_named_by_catalog_key_is_matched(self):
        self.fetch = Fetch(FEEDBACK_BODY)
        self.source.exhausted.add("opencode-go-subscription")
        result = self.run_select(self.request(work_kind="implementation", models=[
            model("opencode-go", "glm-5.3-flash"), model("openai", "gpt-6-2-astra")],
            constraints=dict(excluded_models=["glm-5-3-flash"])))
        self.assertEqual((result["state"], result["route"]["model"]), ("selected", "gpt-6-2-astra"))
        self.assertIn(dict(route="opencode-go-subscription:glm-5.3-flash", reason="quota_exhausted"),
                      result["excluded"])
        self.assertNotIn("unmatched", result)

    def test_a_malformed_cached_row_never_blocks_a_fixed_provider_pick(self):
        self.warm()
        path = self.root / scores.CACHE
        cache = json.loads(path.read_text())
        cache["models"]["junk/row"] = dict(next(iter(cache["models"].values())))
        del cache["models"]["junk/row"]["key"]
        path.write_text(json.dumps(cache))
        for extra in ({}, dict(reviewing="claude-agent/claude-opus-5-5")):
            with self.subTest(extra=extra):
                result = self.run_select(self.request(**extra))
                self.assertEqual((result["state"], result["reason"]), ("selected", None))

    def test_an_empty_creator_row_keeps_the_fixed_creator(self):
        self.warm()
        path = self.root / scores.CACHE
        cache = json.loads(path.read_text())
        cache["models"]["anthropic/claude-opus-5-5"]["creator"] = ""
        path.write_text(json.dumps(cache))
        result = self.run_select(self.request(models=[model("claude-agent", "claude-opus-5-5")]))
        self.assertEqual((result["state"], result["route"]["catalog_id"]["creator"]), ("selected", "anthropic"))

    def test_an_empty_creator_row_never_names_a_donor_only_route(self):
        raw = body(("b/x-0", 80, 1, 5, 67), ("b/x-1", 90, 1, 5, None), ("a/a-small", 50, 0.1, 0.5, 67), *REVIEW_TOP)
        self.fetch = Fetch(raw)
        self.warm()
        path = self.root / scores.CACHE
        cache = json.loads(path.read_text())
        cache["models"]["b/x-1"]["creator"] = ""
        path.write_text(json.dumps(cache))
        result = self.run_select(self.request(models=[model("opencode-go", "x-1")]))
        self.assertEqual(result["state"], "selected")
        self.assertNotIn("catalog_id", result["route"])

    def test_a_donor_only_identity_is_recommended_but_not_rateable(self):
        raw = body(("b/x-0", 80, 1, 5, 67), ("a/a-small", 50, 0.1, 0.5, 67), *REVIEW_TOP)
        models = [model("opencode-go", "x-1"), model("openai", "x-1")]
        result = select(dict(v=2, work_kind="review", task=dict(files="1-2", spec="exact", risk="critical"),
                             models=models), state_dir=self.root, source=Facts(), fetch=Fetch(raw), now=NOW)
        picks = [result["route"]] + result["alternatives"]
        self.assertEqual([item["model"] for item in picks], ["x-1"])
        self.assertEqual(picks[0]["provider"], "opencode-go")
        self.assertNotIn("catalog_id", picks[0])

    def test_unmatched_and_filter_share_one_catalog_snapshot(self):
        root = self.root

        class Fills(Facts):
            def acquire_billing(self, routes, now):
                super().acquire_billing(routes, now)
                native_catalog.store_snapshot(root / "router.json", "claude-code", dict(
                    binding=dict(client_version="1", connection="c", controls="x"),
                    models=[dict(alias="sonnet", resolved="claude-sonnet-5-5", efforts=[])]))
        self.source = Fills()
        result = self.run_select(self.request(models=[model("claude-agent", "sonnet"), model("openai", "gpt-6-2-sol")],
                                              constraints=dict(excluded_models=["claude-sonnet-5-5"])))
        self.assertIn(dict(route="opencode-claude-subscription:sonnet", reason="constraint"), result["excluded"])
        self.assertNotIn("unmatched", result)

    def test_error_answers_reuse_the_post_acquisition_match(self):
        root = self.root

        class Fills(Facts):
            def acquire_billing(self, routes, now):
                super().acquire_billing(routes, now)
                native_catalog.store_snapshot(root / "router.json", "claude-code", dict(
                    binding=dict(client_version="1", connection="c", controls="x"),
                    models=[dict(alias="sonnet", resolved="claude-sonnet-5-5", efforts=[])]))
        self.source = Fills()
        request = self.request(models=[model("claude-agent", "sonnet")],
                               constraints=dict(excluded_models=["claude-sonnet-5-5", "nope"]))
        with mock.patch.object(selector.scores, "load", side_effect=OSError("unreadable")):
            result = self.run_select(request)
        self.assertEqual((result["state"], result["reason"], result["unmatched"]),
                         ("blocked", "selector_unavailable", ["nope"]))

    def test_allowed_fields_are_invalid_requests(self):
        for constraints in (dict(allowed_models=["claude-sonnet-5-5"]), dict(allowed_efforts=["low"]),
                            dict(allowed_harnesses=[PATHS[0]])):
            with self.subTest(constraints=constraints):
                result = self.run_select(self.request(constraints=constraints))
                self.assertEqual((result["state"], result["reason"]), ("blocked", "invalid_request"))
        self.assertEqual((self.source.calls, self.fetch.calls), ([], []))

    def test_exhausted_route_is_not_selected(self):
        self.source.exhausted.add("opencode-chatgpt-subscription")
        result = self.run_select()
        self.assertEqual(result["route"]["model"], "claude-sonnet-5-5")
        self.assertEqual(result["excluded"], [dict(route="opencode-chatgpt-subscription:gpt-6-2-sol",
                                                    reason="quota_exhausted")])
        self.assertNotIn("chatgpt_cooldown", result)

    def test_chatgpt_cooldown_explains_mixed_exclusions_without_changing_the_pick(self):
        reset = NOW + 7200
        chatgpt_limit.mark(self.root, NOW, reader=lambda **kw: reset)
        billing = self.source.billing
        self.source.billing = lambda route, now: billing(route, now) if route["provider"] == "openai" else None
        self.source.exhausted.add(PATHS[1])

        result = self.run_select(now=NOW + 60)
        self.assertEqual((result["reason"], result["route"]), ("no_eligible_route", None))
        self.assertEqual({row["reason"] for row in result["excluded"]}, {"quota_exhausted", "billing_unverified"})
        self.assertEqual(result.get("chatgpt_cooldown"), dict(estimated_until=reset, recovery="unverified"))
        self.assertNotIn("chatgpt_cooldown", self.run_select(now=reset))
        self.assertNotIn("chatgpt_cooldown", self.run_select(self.request(models=self.models[:2])))

    def test_bad_chatgpt_diagnostic_does_not_discard_an_eligible_pick(self):
        chatgpt_limit.mark(self.root, NOW, reader=lambda **kw: NOW + 7200)

        def quota(route, now):
            if route["path"] == PATHS[1] and chatgpt_limit.limited(self.root, now):
                (self.root / chatgpt_limit.FILE).write_text("[" * 2000 + "0" + "]" * 2000)
                return "quota_exhausted"
            return None

        self.source.quota = quota
        result = self.run_select()
        self.assertEqual(result["state"], "selected")
        self.assertEqual(result["route"]["provider"], "claude-agent")
        self.assertNotIn("chatgpt_cooldown", result)

    def test_changed_identity_is_refused_on_final_recheck(self):
        self.source.change = True
        result = self.run_select(self.request(models=[model("claude-agent", "claude-opus-5-5"),
                                                      model("openai", "gpt-6-2-sol")]))
        self.assertEqual(result["state"], "no_selection")
        self.assertEqual({item["reason"] for item in result["excluded"]}, {"account_changed"})

    def test_all_routes_failing_billing_is_no_eligible_route_before_scores(self):
        self.source.billing = lambda route, now: None
        result = self.run_select()
        self.assertEqual((result["state"], result["reason"]), ("no_selection", "no_eligible_route"))
        self.assertEqual({item["reason"] for item in result["excluded"]}, {"billing_unverified"})
        self.assertEqual(len(result["excluded"]), 3)
        self.assertEqual(self.fetch.calls, [])

    def test_empty_model_list_has_no_effects(self):
        absent = self.root / "absent"
        result = select(self.request(models=[]), state_dir=absent, source=self.source, fetch=self.fetch, now=NOW)
        self.assertEqual((result["state"], result["reason"]), ("no_selection", "no_models"))
        self.assertEqual((self.source.calls, self.fetch.calls, absent.exists()), ([], [], False))

    def test_invalid_requests_do_not_echo_or_acquire(self):
        for request in (self.request(v=1), dict(v=2, work_kind="review", models=self.models),
                        self.request(task=dict(TASK, files="PRIVATE-SENTINEL")),
                        self.request(credentials="PRIVATE-SENTINEL"),
                        self.request(constraints=dict(PRIVATE_SENTINEL=["x"])),
                        self.request(constraints=dict(allowed_models="PRIVATE-SENTINEL"))):
            with self.subTest(request=request):
                result = self.run_select(request)
                self.assertEqual((result["state"], result["reason"]), ("blocked", "invalid_request"))
                self.assertNotIn("PRIVATE-SENTINEL", json.dumps(result))
        self.assertEqual((self.source.calls, self.fetch.calls), ([], []))

    def test_plugin_supplied_models_failing_checks_are_selector_unavailable(self):
        for bad in (dict(variants="PRIVATE-SENTINEL"), dict(context=1.5), dict(released="PRIVATE-SENTINEL"),
                    dict(variants=["v%d" % n for n in range(40)]), dict(id="PRIVATE-SENTINEL" * 30)):
            with self.subTest(bad=bad):
                result = self.run_select(self.request(models=[dict(self.models[0], **bad)]))
                self.assertEqual((result["state"], result["reason"]), ("blocked", "selector_unavailable"))
                self.assertNotIn("PRIVATE-SENTINEL", json.dumps(result))
        self.assertEqual((self.source.calls, self.fetch.calls), ([], []))

    def test_unsafe_cache_is_never_overwritten(self):
        self.warm()
        cache = self.root / scores.CACHE
        cache.chmod(0o644)
        before = cache.read_bytes()
        for _ in range(2):
            result = self.run_select(now=NOW + 8 * 86400)
            self.assertEqual((result["state"], result["reason"]), ("blocked", "selector_unavailable"))
            self.assertEqual(selector.check_setup(state_dir=self.root, allow_fetch=True, fetch=self.fetch),
                             dict(state="setup_needed", reason="selector_unavailable"))
            self.assertEqual(selector.refresh(dict(wanted=["x"]), state_dir=self.root, fetch=self.fetch),
                             dict(state="failed"))
        self.assertEqual((cache.read_bytes(), stat.S_IMODE(cache.stat().st_mode)), (before, 0o644))
        self.assertEqual(self.fetch.calls, [])

    def test_malformed_cache_is_replaced_by_the_next_fetch(self):
        self.warm()
        cache = self.root / scores.CACHE
        for bad in ("{bad", json.dumps(dict(version=1, models=["PRIVATE-SENTINEL"])), "[]",
                    json.dumps(dict(version=2, models={}, unscored={}, failures=0, fetched_at=0, attempt_at=0)),
                    json.dumps(dict(version=1, models={}, failures=0, fetched_at=NOW, attempt_at=NOW)),
                    json.dumps(dict(version=1, models={}, unscored={}, failures="0", fetched_at=0, attempt_at=0))):
            with self.subTest(bad=bad):
                cache.write_text(bad)
                cache.chmod(0o600)
                self.assertIsNone(scores.load(self.root))
                result = self.run_select()
                self.assertEqual(result["state"], "selected")
                self.assertNotIn("PRIVATE-SENTINEL", json.dumps(result))
                self.assertEqual(scores.load(self.root)["failures"], 0)
                cache.write_text(bad)
                self.assertEqual(selector.check_setup(state_dir=self.root, allow_fetch=True, fetch=self.fetch),
                                 dict(state="ready", reason=None))
                cache.write_text(bad)
                self.assertEqual(selector.refresh(dict(wanted=["x"]), state_dir=self.root, fetch=self.fetch),
                                 dict(state="stored"))
                self.assertEqual(stat.S_IMODE(cache.stat().st_mode), 0o600)

    def test_unexpected_internal_error_is_selector_unavailable(self):
        with mock.patch("runtime.accounts.routing_observations.eligible", side_effect=RuntimeError("PRIVATE-SENTINEL")):
            result = self.run_select()
        self.assertEqual((result["state"], result["reason"]), ("blocked", "selector_unavailable"))
        self.assertNotIn("PRIVATE-SENTINEL", json.dumps(result))

    def test_all_unscored_is_reported_as_unscored(self):
        result = self.run_select(self.request(models=[model("opencode-go", "mystery-model")]))
        self.assertEqual((result["state"], result["reason"]), ("no_selection", "unscored"))
        self.assertEqual(result["excluded"], [dict(route="opencode-go-subscription:mystery-model", reason="unscored")])

    def seed(self, creator, key, rating, count, kind="implementation"):
        """Cards from `count` distinct sessions, each rated by a different lab (full weight)."""
        for number in range(count):
            card = dict(rated=dict(creator=creator, key=key, family=scores.family_key(key)),
                        rater=dict(creator="anthropic", key="claude-fable-5-2"), work_kind=kind,
                        size_group="short", rating=rating, session=f"{number + 1:016x}", comment=None)
            self.assertEqual(feedback.record(card, state_dir=self.root, now=NOW), dict(state="recorded"))

    def test_feedback_moves_a_model_below_its_bar(self):
        self.fetch = Fetch(FEEDBACK_BODY)
        request = self.request(work_kind="implementation",
                               models=[model("opencode-go", "glm-5.3-flash"), model("opencode-go", "kimi-x-1")])
        self.assertEqual(self.run_select(request)["route"]["model"], "glm-5.3-flash")
        self.seed("z-ai", "glm-5-3-flash", 0, 20)
        result = self.run_select(request)
        self.assertEqual((result["state"], result["route"]["model"], result["below_level"]),
                         ("selected", "kimi-x-1", False))
        self.assertNotIn("glm-5.3-flash", [item["model"] for item in result["alternatives"]])

    def test_feedback_is_per_kind(self):
        self.fetch = Fetch(FEEDBACK_BODY)
        request = self.request(work_kind="review",
                               models=[model("opencode-go", "glm-5.3-flash"), model("opencode-go", "kimi-x-1")])
        before = self.run_select(request)
        self.seed("z-ai", "glm-5-3-flash", 0, 20, kind="implementation")
        after = self.run_select(request)
        self.assertEqual((after["state"], after["route"]["model"]), (before["state"], before["route"]["model"]))
        self.assertEqual([item["model"] for item in after["alternatives"]],
                         [item["model"] for item in before["alternatives"]])
        self.assertEqual({item["feedback"]["sessions"] for item in [after["route"]] + after["alternatives"]}, {0})

    def test_damaged_feedback_file_changes_nothing(self):
        self.fetch = Fetch(FEEDBACK_BODY)
        request = self.request(work_kind="implementation",
                               models=[model("opencode-go", "glm-5.3-flash"), model("opencode-go", "kimi-x-1")])
        before = self.run_select(request)
        path = self.root / feedback.FILE
        path.write_bytes(b'{"version": 1, garbage')
        path.chmod(0o600)
        result = self.run_select(request)
        self.assertEqual((result["state"], result["route"]["model"]), ("selected", before["route"]["model"]))
        self.assertEqual(result["route"]["model"], "glm-5.3-flash")

    def test_pick_reports_catalog_id_and_feedback(self):
        self.fetch = Fetch(FEEDBACK_BODY)
        result = self.run_select(self.request(work_kind="implementation",
                                              models=[model("opencode-go", "glm-5.3-flash"),
                                                      model("opencode-go", "kimi-x-1")]))
        picks = [result["route"]] + result["alternatives"]
        self.assertEqual(result["size_group"], "short")
        self.assertEqual(picks[0]["catalog_id"], dict(key="glm-5-3-flash", creator="z-ai", family="glm-flash"))
        for item in picks:
            self.assertIsNotNone(item["catalog_id"]["key"])
            self.assertIsNotNone(item["catalog_id"]["creator"])
            self.assertEqual(item["feedback"], dict(sessions=0, adjustment=0.0))
            self.assertEqual(item["catalog_score"], item["score"])
        long = self.run_select(self.request(work_kind="implementation", task=dict(TASK, estimate_agentic_effort_hours=6),
                                            models=[model("opencode-go", "glm-5.3-flash")]))
        self.assertEqual(long["size_group"], "long")

    def test_check_setup(self):
        with mock.patch("runtime.accounts.opencode_account.refresh", side_effect=AssertionError("reader started")):
            self.assertEqual(selector.check_setup(state_dir=self.root, fetch=self.fetch),
                             dict(state="setup_needed", reason="scores_unavailable"))
            self.assertEqual(self.fetch.calls, [])
            self.assertEqual(selector.check_setup(state_dir=self.root, allow_fetch=True, fetch=self.fetch),
                             dict(state="ready", reason=None))
            self.assertEqual(len(self.fetch.calls), 1)
            self.assertEqual(selector.check_setup(state_dir=self.root, allow_fetch=True, fetch=self.fetch)["state"],
                             "ready")
            self.assertEqual(len(self.fetch.calls), 1)

    def test_failed_first_fetch_is_not_ready(self):
        self.fetch.raw = None
        self.assertEqual(selector.check_setup(state_dir=self.root, allow_fetch=True, fetch=self.fetch)["reason"],
                         "scores_unavailable")

    def test_refresh_reports_the_outcome(self):
        self.assertEqual(selector.refresh(dict(wanted=["x"]), state_dir=self.root, fetch=self.fetch),
                         dict(state="stored"))
        self.assertEqual(selector.refresh(dict(wanted="x"), state_dir=self.root, fetch=self.fetch),
                         dict(state="failed"))


REVIEW_TOP = (("a/a-top", 10, 3, 15, 70), ("b/b-top", 20, 3, 15, 68),
              ("c/c-top", 30, 3, 15, 66), ("d/d-top", 40, 3, 15, 64))


class ReviewingTest(unittest.TestCase):
    """A review names the work's author; the pick then comes from another lab only when that still reaches the level."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.source = Facts()

    def catalog(self, a_small=67, b_small=67, lab="a", extra=()):
        return body((f"{lab}/a-small", 50, 0.1, 0.5, a_small), ("b/b-small", 60, 1, 5, b_small), *REVIEW_TOP, *extra)

    def request(self, reviewing=None, models=None):
        if models is None:
            models = [model("opencode-go", "a-small"), model("opencode-go", "b-small")]
        request = dict(v=2, work_kind="review", task=dict(files="1-2", spec="exact", risk="critical"), models=models)
        if reviewing is not None:
            request["reviewing"] = reviewing
        return request

    def run_select(self, request, raw):
        return select(request, state_dir=self.root, source=self.source, fetch=Fetch(raw), now=NOW)

    def test_reviewing_prefers_another_lab(self):
        raw = self.catalog()
        self.assertEqual(self.run_select(self.request(), raw)["route"]["model"], "a-small")
        result = self.run_select(self.request("opencode-go/a-small"), raw)
        self.assertEqual((result["state"], result["route"]["model"], result["alternatives"],
                          result["reviewer_independent"]), ("selected", "b-small", [], True))

    def test_reviewing_never_lowers_the_level(self):
        result = self.run_select(self.request("opencode-go/a-small"), self.catalog(b_small=50))
        self.assertEqual((result["state"], result["route"]["model"], result["below_level"],
                          result["reviewer_independent"]), ("selected", "a-small", False, False))

    def test_reviewing_with_all_but_one_subscription_exhausted(self):
        routes = [("claude-agent", "claude-opus-5-5"), ("openai", "gpt-6-2-sol"),
                  ("opencode-go", "claude-haiku-5-5")]
        models = [model(provider, name) for provider, name in routes]
        for path, (provider, name) in zip(PATHS, routes):
            with self.subTest(path=path):
                self.source.exhausted = set(PATHS) - {path}
                result = self.run_select(self.request(f"{provider}/{name}", models), BODY)
                self.assertEqual(result["state"], "selected")
                self.assertEqual(result["route"]["path"], path)
                self.assertFalse(result["reviewer_independent"])
                self.assertCountEqual(result["excluded"], [
                    dict(route=f"{other_path}:{other_name}", reason="quota_exhausted")
                    for other_path, (_, other_name) in zip(PATHS, routes) if other_path != path
                ])

        self.source.exhausted = set(PATHS)
        result = self.run_select(self.request("claude-agent/claude-opus-5-5", models), BODY)
        self.assertEqual((result["state"], result["reason"], result["route"]),
                         ("no_selection", "no_eligible_route", None))
        self.assertCountEqual(result["excluded"], [
            dict(route=f"{path}:{name}", reason="quota_exhausted")
            for path, (_, name) in zip(PATHS, routes)
        ])

    def test_reviewing_below_level_not_reordered(self):
        raw = self.catalog(a_small=60, b_small=50, extra=fillers(66))  # third lab: c-top's 66
        plain = self.run_select(self.request(), raw)
        result = self.run_select(self.request("opencode-go/a-small"), raw)
        self.assertTrue(result["below_level"])
        self.assertEqual((result["route"]["model"], [item["model"] for item in result["alternatives"]]),
                         (plain["route"]["model"], [item["model"] for item in plain["alternatives"]]))
        self.assertEqual((result["route"]["model"], result["reviewer_independent"]), ("a-small", False))
        self.assertEqual([item["model"] for item in result["alternatives"]], ["b-small"])

    def test_reviewing_unknown_lab(self):
        result = self.run_select(self.request("x/unknown"), self.catalog())
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"]),
                         ("selected", "a-small", False))

    def test_reviewing_off_plan_model_resolves(self):
        raw = self.catalog(extra=[("a/a-other", 70, 0.1, 0.5, 60)])
        result = self.run_select(self.request("openai/a-other"), raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("a-small", False, "price"))

    def test_reviewing_variant_and_alias(self):
        result = self.run_select(self.request("opencode-go/a-small#high"), self.catalog(lab="~a"))
        self.assertEqual((result["route"]["model"], result["reviewer_independent"]), ("b-small", True))

    def test_reviewing_alias_lab_counts_as_the_same_lab(self):
        raw = self.catalog(lab="~a", extra=[("a/a-peer", 70, 0.2, 0.5, 67)])
        models = [model("opencode-go", "a-small"), model("opencode-go", "a-peer"), model("opencode-go", "b-small")]
        result = self.run_select(self.request("opencode-go/a-small", models=models), raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("a-peer", False, "price"))

    def test_reviewing_unscored_author_never_borrows_a_family_lab(self):
        # The author is catalogued under lab a with no score; a family row of lab b must not name its lab.
        raw = self.catalog(extra=[("a/a-x-1", 70, 1, 5, None), ("b/a-x-0", 80, 1, 5, 67)])
        result = self.run_select(self.request("opencode-go/a-x-1"), raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("a-small", False, "price"))

    def test_reviewing_openrouter_candidate_is_never_independent(self):
        raw = body(("a/a-small", 50, 0.1, 0.5, 67), ("openrouter/o-small", 60, 1, 5, 67), *REVIEW_TOP)
        models = [model("opencode-go", "a-small"), model("opencode-go", "o-small")]
        result = self.run_select(self.request("opencode-go/a-small", models=models), raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("o-small", False, "level"))

    def test_reviewing_keeps_the_normal_pick_when_no_other_lab_confirms(self):
        class Flaky(Facts):
            def billing(self, route, now):
                fact = super().billing(route, now)
                if route["path"] == PATHS[1] and self.reads[PATHS[1]] > 1:
                    fact["producer"] = "invented:changed"
                return fact
        self.source = Flaky()
        raw = self.catalog(extra=[("openai/gpt-x", 70, 1, 5, 67)])
        models = [model("opencode-go", "a-small"), model("openai", "gpt-x")]
        result = self.run_select(self.request("opencode-go/a-small", models=models), raw)
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"]),
                         ("selected", "a-small", False))
        self.assertIn(dict(route=PATHS[1] + ":gpt-x", reason="account_changed"), result["excluded"])

    def test_reviewing_unique_dated_row_names_an_unscored_author_lab(self):
        raw = self.catalog(extra=[("a/a-d-1-0101", 70, 1, 5, None), ("b/a-d-0", 80, 1, 5, 67)])
        result = self.run_select(self.request("opencode-go/a-d-1"), raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("a-small", False, "price"))

    def test_reviewing_openrouter_author_is_unknown(self):
        raw = body(("a/a-small", 50, 0.1, 0.5, 67), ("b/b-small", 60, 1, 5, 67),
                   ("openrouter/o-small", 70, 1, 5, 67), *REVIEW_TOP)
        result = self.run_select(self.request("opencode-go/o-small"), raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"]), ("a-small", False))

    def test_reviewing_names_the_creator_in_a_three_part_reference(self):
        raw = self.catalog()
        for reference in ("openrouter/a/whatever", "openrouter/~a/whatever#high"):
            with self.subTest(reference=reference):
                result = self.run_select(self.request(reference), raw)
                self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                                 ("a-small", False, "price"))
        for reference in ("openrouter/openrouter/x", "openrouter/Bad Lab/x"):
            with self.subTest(reference=reference):
                result = self.run_select(self.request(reference), raw)
                self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                                 ("a-small", False, "level"))

    def test_a_pick_and_its_card_agree_on_the_model_identity(self):
        # An unscored model catalogued under lab a, with a score borrowed from lab b's family.
        raw = self.catalog(extra=[("a/a-x-1", 70, 1, 5, None), ("b/a-x-0", 80, 1, 5, 67)])
        picked = self.run_select(self.request(models=[model("opencode-go", "a-x-1")]), raw)
        rated = picked["route"]["catalog_id"]
        self.assertEqual(rated["creator"], "a")
        answer = selector.feedback_submit(
            dict(v=1, rated=rated, work_kind="review", size_group=picked["size_group"], rating=3,
                 session="%032x" % 1, rater_entry=None, rater_model=dict(provider="other-host", id="a-x-1")),
            state_dir=self.root, now=NOW)
        self.assertEqual(answer, dict(state="refused", reason="self_rating"))

    def test_reviewing_refused_shapes(self):
        for bad in (7, "no-slash", "a/b/c/d", "/model", "provider/", "a//c", "a/b/"):
            with self.subTest(reviewing=bad):
                result = self.run_select(self.request(bad), self.catalog())
                self.assertEqual((result["state"], result["reason"]), ("blocked", "invalid_request"))
        self.assertEqual(self.source.calls, [])

    def test_reviewing_is_reported_on_early_answers(self):
        result = self.run_select(self.request("opencode-go/a-small", models=[]), self.catalog())
        self.assertEqual((result["state"], result["reviewer_independent"]), ("no_selection", False))

    def test_no_reviewing_no_field(self):
        self.assertNotIn("reviewer_independent", self.run_select(self.request(), self.catalog()))


class RoutesTest(unittest.TestCase):
    def models(self):
        return [dict(provider=p, id=i, model=None, family=None, variants=["high"], context=1000, released=5)
                for p, i in [("claude-agent", "opus"), ("openai", "gpt"), ("opencode-go", "glm"), ("anthropic", "x")]]

    def eligible(self, source, routes=None, now=1000):
        from runtime.accounts import routing_observations
        return routing_observations.eligible(routes or routing_paths.routes(self.models()), source, now)

    def test_routes_come_from_models_per_path(self):
        routes = routing_paths.routes(self.models())
        self.assertEqual([(r["path"], r["route"], r["model"]) for r in routes],
                         [(PATHS[0], PATHS[0] + ":opus", "opus"), (PATHS[1], PATHS[1] + ":gpt", "gpt"),
                          (PATHS[2], PATHS[2] + ":glm", "glm")])
        self.assertTrue(all(r["pool"] and r["harness"] and r["variants"] == ["high"] for r in routes))
        with self.assertRaises(ValueError):
            routing_paths.routes([dict(self.models()[0], variants="high")])
        with self.assertRaises(ValueError):
            routing_paths.routes(self.models()[:1] * 513)

    def test_model_fields_are_validated(self):
        base = self.models()[0]
        for bad in (dict(provider=None), dict(provider=7), dict(id=None), dict(id=7), dict(id="x" * 257),
                    dict(model=7), dict(family=7), dict(context=1.5), dict(context=-1), dict(context="1"),
                    dict(released="2026-01-01"), dict(released=-1), dict(released=True),
                    dict(variants=["v%d" % n for n in range(33)]), dict(variants=[7])):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                routing_paths.routes([dict(base, **bad)])
        self.assertEqual(len(routing_paths.routes([dict(base, variants=["v%d" % n for n in range(32)])])[0]
                             ["variants"]), 32)

    def test_overflow_never_excludes(self):
        for crossover, label in [("provider_blocked", "blocked"), ("provider_managed", "enabled"), ("unknown", "unknown")]:
            source = Facts()
            source.billing = lambda route, now, c=crossover, f=source.billing: dict(f(route, now), paid_crossover=c)
            kept, excluded = self.eligible(source)
            self.assertEqual((len(kept), excluded), (3, []))
            self.assertEqual({r["paid_overflow"] for r in kept}, {label})
            self.assertTrue(all(r["account_marker"] for r in kept))

    def test_quota_and_billing_still_exclude(self):
        source = Facts()
        source.exhausted.add(PATHS[0])
        kept, excluded = self.eligible(source)
        self.assertEqual(excluded, [dict(route=PATHS[0] + ":opus", reason="quota_exhausted")])
        self.assertEqual(len(kept), 2)
        stale = Facts()
        stale.billing = lambda route, now, f=stale.billing: dict(f(route, now), valid_until=now - 1)
        kept, excluded = self.eligible(stale)
        self.assertEqual((kept, {e["reason"] for e in excluded}), ([], {"billing_unverified"}))

    def test_no_ten_route_cap(self):
        models = [dict(self.models()[0], id="m%d" % n) for n in range(30)]
        kept, excluded = self.eligible(Facts(), routing_paths.routes(models))
        self.assertEqual((len(kept), excluded), (30, []))


CLAUDE_ROUTE = "opencode-claude-subscription:claude-sonnet-5-5"
GO_ROUTE = "opencode-go-subscription:kimi-x-1"
CHATGPT_ROUTE = "opencode-chatgpt-subscription:gpt-6-2-sol"
HAIKU_ROUTE = "opencode-claude-subscription:claude-haiku-5-5"
TERRA_ROUTE = "opencode-chatgpt-subscription:gpt-6-2-terra"
TASK_CRITICAL = dict(files="1-2", spec="exact", risk="critical")


def fresh(used, left, duration):
    """A fresh, verified reading at NOW that resets `left` seconds later; a None duration has no discrete length."""
    return dict(used_percent=used, earliest=NOW, latest=NOW, reset_at=NOW + left, duration=duration, discrete=True)


GO_HEALTHY = {"5h": fresh(20, 3600, 18000), "7d": fresh(20, 4 * 86400, 604800),
              "monthly": fresh(50, 10 * 86400, None)}  # 5h scores 4.0
CLAUDE_PLAIN = {"7d": fresh(40, 6 * 86400, 604800)}  # 7d scores 1.0: no boost
CHATGPT_SOON = {"5h": fresh(50, 3000, 18000), "7d": fresh(10, 6 * 86400, 604800)}  # 5h scores 3.0


def balance_body(*, go=(4, 20, 75), gpt=(3, 19, 78), claude=(3, 15, 76), gemini=(4, 20, 61.4), extra=()):
    """Prices are (3 * input + output) / 4. The third lab's best is 75, so the level 2 bar is 60. Sonnet (price 6) is
    the cheapest baseline; gpt (7), kimi (8) and gemini (8) are within 15/8 of it."""
    third = sorted((max(80, claude[2]), gpt[2], gemini[2], go[2]), reverse=True)[2]  # the anchor before the five-version rule
    return body(("anthropic/claude-opus-5-5", 10, 5, 25, 80), ("openai/gpt-6-2-sol", 20, *gpt),
                ("google/gemini-4-neon", 30, *gemini), ("anthropic/claude-sonnet-5-5", 40, *claude),
                ("moonshot/kimi-x-1", 50, *go), *extra, *fillers(third))


def with_subagent_only():
    """The shipped rules with the Antigravity path flagged `subagent_only`: the shipped rules carry no flag, so only
    tests of the preference itself ask for it."""
    rules = routing_paths.load_rules()
    flagged = dict(rules, paths=[dict(rule, subagent_only=True) if rule["path"] == antigravity.PATH else rule
                                 for rule in rules["paths"]])
    return mock.patch.object(routing_paths, "load_rules", new=lambda: copy.deepcopy(flagged))


AG_NEON = antigravity.PATH + ":gemini-4-neon"
AG_BALANCE = [model("claude-agent", "claude-sonnet-5-5"), model("agy-client", "gemini-4-neon", variants=["high"], released=0)]
AG_FRESH = {"5h": fresh(20, 3600, 18000), "7d": fresh(20, 4 * 86400, 604800)}  # 5h scores 4.0: a 1.5 boost
SONNET_56 = "opencode-claude-subscription:claude-sonnet-5-6"
KIMI = {n: f"opencode-go-subscription:kimi-x-{n}" for n in range(1, 7)}


def alias_go(used):
    """A healthy Go alias whose 5h window resets in one hour: its 5h score is (100 - used) / 20."""
    return dict(GO_HEALTHY, **{"5h": fresh(used, 3600, 18000)})


def alias_body():
    """Sonnet 5-5 (price 6) is the baseline; sonnet 5-6 (6.5) and kimi 1-6 (7 to 8.25) are in its band."""
    rows = [("anthropic/claude-opus-5-5", 10, 5, 25, 80), ("openai/gpt-6-2-sol", 20, 3, 19, 78),
            ("google/gemini-4-neon", 30, 4, 20, 61.4), ("anthropic/claude-sonnet-5-5", 40, 3, 15, 76),
            ("anthropic/claude-sonnet-5-6", 45, 3, 17, 76)]
    rows += [(f"moonshot/kimi-x-{n}", 50 + n, 3, 18 + n, 75) for n in range(1, 7)]
    return body(*rows)


class Hinted(Facts):
    """Route-keyed ranking hints as the local source gives them. `drift` paths change account on each route's second
    billing read, so every alias of a drifted path is seen as changed after eligibility. `billed` logs every read."""
    def __init__(self, hints=None, *, drift=(), late=(), rotate=None, explode=False):
        super().__init__()
        self.hints, self.drift, self.late, self.explode = dict(hints or {}), set(drift), set(late), explode
        self.rotate = dict(rotate or {})
        self.hint_reads, self.billed, self.seen = [], [], {}

    def billing(self, route, now):
        """`drift` paths change on a route's second read (after eligibility); `late` paths on its third (the final
        `_confirm` read, after the scope recheck). A `rotate` path changes for every alias at once, after that many
        reads of the path: one login rotating between two of its aliases' reads."""
        found = super().billing(route, now)
        self.billed.append(route["route"])
        self.seen[route["route"]] = self.seen.get(route["route"], 0) + 1
        if (route["path"] in self.drift and self.seen[route["route"]] > 1) \
                or (route["path"] in self.late and self.seen[route["route"]] > 2) \
                or self.reads[route["path"]] > self.rotate.get(route["path"], self.reads[route["path"]]):
            found["producer"] = "invented:changed"
        return found

    def ranking_meters(self, route, now):
        self.hint_reads.append(route["route"])
        if self.explode:
            raise RuntimeError("PRIVATE-SENTINEL")
        return self.hints.get(route["route"], {})


class Due(Hinted):
    """A hinted source that also answers whether a route's on-demand usage read is due, and logs each question."""
    def __init__(self, hints=None, *, due=True, **options):
        super().__init__(hints, **options)
        self.due, self.due_reads, self.due_markers = due, [], []

    def usage_refresh_due(self, route, now):
        self.due_reads.append(route["route"])
        self.due_markers.append(route.get("account_marker"))
        if isinstance(self.due, Exception):
            raise self.due
        return self.due


class BalanceTest(unittest.TestCase):
    """Ordinary picks balance qualifying subscriptions within the price band."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.models = [model("claude-agent", "claude-sonnet-5-5"), model("opencode-go", "kimi-x-1")]
        self.hints = {CLAUDE_ROUTE: CLAUDE_PLAIN, GO_ROUTE: GO_HEALTHY}

    def select(self, source, *, models=None, raw=None, task=None):
        """One pick in a state folder of its own: a score cache left by an earlier pick would hide this one's `raw`."""
        request = dict(v=2, work_kind="review", task=dict(task or TASK), models=models or self.models)
        state = Path(tempfile.mkdtemp(dir=self.root))
        return select(request, state_dir=state, source=source, fetch=Fetch(raw or balance_body()), now=NOW)

    def test_unknown_everywhere_keeps_the_raw_order(self):
        models = [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol"),
                  model("opencode-go", "kimi-x-1")]
        result = self.select(Hinted({}), models=models)
        self.assertEqual([result["route"]["route"], *(i["route"] for i in result["alternatives"])],
                         [CLAUDE_ROUTE, CHATGPT_ROUTE, GO_ROUTE])

    def test_an_unmetered_winner_can_be_passed(self):
        go = {"5h": fresh(60, 3600, 18000), "7d": fresh(20, 4 * 86400, 604800),
              "monthly": fresh(50, 10 * 86400, None)}
        result = self.select(Hinted({GO_ROUTE: go}), raw=balance_body(go=(4, 19.2, 75)))
        self.assertEqual(result["route"]["route"], GO_ROUTE)  # 7.8 / 1.5 < 6

    def test_a_plan_near_its_limit_loses_first_place_within_one_and_a_quarter(self):
        claude = {CLAUDE_ROUTE: {"7d": fresh(93, 3 * 86400, 604800)}}
        self.assertEqual(self.select(Hinted(claude), raw=balance_body(go=(4, 16.8, 75)))["route"]["route"], GO_ROUTE)
        self.assertEqual(self.select(Hinted(claude), raw=balance_body(go=(4, 19.2, 75)))["route"]["route"],
                         CLAUDE_ROUTE)

    def test_an_out_of_band_qualifier_is_never_read(self):
        models = self.models + [model("openai", "gpt-6-2-sol")]
        source = Hinted(dict(self.hints, **{CHATGPT_ROUTE: CHATGPT_SOON}))
        result = self.select(source, models=models, raw=balance_body(gpt=(6, 30, 78)))
        self.assertEqual(result["route"]["route"], GO_ROUTE)  # 12 > 15/8 x 6
        self.assertEqual(set(source.hint_reads), {CLAUDE_ROUTE, GO_ROUTE})

    def test_a_scoped_meter_penalizes_only_the_route_it_covers(self):
        scoped = dict(CLAUDE_PLAIN, **{"family:sonnet": fresh(98, 2 * 86400, 604800)})
        models = [model("claude-agent", "claude-sonnet-5-5"), model("claude-agent", "claude-sonnet-5-6"),
                  model("opencode-go", "kimi-x-1")]
        result = self.select(Hinted({CLAUDE_ROUTE: scoped, SONNET_56: CLAUDE_PLAIN}), models=models, raw=alias_body())
        self.assertEqual(result["route"]["route"], SONNET_56)  # 6.5 < 6 x 1.25 = 7.5; kimi costs 7

    def ag_pick(self, gemini=(4, 20, 61.4), ag_hints=None):
        """Sonnet on Claude (price 6, the cheapest qualifier) against gemini-4-neon on Antigravity."""
        hints = dict({CLAUDE_ROUTE: CLAUDE_PLAIN}, **({AG_NEON: ag_hints} if ag_hints else {}))
        result = self.select(Hinted(hints), models=AG_BALANCE, raw=balance_body(gemini=gemini))
        self.assertEqual(result["state"], "selected")
        return result

    @with_subagent_only()
    def test_a_subagent_only_plan_wins_within_one_and_a_half(self):
        result = self.ag_pick()
        self.assertEqual(result["route"]["route"], AG_NEON)  # 8 / 1.5 < 6, with no readings
        self.assertIs(result["route"]["subagent_only"], True)

    @with_subagent_only()
    def test_a_subagent_only_plan_above_one_and_a_half_loses(self):
        self.assertEqual(self.ag_pick(gemini=(4, 26, 61.4))["route"]["route"], CLAUDE_ROUTE)  # 9.5 / 1.5 > 6

    @with_subagent_only()
    def test_the_preference_stacks_with_an_expiry_boost(self):
        self.assertEqual(self.ag_pick(gemini=(4, 32, 61.4), ag_hints=AG_FRESH)["route"]["route"], AG_NEON)  # 11 / 2.25
        self.assertEqual(self.ag_pick(gemini=(4, 32, 61.4))["route"]["route"], CLAUDE_ROUTE)  # 11 / 1.5 > 6

    @with_subagent_only()
    def test_the_headroom_penalty_cancels_the_preference(self):
        near_limit = dict(AG_FRESH, **{"5h": fresh(95, 3600, 18000)})
        # 6.6 / 0.8 > 6; a penalty multiplied by the preference (1.2) would wrongly win at 5.5.
        self.assertEqual(self.ag_pick(gemini=(3, 17.4, 61.4), ag_hints=near_limit)["route"]["route"], CLAUDE_ROUTE)

    @with_subagent_only()
    def test_a_below_bar_subagent_only_model_never_wins(self):
        # 3.5 is below the bar of 60 and above half of 6, so the near-price clause keeps it out too.
        self.assertEqual(self.ag_pick(gemini=(2, 8, 59))["route"]["route"], CLAUDE_ROUTE)

    @with_subagent_only()
    def test_a_subagent_only_copy_wins_an_exact_tie_over_the_home_copy(self):
        models = [model("claude-agent", "claude-opus-5-5", released=0), *ag_models("claude-opus-5-5-high")]
        result = self.select(Facts(), models=models, raw=TIE_BODY)
        self.assertEqual([result["route"]["route"], *(i["route"] for i in result["alternatives"])][:2],
                         [AG_OPUS, CLAUDE_OPUS])

    def test_a_rule_without_the_flag_keeps_the_raw_order(self):
        self.assertEqual(self.ag_pick()["route"]["route"], CLAUDE_ROUTE)

    def test_an_invalid_price_keeps_the_raw_order(self):
        with mock.patch.object(usage_balance, "_price_units", side_effect=OverflowError):
            result = self.select(Hinted(self.hints))
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", CLAUDE_ROUTE))

    def test_a_nonfinite_score_never_joins_the_usage_band(self):
        models = [model("claude-agent", "claude-sonnet-5-5"), model("claude-agent", "claude-sonnet-5-6"),
                  model("opencode-go", "kimi-x-1"), model("opencode-go", "kimi-x-2")]
        source = Hinted({KIMI[2]: GO_HEALTHY})
        adjusted = selector._adjusted

        def corrupt(*args):
            item = adjusted(*args)
            return dict(item, score=float("inf"), catalog_score=float("inf")) if item["route"] == KIMI[2] else item

        with mock.patch.object(selector, "_adjusted", side_effect=corrupt):
            result = self.select(source, models=models, raw=alias_body())
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", CLAUDE_ROUTE))
        self.assertNotIn(KIMI[2], source.hint_reads)
        json.dumps(result, allow_nan=False)

    def test_a_penalty_cannot_lift_a_nonfinite_score_into_the_picks(self):
        models = [model("claude-agent", "claude-sonnet-5-5"), model("claude-agent", "claude-sonnet-5-6"),
                  model("opencode-go", "kimi-x-1"), model("opencode-go", "kimi-x-2")]
        penalty = {"7d": fresh(93, 3 * 86400, 604800)}
        source = Hinted({route: penalty for route in (CLAUDE_ROUTE, SONNET_56, KIMI[1])})
        adjusted = selector._adjusted

        def corrupt(*args):
            item = adjusted(*args)
            return dict(item, score=float("inf"), catalog_score=float("inf")) if item["route"] == KIMI[2] else item

        with mock.patch.object(selector, "_adjusted", side_effect=corrupt):
            result = self.select(source, models=models, raw=alias_body())
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", CLAUDE_ROUTE))
        self.assertEqual([item["route"] for item in result["alternatives"]], [SONNET_56, KIMI[1]])
        json.dumps(result, allow_nan=False)

    def test_a_healthy_comparable_go_route_is_promoted_over_the_claude_baseline(self):
        source = Hinted(self.hints)
        result = self.select(source)
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", GO_ROUTE))
        self.assertEqual([item["route"] for item in result["alternatives"]], [CLAUDE_ROUTE])
        self.assertEqual(set(source.hint_reads), {CLAUDE_ROUTE, GO_ROUTE})
        self.assertNotIn("used_percent", json.dumps(result))
        for field in ("admission", "reservation", "spend_permit"):
            self.assertIs(result[field], False)

    def test_an_unknown_go_route_keeps_the_claude_baseline_first(self):
        result = self.select(Hinted({CLAUDE_ROUTE: CLAUDE_PLAIN}))
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)

    def test_score_no_longer_bounds_and_price_still_does(self):
        for label, raw, expected in (("score", balance_body(go=(4, 20, 73)), GO_ROUTE),
                                     ("price", balance_body(go=(5, 25, 75)), CLAUDE_ROUTE)):
            with self.subTest(label=label):
                result = self.select(Hinted(self.hints), raw=raw)
                self.assertEqual(result["route"]["route"], expected)

    def test_a_month_at_98_percent_blocks_the_go_boost(self):
        go = dict(GO_HEALTHY, monthly=fresh(98, 10 * 86400, None))
        result = self.select(Hinted({CLAUDE_ROUTE: CLAUDE_PLAIN, GO_ROUTE: go}))
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)

    def test_one_subscription_reads_no_hints(self):
        source = Hinted(self.hints)
        models = [model("claude-agent", "claude-sonnet-5-5"), model("claude-agent", "claude-opus-5-5")]
        result = self.select(source, models=models)
        self.assertEqual((result["state"], result["route"]["route"], source.hint_reads),
                         ("selected", CLAUDE_ROUTE, []))

    def test_below_level_keeps_the_strongest_baseline(self):
        raw = body(("anthropic/claude-opus-5-5", 10, 5, 25, 80), ("openai/gpt-6-2-sol", 20, 3, 19, 78),
                   ("google/gemini-4-neon", 30, 4, 20, 90), ("anthropic/claude-sonnet-5-5", 40, 3, 15, 76),
                   ("moonshot/kimi-x-1", 50, 4, 20, 75), *fillers(78))
        result = self.select(Hinted(self.hints), raw=raw, task=TASK_CRITICAL)
        self.assertEqual((result["state"], result["route"]["route"], result["below_level"], result["level"]),
                         ("selected", CLAUDE_ROUTE, True, 3))

    def test_a_near_floor_winner_keeps_its_order(self):
        models = [model("claude-agent", "claude-haiku-5-5"), model("opencode-go", "kimi-x-1")]
        source = Hinted({HAIKU_ROUTE: GO_HEALTHY, GO_ROUTE: GO_HEALTHY})
        raw = balance_body(extra=[("anthropic/claude-haiku-5-5", 30, 1, 1, 59)])
        result = self.select(source, models=models, raw=raw)
        self.assertEqual((result["route"]["route"], result["below_level"]), (HAIKU_ROUTE, False))

    def test_unrouted_entries_never_get_a_hint_lookup_or_join_the_result(self):
        source = Hinted(self.hints)
        models = self.models + [model("opencode", "free-x"), model("openrouter", "pay-y")]
        result = self.select(source, models=models)
        self.assertEqual(result["route"]["route"], GO_ROUTE)
        self.assertEqual(set(source.hint_reads), {CLAUDE_ROUTE, GO_ROUTE})
        self.assertNotIn("free-x", json.dumps(result))
        self.assertNotIn("pay-y", json.dumps(result))

    def test_a_changed_baseline_is_excluded_and_survivors_keep_baseline_order(self):
        models = [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol"),
                  model("opencode-go", "kimi-x-1")]
        hints = {CLAUDE_ROUTE: CLAUDE_PLAIN, CHATGPT_ROUTE: CHATGPT_SOON, GO_ROUTE: GO_HEALTHY}
        result = self.select(Hinted(hints, drift={"opencode-claude-subscription"}), models=models)
        self.assertEqual(result["route"]["route"], CHATGPT_ROUTE)
        self.assertEqual([item["route"] for item in result["alternatives"]], [GO_ROUTE])
        self.assertIn(dict(route=CLAUDE_ROUTE, reason="account_changed"), result["excluded"])

    def test_a_changed_promoted_route_falls_back_to_the_baseline_order(self):
        models = [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol"),
                  model("opencode-go", "kimi-x-1")]
        hints = {CLAUDE_ROUTE: CLAUDE_PLAIN, CHATGPT_ROUTE: CHATGPT_SOON, GO_ROUTE: GO_HEALTHY}
        result = self.select(Hinted(hints, drift={"opencode-go-subscription"}), models=models)
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)
        self.assertEqual([item["route"] for item in result["alternatives"]], [CHATGPT_ROUTE])
        self.assertIn(dict(route=GO_ROUTE, reason="account_changed"), result["excluded"])

    def test_an_exploding_hint_read_leaves_the_selection_intact(self):
        result = self.select(Hinted(self.hints, explode=True))
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", CLAUDE_ROUTE))
        for field in ("admission", "reservation", "spend_permit"):
            self.assertIs(result[field], False)
        self.assertNotIn("PRIVATE-SENTINEL", json.dumps(result))

    def alias_heavy(self):
        """Two Claude aliases share one scope, six Go aliases another. Baseline sonnet 5-5 (6); 5-6 (6.5); kimi 1-6
        (7 to 8.25). 5h scores: kimi 1 = 2.0 up to kimi 6 = 4.0; Claude aliases 1.0. Anchor 75, bar 60."""
        models = [model("claude-agent", "claude-sonnet-5-5"), model("claude-agent", "claude-sonnet-5-6")]
        models += [model("opencode-go", f"kimi-x-{n}") for n in range(1, 7)]
        hints = {CLAUDE_ROUTE: CLAUDE_PLAIN, SONNET_56: CLAUDE_PLAIN}
        hints.update({KIMI[n]: alias_go(60 - 8 * (n - 1)) for n in range(1, 7)})
        return models, hints

    def test_an_alias_heavy_group_rechecks_each_scope_once_and_confirms_three(self):
        models, hints = self.alias_heavy()
        source = Hinted(hints)
        phases = {}
        real = {name: getattr(selector, name) for name in ("_balance", "_confirm")}

        def measured(name):
            def run(*args, **kwargs):
                before = len(source.billed)
                value = real[name](*args, **kwargs)
                phases[name] = phases.get(name, 0) + len(source.billed) - before
                return value
            return run

        with mock.patch.object(selector, "_balance", measured("_balance")), \
                mock.patch.object(selector, "_confirm", measured("_confirm")):
            result = self.select(source, models=models, raw=alias_body())
        self.assertEqual(result["route"]["route"], KIMI[1])
        self.assertEqual([item["route"] for item in result["alternatives"]], [KIMI[2], KIMI[3]])
        self.assertEqual(len(source.billed) - sum(phases.values()), len(models))  # eligibility: one read per route
        self.assertEqual(phases, {"_balance": 2, "_confirm": 3})  # one recheck per scope; three confirmed picks

    def test_a_stale_baseline_beyond_the_pick_limit_is_still_excluded(self):
        models, hints = self.alias_heavy()
        result = self.select(Hinted(hints, drift={"opencode-claude-subscription"}), models=models, raw=alias_body())
        self.assertEqual(result["route"]["route"], KIMI[1])
        self.assertEqual([item["route"] for item in result["alternatives"]], [KIMI[2], KIMI[3]])
        self.assertIn(dict(route=CLAUDE_ROUTE, reason="account_changed"), result["excluded"])
        self.assertIn(dict(route=SONNET_56, reason="account_changed"), result["excluded"])

    def test_a_participant_changed_at_the_final_check_keeps_the_survivors_in_baseline_order(self):
        # Balanced order is ChatGPT, Go, Claude. Go changes only at `_confirm`'s own read: the survivors must be
        # confirmed in baseline order (Claude first), not in the reordered remainder (ChatGPT first).
        models = [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol"),
                  model("opencode-go", "kimi-x-1")]
        hints = {CLAUDE_ROUTE: CLAUDE_PLAIN, CHATGPT_ROUTE: CHATGPT_SOON, GO_ROUTE: GO_HEALTHY}
        result = self.select(Hinted(hints, late={"opencode-go-subscription"}), models=models)
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)
        self.assertEqual([item["route"] for item in result["alternatives"]], [CHATGPT_ROUTE])
        self.assertEqual([entry for entry in result["excluded"] if entry["reason"] == "account_changed"],
                         [dict(route=GO_ROUTE, reason="account_changed")])

    def test_a_drifted_scope_removes_every_changed_alias(self):
        models, hints = self.alias_heavy()
        result = self.select(Hinted(hints, drift={"opencode-go-subscription"}), models=models, raw=alias_body())
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)
        self.assertEqual([item["route"] for item in result["alternatives"]], [SONNET_56])
        for n in range(1, 7):
            self.assertIn(dict(route=KIMI[n], reason="account_changed"), result["excluded"])

    def test_a_later_alias_that_changed_invalidates_the_promoted_alias_of_the_same_binding(self):
        # Baseline Claude (6); the promoted ChatGPT alias sol (7); terra (10) is in band with no reading, so m = 1.
        # ChatGPT reads: two for eligibility, one scope recheck, then sol's confirmation. The login rotates
        # before terra's: sol was confirmed under a binding that terra's read proves gone.
        models = [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol"),
                  model("openai", "gpt-6-2-terra")]
        raw = balance_body(extra=[("openai/gpt-6-2-terra", 60, 5, 25, 78)])
        hints = {CLAUDE_ROUTE: CLAUDE_PLAIN, CHATGPT_ROUTE: CHATGPT_SOON}
        steady = self.select(Hinted(hints), models=models, raw=raw)
        self.assertEqual(steady["route"]["route"], CHATGPT_ROUTE)  # without the rotation, sol is promoted
        self.assertEqual([item["route"] for item in steady["alternatives"]], [CLAUDE_ROUTE, TERRA_ROUTE])
        source = Hinted(hints, rotate={"opencode-chatgpt-subscription": 4})
        result = self.select(source, models=models, raw=raw)
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", CLAUDE_ROUTE))
        self.assertEqual(result["alternatives"], [])
        self.assertEqual(sorted(entry["route"] for entry in result["excluded"] if entry["reason"] == "account_changed"),
                         sorted([CHATGPT_ROUTE, TERRA_ROUTE]))  # each alias of the lost binding, once
        self.assertEqual(len(source.billed), 3 + 2 + 3 + 1)  # eligibility, scopes, confirmation, then Claude alone
        # A rotation between the last billing read and its quota read invalidates the same binding.
        source = Hinted(hints)
        source.quota_for_billing = lambda item, now, fact: "billing_unverified" if (
            item["route"] == TERRA_ROUTE and source.seen[TERRA_ROUTE] > 1) else None
        result = self.select(source, models=models, raw=raw)
        self.assertEqual((result["route"]["route"], result["alternatives"]), (CLAUDE_ROUTE, []))

    def test_an_invalidated_binding_is_its_scope_and_original_marker(self):
        # After the scope recheck, sol and terra still carry the old ChatGPT marker and nova a newer one of the same
        # scope. Terra's confirmation proves the old binding gone: sol goes with it, nova and Claude stay.
        names = dict(base=CLAUDE_ROUTE, sol=CHATGPT_ROUTE, terra=TERRA_ROUTE,
                     nova="opencode-chatgpt-subscription:gpt-6-2-nova")
        login = {names["base"]: "claude", names["sol"]: "old", names["terra"]: "old", names["nova"]: "new"}
        source = Facts()

        def fact(item, producer):
            return dict(producer="invented:" + producer, path=item["path"], account=item["account"],
                        pool=item["pool"], observed_at=NOW, valid_until=NOW + 900, paid_crossover="provider_blocked")
        items = {}
        for position, (name, item) in enumerate(zip(names, routing_paths.routes(
                [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol"),
                 model("openai", "gpt-6-2-terra"), model("openai", "gpt-6-2-nova")]))):
            marker = subscription_billing.marker(fact(item, login[item["route"]]), item, NOW)
            items[name] = dict(item, account_marker=marker, price=6 + position, score=76)
        current = dict(login, **{names["terra"]: "new"})  # the rotation is visible from terra's read on
        source.billing = lambda route, now: fact(route, current[route["route"]])
        ordered = [items[name] for name in ("base", "sol", "terra", "nova")]
        pool = dict(source=source, fixed=NOW, excluded=[])

        def promoted(ordered, pool, qualifies):
            pool.update(reordered=frozenset((names["base"], names["sol"])), expires=NOW + 60, ranked=NOW)
            return [items[name] for name in ("sol", "base", "terra", "nova")]
        with mock.patch.object(selector, "_balance", promoted):
            chosen = selector._settle(ordered, pool, lambda item: True)
        self.assertEqual([item["route"] for item in chosen], [names["base"], names["nova"]])
        self.assertEqual(sorted(entry["route"] for entry in pool["excluded"]), sorted([names["sol"], names["terra"]]))
        self.assertEqual({entry["reason"] for entry in pool["excluded"]}, {"account_changed"})

    def test_an_exact_effective_price_tie_falls_to_score(self):
        exact = self.select(Hinted(self.hints), raw=balance_body(claude=(0.1, 0.1, 76), go=(0.15, 0.15, 75)))
        self.assertEqual((exact["route"]["route"], exact["route"]["price"]), (CLAUDE_ROUTE, 0.1))
        below = self.select(Hinted(self.hints), raw=balance_body(claude=(0.1, 0.1, 76), go=(0.15, 0.149999, 75)))
        self.assertEqual(below["route"]["route"], GO_ROUTE)


class ReviewBalanceTest(unittest.TestCase):
    """Inside a review, balancing compares only the qualified independent group, with that group's own anchor."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def review(self, source, models, raw, reviewing="opencode-go/a-small"):
        request = dict(v=2, work_kind="review", task=dict(TASK_CRITICAL), models=models, reviewing=reviewing)
        return select(request, state_dir=self.root, source=source, fetch=Fetch(raw), now=NOW)

    def test_the_known_independent_route_wins_over_a_same_lab_route_with_stronger_expiry(self):
        # Claude-path rows carry the anthropic creator and ChatGPT-path rows the openai creator, as the scorer requires.
        # b-small (0.3) is within 15/8 of a-peer's boosted effective price (0.275 / 1.5 = 0.1833; bound 0.34375).
        raw = body(("a/a-small", 50, 0.1, 0.5, 67), ("a/a-peer", 55, 0.2, 0.5, 67),
                   ("anthropic/b-small", 60, 0.2, 0.6, 67), ("openai/c-x", 70, 2, 4, 67))
        models = [model("opencode-go", "a-small"), model("opencode-go", "a-peer"), model("claude-agent", "b-small")]
        source = Hinted({"opencode-go-subscription:a-peer": GO_HEALTHY,
                         "opencode-claude-subscription:b-small": CLAUDE_PLAIN})
        result = self.review(source, models, raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"]), ("b-small", True))
        self.assertNotIn("reviewer_basis", result)

    def test_out_of_band_independent_route_yields_to_same_lab_on_price(self):
        raw = body(("a/a-small", 50, 0.1, 0.5, 67), ("a/a-peer", 55, 0.2, 0.5, 67),
                   ("anthropic/b-small", 60, 1, 5, 67), ("openai/c-x", 70, 2, 4, 67))
        models = [model("opencode-go", "a-small"), model("opencode-go", "a-peer"), model("claude-agent", "b-small")]
        source = Hinted({"opencode-go-subscription:a-peer": GO_HEALTHY,
                         "opencode-claude-subscription:b-small": CLAUDE_PLAIN})
        result = self.review(source, models, raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("a-peer", False, "price"))

    def test_independent_routes_compare_against_their_own_group_anchor(self):
        # Overall, a-small (0.2) is the baseline; c-x (2.5) is outside its band but inside b-small's band (2).
        raw = body(("a/a-small", 50, 0.1, 0.5, 67), ("anthropic/b-small", 60, 1, 5, 67), ("openai/c-x", 70, 2, 4, 67))
        models = [model("opencode-go", "a-small"), model("claude-agent", "b-small"), model("opencode-go", "c-x")]
        source = Hinted({"opencode-claude-subscription:b-small": CLAUDE_PLAIN,
                         "opencode-go-subscription:c-x": GO_HEALTHY})
        result = self.review(source, models, raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"]), ("c-x", True))
        self.assertEqual([item["model"] for item in result["alternatives"]], ["b-small"])

    def test_an_independent_participant_changed_at_the_final_check_keeps_the_group_order(self):
        # Independent group in baseline order: b-small (Claude, 2), d-x (ChatGPT, 2.25), c-x (Go, 2.5). Balanced:
        # d-x, c-x, b-small. c-x changes only at `_confirm`'s read, so the group is confirmed again in baseline order.
        raw = body(("a/a-small", 50, 0.1, 0.5, 67), ("anthropic/b-small", 60, 1, 5, 67),
                   ("openai/c-x", 70, 2, 4, 67), ("openai/d-x", 80, 1, 6, 67))
        models = [model("opencode-go", "a-small"), model("claude-agent", "b-small"), model("openai", "d-x"),
                  model("opencode-go", "c-x")]
        source = Hinted({"opencode-claude-subscription:b-small": CLAUDE_PLAIN,
                         "opencode-chatgpt-subscription:d-x": CHATGPT_SOON,
                         "opencode-go-subscription:c-x": GO_HEALTHY}, late={"opencode-go-subscription"})
        result = self.review(source, models, raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"]), ("b-small", True))
        self.assertEqual([item["model"] for item in result["alternatives"]], ["d-x"])
        self.assertEqual([entry for entry in result["excluded"] if entry["reason"] == "account_changed"],
                         [dict(route="opencode-go-subscription:c-x", reason="account_changed")])

    def test_out_of_band_drifted_peer_leaves_same_lab_peer_with_hints_read_and_no_refresh(self):
        # Author is on Claude (anthropic); b-small (openai) is out of band and drifts at confirmation, leaving only
        # same-lab a-peer (Go). Peer hints are read for pricing; author is excluded; one surviving plan asks no refresh.
        raw = body(("anthropic/a-small", 50, 0.1, 0.5, 67), ("anthropic/a-peer", 55, 0.2, 0.5, 67),
                   ("openai/b-small", 60, 1, 5, 67))
        models = [model("claude-agent", "a-small"), model("opencode-go", "a-peer"), model("openai", "b-small")]
        strong = {"5h": fresh(10, 3600, 18000), "7d": fresh(20, 4 * 86400, 604800),
                  "monthly": fresh(50, 10 * 86400, None)}  # 5h scores 4.5, with every sibling Go needs
        self.assertAlmostEqual(usage_balance.expiry_score("go", strong, now=NOW), 4.5)
        source = Due({"opencode-claude-subscription:a-small": CLAUDE_PLAIN,
                      "opencode-go-subscription:a-peer": strong,
                      "opencode-chatgpt-subscription:b-small": CHATGPT_SOON},
                     drift={"opencode-chatgpt-subscription"})
        result = self.review(source, models, raw, reviewing="claude-agent/a-small")
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("a-peer", False, "price"))
        self.assertEqual([item["model"] for item in result["alternatives"]], [])  # author a-small is excluded
        self.assertIn(dict(route="opencode-chatgpt-subscription:b-small", reason="account_changed"), result["excluded"])
        self.assertEqual(set(source.hint_reads), {"opencode-go-subscription:a-peer",
                                                  "opencode-chatgpt-subscription:b-small"})
        self.assertEqual(source.due_reads, [])
        self.assertNotIn("usage_refresh", result)

    def test_in_band_drifted_other_lab_falls_to_same_lab_peer_with_hints_read_and_no_refresh(self):
        # Author is on ChatGPT (openai). In-band independent b-small (Claude) drifts in step 6, so step 7 picks
        # same-lab c-y (Go) with basis "level" and excludes author c-x. Peer hints are read; one plan asks no refresh.
        raw = body(("anthropic/b-small", 60, 1, 5, 67), ("openai/c-x", 70, 2, 4, 67), ("openai/c-y", 75, 2, 5, 67))
        models = [model("claude-agent", "b-small"), model("openai", "c-x"), model("opencode-go", "c-y")]
        strong = {"5h": fresh(10, 3600, 18000), "7d": fresh(20, 4 * 86400, 604800),
                  "monthly": fresh(50, 10 * 86400, None)}
        source = Due({"opencode-chatgpt-subscription:c-x": {"7d": fresh(0, 604800, 604800)},
                      "opencode-go-subscription:c-y": strong}, drift={"opencode-claude-subscription"})
        result = self.review(source, models, raw, reviewing="openai/c-x")
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("c-y", False, "level"))
        self.assertEqual([item["model"] for item in result["alternatives"]], [])
        self.assertIn(dict(route="opencode-claude-subscription:b-small", reason="account_changed"), result["excluded"])
        self.assertEqual((set(source.hint_reads), source.due_reads),
                         ({"opencode-claude-subscription:b-small", "opencode-go-subscription:c-y"}, []))
        self.assertNotIn("usage_refresh", result)

    def test_an_independent_group_with_chatgpt_and_another_subscription_asks_for_a_due_read(self):
        raw = body(("a/a-small", 50, 0.1, 0.5, 67), ("anthropic/b-small", 60, 1, 5, 67), ("openai/d-x", 80, 1, 6, 67))
        models = [model("opencode-go", "a-small"), model("claude-agent", "b-small"), model("openai", "d-x")]
        source = Due({"opencode-claude-subscription:b-small": CLAUDE_PLAIN})
        result = self.review(source, models, raw)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"]), ("b-small", True))
        self.assertEqual(result["usage_refresh"], ["chatgpt"])
        self.assertEqual(source.due_reads, ["opencode-chatgpt-subscription:d-x"])
        alone = self.review(Due(), [model("opencode-go", "a-small"), model("openai", "d-x")], raw)
        self.assertEqual((alone["route"]["model"], alone["reviewer_independent"]), ("d-x", True))
        self.assertNotIn("usage_refresh", alone)  # the same-lab Go route is outside the independent group


class Ticking(Hinted):
    """A hinted source on a moving clock: the `jump_at`th billing read takes `jump` seconds. The account never changes."""
    def __init__(self, hints, clock, *, jump_at=None, jump=0):
        super().__init__(hints)
        self.clock, self.jump_at, self.jump = clock, jump_at, jump

    def billing(self, route, now):
        if len(self.billed) + 1 == self.jump_at:
            self.clock[0] += self.jump
        return super().billing(route, now)


class MovingClockTest(unittest.TestCase):
    """Ranking uses the clock of the decision, and a promotion does not outlive the readings that support it."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.models = [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol")]
        self.clock = [NOW]

    def hints(self, chatgpt):
        return {CLAUDE_ROUTE: {"7d": fresh(40, 72 * 3600, 604800)}, CHATGPT_ROUTE: {"7d": chatgpt}}

    def select(self, source, fetch):
        request = dict(v=2, work_kind="review", task=dict(TASK), models=self.models)
        state = Path(tempfile.mkdtemp(dir=self.root))
        with mock.patch("time.time", side_effect=lambda: self.clock[0]):
            result = select(request, state_dir=state, source=source, fetch=fetch)  # no fixed clock: the real path
        self.assertEqual([entry for entry in result["excluded"] if entry["reason"] == "account_changed"], [])
        for field in ("admission", "reservation", "spend_permit"):
            self.assertIs(result[field], False)
        return result

    def test_a_penalty_that_ages_out_during_confirmation_restores_the_raw_order(self):
        aging = dict(fresh(93, 3 * 86400, 604800), earliest=NOW - 895, latest=NOW - 895)
        hints = {CLAUDE_ROUTE: {"7d": aging}}
        steady = self.select(Ticking(hints, self.clock), Fetch(balance_body()))
        self.assertEqual(steady["route"]["route"], CHATGPT_ROUTE)  # 6 x 1.25 > 7
        self.clock[0] = NOW
        # Billing reads: two for eligibility, one Claude scope recheck (ChatGPT has m = 1), then confirmation.
        source = Ticking(hints, self.clock, jump_at=4, jump=10)
        result = self.select(source, Fetch(balance_body()))
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)

    def test_a_window_that_resets_during_the_score_fetch_no_longer_promotes(self):
        closing = dict(fresh(90, 2, 604800), earliest=NOW - 10, latest=NOW - 10)  # resets two seconds from now
        clock = self.clock

        class Slow(Fetch):
            def __call__(self, timeout):
                clock[0] += 5  # the first score download takes five seconds: the window has reset when it returns
                return super().__call__(timeout)
        result = self.select(Ticking(self.hints(closing), clock), Slow(balance_body()))
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", CLAUDE_ROUTE))
        self.assertEqual([item["route"] for item in result["alternatives"]], [CHATGPT_ROUTE])
        self.clock[0] = NOW  # the same reading promotes while it is still fresh at the decision
        quick = self.select(Ticking(self.hints(closing), clock), Fetch(balance_body()))
        self.assertEqual(quick["route"]["route"], CHATGPT_ROUTE)

    def test_a_supporting_reading_that_expires_during_confirmation_discards_the_promotion(self):
        # Billing reads: two for eligibility, two for the scope recheck, then confirmation. The fifth takes ten seconds.
        resetting = dict(fresh(90, 5, 604800), earliest=NOW - 10, latest=NOW - 10)  # resets at NOW + 5
        aging = dict(fresh(90, 7200, 604800), earliest=NOW - 895, latest=NOW - 895)  # 900 seconds old at NOW + 5
        for label, chatgpt in (("reset", resetting), ("age", aging)):
            with self.subTest(label=label):
                self.clock[0] = NOW
                steady = self.select(Ticking(self.hints(chatgpt), self.clock), Fetch(balance_body()))
                self.assertEqual(steady["route"]["route"], CHATGPT_ROUTE)  # still fresh throughout: promoted
                self.clock[0] = NOW
                source = Ticking(self.hints(chatgpt), self.clock, jump_at=5, jump=10)
                result = self.select(source, Fetch(balance_body()))
                self.assertEqual((result["state"], result["route"]["route"]), ("selected", CLAUDE_ROUTE))
                self.assertEqual([item["route"] for item in result["alternatives"]], [CHATGPT_ROUTE])
                self.assertEqual(len(source.billed), 8)  # one more local confirmation of the two routes, no more
        self.clock[0] = NOW  # the baseline's own reading counts as well: Claude's ages out, the promotion goes
        hints = {CLAUDE_ROUTE: {"7d": dict(fresh(40, 72 * 3600, 604800), earliest=NOW - 895, latest=NOW - 895)},
                 CHATGPT_ROUTE: {"7d": fresh(90, 7200, 604800)}}
        result = self.select(Ticking(hints, self.clock, jump_at=5, jump=10), Fetch(balance_body()))
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)

    @with_subagent_only()
    def test_a_preference_only_promotion_survives_a_slow_confirmation(self):
        # No reading supports the order, so none can reset or age out while the final confirmation takes ten seconds.
        self.models = list(AG_BALANCE)
        source = Ticking({}, self.clock, jump_at=5, jump=10)
        result = self.select(source, Fetch(balance_body()))
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", AG_NEON))
        self.assertGreaterEqual(len(source.billed), 5)  # the slow read did happen

    def test_an_alias_that_rotates_during_fallback_invalidates_the_previously_confirmed_alias(self):
        models = self.models + [model("claude-agent", "claude-sonnet-5-6")]
        closing = fresh(90, 5, 604800)
        source = Ticking(self.hints(closing), self.clock, jump_at=6, jump=10)
        # Two Claude eligibility reads, one scope read, and two reordered confirmations. Fallback confirms the
        # cheaper alias on read six, then read seven proves the old binding gone.
        source.rotate["opencode-claude-subscription"] = 6
        raw = balance_body(extra=[("anthropic/claude-sonnet-5-6", 45, 3, 17, 76)])
        request = dict(v=2, work_kind="review", task=dict(TASK), models=models)
        with mock.patch("time.time", side_effect=lambda: self.clock[0]):
            result = select(request, state_dir=self.root, source=source, fetch=Fetch(raw))
        self.assertEqual(source.billed[-3:], [CLAUDE_ROUTE, SONNET_56, CHATGPT_ROUTE])
        self.assertEqual((result["route"]["route"], result["alternatives"]), (CHATGPT_ROUTE, []))
        self.assertCountEqual([entry["route"] for entry in result["excluded"] if entry["reason"] == "account_changed"],
                              [CLAUDE_ROUTE, SONNET_56])

    def test_a_clock_that_steps_back_during_confirmation_discards_the_promotion(self):
        # The readings were ranked at NOW. The fifth billing read, in the final confirmation, finds the clock ten
        # seconds earlier: the ranked snapshot is now dated in the future and supports nothing.
        weekly = fresh(90, 7200, 604800)
        steady = self.select(Ticking(self.hints(weekly), self.clock), Fetch(balance_body()))
        self.assertEqual(steady["route"]["route"], CHATGPT_ROUTE)
        self.clock[0] = NOW
        source = Ticking(self.hints(weekly), self.clock, jump_at=5, jump=-10)
        result = self.select(source, Fetch(balance_body()))  # asserts that no account is excluded as changed
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", CLAUDE_ROUTE))
        self.assertEqual([item["route"] for item in result["alternatives"]], [CHATGPT_ROUTE])
        self.assertEqual(len(source.billed), 8)  # one more local confirmation of the two routes, no more

    def test_a_reading_the_scorer_ignores_cannot_cancel_a_valid_promotion(self):
        # ChatGPT's weekly reading stays valid throughout. Beside it sits a well-formed `5h` row that claims a
        # 60-second window: the scorer ignores it, so its reset during the slow confirmation ends nothing.
        weekly = fresh(90, 7200, 604800)
        bogus = dict(used_percent=10, earliest=NOW, latest=NOW, reset_at=NOW + 2, duration=60, discrete=True)
        self.assertTrue(usage_balance.fresh_meter(bogus, now=NOW))
        self.assertAlmostEqual(usage_balance.expiry_score("chatgpt", {"7d": weekly, "5h": bogus}, now=NOW), 8.4)
        for label, extra in (("wrong length", {"5h": bogus}), ("unknown key", {"other": bogus})):
            with self.subTest(label=label):
                self.clock[0] = NOW
                hints = {CLAUDE_ROUTE: {"7d": fresh(40, 72 * 3600, 604800)},
                         CHATGPT_ROUTE: dict({"7d": weekly}, **extra)}
                source = Ticking(hints, self.clock, jump_at=5, jump=10)  # confirmation ends at NOW + 10
                result = self.select(source, Fetch(balance_body()))
                self.assertEqual((result["state"], result["route"]["route"]), ("selected", CHATGPT_ROUTE))
                self.assertEqual([item["route"] for item in result["alternatives"]], [CLAUDE_ROUTE])
                self.assertEqual(len(source.billed), 6)  # no second confirmation
        self.clock[0] = NOW  # the same row under a key the scorer does use still ends the promotion
        hints = {CLAUDE_ROUTE: {"7d": fresh(40, 72 * 3600, 604800)},
                 CHATGPT_ROUTE: {"7d": weekly, "duration:60": bogus}}
        result = self.select(Ticking(hints, self.clock, jump_at=5, jump=10), Fetch(balance_body()))
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)

    def test_a_fixed_clock_keeps_fixtures_deterministic(self):
        closing = dict(fresh(90, 2, 604800), earliest=NOW - 10, latest=NOW - 10)
        request = dict(v=2, work_kind="review", task=dict(TASK), models=self.models)
        source = Ticking(self.hints(closing), self.clock, jump_at=5, jump=10)
        with mock.patch("time.time", side_effect=lambda: self.clock[0]):
            result = select(request, state_dir=self.root, source=source, fetch=Fetch(balance_body()), now=NOW)
        self.assertEqual(result["route"]["route"], CHATGPT_ROUTE)


class AgyStore:
    """A proved `agy` login in the real local account store at the fixed clock."""
    def agy_home(self):
        env = mock.patch.dict(os.environ, XDG_STATE_HOME=str(self.root / ".local/state"))
        env.start()
        self.addCleanup(env.stop)
        patch = mock.patch("time.time", return_value=NOW)
        patch.start()
        self.addCleanup(patch.stop)

    def agy_usage_cmd(self, *, gemini=0.8, claude=0.8, gemini_reset=NOW + 3600, claude_reset=NOW + 7200):
        payload = dict(status="SUCCESS", usage=dict(total_tokens=0), command=dict(name="usage", data=dict(groups=[
            dict(buckets=[
                dict(id="gemini-5h", window="5h", remaining_fraction=gemini, reset_time=gemini_reset and iso(gemini_reset)),
                dict(id="gemini-weekly", window="weekly", remaining_fraction=max(gemini, 0.5), reset_time=iso(NOW + 172800)),
                dict(id="3p-5h", window="5h", remaining_fraction=claude, reset_time=iso(claude_reset)),
                dict(id="3p-weekly", window="weekly", remaining_fraction=max(claude, 0.5), reset_time=iso(NOW + 172800)),
            ])])))
        script = self.root / "fake_agy.py"
        script.write_text("#!" + sys.executable + "\nprint(" + repr(json.dumps(payload)) + ")\n")
        script.chmod(0o700)
        return [str(script)], dict(PATH="/usr/bin:/bin", HOME=str(self.root))

    def prove(self, force=False, **usage_kwargs):
        command, environ = self.agy_usage_cmd(**usage_kwargs)
        return opencode_account.refresh(self.root / "router.json", families=("antigravity",), force=force,
                                        environ=environ, agy_command=command)["state"]


class Beside(routing_observations.LocalSource):
    """The real local source for Antigravity routes, beside invented facts for every other path, so a second
    subscription needs no login of its own. Nothing is acquired, and each due question is logged."""
    def __init__(self, settings_path):
        super().__init__(settings_path)
        self.other, self.due_reads = Facts(), []

    def acquire_billing(self, routes, now):
        return None

    def billing(self, route, now):
        return super().billing(route, now) if route["path"] == AG_PATH else self.other.billing(route, now)

    def quota_for_billing(self, route, now, fact):
        return super().quota_for_billing(route, now, fact) if route["path"] == AG_PATH else None

    def usage_refresh_due(self, route, now):
        self.due_reads.append(route["route"])
        return super().usage_refresh_due(route, now)


class UsageRefreshTest(AgyStore, unittest.TestCase):
    """`usage_refresh` names the plans whose usage read is due, only for the group that could actually be balanced."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.models = [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol")]
        self.weekly = {CLAUDE_ROUTE: {"7d": fresh(40, 72 * 3600, 604800)}}  # the reference Claude reading: 1.4

    def select(self, source, *, models=None, raw=None, task=None):
        """One pick in a state folder of its own: a score cache left by an earlier pick would hide this one's `raw`."""
        request = dict(v=2, work_kind="review", task=dict(task or TASK), models=models or self.models)
        state = Path(tempfile.mkdtemp(dir=self.root))
        result = select(request, state_dir=state, source=source, fetch=Fetch(raw or balance_body()), now=NOW)
        for field in ("admission", "reservation", "spend_permit"):
            self.assertIs(result[field], False)
        self.assertNotIn("used_percent", json.dumps(result))
        self.assertIn(result.get("usage_refresh"), (None, ["antigravity"], ["chatgpt"], ["antigravity", "chatgpt"]))
        return result

    def copies(self):
        """The Claude plan's and the Antigravity pool's copy of one model."""
        return [model("claude-agent", "claude-opus-5-5", released=0), *ag_models("claude-opus-5-5-high")]

    def test_the_hint_decides_the_order_and_a_reset_is_never_imputed(self):
        without = self.select(Due(self.weekly))
        self.assertEqual(without["route"]["route"], CLAUDE_ROUTE)  # no ChatGPT hint: the baseline
        closing = dict(self.weekly, **{CHATGPT_ROUTE: {"7d": fresh(90, 7200, 604800)}})  # 8.4
        self.assertEqual(self.select(Due(closing))["route"]["route"], CHATGPT_ROUTE)
        renewed = dict(self.weekly, **{CHATGPT_ROUTE: {"7d": fresh(0, 604800, 604800)}})  # a fresh reset scores 1.0
        self.assertEqual(self.select(Due(renewed))["route"]["route"], CLAUDE_ROUTE)
        unread = dict(self.weekly, **{CHATGPT_ROUTE: {"7d": dict(fresh(90, 7200, 604800), reset_at=NOW)}})
        self.assertEqual(self.select(Due(unread))["route"]["route"], CLAUDE_ROUTE)  # reset, not reread: unknown

    def test_an_unknown_chatgpt_baseline_with_a_comparable_rival_asks_for_a_read(self):
        for score in (78, 80):
            with self.subTest(score=score):
                source = Due(self.weekly)
                result = self.select(source, raw=balance_body(gpt=(3, 11, score)))
                self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)  # 6 / 1.25 < 5
                self.assertEqual(result["usage_refresh"], ["chatgpt"])
                self.assertEqual(source.due_reads, [CHATGPT_ROUTE])
                self.assertEqual(source.due_markers, [result["alternatives"][0]["account_marker"]])

    def test_a_chatgpt_rival_at_exactly_the_price_bound_asks_for_a_read(self):
        source = Due(self.weekly)
        result = self.select(source, raw=balance_body(claude=(0.15, 0.15, 76), gpt=(0.28125, 0.28125, 78)))
        self.assertEqual((result["route"]["route"], result.get("usage_refresh")), (CLAUDE_ROUTE, ["chatgpt"]))
        above = Due(self.weekly)
        result = self.select(above, raw=balance_body(claude=(0.15, 0.15, 76), gpt=(0.28125, 0.281251, 78)))
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)
        self.assertNotIn("usage_refresh", result)
        self.assertEqual(above.due_reads, [])

    def test_an_unknown_chatgpt_baseline_without_a_comparable_rival_asks_for_nothing(self):
        source = Due(self.weekly)
        result = self.select(source, raw=balance_body(gpt=(1, 5, 78)))
        self.assertEqual(result["route"]["route"], CHATGPT_ROUTE)
        self.assertNotIn("usage_refresh", result)
        self.assertEqual(source.due_reads, [])

    def test_a_comparable_chatgpt_rival_of_another_baseline_asks_for_a_read(self):
        source = Due(self.weekly)
        result = self.select(source)
        self.assertEqual((result["route"]["route"], result["usage_refresh"]), (CLAUDE_ROUTE, ["chatgpt"]))
        beyond = Due(self.weekly)
        self.assertNotIn("usage_refresh", self.select(beyond, raw=balance_body(gpt=(6, 30, 78))))  # 12 > 15/8 x 6
        self.assertEqual(beyond.due_reads, [])

    def test_a_read_that_is_not_due_or_cannot_be_judged_is_not_requested(self):
        self.assertNotIn("usage_refresh", self.select(Due(self.weekly, due=False)))
        for answer in (None, 1, "yes", dict(state="due")):
            with self.subTest(answer=answer):
                self.assertNotIn("usage_refresh", self.select(Due(self.weekly, due=answer)))
        failing = self.select(Due(self.weekly, due=RuntimeError("PRIVATE-SENTINEL")))
        self.assertEqual((failing["state"], failing["route"]["route"]), ("selected", CLAUDE_ROUTE))
        self.assertNotIn("usage_refresh", failing)
        self.assertNotIn("PRIVATE-SENTINEL", json.dumps(failing))
        plain = Hinted(self.weekly)  # a source without the method never asks
        self.assertNotIn("usage_refresh", self.select(plain))

    def test_same_login_aliases_or_groups_without_chatgpt_ask_for_nothing(self):
        aliases = Due()
        raw = balance_body(extra=[("openai/gpt-6-2-terra", 60, 3, 20, 78)])
        result = self.select(aliases, models=[model("openai", "gpt-6-2-sol"), model("openai", "gpt-6-2-terra")],
                             raw=raw)
        self.assertEqual(result["route"]["route"], CHATGPT_ROUTE)
        self.assertNotIn("usage_refresh", result)
        self.assertEqual((aliases.due_reads, aliases.hint_reads), ([], []))
        others = Due({CLAUDE_ROUTE: CLAUDE_PLAIN, GO_ROUTE: GO_HEALTHY})
        result = self.select(others, models=[model("claude-agent", "claude-sonnet-5-5"),
                                             model("opencode-go", "kimi-x-1")])
        self.assertEqual(result["route"]["route"], GO_ROUTE)
        self.assertNotIn("usage_refresh", result)
        self.assertEqual(others.due_reads, [])

    def test_a_near_floor_winner_asks_for_nothing(self):
        near = Due()
        raw = balance_body(extra=[("anthropic/claude-haiku-5-5", 30, 1, 1, 59)])
        result = self.select(near, models=[model("claude-agent", "claude-haiku-5-5"), model("openai", "gpt-6-2-sol")],
                             raw=raw)
        self.assertEqual((result["route"]["route"], result["below_level"]), (HAIKU_ROUTE, False))
        self.assertNotIn("usage_refresh", result)
        self.assertEqual(near.due_reads, [])

    def test_a_below_level_winner_asks_for_nothing(self):
        below = Due()
        raw = body(("anthropic/claude-opus-5-5", 10, 5, 25, 80), ("openai/gpt-6-2-sol", 20, 3, 19, 78),
                   ("google/gemini-4-neon", 30, 4, 20, 90), ("anthropic/claude-sonnet-5-5", 40, 3, 15, 76),
                   ("moonshot/kimi-x-1", 50, 4, 20, 85), *fillers(80))  # the third lab's best is 80: neither route reaches level 3
        result = self.select(below, raw=raw, task=TASK_CRITICAL)
        self.assertIs(result["below_level"], True)
        self.assertNotIn("usage_refresh", result)
        self.assertEqual(below.due_reads, [])

    def test_a_removed_route_never_carries_the_demand(self):
        # ChatGPT itself changed account: its stale route asks for nothing.
        gone = Due(self.weekly, drift={"opencode-chatgpt-subscription"})
        result = self.select(gone)
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)
        self.assertIn(dict(route=CHATGPT_ROUTE, reason="account_changed"), result["excluded"])
        self.assertNotIn("usage_refresh", result)
        self.assertEqual(gone.due_reads, [])
        # The only other subscription changed: the surviving ChatGPT aliases have nothing to compete with.
        raw = balance_body(extra=[("openai/gpt-6-2-terra", 60, 3, 20, 78)])
        models = self.models + [model("openai", "gpt-6-2-terra")]
        alone = Due(self.weekly, drift={"opencode-claude-subscription"})
        result = self.select(alone, models=models, raw=raw)
        self.assertEqual(result["route"]["route"], CHATGPT_ROUTE)
        self.assertIn(dict(route=CLAUDE_ROUTE, reason="account_changed"), result["excluded"])
        self.assertNotIn("usage_refresh", result)
        self.assertEqual(alone.due_reads, [])
        # A changed third subscription leaves the ChatGPT and Claude pair standing: the read is still wanted.
        three = self.models + [model("opencode-go", "kimi-x-1")]
        pair = Due(dict(self.weekly, **{GO_ROUTE: GO_HEALTHY}), drift={"opencode-go-subscription"})
        result = self.select(pair, models=three)
        self.assertEqual(result["route"]["route"], CLAUDE_ROUTE)
        self.assertEqual(result["usage_refresh"], ["chatgpt"])

    def test_an_antigravity_route_in_the_group_asks_for_its_read(self):
        # Claude and Antigravity copies of one model at an exact tie: the Claude plan's copy is the baseline.
        source = Due({CLAUDE_OPUS: CLAUDE_PLAIN})
        result = self.select(source, models=self.copies(), raw=TIE_BODY)
        self.assertEqual((result["route"]["route"], result["usage_refresh"]), (CLAUDE_OPUS, ["antigravity"]))
        self.assertEqual(source.due_reads, [AG_OPUS])  # the Claude plan has no on-demand read: it is never asked
        self.assertEqual(source.due_markers, [result["alternatives"][0]["account_marker"]])
        self.assertNotIn("usage_refresh", self.select(Due({CLAUDE_OPUS: CLAUDE_PLAIN}, due=False),
                                                      models=self.copies(), raw=TIE_BODY))

    def test_both_plans_due_ask_once_each(self):
        raw = body(("anthropic/claude-opus-5-5", 10, 4, 20, 60), ("anthropic/claude-sonnet-5-5", 10, 4, 20, 60),
                   ("openai/gpt-6-2-sol", 10, 4, 20, 60), ("openai/gpt-6-2-terra", 10, 4, 20, 60),
                   ("google/gemini-4-neon", 10, 4, 20, 60))
        models = [*self.copies(), *ag_models("claude-sonnet-5-5-high"),
                  model("openai", "gpt-6-2-sol", released=0), model("openai", "gpt-6-2-terra", released=0)]
        source = Due({CLAUDE_OPUS: CLAUDE_PLAIN})
        result = self.select(source, models=models, raw=raw)
        self.assertEqual(result["usage_refresh"], ["antigravity", "chatgpt"])
        # One question per plan, for its first route in the group, however many of its routes take part.
        self.assertEqual(sorted(routing_paths.path_of(route) for route in source.due_reads),
                         [AG_PATH, "opencode-chatgpt-subscription"])

    def test_antigravity_demand_asks_when_due_against_another_plan(self):
        from runtime.plans.antigravity import agy
        self.agy_home()
        self.assertEqual(self.prove(), "stored")
        opencode_account._transition(self.root / "router.json", "antigravity", lambda part: {agy.FIELD: None})
        one = Beside(self.root / "router.json")
        result = self.select(one, models=self.copies(), raw=TIE_BODY)
        self.assertEqual((result["route"]["route"], result["usage_refresh"]), (CLAUDE_OPUS, ["antigravity"]))
        self.assertEqual(one.due_reads, [AG_OPUS])
        alone = Beside(self.root / "router.json")  # an Antigravity-only roster has nothing to be balanced against
        models = ag_models("claude-opus-5-5-high", "claude-sonnet-5-5-high")
        self.assertNotIn("usage_refresh", self.select(alone, models=models, raw=TIE_BODY))
        self.assertEqual(alone.due_reads, [])

    def test_antigravity_beside_an_unmetered_plan_asks_because_it_can_pass_it(self):
        raw = body(("anthropic/claude-opus-5-5", 10, 4, 20, 60), ("google/gemini-4-neon", 10, 4, 20, 60),
                   ("google/gemini-4-carbon", 10, 3, 15, 60))  # carbon costs 6 and neon 8: in band, carbon first
        for first, plan, pool in (("opencode-google-subscription", "gemini-4-carbon", "gemini-4-neon-high"),
                                  (AG_PATH, "gemini-4-neon", "gemini-4-carbon-high")):
            with self.subTest(first=first):
                source = Due()
                result = self.select(source, raw=raw, models=[model("google-ai-plan", plan, released=0),
                                                              *ag_models(pool)])
                picks = [routing_paths.path_of(item["route"]) for item in [result["route"], *result["alternatives"]]]
                self.assertEqual(picks, [first, AG_PATH if first == "opencode-google-subscription"
                                         else "opencode-google-subscription"])
                self.assertEqual(result["usage_refresh"], ["antigravity"])
                self.assertEqual(source.due_reads, [AG_NEON if first == "opencode-google-subscription" else
                                                    AG_PATH + ":gemini-4-carbon"])
        hints = {AG_NEON: {"5h": fresh(20, 3600, 18000), "7d": fresh(30, 4 * 86400, 604800)}}
        boosted = self.select(Due(hints), raw=raw, models=[
            model("google-ai-plan", "gemini-4-carbon", released=0), *ag_models("gemini-4-neon-high")])
        self.assertEqual(boosted["route"]["route"], AG_NEON)  # 8 / 1.5 < 6
        # A third plan that has a usage score makes the same Antigravity route worth reading again.
        source = Due({CLAUDE_OPUS: CLAUDE_PLAIN})
        result = self.select(source, raw=raw, models=[
            model("google-ai-plan", "gemini-4-carbon", released=0), *ag_models("gemini-4-neon-high"),
            model("claude-agent", "claude-opus-5-5", released=0)])
        self.assertEqual(result["usage_refresh"], ["antigravity"])
        self.assertEqual(source.due_reads, [AG_NEON])

    def test_a_council_pick_never_asks_for_a_read(self):
        source = Due(self.weekly)
        answer = council.pick(dict(v=1, count=2, models=self.models), state_dir=self.root / "state", source=source,
                              fetch=Fetch(balance_body()), now=NOW)
        self.assertEqual(answer["state"], "picked")
        self.assertNotIn("usage_refresh", answer)
        self.assertEqual(source.due_reads, [])


class GoogleAiPlanTest(unittest.TestCase):
    """`google-ai-plan` routes: OpenRouter's `google` creator, cross-lab review, pause fallback, feedback, and no
    pay-per-use `google` provider."""
    GOOGLE_PATH = "opencode-google-subscription"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.source = Facts()

    def request(self, models, reviewing=None, risk="reversible"):
        request = dict(v=2, work_kind="review", task=dict(files="1-2", spec="exact", risk=risk), models=models)
        if reviewing is not None:
            request["reviewing"] = reviewing
        return request

    def run_select(self, request, raw=BODY3):
        return select(request, state_dir=self.root, source=self.source, fetch=Fetch(raw), now=NOW)

    def test_google_plan_route_scores_under_the_google_creator(self):
        result = self.run_select(self.request([model("google-ai-plan", "gemini-4-neon")]))
        self.assertEqual((result["state"], result["route"]["provider"], result["route"]["model"]),
                         ("selected", "google-ai-plan", "gemini-4-neon"))
        self.assertEqual(result["route"]["catalog_id"]["creator"], "google")

    def test_cross_lab_review_names_the_google_plan_route_as_independent(self):
        raw = body(("anthropic/claude-opus-5-5", 50, 0.1, 0.5, 67), ("google/gemini-4-neon", 60, 1, 5, 67), *REVIEW_TOP)
        models = [model("claude-agent", "claude-opus-5-5"), model("google-ai-plan", "gemini-4-neon")]
        result = self.run_select(self.request(models, reviewing="claude-agent/claude-opus-5-5", risk="critical"), raw)
        self.assertEqual((result["state"], result["route"]["provider"], result["reviewer_independent"]),
                         ("selected", "google-ai-plan", True))

    def test_paused_google_plan_route_is_excluded_and_selection_falls_back(self):
        raw = body(("google/gemini-4-neon", 30, 4, 20, 80), ("anthropic/claude-opus-5-5", 10, 5, 25, 67), *REVIEW_TOP)
        models = [model("google-ai-plan", "gemini-4-neon"), model("claude-agent", "claude-opus-5-5")]
        self.assertEqual(self.run_select(self.request(models), raw)["route"]["provider"], "google-ai-plan")
        self.source.exhausted = {self.GOOGLE_PATH}
        self.source.quota_retry_at = lambda route, now: now + 600
        result = self.run_select(self.request(models), raw)
        self.assertEqual((result["state"], result["route"]["provider"]), ("selected", "claude-agent"))
        self.assertIn(dict(route=self.GOOGLE_PATH + ":gemini-4-neon", reason="quota_exhausted"), result["excluded"])
        self.assertEqual(result["quota_retry_at"], NOW + 600)

    def test_pay_per_use_google_provider_is_never_routed(self):
        self.assertEqual(routing_paths.routes([model("google", "gemini-4-neon")]), [])
        result = self.run_select(self.request([model("google", "gemini-4-neon")]))
        self.assertNotEqual(result["state"], "selected")
        self.assertNotIn(self.GOOGLE_PATH, json.dumps(result))

    def test_feedback_credits_a_google_plan_pick_rated_by_another_lab_and_refuses_self_rating(self):
        picked = self.run_select(self.request([model("google-ai-plan", "gemini-4-neon")]))
        card = dict(v=1, rated=picked["route"]["catalog_id"], work_kind="review", size_group=picked["size_group"],
                    rating=3, session="%032x" % 1, rater_entry=None,
                    rater_model=dict(provider="claude-agent", id="claude-opus-5-5"))
        self.assertEqual(selector.feedback_submit(card, state_dir=self.root, now=NOW), dict(state="recorded"))
        self_rated = dict(card, session="%032x" % 2, rater_model=dict(provider="google-ai-plan", id="gemini-4-neon"))
        self.assertEqual(selector.feedback_submit(self_rated, state_dir=self.root, now=NOW),
                         dict(state="refused", reason="self_rating"))


AG_PATH = "agy-acp-subscription"
AG_BODY = body(("anthropic/claude-opus-5-5", 10, 5, 25, 59), ("anthropic/claude-sonnet-5-5", 10, 3, 15, 55),
               ("google/gemini-4-neon", 10, 4, 20, 62), ("google/gemini-4-hydrogen", 10, 1, 5, 54),
               ("google/gemini-3-5-flash-lite", 10, 0.1, 0.4, 12), *fillers(59))
AG_IDS = ("claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high",
          "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium",
          "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
          "gemini-4-hydrogen-low", "gemini-4-hydrogen-high", "gemini-3.5-flash-lite")


EFFORT_ORDER = ("none", "minimal", "low", "medium", "high", "xhigh", "max")


def ag_models(*names):
    """The `agy-client` host list: one entry per backend base, listing the efforts its concrete names carry."""
    hosts = {}
    for name in names or AG_IDS:
        base, _, effort = name.rpartition("-")
        if effort not in EFFORT_ORDER or not base:
            base, effort = name, None
        hosts.setdefault(base, set()).update([effort] if effort else [])
    return [model("agy-client", base, variants=[e for e in EFFORT_ORDER if e in efforts], released=0)
            for base, efforts in hosts.items()]


class AntigravityTest(unittest.TestCase):
    """`agy-acp` routes: folded per backend model, exposing clean base + effort, named by base or concrete id."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.source = Facts()

    def run_select(self, models=None, work_kind="implementation", **extra):
        request = dict(v=2, work_kind=work_kind, task=dict(TASK), models=ag_models() if models is None else models,
                       **extra)
        return select(request, state_dir=self.root, source=self.source, fetch=Fetch(AG_BODY), now=NOW)

    def test_plain_google_model_never_routes(self):
        plain = model("google", "gemini-4-neon")
        self.assertEqual(routing_paths.routes([plain]), [])
        alone = self.run_select([plain])
        self.assertEqual((alone["state"], alone["reason"], alone["excluded"]), ("no_selection", "no_models", []))
        self.assertEqual(self.source.calls, [])
        result = self.run_select([plain, *ag_models("gemini-4-neon-high")])
        self.assertEqual((result["state"], result["route"]["route"], result["alternatives"], result["excluded"]),
                         ("selected", AG_PATH + ":gemini-4-neon", [], []))
        self.assertEqual((result["route"]["provider"], result["route"]["model"], result["route"]["effort"]),
                         ("agy-client", "gemini-4-neon", "high"))

    def test_antigravity_pick_keeps_base_and_effort(self):
        from runtime.plans.antigravity import route as antigravity
        folded = {item["route"]: item for item in routing_paths.routes(ag_models())}
        for work_kind, level in (("implementation", 1), ("writing", 1), ("planning", 3)):
            with self.subTest(work_kind=work_kind):
                result = self.run_select(work_kind=work_kind)
                self.assertEqual((result["state"], result["level"], result["below_level"]), ("selected", level, False))
                picks = [result["route"], *result["alternatives"]]
                self.assertGreater(len(picks), 1)
                for pick in picks:
                    route = folded[pick["route"]]
                    effort = routing.effort_for(level, route["variants"], work_kind=work_kind)
                    self.assertIn(effort, route["variants"])
                    self.assertEqual((pick["provider"], pick["effort"], pick["model"]),
                                     ("agy-client", effort, route["model"]))
                    self.assertEqual(pick["model_id"], route["model_id"])
                    self.assertFalse(set(antigravity.PRIVATE) & set(pick))
                self.assertFalse(set(antigravity.PRIVATE) & set(result))

    def test_a_base_without_efforts_is_picked_with_no_effort(self):
        result = self.run_select(ag_models("gemini-3.5-flash-lite"))
        self.assertEqual((result["state"], result["below_level"]), ("selected", True))
        pick = result["route"]
        self.assertEqual((pick["model"], pick["effort"], pick["score_source"]),
                         ("gemini-3.5-flash-lite", None, "openrouter"))

    def test_excluding_concrete_or_base_id_excludes_route(self):
        cases = (("agy-client/claude-opus-5-5#high", "claude-opus-5-5"),
                 ("claude-opus-5-5", "claude-opus-5-5"),
                 ("agy-client/gemini-4-hydrogen#high", "gemini-4-hydrogen"),
                 ("agy-client/gemini-4-neon#high", "gemini-4-neon"),
                 (AG_PATH + ":gemini-4-neon", "gemini-4-neon"), ("gemini-4-neon", "gemini-4-neon"))
        for entry, base in cases:
            with self.subTest(entry=entry):
                result = self.run_select(constraints=dict(excluded_models=[entry]))
                route = f"{AG_PATH}:{base}"
                self.assertEqual(result["state"], "selected")
                self.assertEqual([item for item in result["excluded"] if item["reason"] == "constraint"],
                                 [dict(route=route, reason="constraint")])
                self.assertNotIn(route, [item["route"] for item in [result["route"], *result["alternatives"]]])
                self.assertNotIn("unmatched", result)
        other = self.run_select(constraints=dict(excluded_models=["openai/claude-opus-5-5-high"]))
        self.assertEqual((other["excluded"], other["unmatched"]), ([], ["openai/claude-opus-5-5-high"]))

    def test_concrete_id_identity_is_base(self):
        sonnet = dict(provider="agy-client", id="claude-sonnet-5-5")
        for warmed in (False, True):
            with self.subTest(warmed=warmed):
                if warmed:
                    self.assertEqual(scores.refresh(self.root, [], NOW, fetch=Fetch(AG_BODY)), "stored")
                self.assertEqual(selector.rater_id(None, state_dir=self.root, model=sonnet),
                                 dict(creator="anthropic", key="claude-sonnet-5-5"))
                self.assertEqual(selector.rater_id(ag_models(sonnet["id"])[0], state_dir=self.root),
                                 dict(creator="anthropic", key="claude-sonnet-5-5"))
                for models in ([], ag_models()):
                    self.assertEqual(selector.review_author("agy-client/claude-opus-5-5#high", models,
                                                            state_dir=self.root).lab, "anthropic")
                    self.assertEqual(selector.review_author("agy-client/gemini-4-neon#xhigh", models,
                                                            state_dir=self.root).lab, "google")

    def test_review_author_of_a_three_part_ref_keeps_its_lab_key_and_route(self):
        author = selector.review_author("opencode/anthropic/claude-fable-5-2-batch#high", [], state_dir=self.root)
        self.assertEqual(author, review.Author("anthropic", "claude-fable-5-2", "opencode/claude-fable-5-2-batch"))

    def test_review_author_of_an_unknown_claude_alias_has_no_key(self):
        author = selector.review_author("claude-agent/fable", [], state_dir=self.root)
        self.assertEqual(author, review.Author("anthropic", None, "claude-agent/fable"))

    def test_review_author_keeps_a_claude_id_only_when_the_score_cache_knows_it(self):
        ref = "claude-agent/claude-opus-5-5"
        self.assertEqual(selector.review_author(ref, [], state_dir=self.root), review.Author("anthropic", None, ref))
        self.assertEqual(scores.refresh(self.root, [], NOW, fetch=Fetch(AG_BODY)), "stored")
        self.assertEqual(selector.review_author(ref, [], state_dir=self.root),
                         review.Author("anthropic", "claude-opus-5-5", ref))

    def test_review_author_of_a_resolved_two_part_ref_has_lab_and_version(self):
        author = selector.review_author("agy-client/gemini-4-neon#xhigh", ag_models(), state_dir=self.root)
        self.assertEqual(author, review.Author("google", "gemini-4-neon", "agy-client/gemini-4-neon"))

    def test_review_author_never_raises(self):
        self.assertEqual(selector.review_author(None, [], state_dir=self.root), review.Author(None, None, None))

    def test_a_claude_model_from_this_pool_is_not_an_independent_reviewer_of_the_claude_plan(self):
        models = ag_models("claude-opus-5-5-high", "gemini-4-neon-high")
        result = self.run_select(models, work_kind="review", reviewing="claude-agent/claude-opus-5-5")
        self.assertEqual((result["route"]["model"], result["reviewer_independent"]), ("gemini-4-neon", True))
        result = self.run_select(models[:1], work_kind="review", reviewing="claude-agent/claude-opus-5-5")
        self.assertEqual((result["route"]["model"], result["reviewer_independent"]), ("claude-opus-5-5", False))


AG_QUOTA_BODY = body(("anthropic/claude-opus-5-5", 10, 5, 25, 59), ("anthropic/claude-sonnet-5-5", 10, 3, 15, 55),
                     ("google/gemini-4-neon", 10, 4, 20, 62), ("google/gemini-4-carbon", 10, 2, 12, 60),
                     ("google/gemini-4-hydrogen", 10, 1, 5, 54))
AG_QUOTA_MODELS = ag_models("claude-opus-5-5-high", "claude-sonnet-5-5-high",
                            "gemini-4-neon-high", "gemini-4-carbon-high", "gemini-4-hydrogen-high")
GEMINI_ROUTES = [AG_PATH + ":" + base for base in ("gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen")]


class AntigravityQuotaTest(AgyStore, unittest.TestCase):
    """`agy usage --json` gates each quota group and supplies ranking meters through the real local account store."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.agy_home()

    def run_select(self, source=None):
        source = routing_observations.LocalSource(self.root / "router.json") if source is None else source
        request = dict(v=2, work_kind="implementation", task=dict(TASK), models=AG_QUOTA_MODELS)
        return select(request, state_dir=self.root, source=source, fetch=Fetch(AG_QUOTA_BODY), now=NOW)

    def test_antigravity_group_pause_reports_retry(self):
        self.assertEqual(self.prove(), "stored")
        self.assertEqual(self.run_select()["excluded"], [])
        self.assertEqual(self.prove(force=True, gemini=0.0, gemini_reset=NOW + 3600), "stored")
        result = self.run_select()
        self.assertEqual(sorted((item["route"], item["reason"]) for item in result["excluded"]),
                         sorted((route, "quota_exhausted") for route in GEMINI_ROUTES))
        self.assertEqual(result["quota_retry_at"], NOW + 3600)
        self.assertEqual(result["state"], "selected")
        self.assertTrue(result["route"]["model"].startswith("claude-"))

    def test_antigravity_fallback_selection_and_council(self):
        # Compare both callers on the same evidence, before the 60-second live recheck is due.
        with mock.patch("time.time", return_value=NOW - 59):
            self.assertEqual(self.prove(gemini=0, gemini_reset=None), "stored")
        source = routing_observations.LocalSource(self.root / "router.json")
        result = self.run_select(source)
        self.assertEqual(sorted((item["route"], item["reason"]) for item in result["excluded"]),
                         sorted((route, "quota_exhausted") for route in GEMINI_ROUTES))
        self.assertEqual(result["quota_retry_at"], NOW + 14341)
        roster = council.roster(dict(v=1, models=[AG_QUOTA_MODELS[2], AG_QUOTA_MODELS[0]]),
                                state_dir=self.root, source=source, now=NOW)
        self.assertEqual([seat["status"] for seat in roster["seats"]], ["quota_exhausted", "ok"])

    def test_antigravity_meters_need_the_proved_account(self):
        source = routing_observations.LocalSource(self.root / "router.json")
        routes = list(routing_paths.routes(AG_QUOTA_MODELS))
        self.assertEqual(self.prove(claude=0.8, claude_reset=NOW + 7200), "stored")
        kept, _ = routing_observations.eligible(routes, source, NOW)
        opus = next(item for item in kept if item["model_id"] == "claude-opus-5-5")
        meters = source.ranking_meters(copy.deepcopy(opus), NOW)
        self.assertEqual(meters["5h"]["duration"], 18000)
        self.assertEqual(meters["5h"]["reset_at"], NOW + 7200)
        self.assertEqual(source.ranking_meters(dict(opus, account_marker="other"), NOW), {})

    def test_antigravity_changed_login_is_unverified(self):
        self.assertEqual(self.prove(), "stored")

        class Stale(routing_observations.LocalSource):
            def billing(self, route, now):
                return dict(super().billing(route, now), producer="invented:earlier:0")

        result = self.run_select(Stale(self.root / "router.json"))
        self.assertEqual(sorted((item["route"], item["reason"]) for item in result["excluded"]),
                         sorted([(route, "billing_unverified") for route in GEMINI_ROUTES] + [
                             (AG_PATH + ":claude-opus-5-5", "billing_unverified"),
                             (AG_PATH + ":claude-sonnet-5-5", "billing_unverified")]))


TIE_BODY = body(("anthropic/claude-opus-5-5", 10, 4, 20, 60), ("anthropic/claude-sonnet-5-5", 10, 4, 20, 60),
                ("google/gemini-4-neon", 10, 4, 20, 60))
CLAUDE_OPUS = "opencode-claude-subscription:claude-opus-5-5"
AG_OPUS = AG_PATH + ":claude-opus-5-5"
AG_NEON = AG_PATH + ":gemini-4-neon"
GOOGLE_NEON = "opencode-google-subscription:gemini-4-neon"


class HomePlanTest(unittest.TestCase):
    """An exact tie between copies of one model starts on the model's own company's plan; usage may move it. The
    subagent-only preference would decide every tie with an Antigravity copy, so these run without it."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.addCleanup(mock.patch.stopall)

    def select(self, source, models, raw=TIE_BODY, **extra):
        request = dict(v=2, work_kind="review", task=dict(TASK), models=models, **extra)
        state = Path(tempfile.mkdtemp(dir=self.root))
        return select(request, state_dir=state, source=source, fetch=Fetch(raw), now=NOW)

    def routes(self, result):
        return [item["route"] for item in [result["route"], *result["alternatives"]]]

    def test_home_plan_wins_exact_tie(self):
        claude = model("claude-agent", "claude-opus-5-5", released=0)
        gemini = model("google-ai-plan", "gemini-4-neon", released=0)
        for given in ([claude, *ag_models("claude-opus-5-5-high")],
                      [*ag_models("claude-opus-5-5-high"), claude]):
            with self.subTest(given=[item["id"] for item in given]):
                self.assertEqual(self.routes(self.select(Facts(), given))[:2], [CLAUDE_OPUS, AG_OPUS])
        for given in ([gemini, *ag_models("gemini-4-neon-high")],
                      [*ag_models("gemini-4-neon-high"), gemini]):
            with self.subTest(given=[item["id"] for item in given]):
                self.assertEqual(self.routes(self.select(Facts(), given))[:2], [AG_NEON, GOOGLE_NEON])
        for item in self.select(Facts(), [claude, *ag_models("claude-opus-5-5-high")])["alternatives"]:
            self.assertNotIn("home", item)

    def test_two_different_models_keep_route_name_order(self):
        sonnet = model("claude-agent", "claude-sonnet-5-5", released=0)
        result = self.select(Facts(), [sonnet, *ag_models("claude-opus-5-5-high")])
        self.assertEqual(self.routes(result), [AG_OPUS, "opencode-claude-subscription:claude-sonnet-5-5"])

    def test_home_flag_does_not_beat_an_unlike_model(self):
        claude = model("claude-agent", "claude-opus-5-5", released=0)
        given = [claude, *ag_models("claude-opus-5-5-high", "claude-sonnet-5-5-high")]
        result = self.select(Facts(), given)
        self.assertEqual(self.routes(result), [CLAUDE_OPUS, AG_PATH + ":claude-sonnet-5-5", AG_OPUS])
        self.assertNotIn("key", result["route"])
        result = self.select(Facts(), given, constraints=dict(excluded_models=["agy-client/claude-opus-5-5#high"]))
        self.assertEqual(self.routes(result), [AG_PATH + ":claude-sonnet-5-5", CLAUDE_OPUS])

    def test_google_home_comes_from_the_google_entry(self):
        gemini = model("google-ai-plan", "gemini-4-neon", released=0)
        given = [gemini, *ag_models("gemini-4-neon-high")]
        self.assertEqual(self.routes(self.select(Facts(), given))[0], AG_NEON)
        with mock.patch.dict(routing.HOME, google="opencode-google-subscription"):
            self.assertEqual(self.routes(self.select(Facts(), given))[:2], [GOOGLE_NEON, AG_NEON])

    def hinted(self, used, left=7200, *, claude=CLAUDE_PLAIN, weekly=None):
        hints = {CLAUDE_OPUS: claude}
        if used is not None:
            hints[AG_OPUS] = {"5h": fresh(used, left, 18000)}
            if weekly is not None:
                hints[AG_OPUS]["7d"] = weekly
        return Hinted(hints)

    def balance(self, source):
        models = [model("claude-agent", "claude-opus-5-5", released=0), *ag_models("claude-opus-5-5-high")]
        return self.select(source, models)

    def test_a_small_expiry_lead_keeps_the_home_plan_and_a_step_moves_it(self):
        weekly = fresh(0, 7 * 86400, 604800)
        self.assertEqual(self.routes(self.balance(self.hinted(49.5, 9000, weekly=weekly)))[0], CLAUDE_OPUS)
        self.assertEqual(self.routes(self.balance(self.hinted(35, 9000, weekly=weekly)))[0], AG_OPUS)

    def test_balancing_moves_tie_to_antigravity(self):
        source = self.hinted(20, weekly=fresh(30, 4 * 86400, 604800))
        result = self.balance(source)
        self.assertEqual(self.routes(result), [AG_OPUS, CLAUDE_OPUS])
        self.assertEqual(set(source.hint_reads), {CLAUDE_OPUS, AG_OPUS})
        self.assertFalse(set(antigravity.PRIVATE) & set(result["route"]))
        self.assertEqual(self.routes(self.balance(self.hinted(None)))[0], CLAUDE_OPUS)

    def test_named_below_level_balances_copies(self):
        ident = "claude-sonnet-5-5"
        rows = [model("claude-agent", ident, released=0), *ag_models(ident + "-high")]
        other = AG_PATH + ":" + ident
        penalty = {"7d": fresh(93, 3 * 86400, 604800)}
        for score, review in ((50, None), (76, "claude-agent/claude-opus-5-5")):
            kw = dict(constraints=dict(included_models=[ident]))
            if review:
                kw["reviewing"] = review
            raw = balance_body(claude=(3, 15, score))
            for hints, winner in (({CLAUDE_ROUTE: penalty}, other), ({other: penalty}, CLAUDE_ROUTE),
                                  ({CLAUDE_ROUTE: {"7d": fresh(93, 0, 604800)}}, CLAUDE_ROUTE)):
                source = Hinted(hints)
                answer = self.select(source, rows, raw, **kw)
                self.assertEqual(answer["below_level"], score == 50)
                self.assertEqual(answer["route"]["route"], winner)
                self.assertEqual(set(self.routes(answer)), {CLAUDE_ROUTE, other})
                self.assertEqual(set(source.hint_reads), {CLAUDE_ROUTE, other})
                if review:
                    self.assertFalse(answer["reviewer_independent"])
            source = Hinted({CLAUDE_ROUTE: penalty}, drift=[AG_PATH])
            self.assertEqual(self.routes(self.select(source, rows, raw, **kw)), [CLAUDE_ROUTE])
            source = Hinted()
            self.select(source, rows[:1], raw, **kw)
            self.assertEqual(source.hint_reads, [])

    def test_named_fallback_keeps_strength_and_survives_lost_qualifier(self):
        models = [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol"),
                  model("opencode-go", "kimi-x-1")]
        raw = balance_body(claude=(3, 15, 45), go=(1, 1, 41))
        for rows in (models, models[::2]):
            answer = self.select(Hinted({GO_ROUTE: GO_HEALTHY}, drift=[PATHS[1]]), rows, raw,
                                 constraints=dict(included_models=[m["id"] for m in rows]))
            self.assertTrue(answer["below_level"])
            self.assertEqual(answer["route"]["route"], CLAUDE_ROUTE)
            self.assertNotIn(CHATGPT_ROUTE, self.routes(answer))
        recovered = self.select(RecheckFacts(), models, raw, constraints=dict(included_models=[m["id"] for m in models]))
        self.assertEqual((recovered["route"]["route"], recovered["below_level"]), (CHATGPT_ROUTE, False))

    def test_named_near_floor_winner_warns(self):
        rows = [model("claude-agent", "claude-haiku-5-5"), model("opencode-go", "kimi-x-1")]
        raw = balance_body(extra=[("anthropic/claude-haiku-5-5", 30, 1, 1, 59)])
        answer = self.select(Facts(), rows, raw, constraints=dict(included_models=[m["id"] for m in rows]))
        self.assertEqual((answer["route"]["route"], answer["below_level"]), (HAIKU_ROUTE, True))

    def test_named_penalty_expires_during_confirmation(self):
        clock = [NOW]
        hints = {CLAUDE_ROUTE: {"7d": fresh(93, 5, 604800)}}
        ident = "claude-sonnet-5-5"
        rows = [model("claude-agent", ident, released=0), *ag_models(ident + "-high")]
        request = dict(v=2, work_kind="review", task=TASK, models=rows, constraints=dict(included_models=[ident]))
        with mock.patch("time.time", side_effect=lambda: clock[0]):
            source = Ticking(hints, clock, jump_at=4, jump=10)
            answer = select(request, state_dir=self.root, source=source, fetch=Fetch(balance_body(claude=(3, 15, 50))))
        self.assertEqual(answer["route"]["route"], CLAUDE_ROUTE)
        self.assertIn(CLAUDE_ROUTE, source.hint_reads)
        self.assertEqual(clock[0], NOW + 10)

    def test_planning_review_can_use_another_lab_via_agy_when_native_is_exhausted(self):
        author = model("openai", "gpt-6-2-astra")
        rows = [author, model("google-ai-plan", "gemini-4-neon"), *ag_models("gemini-4-neon-high")]
        for constraints in ({}, dict(included_models=["Gemini Neon"])):
            source = Facts()
            source.exhausted.add("opencode-google-subscription")
            request = dict(v=2, work_kind="planning", task=TASK, models=rows, reviewing="openai/gpt-6-2-astra#high",
                           constraints=constraints)
            answer = select(request, state_dir=self.root, source=source, fetch=Fetch(BODY3), now=NOW)
            self.assertEqual((answer["route"]["route"], answer["reviewer_independent"]), (AG_NEON, True))

    def test_antigravity_over_90_used_no_boost(self):
        weekly = fresh(30, 4 * 86400, 604800)
        self.assertEqual(self.routes(self.balance(self.hinted(91, 1000, weekly=weekly)))[0], CLAUDE_OPUS)
        self.assertEqual(self.routes(self.balance(self.hinted(90, 1000, weekly=weekly)))[0], AG_OPUS)

    def test_plugin_file_five_hour_alone_no_longer_boosts(self):
        self.assertEqual(self.routes(self.balance(self.hinted(20)))[0], CLAUDE_OPUS)


class ReviewPriceBandTest(unittest.TestCase):
    """Price-bounded reviewer independence, author exclusion, basis, named fallback and peer refresh."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def catalog(self, *, astra=(8, 40, 64), fable=(8, 40, 65), neon=(3, 15, 62), carbon=(4, 20, 60), extra=()):
        # Anchor 60 across 5 distinct identities (fable 65, astra 64, neon 62, gpt-6-1-astra 61, carbon 60).
        return body(
            ("anthropic/claude-fable-5-2", 10, *fable),
            ("openai/gpt-6-2-astra", 20, *astra),
            ("google/gemini-4-neon", 30, *neon),
            ("openai/gpt-6-1-astra", 40, 8, 40, 61),
            ("google/gemini-4-carbon", 50, *carbon),
            *fillers(60),
            *extra,
        )

    def run_select(self, models, *, reviewing="google-ai-plan/gemini-4-neon", source=None, raw=None,
                   work_kind="review", constraints=None):
        request = dict(v=2, work_kind=work_kind, task=dict(TASK_CRITICAL), models=models)
        if reviewing is not None:
            request["reviewing"] = reviewing
        if constraints is not None:
            request["constraints"] = constraints
        state = Path(tempfile.mkdtemp(dir=self.root))
        return select(request, state_dir=state, source=source or Facts(), fetch=Fetch(raw or self.catalog()), now=NOW)

    def test_review_prefers_other_lab_in_band(self):
        models = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon"),
                  model("openai", "gpt-6-2-astra")]
        raw = self.catalog(astra=(5, 25, 64))  # price 10 <= 15/8 * 8
        result = self.run_select(models, raw=raw)
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"]),
                         ("selected", "gpt-6-2-astra", True))
        self.assertNotIn("reviewer_basis", result)

    def test_review_same_lab_when_other_labs_out_of_band(self):
        # Worked example: author g at 6; g' at 8 subagent-only (eff 16/3), a at 16, o at 16 -> bound 10 < 16.
        models = [model("google-ai-plan", "gemini-4-neon"), *ag_models("gemini-4-carbon-high"),
                  model("claude-agent", "claude-fable-5-2"), model("openai", "gpt-6-2-astra")]
        result = self.run_select(models)
        self.assertEqual((result["state"], result["route"]["route"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", AG_PATH + ":gemini-4-carbon", False, "price"))

    def test_review_level_basis_when_no_other_lab_qualifies(self):
        models = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon"),
                  model("openai", "gpt-6-2-astra")]
        raw = self.catalog(astra=(5, 25, 55))
        result = self.run_select(models, raw=raw)
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", "gemini-4-carbon", False, "level"))

    def test_review_never_picks_author_when_peer_qualifies(self):
        raw = self.catalog(extra=[("google/gemini-4-neon-fast", 55, 2, 10, 62)])
        models = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-neon-fast"),
                  model("google-ai-plan", "gemini-4-carbon")]
        for reviewing in ("google-ai-plan/gemini-4-neon", "google-ai-plan/gemini-4-neon-fast"):
            with self.subTest(reviewing=reviewing):
                result = self.run_select(models, reviewing=reviewing, raw=raw)
                self.assertEqual((result["route"]["model"], result["reviewer_independent"],
                                  result["reviewer_basis"]),
                                 ("gemini-4-carbon", False, "level"))

    def test_review_author_only_qualifier(self):
        models = [model("google-ai-plan", "gemini-4-neon"), model("claude-agent", "claude-fable-5-2")]
        raw = self.catalog(fable=(8, 40, 55))
        result = self.run_select(models, raw=raw)
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", "gemini-4-neon", False, "level"))

    def test_review_settle_other_fails_falls_to_peers(self):
        models = [model("google-ai-plan", "gemini-4-neon"), *ag_models("gemini-4-carbon-high"),
                  model("openai", "gpt-6-2-astra")]
        raw = self.catalog(astra=(5, 25, 64))  # price 10 <= 15/8 * (16/3), so astra is in `other`
        source = Hinted(drift={"opencode-chatgpt-subscription"})
        result = self.run_select(models, source=source, raw=raw)
        self.assertEqual((result["state"], result["route"]["route"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", AG_PATH + ":gemini-4-carbon", False, "level"))
        self.assertIn(dict(route="opencode-chatgpt-subscription:gpt-6-2-astra", reason="account_changed"),
                      result["excluded"])

    def test_review_quota_penalty_pushes_out_of_band(self):
        models = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon"),
                  model("openai", "gpt-6-2-astra")]
        raw = self.catalog(astra=(6.5, 32.5, 64))  # list price 13 <= 15; penalty 4/5 -> 16.25 > 15
        unpenalized = self.run_select(models, raw=raw)
        self.assertEqual((unpenalized["route"]["model"], unpenalized["reviewer_independent"]),
                         ("gpt-6-2-astra", True))
        penalized = self.run_select(models, source=Hinted({"opencode-chatgpt-subscription:gpt-6-2-astra":
                                                           {"7d": fresh(95, 3 * 86400, 604800)}}), raw=raw)
        self.assertEqual((penalized["route"]["model"], penalized["reviewer_independent"],
                          penalized["reviewer_basis"]),
                         ("gemini-4-carbon", False, "price"))

    def test_review_subagent_preference_pulls_in(self):
        raw = self.catalog()  # fable list price 16; carbon 8 -> bound 15
        native = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon"),
                  model("claude-agent", "claude-fable-5-2")]
        out_of_band = self.run_select(native, raw=raw)
        self.assertEqual((out_of_band["route"]["model"], out_of_band["reviewer_independent"],
                          out_of_band["reviewer_basis"]),
                         ("gemini-4-carbon", False, "price"))
        subagent = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon"),
                    *ag_models("claude-fable-5-2-high")]  # 16 / 1.5 = 10.67 <= 15
        # The preference applies only to a route flagged subagent_only; the shipped rules flag none.
        with with_subagent_only():
            pulled_in = self.run_select(subagent, raw=raw)
        self.assertEqual((pulled_in["route"]["route"], pulled_in["reviewer_independent"]),
                         (AG_PATH + ":claude-fable-5-2", True))
        self.assertNotIn("reviewer_basis", pulled_in)

    def test_review_near_price_model_never_reviewer(self):
        raw = self.catalog(extra=[("anthropic/claude-haiku-5-5", 60, 1, 5, 58.5)])  # 58.5 >= 0.97 * 60, price 2
        models = [model("google-ai-plan", "gemini-4-neon"), model("claude-agent", "claude-haiku-5-5")]
        non_review = self.run_select(models, reviewing=None, work_kind="implementation", raw=raw)
        self.assertEqual(non_review["route"]["model"], "claude-haiku-5-5")
        reviewed = self.run_select(models, raw=raw)
        self.assertEqual((reviewed["route"]["model"], reviewed["alternatives"], reviewed["reviewer_independent"],
                          reviewed["reviewer_basis"]),
                         ("gemini-4-neon", [], False, "level"))
        with_peer = self.run_select([*models, model("google-ai-plan", "gemini-4-carbon")], raw=raw)
        self.assertEqual((with_peer["route"]["model"], with_peer["alternatives"], with_peer["reviewer_basis"]),
                         ("gemini-4-carbon", [], "level"))

    def test_review_included_models_excludes_author(self):
        models = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon")]
        result = self.run_select(models, constraints=dict(included_models=["gemini-4-neon", "gemini-4-carbon"]))
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("gemini-4-carbon", False, "level"))

    def test_review_named_fallback_order(self):
        raw = self.catalog(extra=[("anthropic/claude-haiku-5-5", 60, 1, 5, 50)])
        named = ["gemini-4-neon", "gemini-4-carbon", "claude-haiku-5-5"]
        models = [model("google-ai-plan", "gemini-4-neon"), *ag_models("gemini-4-carbon-high"),
                  model("claude-agent", "claude-haiku-5-5")]
        peer_wins = self.run_select(models, constraints=dict(included_models=named), raw=raw)
        self.assertEqual((peer_wins["route"]["model"], peer_wins["below_level"],
                          peer_wins["reviewer_independent"], peer_wins["reviewer_basis"]),
                         ("gemini-4-carbon", False, False, "level"))
        peer_drifts = self.run_select(models, source=Hinted(drift={AG_PATH}),
                                      constraints=dict(included_models=named), raw=raw)
        self.assertEqual((peer_drifts["route"]["model"], peer_drifts["below_level"],
                          peer_drifts["reviewer_independent"], peer_drifts["reviewer_basis"]),
                         ("gemini-4-neon", False, False, "level"))
        author_over_below = self.run_select([models[0], models[2]],
                                            constraints=dict(included_models=["gemini-4-neon", "claude-haiku-5-5"]),
                                            raw=raw)
        self.assertEqual((author_over_below["route"]["model"], author_over_below["below_level"],
                          author_over_below["reviewer_independent"], author_over_below["reviewer_basis"]),
                         ("gemini-4-neon", False, False, "level"))

    def test_review_step7_confirms_out_of_band_other_lab(self):
        models = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon"),
                  model("openai", "gpt-6-2-astra")]
        source = Hinted(drift={"opencode-google-subscription"})
        result = self.run_select(models, source=source)
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"]),
                         ("selected", "gpt-6-2-astra", True))
        self.assertNotIn("reviewer_basis", result)
        self.assertIn(dict(route="opencode-google-subscription:gemini-4-carbon", reason="account_changed"),
                      result["excluded"])

    def test_non_review_usage_refresh_keeps_band(self):
        models = [model("google-ai-plan", "gemini-4-carbon"), model("openai", "gpt-6-2-astra")]
        source = Due()
        result = self.run_select(models, reviewing=None, work_kind="implementation", source=source)
        self.assertEqual(result["route"]["model"], "gemini-4-carbon")
        self.assertNotIn("usage_refresh", result)
        self.assertEqual(source.due_reads, [])

    def test_review_usage_refresh_sees_peers(self):
        models = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon"),
                  model("openai", "gpt-6-2-astra")]
        source = Due()
        result = self.run_select(models, source=source)
        self.assertEqual((result["route"]["model"], result["reviewer_basis"]), ("gemini-4-carbon", "price"))
        self.assertEqual(result["usage_refresh"], ["chatgpt"])
        self.assertEqual(source.due_reads, ["opencode-chatgpt-subscription:gpt-6-2-astra"])

    def test_review_all_peers_fail_confirmation_author_wins_with_empty_peers(self):
        # Author neon (google-ai-plan) survives while both peers (agy carbon, chatgpt astra) fail confirmation.
        models = [model("google-ai-plan", "gemini-4-neon"), *ag_models("gemini-4-carbon-high"),
                  model("openai", "gpt-6-2-astra")]
        source = Due(drift={AG_PATH, "opencode-chatgpt-subscription"})
        returned_peers = []
        real_choose = selector._choose

        def spy_choose(*args, **kwargs):
            outcome = real_choose(*args, **kwargs)
            returned_peers.append(outcome[6])
            return outcome

        with mock.patch.object(selector, "_choose", side_effect=spy_choose):
            result = self.run_select(models, source=source)
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", "gemini-4-neon", False, "level"))
        self.assertNotIn("usage_refresh", result)
        self.assertEqual(source.due_reads, [])
        self.assertEqual(returned_peers, [[]])

    def _paused_source(self, exhausted, *, recheckable=None, reopen=None, hints=None, drift=()):
        recheck_paths = set(exhausted if recheckable is None else recheckable)
        reopen_paths = set(recheck_paths if reopen is None else reopen)

        class PausedSource(Hinted):
            def __init__(self):
                super().__init__(hints=hints, drift=drift)
                self.exhausted = set(exhausted)
                self.rechecks = []

            def quota_recheck_key(self, route):
                return route["path"] if route["path"] in recheck_paths else None

            def recheck_quota(self, route, *, marker, deadline, cancelled):
                self.rechecks.append(route["route"])
                if route["path"] in reopen_paths:
                    self.exhausted.discard(route["path"])
                    return True
                return False

        return PausedSource()

    def test_held_review_reopens_in_band_other_lab(self):
        models = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon"),
                  model("openai", "gpt-6-2-astra")]
        raw = self.catalog(astra=(5, 25, 64))  # price 10 <= 15/8 * 8
        source = self._paused_source({"opencode-chatgpt-subscription"})
        result = self.run_select(models, source=source, raw=raw)
        self.assertEqual(source.rechecks, ["opencode-chatgpt-subscription:gpt-6-2-astra"])
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"]),
                         ("selected", "gpt-6-2-astra", True))
        self.assertNotIn("reviewer_basis", result)

    def test_held_review_out_of_band_other_lab_not_preferred(self):
        models = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon"),
                  model("openai", "gpt-6-2-astra")]
        source = self._paused_source({"opencode-chatgpt-subscription"})  # astra price 16 > 15/8 * 8
        result = self.run_select(models, source=source)
        self.assertEqual(source.rechecks, [])
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", "gemini-4-carbon", False, "level"))

    def test_held_review_priced_without_exhausted_reading(self):
        # Paused routes use multiplier 1 * subagent_only preference, never reading or using their exhausted meter.
        base = [model("google-ai-plan", "gemini-4-neon"), model("google-ai-plan", "gemini-4-carbon")]
        raw = self.catalog(astra=(7, 35, 64), fable=(10, 50, 65))  # carbon 8 (bound 15); astra 14; ag fable 20/1.5=13.33
        meter_100 = {"7d": fresh(100, 3 * 86400, 604800)}
        for paused_models, paused_path, route_id in (
            ([model("openai", "gpt-6-2-astra")], "opencode-chatgpt-subscription",
             "opencode-chatgpt-subscription:gpt-6-2-astra"),
            (ag_models("claude-fable-5-2-high"), AG_PATH, AG_PATH + ":claude-fable-5-2"),
        ):
            with self.subTest(route_id=route_id):
                source = self._paused_source({paused_path}, reopen=(), hints={route_id: meter_100})
                # The AGY case prices fable with the subagent_only preference, which the shipped rules no longer flag.
                with with_subagent_only() if paused_path == AG_PATH else contextlib.nullcontext():
                    result = self.run_select([*base, *paused_models], source=source, raw=raw)
                self.assertEqual(source.rechecks, [route_id])
                self.assertNotIn(route_id, source.hint_reads)
                self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                                 ("gemini-4-carbon", False, "level"))
        # A 0% boost meter on an out-of-band paused route (16 > 15) is likewise never read or used.
        boost = {"5h": fresh(0, 100, 18000), "7d": fresh(0, 3 * 86400, 604800)}
        source = self._paused_source({"opencode-chatgpt-subscription"},
                                     hints={"opencode-chatgpt-subscription:gpt-6-2-astra": boost})
        result = self.run_select([*base, model("openai", "gpt-6-2-astra")], source=source)
        self.assertEqual(source.rechecks, [])
        self.assertNotIn("opencode-chatgpt-subscription:gpt-6-2-astra", source.hint_reads)
        self.assertEqual((result["route"]["model"], result["reviewer_independent"], result["reviewer_basis"]),
                         ("gemini-4-carbon", False, "level"))

    def test_held_review_no_available_peers_reopens_same_lab_non_author(self):
        # Author neon (agy) wins first pass because claude peer fails confirmation; cheaper paused carbon (8)
        # reopens before out-of-band astra (16).
        models = [*ag_models("gemini-4-neon-high"), model("claude-agent", "claude-fable-5-2"),
                  model("google-ai-plan", "gemini-4-carbon"), model("openai", "gpt-6-2-astra")]
        source = self._paused_source({"opencode-google-subscription", "opencode-chatgpt-subscription"},
                                     drift={"opencode-claude-subscription"})
        result = self.run_select(models, reviewing="agy-client/gemini-4-neon#high", source=source)
        self.assertEqual(source.rechecks, ["opencode-google-subscription:gemini-4-carbon"])
        self.assertEqual((result["state"], result["route"]["route"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", "opencode-google-subscription:gemini-4-carbon", False, "level"))

    def test_held_review_only_author_copies_paused(self):
        models = [*ag_models("gemini-4-neon-high"), model("google-ai-plan", "gemini-4-neon"),
                  model("claude-agent", "claude-fable-5-2")]
        source = self._paused_source({"opencode-google-subscription"}, drift={"opencode-claude-subscription"})
        result = self.run_select(models, reviewing="agy-client/gemini-4-neon#high", source=source)
        self.assertEqual(source.rechecks, [])
        self.assertEqual((result["state"], result["route"]["route"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", AG_PATH + ":gemini-4-neon", False, "level"))

    def test_held_review_unknown_author_lab(self):
        raw = self.catalog(extra=[("openrouter/o-small", 70, 1, 5, 63)])
        models = [model("opencode-go", "o-small"), model("openai", "gpt-6-2-astra")]
        source = self._paused_source({"opencode-chatgpt-subscription"})
        result = self.run_select(models, reviewing="opencode-go/o-small", source=source, raw=raw)
        self.assertEqual(source.rechecks, ["opencode-chatgpt-subscription:gpt-6-2-astra"])
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", "gpt-6-2-astra", False, "level"))

    def test_held_review_never_reopens_author_before_non_author(self):
        # All routes paused; cheaper paused author (neon 6) must not reopen before paused non-author (astra 16).
        models = [model("google-ai-plan", "gemini-4-neon"), model("openai", "gpt-6-2-astra")]
        source = self._paused_source({"opencode-google-subscription", "opencode-chatgpt-subscription"})
        result = self.run_select(models, source=source)
        self.assertEqual(source.rechecks, ["opencode-chatgpt-subscription:gpt-6-2-astra"])
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"]),
                         ("selected", "gpt-6-2-astra", True))
        self.assertNotIn("reviewer_basis", result)

    def test_held_review_second_choose_reports_price_basis_after_reconsider(self):
        # Both paused carbon (8) and out-of-band astra (16) reopen together; second _choose picks carbon with "price".
        models = [*ag_models("gemini-4-neon-high"), model("claude-agent", "claude-fable-5-2"),
                  model("google-ai-plan", "gemini-4-carbon"), model("openai", "gpt-6-2-astra")]
        source = self._paused_source({"opencode-google-subscription", "opencode-chatgpt-subscription"},
                                     drift={"opencode-claude-subscription"})
        source.quota_recheck_key = lambda route: "shared" if route["path"] in (
            "opencode-google-subscription", "opencode-chatgpt-subscription") else None
        real_recheck = source.recheck_quota

        def reopen_both(route, **kw):
            source.exhausted.discard("opencode-google-subscription")
            source.exhausted.discard("opencode-chatgpt-subscription")
            return real_recheck(route, **kw)

        source.recheck_quota = reopen_both
        result = self.run_select(models, reviewing="agy-client/gemini-4-neon#high", source=source)
        self.assertEqual((result["state"], result["route"]["route"], result["reviewer_independent"],
                          result["reviewer_basis"]),
                         ("selected", "opencode-google-subscription:gemini-4-carbon", False, "price"))


if __name__ == "__main__":
    unittest.main()
