"""Protect the Antigravity plugin fold: effort-in-id models become one route per backend model, scored by its own
OpenRouter entry under its own lab."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from runtime.plans.antigravity import route as antigravity
from runtime.selection import routing, routing_paths, scores, selector, usage_balance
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
        # A lone effort is kept as the base; a tier marker with no model before it names nothing.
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


NOW = sel.NOW
CLAUDE, NEON, CARBON, FLASH = "claude-opus-5-5", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"


def quota(group, fraction, reset, *, key="resetTime"):
    """One cached quota group, its reset `key` an instant in epoch seconds."""
    return {group: {"remainingFraction": fraction, key: sel.iso(reset)}}


def account(*, cache=None, updated=NOW - 60, marks=None, **extra):
    """One plugin account: a cache `updated` at epoch seconds (None for none), and rate-limit marks in ms."""
    record = dict(enabled=True, verificationRequired=False, cachedQuota={} if cache is None else cache,
                  cachedQuotaUpdatedAt=None if updated is None else updated * 1000,
                  rateLimitResetTimes={} if marks is None else marks)
    return dict(record, **extra)


def at(second):
    return second * 1000


class QuotaGateTest(unittest.TestCase):
    """The plugin's accounts file gates each quota group; no account data beyond the gate's fields is kept."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name).resolve()
        self.path = self.home / "antigravity-accounts.json"

    def write(self, *accounts):
        self.path.write_text(json.dumps(dict(version=4, activeIndex=0, accounts=list(accounts))))

    def gate(self, base, now=NOW):
        return antigravity.gate(antigravity.read_pool(self.path), dict(model_id=base), now)

    def test_zero_usable_accounts_is_unverified(self):
        self.write(account(enabled=False), account(verificationRequired=True))
        self.assertEqual(self.gate(CLAUDE), ("billing_unverified", None))
        self.write()
        self.assertEqual(self.gate(CLAUDE), ("billing_unverified", None))

    def test_missing_or_no_cache_not_blocked(self):
        self.assertEqual(self.gate(CLAUDE), (None, None))
        for cache in ({}, []):
            with self.subTest(cache=cache):
                self.write(account(cache=cache))
                self.assertEqual(self.gate(CLAUDE), (None, None))
        self.write(account(cache=quota("claude", 0, NOW + 3600), updated=NOW - 1801))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 3600))
        self.write(account(cache=quota("claude", 0.05, NOW + 3600), updated=NOW - 1801))
        self.assertEqual(self.gate(CLAUDE), (None, None))

    def test_zero_without_reset(self):
        zero = {"claude": dict(remainingFraction=0)}
        self.write(account(cache=zero, updated=NOW))
        before = self.path.read_bytes()
        self.assertEqual(self.gate(CLAUDE, NOW + 1801), ("quota_exhausted", 12599))
        self.assertEqual(self.gate(CLAUDE, NOW + 14399), ("quota_exhausted", 1))
        self.assertEqual(self.gate(CLAUDE, NOW + 14400), (None, None))
        self.assertEqual(self.gate(NEON), (None, None))
        self.assertEqual(antigravity.meters(antigravity.read_pool(self.path), dict(model_id=CLAUDE), NOW), {})
        self.assertEqual(self.path.read_bytes(), before)
        healthy = account(cache=quota("claude", 0.8, NOW + 600), updated=NOW)
        self.write(account(cache=zero), healthy)
        self.assertEqual(self.gate(CLAUDE), (None, None))
        for row in (healthy, account(cache=zero, updated=None), account(cache=zero, updated=NOW + 1),
                    account(cache={"claude": dict(remainingFraction=0.01)}),
                    account(cache=quota("claude", 0, NOW - 60)), account(cache=quota("claude", 0, NOW - 1))):
            self.write(row)
            self.assertEqual(self.gate(CLAUDE), (None, None))

    def test_mark_expiry_only_releases_its_own_older_zero(self):
        zero = {"gemini-pro": dict(remainingFraction=0, resetTime="invalid")}
        marks = {"gemini-antigravity:gemini-4-neon-high": at(NOW + 100)}
        self.write(account(cache=zero, updated=NOW, marks=marks))
        self.assertEqual(self.gate(NEON), ("quota_exhausted", 100))
        self.assertEqual(self.gate(NEON, NOW + 100), (None, None))
        self.assertEqual(self.gate(CARBON, NOW + 100), ("quota_exhausted", 14300))
        self.write(account(cache=zero, updated=NOW + 100, marks=marks))
        self.assertEqual(self.gate(NEON, NOW + 100), ("quota_exhausted", 14400))

    def test_fresh_low_blocks_group_only(self):
        self.write(account(cache=quota("claude", 0.05, NOW + 3600)))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 3600))
        self.assertEqual(self.gate(NEON), (None, None))
        self.write(account(cache=quota("claude", 0.10, NOW + 3600)))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 3600))

    def test_all_accounts_rule(self):
        self.write(account(cache=quota("claude", 0.9, NOW + 3600)), account(cache=quota("claude", 0, NOW + 3000)))
        self.assertEqual(self.gate(CLAUDE), (None, None))
        self.write(account(cache=quota("claude", 0, NOW + 3600)), account(cache=quota("claude", 0, NOW + 1800)))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 1800))
        self.write(account(enabled=False, cache=quota("claude", 0.9, NOW + 100)),
                   account(cache=quota("claude", 0, NOW + 3600)))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 3600))

    def test_retry_precedence(self):
        self.write(account(cache=quota("claude", 0.05, NOW + 3600), marks={"claude": at(NOW + 600)}))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 600))
        both = {"claude": dict(remainingFraction=0.05, resetTime=sel.iso(NOW + 7200),
                               remainingFractionResetTime=sel.iso(NOW + 3600))}
        self.write(account(cache=both))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 3600))
        self.write(account(cache=quota("claude", 0.05, NOW + 7200)))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 7200))

    def test_marks(self):
        stale = dict(cache=quota("claude", 0, NOW + 3600), updated=NOW - 1801, marks={"claude": at(NOW + 600)})
        self.write(account(**stale))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 600))
        self.assertEqual(self.gate(NEON), (None, None))
        for mark in ("gemini-antigravity:antigravity-gemini-4-neon-high", "gemini-antigravity:gemini-4-neon-high"):
            with self.subTest(mark=mark):
                self.write(account(marks={mark: at(NOW + 600)}))
                self.assertEqual(self.gate(NEON), ("quota_exhausted", 600))
                self.assertEqual(self.gate(CARBON), (None, None))
        self.write(account(marks={"gemini-antigravity": at(NOW + 600)}))
        for base in (NEON, CARBON, FLASH):
            self.assertEqual(self.gate(base), ("quota_exhausted", 600), base)
        self.assertEqual(self.gate(CLAUDE), (None, None))
        self.write(account(marks={"claude": at(NOW - 1)}))
        self.assertEqual(self.gate(CLAUDE), (None, None))

    def test_future_dated_cache_is_not_fresh(self):
        self.write(account(cache=quota("claude", 0, NOW + 3600), updated=NOW + 120))
        self.assertEqual(self.gate(CLAUDE), (None, None))

    def test_mark_or_reset_beyond_eight_days_is_ignored(self):
        day = 86400
        self.write(account(marks={"claude": at(NOW + 9 * day)}))
        self.assertEqual(self.gate(CLAUDE), (None, None))
        self.write(account(marks={"claude": at(NOW + 7 * day)}))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 7 * day))
        self.write(account(cache=quota("claude", 0, NOW + 9 * day), updated=NOW - 60))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 14340))
        self.write(account(cache=quota("claude", 0.05, NOW + 9 * day), updated=NOW - 60))
        self.assertEqual(self.gate(CLAUDE), (None, None))
        self.write(account(cache=quota("claude", 0, NOW + 7 * day), updated=NOW - 60))
        self.assertEqual(self.gate(CLAUDE), ("quota_exhausted", 7 * day))

    def test_group_of(self):
        self.assertEqual([antigravity.group_of(base) for base in (CLAUDE, NEON, FLASH, "mystery-1", None)],
                         ["claude", "gemini-pro", "gemini-flash", None, None])

    def test_read_pool_converts_units_and_keeps_only_gate_fields(self):
        cache = {"claude": dict(remainingFraction=0.05, resetTime=sel.iso(NOW + 7200),
                                remainingFractionResetTime=sel.iso(NOW + 3600))}
        self.write(account(cache=cache, updated=NOW - 60, marks={"claude": at(NOW + 600)}))
        self.assertEqual(antigravity.read_pool(self.path), [dict(
            enabled=True, verification_required=False, updated_at=NOW - 60, marks={"claude": NOW + 600},
            quota={"claude": dict(fraction=0.05, reset_at=NOW + 3600)})])

    def test_read_pool_rejects_bad_files(self):
        self.assertIsNone(antigravity.read_pool(self.home / "missing.json"))
        target = self.home / "target.json"
        target.write_text(json.dumps(dict(accounts=[])))
        os.symlink(target, self.home / "link.json")
        self.assertIsNone(antigravity.read_pool(self.home / "link.json"))
        (self.home / "folder.json").mkdir()
        self.assertIsNone(antigravity.read_pool(self.home / "folder.json"))
        self.path.write_text(json.dumps(dict(accounts=[], padding="x" * (1 << 20))))
        self.assertIsNone(antigravity.read_pool(self.path))
        for text in ("{not json", json.dumps(dict(accounts="nope")), json.dumps(dict(accounts=["x"]))):
            with self.subTest(text=text):
                self.path.write_text(text)
                self.assertIsNone(antigravity.read_pool(self.path))

    def test_directory_at_the_path_is_none_and_leaks_no_descriptor(self):
        folder = self.home / "folder.json"
        folder.mkdir()

        def open_descriptors():
            return len(os.listdir("/dev/fd"))

        before = open_descriptors()
        for _ in range(20):
            self.assertIsNone(antigravity.read_pool(folder))
        self.assertEqual(open_descriptors(), before)

    def test_huge_numbers_neither_raise_nor_block(self):
        huge = 10 ** 400  # more digits than a float can hold; the reader must neither raise nor keep it
        cases = {
            "cache time": account(cache=quota("claude", 0.05, NOW + 3600), cachedQuotaUpdatedAt=huge),
            "fraction": account(cache={"claude": dict(remainingFraction=huge, resetTime=sel.iso(NOW + 3600))}),
            "mark": account(marks={"claude": huge}),
        }
        for name, record in cases.items():
            with self.subTest(name=name):
                self.write(record)
                self.assertIsNotNone(antigravity.read_pool(self.path))
                self.assertEqual(self.gate(CLAUDE), (None, None))

    def test_read_pool_drops_a_malformed_fraction(self):
        self.write(account(cache={"claude": dict(remainingFraction="0.05", resetTime=sel.iso(NOW + 3600))}))
        self.assertEqual(antigravity.read_pool(self.path)[0]["quota"], {"claude": {"reset_at": NOW + 3600}})
        self.assertEqual(self.gate(CLAUDE), (None, None))

    def test_read_pool_keeps_no_secrets(self):
        secrets = dict(id="ACCOUNT-SENTINEL", email="SENTINEL@example.invalid", refreshToken="REFRESH-SENTINEL",
                       projectId="PROJECT-SENTINEL", managedProjectId="MANAGED-SENTINEL")
        self.write(dict(account(cache=quota("claude", 0.05, NOW + 3600)), **secrets))
        kept = repr(antigravity.read_pool(self.path))
        for value in ("ACCOUNT-SENTINEL", "SENTINEL@example.invalid", "REFRESH-SENTINEL", "PROJECT-SENTINEL",
                      "MANAGED-SENTINEL"):
            self.assertNotIn(value, kept)

    def test_accounts_path(self):
        self.assertEqual(antigravity.accounts_path({"OPENCODE_CONFIG_DIR": "/x/cfg", "XDG_CONFIG_HOME": "/x/xdg",
                                                    "HOME": "/x/home"}),
                         Path("/x/cfg") / "antigravity-accounts.json")
        self.assertEqual(antigravity.accounts_path({"OPENCODE_CONFIG_DIR": "", "XDG_CONFIG_HOME": "/x/xdg",
                                                    "HOME": "/x/home"}),
                         Path("/x/xdg/opencode/antigravity-accounts.json"))
        self.assertEqual(antigravity.accounts_path({"XDG_CONFIG_HOME": "/x/xdg", "HOME": "/x/home"}),
                         Path("/x/xdg/opencode/antigravity-accounts.json"))
        self.assertEqual(antigravity.accounts_path({"HOME": "/x/home"}),
                         Path("/x/home/.config/opencode/antigravity-accounts.json"))

    def test_relative_config_settings_fall_through(self):
        self.assertEqual(antigravity.accounts_path({"OPENCODE_CONFIG_DIR": "cfg", "XDG_CONFIG_HOME": "/x/xdg",
                                                    "HOME": "/x/home"}),
                         Path("/x/xdg/opencode/antigravity-accounts.json"))
        self.assertEqual(antigravity.accounts_path({"OPENCODE_CONFIG_DIR": "cfg", "XDG_CONFIG_HOME": "xdg",
                                                    "HOME": "/x/home"}),
                         Path("/x/home/.config/opencode/antigravity-accounts.json"))

    def test_relative_final_path_is_missing(self):
        self.write(account())
        cwd = os.getcwd()
        self.addCleanup(os.chdir, cwd)
        os.chdir(self.home)
        self.assertIsNotNone(antigravity.read_pool(self.path))
        self.assertIsNone(antigravity.read_pool(Path(self.path.name)))

    def test_file_of_another_owner_is_missing(self):
        self.write(account())
        with mock.patch("os.getuid", return_value=os.getuid() + 1):
            self.assertIsNone(antigravity.read_pool(self.path))
        self.assertIsNotNone(antigravity.read_pool(self.path))


class MetersTest(unittest.TestCase):
    """One usable account with a fresh cache gives one usage_balance meter; anything less certain gives none."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name).resolve() / "antigravity-accounts.json"

    def meters(self, *accounts, base=CLAUDE, now=NOW):
        self.path.write_text(json.dumps(dict(version=4, activeIndex=0, accounts=list(accounts))))
        return antigravity.meters(antigravity.read_pool(self.path), dict(model_id=base), now)

    def test_meters(self):
        found = self.meters(account(cache=quota("claude", 0.8, NOW + 7200), updated=NOW - 60))
        self.assertEqual(found, {"5h": dict(used_percent=(1 - 0.8) * 100, earliest=NOW - 60, latest=NOW - 60,
                                            reset_at=NOW + 7200, duration=18000, discrete=False)})
        self.assertTrue(usage_balance.fresh_meter(found["5h"], now=NOW))
        self.assertEqual(antigravity.meters(None, dict(model_id=CLAUDE), NOW), {})
        self.assertEqual(self.meters(account(cache=quota("claude", 0.8, NOW + 7200)), base=NEON), {})
        self.assertEqual(self.meters(account(cache=quota("claude", 0.8, NOW + 7200)), base="unknown-model"), {})

    def test_window_boundaries(self):
        for span, window, duration in ((18000, "5h", 18000), (18001, "7d", 604800), (604800, "7d", 604800),
                                       (604801, None, None)):
            with self.subTest(span=span):
                found = self.meters(account(cache=quota("gemini-pro", 0.5, NOW - 60 + span), updated=NOW - 60),
                                    base=NEON)
                self.assertEqual({key: value["duration"] for key, value in found.items()},
                                 {} if window is None else {window: duration})

    def test_only_one_fresh_account_with_a_future_reset(self):
        cache = quota("claude", 0.8, NOW + 7200)
        self.assertEqual(self.meters(account(cache=cache), account(cache=cache)), {})
        self.assertEqual(len(self.meters(account(cache=cache), account(cache=cache, enabled=False))), 1)
        self.assertEqual(len(self.meters(account(cache=cache, updated=NOW - 899))), 1)
        self.assertEqual(self.meters(account(cache=cache, updated=NOW - 900)), {})
        self.assertEqual(self.meters(account(cache=cache, updated=NOW + 60)), {})
        self.assertEqual(self.meters(account(cache=cache, updated=None)), {})
        self.assertEqual(self.meters(account(cache=quota("claude", 0.8, NOW))), {})
        self.assertEqual(self.meters(account(cache=quota("claude", 0.8, NOW - 1))), {})
        self.assertEqual(self.meters(account(cache={})), {})
        self.assertEqual(self.meters(account(cache={"claude": {"resetTime": sel.iso(NOW + 7200)}})), {})

    def test_plugin_file_meters_never_boost(self):
        found = self.meters(account(cache=quota("claude", 0.8, NOW + 86400), updated=NOW - 60))
        self.assertEqual(found, {"7d": dict(used_percent=(1 - 0.8) * 100, earliest=NOW - 60, latest=NOW - 60,
                                            reset_at=NOW + 86400, duration=604800, discrete=False)})
        self.assertIsNone(usage_balance.expiry_score("antigravity", found, now=NOW))
        self.assertEqual(usage_balance.multiplier("antigravity", found, now=NOW), 1)
        low = self.meters(account(cache=quota("claude", 0.05, NOW + 86400), updated=NOW - 60))
        self.assertEqual(usage_balance.multiplier("antigravity", low, now=NOW), usage_balance.PENALTY)


if __name__ == "__main__":
    unittest.main()
