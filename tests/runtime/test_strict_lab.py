"""Strict lab review: with `strict_lab`, the author never competes and another lab beats the price band."""
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from runtime.selection import review, selector
from tests.runtime.test_selector import NOW, PATHS, REVIEW_TOP, Facts, Fetch, RecheckFacts, body, fillers, model

TASK = dict(files="1-2", spec="exact", risk="critical")


def catalog(a_small=67, b_small=67, extra=()):
    return body(("a/a-small", 50, 0.1, 0.5, a_small), ("b/b-small", 60, 1, 5, b_small), *REVIEW_TOP, *extra)


class StrictLabTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.source = Facts()

    def request(self, reviewing="opencode-go/a-small", models=None, constraints=None):
        if models is None:
            models = [model("opencode-go", "a-small"), model("opencode-go", "b-small")]
        request = dict(v=2, work_kind="review", task=dict(TASK), models=models)
        if reviewing is not None:
            request["reviewing"] = reviewing
        if constraints is not None:
            request["constraints"] = constraints
        return request

    def run_select(self, request, raw, *, strict=True):
        return selector.select(request, state_dir=self.root, source=self.source, fetch=Fetch(raw), now=NOW,
                               strict_lab=strict)

    def test_strict_lab_ignores_price_band(self):
        raw = body(("a/a-small", 50, 0.1, 0.5, 67), ("a/a-peer", 70, 1, 5, 67), ("openai/b-small", 60, 3, 15, 67),
                   *REVIEW_TOP)
        models = [model("opencode-go", "a-small"), model("opencode-go", "a-peer"), model("openai", "b-small")]
        request = self.request(models=models)
        plain = self.run_select(request, raw, strict=False)
        self.assertEqual((plain["route"]["model"], plain["reviewer_basis"]), ("a-peer", "price"))
        strict = self.run_select(request, raw)
        self.assertEqual((strict["route"]["model"], strict["reviewer_independent"]), ("b-small", True))

    def test_strict_lab_same_lab_when_other_exhausted(self):
        self.source.exhausted.add(PATHS[1])
        raw = body(("a/a-small", 50, 0.1, 0.5, 67), ("a/a-peer", 70, 0.2, 0.5, 67), ("openai/b-small", 60, 1, 5, 67),
                   *REVIEW_TOP)
        models = [model("opencode-go", "a-small"), model("opencode-go", "a-peer"), model("openai", "b-small")]
        result = self.run_select(self.request(models=models), raw)
        self.assertEqual((result["state"], result["route"]["model"], result["reviewer_independent"],
                          result["reviewer_basis"]), ("selected", "a-peer", False, "quota"))
        self.assertNotIn(result["route"]["route"], [entry["route"] for entry in result["excluded"]])
        self.assertIn(dict(route=PATHS[1] + ":b-small", reason="quota_exhausted"), result["excluded"])

    def test_strict_lab_never_returns_author(self):
        models = [model("opencode-go", "a-small")]
        raw = catalog()
        plain = self.run_select(self.request(models=models), raw, strict=False)
        self.assertEqual((plain["state"], plain["route"]["model"], plain["reviewer_independent"]),
                         ("selected", "a-small", False))
        strict = self.run_select(self.request(models=models), raw)
        self.assertEqual((strict["state"], strict["reason"], strict["route"], strict["reviewer_independent"]),
                         ("no_selection", "only_author", None, False))

    def test_strict_lab_below_level_prefers_other_lab(self):
        raw = catalog(a_small=40, b_small=50, extra=[("a/a-peer", 70, 0.1, 0.5, 55), *fillers(66)])
        models = [model("opencode-go", "a-small"), model("opencode-go", "a-peer"), model("opencode-go", "b-small")]
        request = self.request(models=models)
        plain = self.run_select(request, raw, strict=False)
        self.assertEqual((plain["route"]["model"], plain["reviewer_independent"]), ("a-peer", False))
        strict = self.run_select(request, raw)
        self.assertEqual((strict["route"]["model"], strict["below_level"], strict["reviewer_independent"]),
                         ("b-small", True, True))

    def test_strict_lab_held_never_author(self):
        def recheck_source():
            source = RecheckFacts()
            source.exhausted.add(PATHS[2])
            return source

        raw = catalog(extra=[("openai/gpt-6-2-sol", 40, 3, 15, 78)])
        models = [model("openai", "gpt-6-2-sol"), model("opencode-go", "a-small")]
        request = self.request("openai/gpt-6-2-sol", models=models)
        self.source = recheck_source()
        plain = self.run_select(request, raw, strict=False)
        self.assertEqual((plain["state"], plain["route"]["model"]), ("selected", "gpt-6-2-sol"))
        self.source = recheck_source()
        strict = self.run_select(request, raw)
        self.assertEqual((strict["state"], strict["route"], self.source.rechecks), ("no_selection", None, []))

    def test_strict_lab_included_names_author_and_same_lab_peer(self):
        raw = catalog(extra=[("a/a-peer", 70, 0.2, 0.5, 67)])
        models = [model("opencode-go", "a-small"), model("opencode-go", "a-peer")]
        constraints = dict(included_models=["opencode-go/a-small", "opencode-go/a-peer"])
        request = self.request(models=models, constraints=constraints)
        plain = self.run_select(request, raw, strict=False)
        self.assertEqual((plain["state"], plain["route"]["model"], plain["reviewer_independent"]),
                         ("selected", "a-peer", False))
        strict = self.run_select(request, raw)
        self.assertEqual((strict["state"], strict["route"]["model"], strict["reviewer_independent"]),
                         ("selected", "a-peer", False))

    def test_strict_lab_included_names_only_the_author(self):
        models = [model("opencode-go", "a-small"), model("opencode-go", "a-peer")]
        raw = catalog(extra=[("a/a-peer", 70, 0.2, 0.5, 67)])
        request = self.request(models=models, constraints=dict(included_models=["opencode-go/a-small"]))
        plain = self.run_select(request, raw, strict=False)
        self.assertEqual((plain["state"], plain["route"]["model"], plain["reviewer_independent"]),
                         ("selected", "a-small", False))
        strict = self.run_select(request, raw)
        self.assertEqual((strict["state"], strict["reason"], strict["route"], strict["reviewer_independent"]),
                         ("no_selection", "only_author", None, False))

    def test_named_fallback_strict_never_returns_author(self):
        # Direct guard: `_choose` already drops the author, but the named fallback must hold on its own.
        author = review.Author('a', 'a-small', 'opencode-go/a-small')
        item = dict(route='opencode-go-subscription:a-small', provider='opencode-go', model='a-small', key='a-small',
                    score=67.0, price=2.0, released=5, score_source='own', home=False, path=PATHS[2],
                    account='acct', pool='pool', account_marker='marker')
        pool = dict(excluded=[], keys={item['route']: 'a-small'}, creators={item['route']: 'a'},
                    labs={item['route']: 'a'})
        with mock.patch.object(selector, '_settle', side_effect=lambda group, pool, qualifies: list(group)):
            guarded = selector._named_fallback([item], [item], pool, lambda _: True, author=author, strict=True)
            plain = selector._named_fallback([item], [item], pool, lambda _: True, author=author)
        self.assertEqual(guarded[0], [])
        self.assertEqual([entry['route'] for entry in plain[0]], [item['route']])

    def test_strict_lab_author_only_at_level_falls_to_below(self):
        raw = catalog(a_small=67, b_small=50, extra=[("a/a-peer", 70, 0.1, 0.5, 40), *fillers(66)])
        models = [model("opencode-go", "a-small"), model("opencode-go", "a-peer"), model("opencode-go", "b-small")]
        request = self.request(models=models)
        plain = self.run_select(request, raw, strict=False)
        self.assertEqual((plain["route"]["model"], plain["below_level"], plain["reviewer_independent"]),
                         ("a-small", False, False))
        strict = self.run_select(request, raw)
        self.assertEqual((strict["route"]["model"], strict["below_level"], strict["reviewer_independent"]),
                         ("b-small", True, True))


if __name__ == "__main__":
    unittest.main()
