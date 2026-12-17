"""Protect the local `agy acp` route fold: effort-suffixed ids from `agy models` (and pre-folded base entries)
become one route per backend model, scored by its own OpenRouter entry under its own lab."""
from pathlib import Path
import tempfile
import unittest

from runtime.plans.antigravity import route as antigravity
from runtime.selection import routing, routing_paths, scores, selector
from tests.runtime import test_selector as sel

OBSERVED = [f"{base}-{effort}" for base, efforts in (
    ("claude-opus-5-5", ("low", "medium", "high")), ("claude-sonnet-5-5", ("low", "medium", "high")),
    ("gemini-4-carbon", ("low", "medium", "high")), ("gemini-4-neon", ("low", "medium", "high", "xhigh")),
    ("gemini-4-hydrogen", ("low", "medium", "high", "xhigh")),
) for effort in efforts]
VARIANTS = {"claude-opus-5-5": ["low", "medium", "high"], "claude-sonnet-5-5": ["low", "medium", "high"],
            "gemini-4-carbon": ["low", "medium", "high"], "gemini-4-neon": ["low", "medium", "high", "xhigh"],
            "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"]}
SCORED = {"claude-opus-5-5": ("anthropic", "claude-opus-5-5", 59, 5, 25),
          "claude-sonnet-5-5": ("anthropic", "claude-sonnet-5-5", 55, 3, 15),
          "gemini-4-neon": ("google", "gemini-4-neon", 62, 4, 20),
          "gemini-4-carbon": ("google", "gemini-4-carbon", 60, 2, 12),
          "gemini-4-hydrogen": ("google", "gemini-4-hydrogen", 54, 1, 5)}
BODY = sel.body(*(row for creator, key, score, low, high in SCORED.values() for row in (
    (f"{creator}/{key}", 10, low, high, score), (f"{creator}/{key}-batch", 10, low / 2, high / 2, score))))


def model(name, **extra):
    return sel.model("agy-acp", name, **dict(dict(variants=[], released=0), **extra))


def observed():
    return [model(name) for name in OBSERVED]


def route_of(base):
    return f"{antigravity.PATH}:{base}"


class SplitTest(unittest.TestCase):
    def test_split(self):
        self.assertEqual(antigravity.split("claude-opus-5-5-high"), ("claude-opus-5-5", "high"))
        self.assertEqual(antigravity.split("gemini-4-hydrogen-xhigh"), ("gemini-4-hydrogen", "xhigh"))
        self.assertEqual(antigravity.split("gemini-4-neon"), ("gemini-4-neon", None))
        self.assertEqual(antigravity.split("x-1-max"), ("x-1", "max"))
        self.assertEqual(antigravity.split("x-1-ultra"), ("x-1-ultra", None))
        self.assertEqual(antigravity.split("high"), ("high", None))
        self.assertIsNone(antigravity.split(""))
        self.assertIsNone(antigravity.split(None))

    def test_base_creator_and_group(self):
        self.assertEqual(antigravity.base_of("gemini-4-hydrogen-high"), "gemini-4-hydrogen")
        self.assertIsNone(antigravity.base_of(""))
        self.assertEqual([antigravity.creator_of(base) for base in (
            "claude-opus-5-5", "gemini-4-neon", "gemma-9", "gpt-oss-200b", "gpt-6-2-sol", "mystery-1")],
            ["anthropic", "google", "google", "openai", None, None])
        self.assertEqual([antigravity.group_of(base) for base in (
            "claude-opus-5-5", "gpt-oss-200b", "gemini-4-neon", "mystery-1", None)],
            ["claude", "claude", "gemini-pro", None, None])


class FoldTest(unittest.TestCase):
    def test_rule_is_the_agy_acp_rule(self):
        rule = next(rule for rule in routing_paths.load_rules()["paths"] if rule["provider"] == "agy-acp")
        self.assertEqual(rule, {
            "path": "agy-acp-subscription", "provider": "agy-acp",
            "harness": "agy acp via vibe-workflow", "billing_class": "included_subscription",
            "account": "agy-acp-account", "pool": "agy-acp-subscription", "windows": ["5h", "7d"],
            "window_unit": "utilization_thousandths", "demand_scope": "per_group", "subagent_only": True})
        self.assertEqual((antigravity.PATH, antigravity.PROVIDER), (rule["path"], rule["provider"]))
        self.assertEqual([r["path"] for r in routing_paths.load_rules()["paths"] if "subagent_only" in r], [rule["path"]])
        self.assertFalse(any(r["provider"] == "google" for r in routing_paths.load_rules()["paths"]))

    def test_fold_observed_catalog(self):
        routes = routing_paths.routes(observed())
        self.assertEqual([(item["model_id"], item["variants"]) for item in routes],
                         [(base, VARIANTS[base]) for base in (
                             "claude-opus-5-5", "claude-sonnet-5-5", "gemini-4-carbon", "gemini-4-neon",
                             "gemini-4-hydrogen")])
        for item in routes:
            base = item["model_id"]
            self.assertEqual((item["path"], item["provider"], item["model"], item["route"]),
                             (antigravity.PATH, "agy-acp", base, route_of(base)))
            self.assertEqual((item["family"], item["demand"], item["released"]), (None, None, 0))
            self.assertEqual(sorted(item["targets"]), sorted(VARIANTS[base]))
        hydrogen = routes[4]
        self.assertEqual(hydrogen["targets"]["high"], "gemini-4-hydrogen-high")
        self.assertEqual(antigravity.concrete(hydrogen), hydrogen["members"])
        self.assertEqual(antigravity.target(hydrogen, "low"), "gemini-4-hydrogen-low")
        self.assertEqual(sum(len(item["members"]) for item in routes), len(OBSERVED))

    def test_fold_preserves_pre_folded_variants(self):
        found = routing_paths.routes([model("gemini-4-neon", variants=["high", "low", "xhigh"])])
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["model"], "gemini-4-neon")
        self.assertEqual(found[0]["variants"], ["low", "high", "xhigh"])
        self.assertEqual(found[0]["targets"]["xhigh"], "gemini-4-neon-xhigh")

    def test_fold_groups_context_and_ignores_plain_google(self):
        found = routing_paths.routes([
            model("x-1-low", context=2000), model("x-1-high", context=1000),
            model("y-2-low", context=500), model("y-2-high"),
            sel.model("openai", "gpt-x"), sel.model("google", "gemini-4-neon")])
        self.assertEqual([(item["route"], item["context_limit"]) for item in found],
                         [("opencode-chatgpt-subscription:gpt-x", None), (route_of("x-1"), 1000),
                          (route_of("y-2"), None)])
        self.assertEqual(found[1]["members"], ["x-1-low", "x-1-high"])
        self.assertNotIn("targets", found[0])

    def test_fold_respects_cap(self):
        many = [model(f"x-{n}-high") for n in range(513)]
        with self.assertRaisesRegex(ValueError, "invalid_request"):
            routing_paths.routes(many)
        self.assertEqual(len(routing_paths.routes(many[:512])), 512)


class CoverageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.assertEqual(scores.refresh(self.root, [], sel.NOW, fetch=sel.Fetch(BODY)), "stored")

    def candidates(self, level):
        return selector._candidates(observed(), level, {}, 0, state_dir=self.root, source=sel.Facts(),
                                    fetch=sel.Fetch(None), fixed=sel.NOW)

    def test_coverage_exact_openrouter(self):
        for level in (1, 2, 3):
            with self.subTest(level=level):
                pool = self.candidates(level)
                self.assertEqual(pool["excluded"], [])
                found = {item["model_id"]: item for item in pool["candidates"]}
                self.assertEqual(set(found), set(SCORED))
                for base, (creator, key, score, low, high) in SCORED.items():
                    item = found[base]
                    self.assertEqual((item["score_source"], item["score"], item["price"]),
                                     ("openrouter", float(score), routing.price(low, high)), base)
                    self.assertEqual((pool["creators"][item["route"]], pool["keys"][item["route"]],
                                      pool["labs"][item["route"]]), (creator, key, creator), base)
                    self.assertEqual(item["effort"], routing.effort_for(level, VARIANTS[base]), base)
                self.assertEqual(pool["wanted"], set())


class UnrecognisedBaseTest(unittest.TestCase):
    """A base whose leading token names no lab has no creator to bound a borrowed score, so it never borrows one."""
    MODELS = ("mystery-2-high", "claude-opus-5-6-high")

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()

    def candidates(self, *rows):
        raw = sel.body(("otherlab/mystery-1", 10, 1, 5, 70), ("anthropic/claude-opus-5-5", 10, 5, 25, 59),
                       ("google/gemini-4-neon", 10, 4, 20, 62), *rows)
        self.assertEqual(scores.refresh(self.root, [], sel.NOW, fetch=sel.Fetch(raw)), "stored")
        return selector._candidates([model(name) for name in self.MODELS], 3, {}, 0, state_dir=self.root,
                                    source=sel.Facts(), fetch=sel.Fetch(None), fixed=sel.NOW)

    def test_a_foreign_lab_family_score_is_never_borrowed(self):
        pool = self.candidates()
        self.assertEqual(pool["excluded"], [dict(route=route_of("mystery-2"), reason="unscored")])
        self.assertEqual((pool["unscored"], pool["wanted"]), (1, {"mystery-2", "claude-opus-5-6"}))
        self.assertEqual([(item["model_id"], item["score"], item["score_source"], pool["creators"][item["route"]])
                          for item in pool["candidates"]], [("claude-opus-5-6", 59.0, "family", "anthropic")])
        answer = selector.select(dict(v=2, work_kind="planning", task=dict(sel.TASK),
                                      models=[model(self.MODELS[0])]), state_dir=self.root, source=sel.Facts(),
                                 fetch=sel.Fetch(None), now=sel.NOW)
        self.assertEqual((answer["state"], answer["reason"], answer["route"]), ("no_selection", "unscored", None))

    def test_an_exact_row_still_scores_an_unrecognised_base(self):
        pool = self.candidates(("otherlab/mystery-2", 10, 2, 8, 66))
        found = {item["model_id"]: item for item in pool["candidates"]}
        self.assertEqual((pool["excluded"], set(found)), ([], {"mystery-2", "claude-opus-5-6"}))
        item = found["mystery-2"]
        self.assertEqual((item["score"], item["score_source"], item["price"], pool["creators"][item["route"]]),
                         (66.0, "openrouter", routing.price(2, 8), "otherlab"))


if __name__ == "__main__":
    unittest.main()
