"""Protect the council roster check: per-seat status, order, validation and the no-authority boundary."""
import tempfile
import json
from pathlib import Path
import subprocess
import sys
import unittest

from runtime.selection import council, scores
from tests.runtime import test_selector as sel

NOW = 2_000_000


class Facts:
    def __init__(self, billing=True):
        self.calls = []
        self.paid = {}
        self.exhausted = set()
        self.has_billing = billing

    def acquire_billing(self, routes, now):
        self.calls.append(("acquire", len(routes)))

    def billing(self, route, now):
        if not self.has_billing:
            return None
        path = route["path"]
        return dict(producer="invented:first", path=path, account=route["account"], pool=route["pool"],
                    observed_at=now, valid_until=now + 900,
                    paid_crossover=self.paid.get(path, "provider_blocked"))

    def quota(self, route, now):
        return "quota_exhausted" if route["path"] in self.exhausted else None


def model(provider, name, **extra):
    return dict(dict(provider=provider, id=name, model=None, family=None, variants=["low", "high"],
                     context=None, released=5), **extra)


class CouncilTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.state = Path(self.tmp.name).resolve() / "state"

    def roster(self, models, source=None, **extra):
        return council.roster(dict(v=1, models=models, **extra), state_dir=self.state,
                              source=source or Facts(), now=NOW)

    def test_ok_seats_report_paid_overflow(self):
        facts = Facts()
        facts.paid = {"opencode-claude-subscription": "provider_blocked",
                      "opencode-chatgpt-subscription": "provider_managed",
                      "opencode-go-subscription": "unknown"}
        answer = self.roster([model("claude-agent", "opus"), model("openai", "x"), model("opencode-go", "g")], facts)
        self.assertEqual(answer["state"], "checked")
        self.assertEqual([(s["status"], s["paid_overflow"]) for s in answer["seats"]],
                         [("ok", "blocked"), ("ok", "enabled"), ("ok", "unknown")])

    def test_billing_unverified_and_quota_exhausted(self):
        answer = self.roster([model("openai", "x")], Facts(billing=False))
        self.assertEqual(answer["seats"], [dict(provider="openai", id="x", status="billing_unverified",
                                                paid_overflow=None)])
        facts = Facts()
        facts.exhausted = {"opencode-chatgpt-subscription"}
        seat = self.roster([model("openai", "x")], facts)["seats"][0]
        self.assertEqual((seat["status"], seat["paid_overflow"]), ("quota_exhausted", None))

    def test_named_chatgpt_seat_reconsiders_after_the_recheck(self):
        facts = sel.RecheckFacts()
        seat = self.roster([model("openai", "x")], facts)["seats"][0]
        self.assertEqual((seat["status"], seat["paid_overflow"]), ("ok", "blocked"))
        self.assertEqual(len(facts.rechecks), 1)

    def test_named_seat_uses_the_current_chatgpt_pause(self):
        facts = Facts()
        original_billing = facts.billing

        def billing(route, now):
            if route["path"] == sel.PATHS[0]:
                facts.exhausted.add(sel.PATHS[1])
            return original_billing(route, now)

        facts.billing = billing
        rows = self.roster([model("openai", "x"), model("claude-agent", "opus")], facts)["seats"]
        self.assertEqual([row["status"] for row in rows], ["quota_exhausted", "ok"])

    def test_named_seat_uses_quota_recovery_without_client_specific_routing(self):
        facts = Facts()
        facts.exhausted.add(sel.PATHS[0])
        facts.quota_recheck_key = lambda route: "another-client" if route["path"] == sel.PATHS[0] else None
        def recheck(route, *, marker, deadline, cancelled):
            self.assertEqual(marker, route["account_marker"])
            facts.exhausted.remove(route["path"])
        facts.recheck_quota = recheck
        self.assertEqual(self.roster([model("claude-agent", "opus")], facts)["seats"][0]["status"], "ok")

    def test_named_seat_reports_lost_billing_after_a_quota_recheck(self):
        facts = Facts()
        facts.exhausted.add(sel.PATHS[0])
        facts.quota_recheck_key = lambda route: "claude"
        facts.quota_retry_at = lambda route, now: now + 600

        def recheck(*args, **kwargs):
            facts.has_billing = False

        facts.recheck_quota = recheck
        answer = self.roster([model("claude-agent", "opus")], facts)
        self.assertEqual(answer["seats"][0]["status"], "billing_unverified")
        self.assertNotIn("quota_retry_at", answer)

    def test_named_google_plan_seat_reports_ok_quota_with_retry_and_billing_unverified(self):
        self.assertEqual(self.roster([model("google-ai-plan", "gemini-4-neon")])["seats"][0]["status"], "ok")
        facts = Facts()
        facts.exhausted = {"opencode-google-subscription"}
        facts.quota_retry_at = lambda route, now: now + 600
        answer = self.roster([model("google-ai-plan", "gemini-4-neon")], facts)
        self.assertEqual(answer["seats"][0]["status"], "quota_exhausted")
        self.assertEqual(answer["quota_retry_at"], NOW + 600)
        answer = self.roster([model("google-ai-plan", "gemini-4-neon")], Facts(billing=False))
        self.assertEqual(answer["seats"][0]["status"], "billing_unverified")

    def test_order_and_duplicates(self):
        facts = Facts()
        answer = self.roster([model("openai", "x"), model("claude-agent", "opus"), model("openai", "x")], facts)
        self.assertEqual([(s["provider"], s["id"]) for s in answer["seats"]],
                         [("openai", "x"), ("claude-agent", "opus"), ("openai", "x")])
        self.assertEqual(facts.calls, [("acquire", 2)])

    def test_roster_named_efforts_of_one_base(self):
        low, high = (model("agy-acp", f"claude-opus-5-5-{effort}", variants=[])
                     for effort in ("low", "high"))
        names = [("agy-acp", low["id"]), ("agy-acp", high["id"]), ("claude-agent", "opus")]
        facts = Facts()
        answer = self.roster([low, high, model("claude-agent", "opus")], facts)
        self.assertEqual(answer["state"], "checked")
        self.assertEqual([(s["provider"], s["id"], s["status"], s["paid_overflow"]) for s in answer["seats"]],
                         [(*name, "ok", "blocked") for name in names])
        self.assertEqual(facts.calls, [("acquire", 2)])
        facts = Facts()
        facts.exhausted = {sel.AG_PATH}
        answer = self.roster([low, model("claude-agent", "opus"), high], facts)
        self.assertEqual([(s["provider"], s["id"], s["status"]) for s in answer["seats"]],
                         [(*names[0], "quota_exhausted"), (*names[2], "ok"), (*names[1], "quota_exhausted")])
        self.assertTrue(all(set(seat) == {"provider", "id", "status", "paid_overflow"} for seat in answer["seats"]))

    def test_invalid_requests(self):
        one = model("openai", "x")
        bad = [dict(v=2, models=[one]), dict(v=1, models=[]), dict(v=1, models=[one] * 6),
               dict(v=1, models=[one], extra=1), dict(v=1, models=[model("opencode", "x")]),
               dict(v=1, models=[one, model("opencode", "x")]), dict(v=1), [], dict(v=True, models=[one]),
               dict(v=1, models=[one, model("google", "gemini-4-neon")]), dict(v=1, models=[one, "x"])]
        for request in bad:
            with self.subTest(request=request), self.assertRaises(ValueError):
                council.roster(request, state_dir=self.state, source=Facts(), now=NOW)

    def test_authority_fields_false(self):
        answer = self.roster([model("openai", "x")])
        for key in ("admission", "reservation", "spend_permit"):
            self.assertIs(answer[key], False)



class PickTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.source = sel.Facts()
        self.fetch = sel.Fetch()
        self.models = [sel.model("claude-agent", "claude-opus-5-5"), sel.model("claude-agent", "claude-sonnet-5-5"),
                       sel.model("openai", "gpt-6-2-sol")]

    def warm(self):
        self.assertEqual(scores.refresh(self.root, [], sel.NOW, fetch=self.fetch), "stored")
        self.fetch.calls.clear()

    def pick(self, count=3, now=sel.NOW, **extra):
        return council.pick(dict(v=1, count=count, models=self.models, **extra), state_dir=self.root,
                            source=self.source, fetch=self.fetch, now=now)

    def test_picks_one_per_lab_first(self):
        self.warm()
        answer = self.pick()
        self.assertEqual((answer["state"], answer["reason"]), ("picked", None))
        self.assertEqual([(s["provider"], s["id"], s["variant"], s["creator"]) for s in answer["seats"]],
                         [("claude-agent", "claude-opus-5-5", "high", "anthropic"),
                          ("openai", "gpt-6-2-sol", "high", "openai"),
                          ("claude-agent", "claude-sonnet-5-5", "high", "anthropic")])
        self.assertEqual([(s["score"], s["score_source"], s["paid_overflow"]) for s in answer["seats"]],
                         [(80.0, "openrouter", "blocked"), (78.0, "openrouter", "blocked"),
                          (76.0, "openrouter", "blocked")])
        self.assertEqual(answer["attribution"], "Scores: Artificial Analysis via OpenRouter")
        self.assertNotIn("refresh", answer)
        for key in ("admission", "reservation", "spend_permit"):
            self.assertIs(answer[key], False)

    def test_google_plan_is_the_third_lab_in_an_automatic_pick(self):
        self.fetch = sel.Fetch(sel.body(("anthropic/claude-opus-5-5", 10, 5, 25, 80),
                                        ("openai/gpt-6-2-sol", 40, 3, 15, 78), ("google/gemini-4-neon", 30, 4, 20, 70)))
        self.models = [sel.model("claude-agent", "claude-opus-5-5"), sel.model("openai", "gpt-6-2-sol"),
                       sel.model("google-ai-plan", "gemini-4-neon")]
        self.warm()
        answer = self.pick(count=3)
        self.assertEqual((answer["state"], answer["reason"]), ("picked", None))
        self.assertEqual([(s["provider"], s["id"], s["creator"]) for s in answer["seats"]],
                         [("claude-agent", "claude-opus-5-5", "anthropic"), ("openai", "gpt-6-2-sol", "openai"),
                          ("google-ai-plan", "gemini-4-neon", "google")])

    def test_antigravity_seat_keeps_base_and_variant(self):
        from runtime.plans.antigravity import route as antigravity
        self.fetch = sel.Fetch(sel.AG_BODY)
        self.models = sel.ag_models()
        self.warm()
        answer = self.pick(count=2)
        self.assertEqual((answer["state"], answer["reason"]), ("picked", None))
        self.assertEqual([(s["provider"], s["id"], s["variant"], s["creator"], s["score"], s["score_source"])
                          for s in answer["seats"]],
                         [("agy-acp", "gemini-4-neon", "high", "google", 62.0, "openrouter"),
                          ("agy-acp", "claude-opus-5-5", "high", "anthropic", 59.0, "openrouter")])
        for seat in answer["seats"]:
            self.assertFalse(set(antigravity.PRIVATE) & set(seat))
        self.models = sel.ag_models("gemini-3.5-flash-lite")
        seat = self.pick(count=1)["seats"][0]
        self.assertEqual((seat["id"], seat["variant"]), ("gemini-3.5-flash-lite", None))

    def test_js_catalog_mixes_with_native_google_for_selection_and_both_council_paths(self):
        script = """
            import { parseAgyModelsOutput } from './src/agy-acp.js'
            const models = parseAgyModelsOutput('claude-opus-5-5-high\\tClaude Opus (High)')
            console.log(JSON.stringify(models.map(({name, ...entry}) => entry)))
        """
        entries = json.loads(subprocess.check_output(
            ["node", "--input-type=module", "-e", script], cwd=Path(__file__).resolve().parents[2]))
        self.models = [sel.model("google-ai-plan", "gemini-4-neon"), *entries]
        self.fetch = sel.Fetch(sel.AG_BODY)
        self.warm()
        answer = sel.select(dict(v=2, work_kind="implementation", task=sel.TASK, models=self.models),
                            state_dir=self.root, source=self.source, fetch=self.fetch, now=sel.NOW)
        self.assertEqual(answer["state"], "selected")
        roster = council.roster(dict(v=1, models=self.models), state_dir=self.root, source=self.source, now=sel.NOW)
        self.assertEqual([s["status"] for s in roster["seats"]], ["ok", "ok"])
        picked = self.pick(count=2)
        self.assertEqual({s["provider"] for s in picked["seats"]}, {"google-ai-plan", "agy-acp"})
        for result in (answer, roster, picked):
            for key in ("admission", "reservation", "spend_permit"):
                self.assertIs(result[key], False)

    def test_council_seats_follow_home_plan(self):
        self.fetch = sel.Fetch(sel.TIE_BODY)
        self.models = [sel.model("claude-agent", "claude-opus-5-5", released=0),
                       *sel.ag_models("claude-opus-5-5-high", "gemini-4-neon-high"),
                       sel.model("google-ai-plan", "gemini-4-neon", released=0)]
        self.warm()
        # Meters that would move a selection to the other plan change nothing for a seat.
        self.source = sel.Hinted({sel.CLAUDE_OPUS: sel.CLAUDE_PLAIN, sel.AG_OPUS: {"5h": sel.fresh(20, 7200, 18000)},
                                  sel.AG_NEON: {"5h": sel.fresh(20, 7200, 18000)},
                                  sel.GOOGLE_NEON: sel.CLAUDE_PLAIN})
        answer = self.pick(count=2)
        self.assertEqual((answer["state"], answer["reason"]), ("picked", None))
        self.assertEqual([(s["provider"], s["id"], s["creator"]) for s in answer["seats"]],
                         [("agy-acp", "gemini-4-neon", "google"),
                          ("claude-agent", "claude-opus-5-5", "anthropic")])
        self.assertEqual(self.source.hint_reads, [])

    def test_fewer_seats(self):
        self.warm()
        answer = self.pick(count=5)
        self.assertEqual((answer["reason"], len(answer["seats"])), ("fewer_seats", 3))

    def test_exhausted_plan_skipped(self):
        self.warm()
        self.source.exhausted = {"opencode-chatgpt-subscription"}
        answer = self.pick()
        self.assertEqual([s["id"] for s in answer["seats"]], ["claude-opus-5-5", "claude-sonnet-5-5"])
        self.assertEqual(answer["reason"], "fewer_seats")
        self.assertIn(dict(route="opencode-chatgpt-subscription:gpt-6-2-sol", reason="quota_exhausted"),
                      answer["excluded"])

    def test_automatic_recheck_only_runs_for_an_unfilled_distinct_seat(self):
        self.warm()
        self.source = sel.RecheckFacts()
        self.assertEqual(len(self.pick(count=2)["seats"]), 2)
        self.assertEqual(self.source.rechecks, [])
        answer = self.pick(count=3)
        self.assertEqual({s["id"] for s in answer["seats"]}, {"claude-opus-5-5", "claude-sonnet-5-5", "gpt-6-2-sol"})
        self.assertEqual(len(self.source.rechecks), 1)
        self.source = sel.RecheckFacts()
        self.models = [model("opencode-go", "gpt-6-2-sol"), model("openai", "gpt-6-2-sol")]
        self.assertEqual(len(self.pick(count=2)["seats"]), 1)
        self.assertEqual(self.source.rechecks, [])

    def test_account_change_drops_seat(self):
        self.warm()
        self.source.change = True
        # One model per plan: the fake reports a change from a plan's second read on.
        self.models = [self.models[0], self.models[2]]
        answer = self.pick(count=2)
        self.assertEqual((answer["seats"], answer["reason"]), ([], "no_eligible_route"))
        self.assertEqual({item["reason"] for item in answer["excluded"]}, {"account_changed"})

    def test_no_scores_answers_reason(self):
        self.fetch = sel.Fetch(None)
        answer = self.pick()
        self.assertEqual((answer["state"], answer["seats"], answer["reason"]), ("picked", [], "scores_unavailable"))
        self.assertEqual(self.fetch.calls, [scores.FIRST_TIMEOUT])

    def test_due_refresh_is_flagged(self):
        self.warm()
        self.assertEqual(self.pick(now=sel.NOW + scores.CEILING + 1)["refresh"], dict(wanted=[]))

    def test_invalid_pick_requests(self):
        models = self.models
        bad = [dict(v=2, count=3, models=models), dict(v=1, count=0, models=models), dict(v=1, count=6, models=models),
               dict(v=1, count=True, models=models), dict(v=1, count="3", models=models), dict(v=1, models=models),
               dict(v=1, count=3, models=models, extra=1), dict(v=1, count=3), dict(v=True, count=3, models=models), []]
        for request in bad:
            with self.subTest(request=request), self.assertRaises(ValueError):
                council.pick(request, state_dir=self.root, source=self.source, fetch=self.fetch, now=sel.NOW)

    def test_cli_pick_failure_is_failed(self):
        script = Path(__file__).resolve().parents[2] / "scripts" / "select.py"
        done = subprocess.run([sys.executable, "-B", str(script), "--state-dir", str(self.root), "--council-pick"],
                              input=b'{"v": 1, "count": 9}', capture_output=True, timeout=60)
        self.assertEqual(json.loads(done.stdout), {"state": "failed"})


if __name__ == "__main__":
    unittest.main()
