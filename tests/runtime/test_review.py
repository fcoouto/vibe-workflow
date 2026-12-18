import unittest
from fractions import Fraction

from runtime.selection import review, usage_balance


class ReviewTest(unittest.TestCase):
    def test_ref_of(self):
        self.assertEqual(review.ref_of("agy-acp/gemini-4-neon#high"), "agy-acp/gemini-4-neon")
        self.assertEqual(review.ref_of("openrouter/anthropic/claude-x"), "openrouter/claude-x")
        self.assertIsNone(review.ref_of("nope"))

    def test_is_author_by_key_folds_tiers(self):
        author = review.Author("google", "m-1", None)
        item = dict(provider="p", model="m")
        self.assertTrue(review.is_author(item, "m-1-fast", "google", author))
        self.assertFalse(review.is_author(item, "m-1-fast", "openai", author))
        self.assertTrue(review.is_author(item, "m-1-fast", None, author))

    def test_is_author_by_ref(self):
        author = review.Author(None, None, "claude-agent/fable")
        self.assertTrue(review.is_author(dict(provider="claude-agent", model="fable"), None, None, author))
        self.assertFalse(review.is_author(dict(provider="claude-agent", model="opus"), None, None, author))

    def test_split_band(self):
        peers = [dict(route="A"), dict(route="B"), dict(route="C")]
        labs = {"A": "g", "B": "a", "C": "o"}
        prices = {"A": Fraction(16, 3), "B": Fraction(16), "C": Fraction(10)}
        qualified_other, other = review.split(peers, labs, "g", prices)
        self.assertEqual(qualified_other, [peers[1], peers[2]])
        self.assertEqual(other, [peers[2]])

    def test_split_unknown_author_lab(self):
        peers = [dict(route="A"), dict(route="B")]
        prices = {"A": Fraction(1), "B": Fraction(1)}
        self.assertEqual(review.split(peers, {"A": "g", "B": "a"}, None, prices), ([], []))

    def test_effective_divides_the_grid_price_by_the_multiplier(self):
        grid = Fraction(usage_balance._price_units("0.000001"))
        self.assertEqual(review.effective("0.000001", Fraction(1)), grid)
        self.assertEqual(review.effective("0.000001", Fraction(3)), grid / 3)


if __name__ == "__main__":
    unittest.main()
