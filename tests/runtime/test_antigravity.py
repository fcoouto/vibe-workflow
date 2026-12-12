"""Protect the Antigravity plugin fold: effort-in-id models become one route per backend model, scored by its own
OpenRouter entry under its own lab."""
from pathlib import Path
import tempfile
import unittest

from runtime import antigravity, routing, routing_paths, scores, selector
from tests.runtime import test_selector as sel

# Labelled evidence, not rules: the ids the design spec's evidence lists for the plugin's catalog (2026-12-12).
OBSERVED = [f"antigravity-{base}-{effort}" for base, efforts in (
    ("claude-opus-5-5", ("low", "medium", "high")), ("claude-sonnet-5-5", ("low", "medium", "high")),
    ("gemini-4-carbon", ("low", "medium", "high")), ("gemini-4-neon", ("low", "medium", "high", "xhigh")),
    ("gemini-4-hydrogen", ("low", "medium", "high", "xhigh")), ("gemini-4-hydrogen-tiered", ("high", "xhigh")),
) for effort in efforts] + ["antigravity-gemini-3.5-flash-lite"]
VARIANTS = {"claude-opus-5-5": ["low", "medium", "high"], "claude-sonnet-5-5": ["low", "medium", "high"],
            "gemini-4-carbon": ["low", "medium", "high"], "gemini-4-neon": ["low", "medium", "high", "xhigh"],
            "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"], "gemini-3.5-flash-lite": []}
# base: (OpenRouter creator, key, score, input and output price per million tokens).
SCORED = {"claude-opus-5-5": ("anthropic", "claude-opus-5-5", 59, 5, 25),
          "claude-sonnet-5-5": ("anthropic", "claude-sonnet-5-5", 55, 3, 15),
          "gemini-4-neon": ("google", "gemini-4-neon", 62, 4, 20),
          "gemini-4-carbon": ("google", "gemini-4-carbon", 60, 2, 12),
          "gemini-4-hydrogen": ("google", "gemini-4-hydrogen", 54, 1, 5),
          "gemini-3.5-flash-lite": ("google", "gemini-3-5-flash-lite", 12, 0.1, 0.4)}
# Every entry has a `-batch` twin with the same score at half the price; an exact lookup must never land on it.
BODY = sel.body(*(row for creator, key, score, low, high in SCORED.values() for row in (
    (f"{creator}/{key}", 10, low, high, score), (f"{creator}/{key}-batch", 10, low / 2, high / 2, score))))


def model(name, **extra):
    return sel.model("google", name, **dict(dict(variants=[], released=0), **extra))


def observed():
    return [model(name) for name in OBSERVED]


def route_of(base):
    return f"{antigravity.PATH}:{antigravity.PREFIX}{base}"


class SplitTest(unittest.TestCase):
    def test_split(self):
        self.assertEqual(antigravity.split("antigravity-claude-opus-5-5-high"), ("claude-opus-5-5", "high", False))
        self.assertEqual(antigravity.split("antigravity-gemini-4-hydrogen-tiered-xhigh"),
                         ("gemini-4-hydrogen", "xhigh", True))
        self.assertEqual(antigravity.split("antigravity-gemini-3.5-flash-lite"),
                         ("gemini-3.5-flash-lite", None, False))
        self.assertIsNone(antigravity.split("antigravity-x-tiered"))
        self.assertIsNone(antigravity.split("gemini-4-neon"))

    def test_split_odd_suffixes(self):
        self.assertEqual(antigravity.split("antigravity-x-1-max"), ("x-1", "max", False))
        self.assertEqual(antigravity.split("antigravity-x-1-ultra"), ("x-1-ultra", None, False))
        self.assertIsNone(antigravity.split("antigravity-"))
        # An effort or a tier marker with no model before it names nothing.
        self.assertEqual(antigravity.split("antigravity-high"), ("high", None, False))
        self.assertIsNone(antigravity.split("antigravity-tiered-high"))
        self.assertIsNone(antigravity.split("antigravity-tiered"))
        self.assertIsNone(antigravity.split(None))

    def test_base_and_creator(self):
        self.assertEqual(antigravity.base_of("antigravity-gemini-4-hydrogen-tiered-high"), "gemini-4-hydrogen")
        self.assertIsNone(antigravity.base_of("gemini-4-neon"))
        self.assertEqual([antigravity.creator_of(base) for base in (
            "claude-opus-5-5", "gemini-4-neon", "gemma-9", "gpt-oss-200b", "gpt-6-2-sol", "mystery-1")],
            ["anthropic", "google", "google", "openai", None, None])


class FoldTest(unittest.TestCase):
    def test_rule_is_the_spec_rule(self):
        rule = next(rule for rule in routing_paths.load_rules()["paths"] if rule["provider"] == "google")
        self.assertEqual(rule, {
            "path": "opencode-antigravity-subscription", "provider": "google", "model_prefix": "antigravity-",
            "harness": "opencode plugin opencode-antigravity-auth", "billing_class": "included_subscription",
            "account": "antigravity-pool", "pool": "antigravity-subscription", "windows": ["group"],
            "window_unit": "utilization_thousandths", "demand_scope": "per_group"})
        self.assertEqual((antigravity.PATH, antigravity.PREFIX), (rule["path"], rule["model_prefix"]))

    def test_fold_observed_catalog(self):
        routes = routing_paths.routes(observed())
        self.assertEqual([(item["model_id"], item["variants"]) for item in routes],
                         [(base, VARIANTS[base]) for base in (
                             "claude-opus-5-5", "claude-sonnet-5-5", "gemini-4-carbon", "gemini-4-neon",
                             "gemini-4-hydrogen", "gemini-3.5-flash-lite")])
        for item in routes:
            base = item["model_id"]
            self.assertEqual((item["path"], item["provider"], item["model"], item["route"]),
                             (antigravity.PATH, "google", "antigravity-" + base, route_of(base)))
            self.assertEqual((item["family"], item["demand"], item["released"]), (None, None, 0))
            self.assertEqual(sorted(item["targets"]), sorted(VARIANTS[base] or [""]))
        hydrogen = routes[4]
        self.assertEqual(hydrogen["targets"]["high"], "antigravity-gemini-4-hydrogen-high")
        self.assertEqual(hydrogen["targets"]["xhigh"], "antigravity-gemini-4-hydrogen-xhigh")
        self.assertEqual(len(hydrogen["members"]), 6)
        self.assertLessEqual({"antigravity-gemini-4-hydrogen-tiered-high", "antigravity-gemini-4-hydrogen-tiered-xhigh"},
                             set(hydrogen["members"]))
        self.assertEqual(antigravity.concrete(hydrogen), hydrogen["members"])
        self.assertEqual(antigravity.target(hydrogen, "low"), "antigravity-gemini-4-hydrogen-low")
        lite = routes[5]
        self.assertEqual((lite["targets"], lite["members"], antigravity.target(lite, None)),
                         ({"": "antigravity-gemini-3.5-flash-lite"}, ["antigravity-gemini-3.5-flash-lite"],
                          "antigravity-gemini-3.5-flash-lite"))
        self.assertEqual(sum(len(item["members"]) for item in routes), len(OBSERVED))

    def test_tiered_only_effort_is_target(self):
        only = routing_paths.routes([model("antigravity-x-1-tiered-high")])
        self.assertEqual([(item["model_id"], item["variants"], item["targets"]) for item in only],
                         [("x-1", ["high"], {"high": "antigravity-x-1-tiered-high"})])
        # A plain id wins over a tiered one for the same effort, whichever is listed first.
        for names in (("antigravity-x-1-tiered-high", "antigravity-x-1-high", "antigravity-x-1-tiered-max"),
                      ("antigravity-x-1-high", "antigravity-x-1-tiered-max", "antigravity-x-1-tiered-high")):
            with self.subTest(names=names):
                found = routing_paths.routes([model(name) for name in names])
                self.assertEqual(len(found), 1)
                self.assertEqual(found[0]["variants"], ["high", "max"])
                self.assertEqual(found[0]["targets"], {"high": "antigravity-x-1-high",
                                                       "max": "antigravity-x-1-tiered-max"})
                self.assertEqual(sorted(found[0]["members"]), sorted(names))

    def test_fold_groups_context_and_drops_tier_routers(self):
        found = routing_paths.routes([
            model("antigravity-x-1-low", context=2000), model("antigravity-x-1-high", context=1000),
            model("antigravity-y-2-low", context=500), model("antigravity-y-2-high"),
            model("antigravity-x-1-tiered"), model("antigravity-x-1-high", context=100000),
            sel.model("openai", "gpt-x"), model("gemini-4-neon")])
        self.assertEqual([(item["route"], item["context_limit"]) for item in found],
                         [("opencode-chatgpt-subscription:gpt-x", None), (route_of("x-1"), 1000),
                          (route_of("y-2"), None)])
        self.assertEqual(found[1]["members"], ["antigravity-x-1-low", "antigravity-x-1-high"])
        self.assertNotIn("targets", found[0])

    def test_fold_respects_cap(self):
        many = [model(f"antigravity-x-{n}-high") for n in range(513)]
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
        """User requirement: every available model resolves to its own OpenRouter entry under its own lab."""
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
                anchor = scores.anchor(pool["cache"])
                floor = routing.bars(anchor)[level - 1] - routing.TOLERANCE
                clearing = {base for base, row in SCORED.items() if row[2] >= floor}
                self.assertEqual({item["model_id"] for item in routing.order(pool["candidates"], level, anchor)},
                                 clearing)
                self.assertTrue(clearing and clearing != set(SCORED))


class UnrecognisedBaseTest(unittest.TestCase):
    """A base whose leading token names no lab has no creator to bound a borrowed score, so it never borrows one."""
    MODELS = ("antigravity-mystery-2-high", "antigravity-claude-opus-5-6-high")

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
        # A recognised base keeps the normal fallback: an older version's score, bounded by its own lab.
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
