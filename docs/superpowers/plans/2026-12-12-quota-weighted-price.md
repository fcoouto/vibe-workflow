# Quota-Weighted Price Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the bounded "comparable" reorder in `smart_router_select` with one rule: sort qualifying picks by `price / m`, where `m` is a four-step usage multiplier.

**Architecture:** `runtime/selection/usage_balance.py` gains the pure multiplier and price-band helpers and loses `comparable`, `reorder` and their constants. `runtime/selection/routing.py` gains one sort that takes an effective price per route and keeps the home-plan tie-break. `runtime/selection/selector.py` keeps its reading, account-change and settling safety, swaps the comparison it feeds, and asks for background reads (ChatGPT and Antigravity) from the price band.

**Tech Stack:** Python 3 standard library (`fractions.Fraction`), `unittest`.

**Spec:** `docs/superpowers/specs/2026-12-12-quota-weighted-price-design.md`

**Base:** `main` at `b89af13` (release 0.21.0): runtime folder layout (#458) and the `agy` usage reader (#459).

**Test runs:**
- Affected tier: `python3 -B -m unittest <modules>` with the modules each task names.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`.
- Full gate: `ci test` (the `test` job matrix in `.github/workflows/check.yml`) on the pull request; also run locally through `run_queued.py` on the final tree. About 3 minutes locally.
- Per-test timeout: none; readers carry their own bounds.

## Global Constraints

- Advisory only: answers keep `admission`, `reservation` and `spend_permit` false. No new reads, polls, timers or model calls.
- Multiplier values are exact: `PENALTY = Fraction(4, 5)`, steps `Fraction(5, 4)` at expiry score ≥ 1.25 and `Fraction(3, 2)` at ≥ 1.5, else `Fraction(1)`. Compare scores with `- TOLERANCE`.
- Near the limit: any fresh, recognized meter with `used_percent > HEADROOM_USED` (90). It wins over any boost.
- Band: a qualifier takes part only if its price is at most `BAND = Fraction(15, 8)` times the cheapest qualifier's, compared exactly in `_price_units`.
- Near-floor or below-level winner, council seats and the review fallback with no independent route: no reads, no multipliers, no refresh demand (unchanged).
- A usage move never recomputes effort.
- Rules, comments and docs name levels and facts, never models. Fixture model IDs in tests stay as they are.
- Background-read demand: ChatGPT or Antigravity asks when a qualifying route of that plan is in the band beside another subscription and its read is due. Antigravity no longer needs that other subscription to have a usage score. Only `claude` and `gemini-pro` Antigravity routes ask, never with several plugin accounts; the paused-ChatGPT trigger (`_paused_usage_refresh`) is unchanged.
- Failing test first; run `python3 -B scripts/validate.py` and the task's affected tier before each commit.
- `README.md` changes go through the `impeccable` skill only.

## Review Focus

1. Every multiplier is 1 (no readings, all on pace): the pick and alternatives must be exactly today's `routing.order` output, home-plan ties included. Test: Task 1 `test_all_ones_is_identity`, Task 2 `test_unknown_everywhere_keeps_the_raw_order`.
2. A boundary reading (exactly 90% used; an expiry score of exactly 1.25, and one that computes to 1.2499999999999998 for an intended 1.25) must land on the documented side. Test: Task 1 `test_boundaries`.
3. A qualifier priced just outside the band must not be read or moved, and must not trigger a ChatGPT refresh. Test: Task 2 `test_an_out_of_band_qualifier_is_never_read`, updated refresh boundary test.
4. A move caused only by a penalty must still be undone when that reading ages out during confirmation. Test: Task 2 `test_a_penalty_that_ages_out_during_confirmation_restores_the_raw_order`.
5. An invalid price (infinite, NaN, not a number) inside the band must leave the raw order, never fail the pick. Test: Task 1 `test_in_band_rejects_invalid_prices`, Task 2 `test_an_invalid_price_keeps_the_raw_order`.

---

### Task 1: Multiplier, band and effective-price sort

**Files:**
- Modify: `runtime/selection/usage_balance.py` (add constants and three functions; keep `comparable`/`reorder` for now)
- Modify: `runtime/selection/routing.py:104-146` (add `by_effective_price` next to `order`)
- Modify: `runtime/plans/antigravity/route.py:254-258` (`meters`: plugin-file meters get `discrete=False`)
- Test: `tests/runtime/test_usage_balance.py` (new class `MultiplierTest`), `tests/runtime/test_routing.py`, `tests/runtime/test_antigravity.py`

**Interfaces:**
- Produces:
  - `usage_balance.PENALTY = Fraction(4, 5)`, `usage_balance.BAND = Fraction(15, 8)`, `usage_balance.STEPS = ((1.5, Fraction(3, 2)), (1.25, Fraction(5, 4)))`
  - `usage_balance.multiplier(family, meters, *, now) -> Fraction`: `PENALTY` if any meter in `_scored(meters, now)` has `used_percent > HEADROOM_USED`; else the first step whose threshold `expiry_score(family, meters, now=now)` reaches (`>= threshold - TOLERANCE`); else `Fraction(1)`. `None` score is 1. Never raises on malformed input.
  - `usage_balance.in_band(candidate, cheapest) -> bool`: both prices pass `_number`, and `_price_units(candidate['price']) <= BAND * _price_units(cheapest['price'])`. False on any invalid price.
  - `usage_balance.weigh(ordered, multipliers) -> list`: `list(ordered)` when every value in `multipliers` equals 1 (missing routes count as 1); otherwise `routing.by_effective_price(ordered, {route: Fraction(_price_units(price)) / m})` over every item. Routes outside the band have `m = 1`: they keep their raw price and their order among themselves, not fixed slots, so a penalized in-band route can sort behind them. Inputs are not mutated.
  - `routing.by_effective_price(ordered, effective) -> list`: sort by `(effective[route], *_tier(item)[1:], route)`, then `_home_first` with tier `(effective[route], *_tier(item)[1:])`.
  - `route.meters(pool, route, now)` (Antigravity plugin file): same output as today but `discrete=False`. Its window is inferred, so it may protect headroom but never boost: today an inferred weekly meter alone scores 3.5 and boosts, against the spec. Named `agy` meters keep `discrete=True`.

- [ ] **Step 1: Write the failing tests** in `tests/runtime/test_usage_balance.py` (reuse `meter`, `go_example`, `NOW`, `HOUR`, `SCOPE`):

```python
class MultiplierTest(unittest.TestCase):
    def m(self, family, meters, now=NOW):
        return usage_balance.multiplier(family, meters, now=now)

    def test_steps(self):
        self.assertEqual(self.m('chatgpt', {'7d': meter(90, 2, 168)}), Fraction(3, 2))       # 8.4
        self.assertEqual(self.m('chatgpt', {'7d': meter(40, 72, 168)}), Fraction(5, 4))      # 1.4
        self.assertEqual(self.m('chatgpt', {'7d': meter(0, 168, 168)}), 1)                   # fresh reset: 1.0
        self.assertEqual(self.m('chatgpt', {'7d': meter(50, 70, 168)}), 1)                   # 1.2: no step

    def test_boundaries(self):
        self.assertEqual(self.m('chatgpt', {'7d': meter(50, 67.2, 168)}), Fraction(5, 4))    # exactly 1.25
        self.assertEqual(self.m('chatgpt', {'7d': meter(65, 47.04, 168)}), Fraction(5, 4))   # 1.2499999999999998
        self.assertEqual(self.m('chatgpt', {'7d': meter(25, 84, 168)}), Fraction(3, 2))      # exactly 1.5
        weekly = meter(30, 96, 168)  # a healthy weekly sibling: the 5h boost needs one
        self.assertEqual(self.m('antigravity', {'5h': meter(90, 1000 / HOUR, 5), '7d': weekly}), Fraction(3, 2))  # 90 is not > 90
        self.assertEqual(self.m('antigravity', {'5h': meter(90.5, 1000 / HOUR, 5), '7d': weekly}), usage_balance.PENALTY)
        self.assertEqual(self.m('antigravity', {'5h': meter(90, 1000 / HOUR, 5)}), 1)  # no weekly sibling: no boost

    def test_headroom_penalty_wins_and_covers_every_window_kind(self):
        healthy = {'7d': meter(90, 2, 168)}
        for key, value in (('5h', meter(95, 0.1, 5)), ('monthly', meter(98, 240, None)),
                           ('duration:86400', meter(95, 10, None, discrete=False)), (SCOPE, meter(98, 48, 168))):
            with self.subTest(key=key):
                self.assertEqual(self.m('claude', dict(healthy, **{key: value})), usage_balance.PENALTY)

    def test_go_cases(self):
        self.assertEqual(self.m('go', go_example()), Fraction(3, 2))                 # rolling 2.0
        self.assertEqual(self.m('go', go_example(month_used=None)), 1)               # missing monthly blocks
        self.assertEqual(self.m('go', go_example(month_used=98)), usage_balance.PENALTY)

    def test_unknown_stale_or_malformed_is_one(self):
        self.assertEqual(self.m('chatgpt', {}), 1)
        self.assertEqual(self.m('nobody', {'7d': meter(90, 2, 168)}), 1)
        self.assertEqual(self.m('chatgpt', {'7d': meter(98, 2, 168, age_offset=900)}), 1)  # stale: neither
        self.assertEqual(self.m('chatgpt', None), 1)
        self.assertEqual(self.m('chatgpt', {'7d': 'x'}), 1)

    def test_in_band_rejects_invalid_prices(self):
        cheapest = dict(price=0.15)
        self.assertTrue(usage_balance.in_band(dict(price=0.28125), cheapest))         # exactly 15/8
        self.assertFalse(usage_balance.in_band(dict(price=0.28125025), cheapest))     # one price step above
        for bad in (math.inf, math.nan, None, '1', 10 ** 400):
            with self.subTest(bad=bad):
                self.assertFalse(usage_balance.in_band(dict(price=bad), cheapest))
                self.assertFalse(usage_balance.in_band(cheapest, dict(price=bad)))

    def test_all_ones_is_identity(self):
        ordered = [dict(route='b', price=2.0, score=1.0, released=0), dict(route='a', price=1.0, score=1.0, released=0)]
        self.assertEqual(usage_balance.weigh(ordered, {}), ordered)          # not re-sorted
        self.assertEqual(usage_balance.weigh(ordered, dict(a=Fraction(1))), ordered)

    def test_weigh_bounds(self):
        def first(base_m, rival_price, rival_m, rival_score=1.0):
            ordered = [dict(route='a', price=1.0, score=1.0, released=0),
                       dict(route='b', price=rival_price, score=rival_score, released=0)]
            return usage_balance.weigh(ordered, dict(a=base_m, b=rival_m))[0]['route']
        one, boost, penalty = Fraction(1), Fraction(3, 2), usage_balance.PENALTY
        self.assertEqual(first(one, 1.4, boost), 'b')
        self.assertEqual(first(one, 1.6, boost), 'a')
        self.assertEqual(first(penalty, 1.2, one), 'b')
        self.assertEqual(first(penalty, 1.3, one), 'a')
        self.assertEqual(first(penalty, 1.85, boost), 'b')
        self.assertEqual(first(penalty, 1.9, boost), 'a')
        self.assertEqual(first(penalty, 1.875, boost, rival_score=0.9), 'a')  # exact tie: score decides

    def test_out_of_band_routes_keep_raw_price_and_relative_order(self):
        ordered = [dict(route=name, price=price, score=1.0, released=0) for name, price in (('a', 1.0), ('b', 1.8), ('c', 2.0))]
        result = usage_balance.weigh(ordered, dict(b=usage_balance.PENALTY))  # c is outside 15/8 of a, so m = 1
        self.assertEqual([item['route'] for item in result], ['a', 'c', 'b'])  # 1, 2, 2.25

    def test_weigh_does_not_mutate(self):
        ordered = [dict(route='a', price=1.0, score=1.0, released=0), dict(route='b', price=1.2, score=1.0, released=0)]
        snapshot = copy.deepcopy(ordered)
        usage_balance.weigh(ordered, dict(a=usage_balance.PENALTY))
        self.assertEqual(ordered, snapshot)
```

Add `from fractions import Fraction` to the imports of both test files. In `tests/runtime/test_routing.py` add:

```python
    def test_by_effective_price_keeps_tier_and_home_order(self):
        a = dict(route='a-copy', key='k', price=8.0, score=60, released=0)
        b = dict(route='z-home', key='k', price=8.0, score=60, released=0, home=True)
        c = dict(route='m-other', key='o', price=4.0, score=60, released=0)
        effective = {'a-copy': Fraction(5), 'z-home': Fraction(5), 'm-other': Fraction(6)}
        result = routing.by_effective_price([c, a, b], effective)
        self.assertEqual([item['route'] for item in result], ['z-home', 'a-copy', 'm-other'])  # home beats name
        effective['a-copy'] = Fraction(4)  # strictly cheaper effective price beats home
        self.assertEqual(routing.by_effective_price([c, a, b], effective)[0]['route'], 'a-copy')
```

In `tests/runtime/test_antigravity.py`, add `test_plugin_file_meters_never_boost`: a fresh single-account plugin cache whose reset is 24 hours away gives `route.meters(...) == {'7d': {..., 'discrete': False}}`; `usage_balance.expiry_score('antigravity', that, now=NOW)` is `None`, and `usage_balance.multiplier` is 1, or `PENALTY` when the cached fraction is 0.05. Update the existing assertion at about line 440 to `discrete=False`.

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `python3 -B -m unittest tests.runtime.test_usage_balance tests.runtime.test_routing tests.runtime.test_antigravity -v`
Expected: FAIL with `AttributeError` on `multiplier`, `in_band`, `weigh`, `by_effective_price`, and on the plugin-file `discrete` value.

- [ ] **Step 3: Implement** the Interfaces above in `runtime/selection/routing.py`, `runtime/selection/usage_balance.py` and `runtime/plans/antigravity/route.py`. `usage_balance` already imports `routing`; `routing` must not import `usage_balance`.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `python3 -B scripts/validate.py && python3 -B -m unittest tests.runtime.test_usage_balance tests.runtime.test_routing tests.runtime.test_antigravity tests.runtime.test_selector tests.runtime.test_readers tests.runtime.test_agy`
Expected: `validation: passed`; PASS (the selector tests are unchanged in this task and must still pass).

- [ ] **Step 5: Commit**

```bash
git add runtime/selection/usage_balance.py runtime/selection/routing.py runtime/plans/antigravity/route.py tests/runtime/test_usage_balance.py tests/runtime/test_routing.py tests/runtime/test_antigravity.py
git commit -m "feat(router): add quota multiplier, price band and effective-price sort"
```

### Task 2: Wire the selector and retire the bounded reorder

**Files:**
- Modify: `runtime/selection/selector.py:345-455` (`_expiry`, `_group`, `_balance`, `_usage_refresh`)
- Modify: `runtime/selection/usage_balance.py` (remove `comparable`, `reorder`, `_identity`, `_expiry_of`, `MIN_GAIN`, `PRICE_RATIO`, `SCORE_RATIO`; update the module docstring)
- Test: `tests/runtime/test_selector.py`, `tests/runtime/test_usage_balance.py`, `tests/runtime/test_readers.py`

**Interfaces:**
- Consumes: `usage_balance.multiplier`, `usage_balance.in_band`, `usage_balance.weigh`, `usage_balance.expires_at` (Task 1).
- Produces:
  - `selector._multiplier(source, item, now) -> tuple[Fraction, int | None]`: replaces `_expiry`. `(m, end)`; `end` is `expires_at(hints, now=now)` when `m != 1`, else `None`.
  - `selector._group(ordered, qualifies) -> list | None`: `None` when `qualifies` is `None`, `ordered` is empty or `ordered[0]` does not qualify (near-floor or below level). Otherwise the qualifying items with `in_band(item, ordered[0])`, `ordered[0]` first; `None` unless at least two distinct `path` values are among them.
  - `selector._balance(ordered, pool, qualifies)`: read `_multiplier` for each band route once, keep `m != 1` in `multipliers`, `balanced = usage_balance.weigh(ordered, multipliers)`. Unchanged order returns `ordered`. Participants are `ordered[0]` (the baseline winner, as today, so a changed baseline account still restores the raw order) plus every route with `m != 1`: run the existing per-scope account-change check over them, and set `pool['reordered']`, `pool['ranked'] = now`, `pool['expires'] = min(ends)` as today. Any exception returns `ordered`.
  - `selector._usage_refresh(group, pool, qualifies) -> list[str]`: the sorted plans among `('antigravity', 'chatgpt')` with a route in the `_group` band (after removing routes whose account changed) whose read is due, asked route by route in group order as today. Drop the `scored` condition: any other subscription in the band is enough for Antigravity. `_paused_usage_refresh` and the answer code that merges it stay as they are.
  - `_settle` and `_choose` keep their code.

- [ ] **Step 1: Update and add failing tests** in `tests/runtime/test_selector.py`. Prices below are `(3 * input + output) / 4`. `CLAUDE_PLAIN` gives 1, `GO_HEALTHY` and `CHATGPT_SOON` give 3/2, and the reference weekly `fresh(40, 72 * 3600, 604800)` gives 5/4.

Change these expectations:
- `test_go_below_the_score_or_price_bound_keeps_the_baseline_first` becomes `test_score_no_longer_bounds_and_price_still_does`. The `go=(4, 20, 73)` case now picks `GO_ROUTE` (8 / 1.5 < 6). The `go=(5, 25, 75)` case keeps `CLAUDE_ROUTE` (10 / 1.5 > 6).
- `test_an_alias_heavy_group_rechecks_each_scope_once_and_confirms_three`: pick `KIMI[1]`, alternatives `[KIMI[2], KIMI[3]]`, phases `{"_balance": 2, "_confirm": 3}` (the Claude baseline and the Go scope).
- `test_a_stale_baseline_beyond_the_pick_limit_is_still_excluded`: unchanged expectations (`KIMI[1]`, then `[KIMI[2], KIMI[3]]`, both Claude routes excluded).
- `test_the_price_bound_is_inclusive_at_exactly_one_and_a_half_times_the_baseline` becomes `test_an_exact_effective_price_tie_falls_to_score`. `claude=(0.15, 0.15, 76)` with `go=(0.225, 0.225, 75)` ties at 0.15, so the stronger `CLAUDE_ROUTE` wins. `go=(0.225, 0.224999, 75)` (one tick cheaper) picks `GO_ROUTE`.
- `UsageRefreshTest.test_an_unknown_chatgpt_baseline_with_a_comparable_rival_asks_for_a_read`: the pick is now `CLAUDE_ROUTE` (6 / 1.25 = 4.8 < 5). `usage_refresh` stays `["chatgpt"]`, `due_reads` stays `[CHATGPT_ROUTE]`, and `due_markers` equals the ChatGPT alternative's `account_marker`.
- `test_a_chatgpt_rival_at_exactly_the_price_bound_asks_for_a_read`: use `gpt=(0.28125, 0.28125, 78)`, which asks. The case above it uses `gpt=(0.28125, 0.281251, 78)`, which asks nothing and has `due_reads == []`. `CLAUDE_ROUTE` wins both.
- `test_an_unknown_chatgpt_baseline_without_a_comparable_rival_asks_for_nothing`: keep only the price case `gpt=(1, 5, 78)`. Move the score case `gpt=(3, 11, 80)` into the "asks" test above it: it now asks and `CLAUDE_ROUTE` wins.
- `test_a_comparable_chatgpt_rival_of_another_baseline_asks_for_a_read`: the `beyond` case uses `gpt=(6, 30, 78)` (12 > 11.25).
- `test_antigravity_beside_a_plan_without_usage_scores_asks_for_nothing` becomes `test_antigravity_beside_an_unmetered_plan_asks_because_it_can_pass_it`. In both orders (Google AI plan first, Antigravity first) `usage_refresh == ["antigravity"]` and `due_reads` names the Antigravity route. Add: with a fresh Antigravity reading that gives 3/2 (`{"5h": fresh(20, 3600, 18000), "7d": fresh(30, 4 * 86400, 604800)}`) in the Google-first order, the Antigravity route goes first (8 / 1.5 < 6). The third-plan case at the end stays as it is.
- `test_flash_never_asks`: only its comment changes ("within 1.5 times its 6" becomes "within 15/8 of its 6").
- `tests/runtime/test_readers.py` `test_selection_follows_the_bound_hint_and_asks_for_a_read_only_when_one_is_due` (about line 3807): its stored ChatGPT reading (8.4) and Claude's reading both cap at 3/2, so Claude would now win the `hinted` pick (6 / 1.5 = 4 < 7 / 1.5 = 4.67) and the test would stop proving that the stored ChatGPT reading changes the pick. Change Claude's stored reading to one that scores between 1.25 and 1.5 (for example weekly 40% used with 72 hours left: 1.4, so `m = 5/4`): then `hinted` picks ChatGPT (4.67 < 6 / 1.25 = 4.8) and every other assertion stays. Any other changed expectation in this file gets its arithmetic in a comment.

Add to `BalanceTest`:

```python
    def test_unknown_everywhere_keeps_the_raw_order(self):
        models = [model("claude-agent", "claude-sonnet-5-5"), model("openai", "gpt-6-2-sol"),
                  model("opencode-go", "kimi-x-1")]
        result = self.select(Hinted({}), models=models)
        self.assertEqual([result["route"]["route"], *(i["route"] for i in result["alternatives"])],
                         [CLAUDE_ROUTE, CHATGPT_ROUTE, GO_ROUTE])

    def test_an_unmetered_winner_can_be_passed(self):
        go = {"5h": fresh(60, 3600, 18000), "7d": fresh(20, 4 * 86400, 604800), "monthly": fresh(50, 10 * 86400, None)}
        result = self.select(Hinted({GO_ROUTE: go}), raw=balance_body(go=(4, 19.2, 75)))  # 7.8 / 1.5 < 6
        self.assertEqual(result["route"]["route"], GO_ROUTE)

    def test_a_plan_near_its_limit_loses_first_place_within_one_and_a_quarter(self):
        claude = {CLAUDE_ROUTE: {"7d": fresh(93, 3 * 86400, 604800)}}
        self.assertEqual(self.select(Hinted(claude), raw=balance_body(go=(4, 16.8, 75)))["route"]["route"], GO_ROUTE)
        self.assertEqual(self.select(Hinted(claude), raw=balance_body(go=(4, 19.2, 75)))["route"]["route"],
                         CLAUDE_ROUTE)

    def test_an_out_of_band_qualifier_is_never_read(self):
        models = self.models + [model("openai", "gpt-6-2-sol")]
        source = Hinted(dict(self.hints, **{CHATGPT_ROUTE: CHATGPT_SOON}))
        result = self.select(source, models=models, raw=balance_body(gpt=(6, 30, 78)))  # 12 > 15/8 x 6
        self.assertEqual(result["route"]["route"], GO_ROUTE)
        self.assertEqual(set(source.hint_reads), {CLAUDE_ROUTE, GO_ROUTE})

    def test_a_scoped_meter_penalizes_only_the_route_it_covers(self):
        # Two routes of one subscription; only one carries a model-scoped meter at 98%: only it counts 1.25x dearer.
        # Use alias_body's Claude pair: sonnet 5-5 (6) with the scoped meter, sonnet 5-6 (6.5) without.
        scoped = dict(CLAUDE_PLAIN, **{"family:sonnet": fresh(98, 2 * 86400, 604800)})
        models = [model("claude-agent", "claude-sonnet-5-5"), model("claude-agent", "claude-sonnet-5-6"),
                  model("opencode-go", "kimi-x-1")]
        result = self.select(Hinted({CLAUDE_ROUTE: scoped, SONNET_56: CLAUDE_PLAIN}), models=models, raw=alias_body())
        self.assertEqual(result["route"]["route"], SONNET_56)  # 6.5 < 6 x 1.25 = 7.5; kimi 1 (7) has no reading

    def test_an_invalid_price_keeps_the_raw_order(self):
        with mock.patch.object(usage_balance, "_price_units", side_effect=OverflowError):
            result = self.select(Hinted(self.hints))
        self.assertEqual((result["state"], result["route"]["route"]), ("selected", CLAUDE_ROUTE))
```

Add to `HomePlanTest`, using `hinted(used, 9000, weekly=fresh(0, 7 * 86400, 604800))` (the weekly sibling scores 1.0):

```python
    def test_a_small_expiry_lead_keeps_the_home_plan_and_a_step_moves_it(self):
        weekly = fresh(0, 7 * 86400, 604800)
        self.assertEqual(self.routes(self.balance(self.hinted(49.5, 9000, weekly=weekly)))[0], CLAUDE_OPUS)  # 1.01: m = 1
        self.assertEqual(self.routes(self.balance(self.hinted(35, 9000, weekly=weekly)))[0], AG_OPUS)  # 1.3: m = 5/4
```

Add to `MovingClockTest`. Claude's reading at 93% is penalized and then ages out during the final confirmation. ChatGPT (price 7) has no reading.

```python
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
```

In `tests/runtime/test_usage_balance.py`, delete the `comparable`/`reorder` tests and helpers: `ROUTES`, `reorder_names`, `rank_two`, `rank_two_same_subscription`, `test_comparable_bounds`, `test_the_price_bound_is_exact_on_the_catalog_price_grid`, every `test_reorder_*`, `test_distinct_paths_in_one_family_can_reorder`, `test_same_path_never_triggers`, `test_null_or_invalid_identity_is_neutral`, `test_null_candidate_stays_in_its_slot_and_does_not_trigger`, `test_missing_candidate_identity_stays_in_its_slot`, and the `reorder`/`comparable` parts of `test_oversized_integers_are_invalid_not_crashes`. Keep its idea as `in_band(dict(price=10 ** 400), ...)` returning False. Update the module docstring.

Also fix the comments that describe the old rule. Do not change these tests' assertions: `balance_body`'s docstring ("within 1.5x ... above 97%"), `alias_body`'s docstring, `test_a_participant_changed_at_the_final_check...` ("Balanced order is Go, ChatGPT, Claude" is now "ChatGPT, Go, Claude"), `test_an_independent_participant_changed_at_the_final_check_keeps_the_group_order` ("Balanced: c-x, d-x, b-small" is now "d-x, c-x, b-small"), and `test_a_later_alias...` (terra at 10 is now inside the band, with no reading, so it has `m = 1`).

- [ ] **Step 2: Run the selector tests and confirm the new and changed ones fail**

Run: `python3 -B -m unittest tests.runtime.test_selector tests.runtime.test_readers`
Expected: FAIL on the tests above; every other test passes.

- [ ] **Step 3: Implement** the Interfaces above in `runtime/selection/selector.py`. Then remove the retired names from `runtime/selection/usage_balance.py`, and rewrite the docstrings of `_group`, `_balance` and `_usage_refresh` for the band. `grep -rnE "usage_balance\.(comparable|reorder)\b|\b(MIN_GAIN|PRICE_RATIO|SCORE_RATIO)\b|def (comparable|reorder)\b" runtime tests` must print nothing (test names that only contain the word "comparable" are fine).

- [ ] **Step 4: Run the affected tier**

Run: `python3 -B scripts/validate.py && python3 -B -m unittest tests.runtime.test_selector tests.runtime.test_usage_balance tests.runtime.test_readers tests.runtime.test_council tests.runtime.test_agy tests.runtime.test_select_cli`
Expected: `validation: passed`; all OK. The existing review, home-plan, Antigravity and moving-clock tests pass unchanged except where Step 1 lists a change.

- [ ] **Step 5: Commit**

```bash
git add runtime/selection/selector.py runtime/selection/usage_balance.py tests/runtime/test_selector.py tests/runtime/test_usage_balance.py tests/runtime/test_readers.py
git commit -m "feat(router): order qualifying picks by quota-weighted price"
```

### Task 3: Docs

**Files:**
- Modify: `docs/development.md` ("Subscription usage balance: what is known", near line 1016)
- Modify: `README.md` step 3 "Balance" (lines 59-61), via the `impeccable` skill
- Modify: `docs/superpowers/specs/2026-11-26-subscription-usage-balance-design.md` status line

- [ ] **Step 1:** In `docs/development.md`, replace "Balancing only reorders comparable, qualifying picks." with the new rule:
  - qualifiers within 15/8 of the cheapest qualifier are sorted by price ÷ m;
  - m is 4/5 under 10 points left on any fresh meter, 5/4 or 3/2 from the expiry score, else 1;
  - the worst swing is 1.875×.
  Point to the new spec. In "Demand and bounds" (near line 1062), replace "comparable, qualifying rivals" with "a qualifier within 15/8 of the cheapest qualifier's price", and drop the sentence that Antigravity asks only beside a subscription with a usage score. In "Calibration" (near line 1116), replace the 1.5-times price, 97% score and 0.25 gain values and the inclusive-bound sentence with the band (15/8), the steps (5/4, 3/2), the penalty (4/5) and the exact comparison on the price grid. Remove any remaining sentence about an unknown baseline keeping the order. Add to the accepted limits: a wrong-account ChatGPT reading over 90% can let a boosted rival up to 1.875× pricier win.
- [ ] **Step 2:** Load the `impeccable` skill. Rewrite README step 3 so it says three things: usage moves a pick only among models that clear the level and within a small price margin; a plan whose allowance would reset unused counts cheaper; a plan close to a limit counts dearer. Keep the GIF alt text accurate: it says the plans are "nearly equal", which still holds.
- [ ] **Step 3:** Add to the 26 November design's status line: "Ranking guardrails superseded by [Quota-Weighted Price](2026-12-12-quota-weighted-price-design.md), 12 December 2026."
- [ ] **Step 4:** Run `python3 -B scripts/validate.py && node --test tests/skills/council-skill.test.js`. Expected: `validation: passed`; tests pass.
- [ ] **Step 5: Commit**

```bash
git add docs/development.md README.md docs/superpowers/specs/2026-11-26-subscription-usage-balance-design.md
git commit -m "docs: describe quota-weighted price ordering"
```

## After the tasks

- Full gate on the final tree (see header), then the pull request's CI.
- Live validation, only with the user's go-ahead for that run, using real readings and no inference:
  1. Run the branch's `scripts/select.py` against the real state folder (`~/.local/state/vibe-workflow/smart-router`) for a level-2 review pick and a level-3 planning pick.
  2. For every qualifier in the band, print its `m` from the stored meters (`usage_balance.multiplier`) and its effective price.
  3. Expected: the order equals the sort by effective price, then the existing tie-breaks. An Antigravity Gemini Pro route with a fresh boost moves ahead of a cheaper route within 1.5x; a group over 90% used counts 1.25x dearer.
  4. Record what was seen in the pull request, and in a qualification report after the next release.
