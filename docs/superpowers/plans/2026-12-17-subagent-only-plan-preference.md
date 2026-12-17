# Subagent-only Plan Preference Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Among qualifying, in-band routes, rank a plan flagged `subagent_only` (Antigravity) as if its price were divided by 1.5, so subagents spend that plan before plans that also run the main session.

**Architecture:** A boolean flag in `config/routes.json` rides on every route (rule fields are copied into routes in `runtime/selection/routing_paths.py:41` and kept by `antigravity.fold`). A pure helper in `usage_balance.py` folds the flag into the existing quota multiplier; `selector._balance` applies it, and `_settle` learns that a reorder can have no reading expiry.

**Tech Stack:** Python 3.11+ standard library, `unittest`.

**Spec:** `docs/superpowers/specs/2026-12-17-subagent-only-plan-preference-design.md`

**Tests:**
- Affected tier: `python3 -B -m unittest tests.runtime.test_usage_balance tests.runtime.test_selector tests.runtime.test_antigravity tests.runtime.test_council tests.runtime.test_select_cli tests.tooling.test_live_check`
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && out=$(mktemp -d) && python3 -B scripts/package.py --output "$out/dist" && python3 -B scripts/validate.py --root "$out/dist"; rm -rf "$out"`
- Full gate runs: `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` (`.github/workflows/check.yml`). Expected duration unknown. No per-test timeout exists; the queue's `--deadline-minutes` is the only stop for a hung local run.

## Global Constraints

- Preference strength: exactly `Fraction(3, 2)`.
- The headroom penalty (`usage_balance.PENALTY`, 4/5) is never multiplied by the preference.
- The flag counts only when it is exactly `True`; absent, `False`, `1`, `"true"` all mean no preference.
- Never change raw prices, `routing.order`, level bars, the near-price clause, the band (`BAND` 15/8), council seats, reviewer independence, effort or `included_models` handling.
- Only `agy-acp-subscription` gets the flag. OpenCode's `google` provider (community `antigravity-` models) is native and gets nothing.
- Speak in levels and facts in docs and notes, not model names (model names only in tests and labelled examples).

## Execution Strategy

Sequential, inline: `superpowers:executing-plans`. Two small tasks; Task 2 consumes Task 1's helper, so nothing overlaps. One fresh whole-branch review at the end.

## Review Focus

1. A preference-only reorder (no quota readings anywhere) must survive `_settle`: today `min(ends)` on an empty list raises inside `_balance`'s `except` and silently drops the reorder. Pinned by Task 2's first test.
2. An Antigravity route past 90% used must lose to a route it would beat if penalty and preference were multiplied (0.8 x 1.5 = 1.2). Pinned by Task 2's penalty test with price 6.6.
3. An Antigravity model below the level bar must not win, even when cheaper. Pinned by Task 2's below-bar test.
4. Existing tests that pair an Antigravity copy with a native copy in band will flip their winner. Only those flips are expected; anything else is a bug (Task 2 Step 4).
5. A rule whose flag is missing (older config, user edits) behaves exactly as before. Pinned by Task 2's stripped-flag test.

---

### Task 1: Preference helper

**Files:**
- Modify: `runtime/selection/usage_balance.py`
- Test: `tests/runtime/test_usage_balance.py`

**Interfaces:**
- Produces: `usage_balance.SUBAGENT_ONLY = Fraction(3, 2)` and `usage_balance.with_preference(value: Fraction, subagent_only: object) -> Fraction`.

- [ ] **Step 1: Write the failing test** in `MultiplierTest`:

```python
def test_subagent_only_preference_stacks_except_on_the_penalty(self):
    p = usage_balance.with_preference
    self.assertEqual(usage_balance.SUBAGENT_ONLY, Fraction(3, 2))
    self.assertEqual(p(Fraction(1), True), Fraction(3, 2))
    self.assertEqual(p(Fraction(5, 4), True), Fraction(15, 8))
    self.assertEqual(p(Fraction(3, 2), True), Fraction(9, 4))
    self.assertEqual(p(usage_balance.PENALTY, True), usage_balance.PENALTY)
    for flag in (None, False, 1, "true", [True]):
        self.assertEqual(p(Fraction(5, 4), flag), Fraction(5, 4))
```

- [ ] **Step 2: Run it and see it fail**

Run: `python3 -B -m unittest tests.runtime.test_usage_balance`
Expected: FAIL with `AttributeError: ... 'with_preference'`.

- [ ] **Step 3: Implement** `SUBAGENT_ONLY` beside `PENALTY` (comment: a plan that can only run subagents ranks as 1.5 times cheaper) and `with_preference` after `multiplier`: return `value` when `subagent_only is not True` or `value == PENALTY`, else `value * SUBAGENT_ONLY`.

- [ ] **Step 4: Run it and see it pass**

Run: `python3 -B -m unittest tests.runtime.test_usage_balance`
Expected: OK.

- [ ] **Step 5: Commit**

```bash
git add runtime/selection/usage_balance.py tests/runtime/test_usage_balance.py
git commit -m "feat: add the subagent-only preference multiplier"
```

### Task 2: Flag Antigravity and apply the preference

**Files:**
- Modify: `config/routes.json`, `runtime/selection/selector.py` (`_balance`, `_settle`), `docs/development.md` ("Subscription usage balance: what is known")
- Test: `tests/runtime/test_selector.py` (`BalanceTest`, `balance_body`), `tests/runtime/test_antigravity.py` (`FoldTest.test_rule_is_the_agy_acp_rule`)

**Interfaces:**
- Consumes: `usage_balance.with_preference(value, subagent_only)` from Task 1.
- Produces: routes on `agy-acp-subscription` carry `subagent_only: True` (it also appears in the public pick, like `demand_scope`).

- [ ] **Step 1: Write the failing tests.**

Add a `gemini=(4, 20, 61.4)` keyword to `balance_body` and use it for the `google/gemini-4-neon` row (default keeps every existing test unchanged). With it, the level 2 bar stays 60 and Sonnet (price 6) is the cheapest baseline. Add `AG_NEON = antigravity.PATH + ":gemini-4-neon"` and, in `BalanceTest`, use `self.ag = [model("claude-agent", "claude-sonnet-5-5"), model("agy-acp", "gemini-4-neon-high", variants=[], released=0)]`. Price is `(3 * input + output) / 4`.

| Test | `gemini=` (price) | Hints for `AG_NEON` | Expected winner |
|---|---|---|---|
| `test_a_subagent_only_plan_wins_within_one_and_a_half` | default (8) | none | `AG_NEON` (8 / 1.5 < 6) |
| `test_a_subagent_only_plan_above_one_and_a_half_loses` | `(4, 26, 61.4)` (9.5) | none | `CLAUDE_ROUTE` |
| `test_the_preference_stacks_with_an_expiry_boost` | `(4, 32, 61.4)` (11) | `{"5h": fresh(20, 3600, 18000), "7d": fresh(20, 4 * 86400, 604800)}` | `AG_NEON` (11 / 2.25 < 6); same body with no hints: `CLAUDE_ROUTE` |
| `test_the_headroom_penalty_cancels_the_preference` | `(3, 17.4, 61.4)` (6.6) | `{"5h": fresh(95, 3600, 18000), "7d": fresh(20, 4 * 86400, 604800)}` | `CLAUDE_ROUTE` (6.6 / 0.8 > 6; a multiplied 1.2 would wrongly win) |
| `test_a_below_bar_subagent_only_model_never_wins` | `(2, 8, 59)` (3.5: below the bar of 60, and above half of 6, so the near-price clause keeps it out too; 3.5 / 1.5 would beat 6 if the preference touched qualification) | none | `CLAUDE_ROUTE` |
| `test_a_rule_without_the_flag_keeps_the_raw_order` | default (8) | none; patch `routing_paths.load_rules` to return the shipped rules with `subagent_only` removed | `CLAUDE_ROUTE` |

Each test uses `Hinted({CLAUDE_ROUTE: CLAUDE_PLAIN, **ag_hints})` and asserts `result["route"]["route"]` and `result["state"] == "selected"`. The first test also asserts `result["route"]["subagent_only"] is True`. Add one test in `MovingClockTest` style, `test_a_preference_only_promotion_survives_a_slow_confirmation`: set `self.models` to the two models of `BalanceTest.ag` (Sonnet on Claude, `gemini-4-neon-high` on `agy-acp`), no readings anywhere, `Ticking({}, self.clock, jump_at=5, jump=10)`; expect `AG_NEON` (no reading can expire, so the promotion holds).

In `test_antigravity.py`, add `"subagent_only": True` to the expected rule in `test_rule_is_the_agy_acp_rule`, and assert no other rule in `load_rules()["paths"]` has the key.

- [ ] **Step 2: Run them and see them fail**

Run: `python3 -B -m unittest tests.runtime.test_selector.BalanceTest tests.runtime.test_selector.MovingClockTest tests.runtime.test_antigravity`
Expected: FAIL on the new winner assertions and the rule dict; the out-of-band, penalty, below-bar and stripped-flag tests may already pass.

- [ ] **Step 3: Implement.**
  - `config/routes.json`: add `"subagent_only": true` as the last field of the `agy-acp-subscription` entry only.
  - `_balance`: after `value, end = _multiplier(...)`, set `value = usage_balance.with_preference(value, item.get('subagent_only'))`. Keep a non-neutral value in `multipliers`; append `end` to `ends` only when it is not `None`. Set `pool['expires'] = min(ends, default=None)`.
  - `_settle`: read the clock once; keep the reorder when no participant is stale, `pool['ranked'] <= clock`, and `pool['expires'] is None or clock < pool['expires']`. Update its docstring: a reorder no reading supports has no expiry.
  - `docs/development.md`, "Subscription usage balance: what is known": one paragraph. A path flagged `subagent_only` in `config/routes.json` (only Antigravity, which cannot run the main session) multiplies its usage multiplier by 3/2, except the 4/5 penalty; it never changes qualification or the band, so the worst swing for such a route is the band, 15/8. Point to the spec.

- [ ] **Step 4: Run the affected tier and sort pre-existing failures.**

Run: `python3 -B -m unittest tests.runtime.test_usage_balance tests.runtime.test_selector tests.runtime.test_antigravity tests.runtime.test_council tests.runtime.test_select_cli tests.tooling.test_live_check`
Expected: OK after the sort below. A pre-existing test that now fails only because an `agy-acp-subscription` route ranks first within the band (for example `test_an_antigravity_route_in_the_group_asks_for_its_read`, whose exact tie the Antigravity copy now wins) gets its expected winner, alternatives and markers updated while keeping what the test was written to prove. List every such test in the commit body. Any other failure is a bug in Step 3: fix the code, not the test.

- [ ] **Step 5: Commit**

```bash
git add config/routes.json runtime/selection/selector.py docs/development.md tests/runtime/test_selector.py tests/runtime/test_antigravity.py
git commit -m "feat: prefer subagent-only plans among qualifying routes"
```
