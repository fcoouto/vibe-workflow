# Quota-Weighted Price

**Status:** Approved and implemented on branch feat/quota-weighted-price, 12 December 2026. Not yet released.

**Basis:** The user's direction in the 12 December brainstorming session, a review of the proposal by one frontier
council member (Fable) the same day, and the shipped
[subscription usage balance](2026-11-26-subscription-usage-balance-design.md). This design replaces that design's
ranking guardrails (its "Ranking guardrails" section) for `smart_router_select`. Its usage evidence, freshness,
binding, expiry equation and known-pressure rules stay.

## Intent

Smart Router helps users get the most from the subscriptions they already pay for. The main saving is choosing the
least capable, cheapest model that clears the task's level, refined over time by ratings. A user who sees lean picks
keep usage low may learn a cheaper plan is enough. Quota usage must therefore never buy capability. Choosing a stronger
model for a simple task only to spend allowance before a reset is an anti-goal: it costs more tokens and teaches the
wrong lesson.

Within those limits, usage should make the choice respond to the current state of every subscription:

- prefer allowance that would otherwise reset unused;
- avoid a plan close to any of its limits (5-hour, weekly, monthly, a model-specific meter, a quota group).

## Goals, non-goals, anti-goals

Goals:

- One rule that lets usage shift a pick in proportion to the evidence, inside a fixed price bound.
- Protect a plan near a limit even when it is the cheapest choice (today it keeps first place).
- Let a measured plan beat an unmeasured cheapest choice (today nothing moves when the cheapest has no reading).
- Fewer special rules than today.

Non-goals:

- Council seats. They keep `routing.seats` and the home-plan tie-break, with no usage input.
- The review fallback with no qualified independent route. It keeps its unbalanced order, as today.
- A usage report for users. That would be a separate change.
- New reads, polling, model calls, reservations, debits, task-size estimates or tunable weights.
- Redesigning the Antigravity route (PR #455) or its `agy` usage reader (PR #459, release 0.21.0). Their meters are
  an input.

Anti-goals:

- A usage move that picks a model more than **1.875×** the cheapest qualifier's price.
- A pick that changes because a reading is ahead of pace. Pace never penalizes (see Approaches).
- Model names in rules, notes or tests' expectations other than labelled examples.

## Constraints

- Advisory only: never launches, admits, reserves or spends; answers still report those as false.
- Readings stay as shipped: on-demand, reused, fresh for 15 minutes or until reset, bound to the current account.
  No new acquisition path. The ChatGPT and Antigravity background reads keep their rules; only their trigger is
  restated below.
- Speak in levels and facts. Follow `AGENTS.md`: failing test first, independent review, validate, commit.

## Approaches

| Approach | Trade-off | Outcome |
| --- | --- | --- |
| Keep the bounded reorder, add a near-limit demotion | Smallest diff. Keeps the 3% score bound, which protects stronger models against the goal, and the all-or-nothing 0.25 gain that buys the whole 1.5× price step. Still inert when the cheapest has no reading. | Rejected |
| Rank every qualifier by usage first, price second | Spends expiring allowance hardest. Regularly picks stronger, pricier models for simple work. | Rejected: anti-goal |
| Sort by price divided by a usage multiplier (one formula) | Proportional, per candidate, one bound. A continuous symmetric multiplier would square the bound (2.25×), demote plans for normal active use, and flip ties on noise. | **Chosen, with the fixes below** |

The formula was first proposed at the 26 November council (Fable's answer to R3). The tally picked a bounded reorder
instead, framed by the brief's request for "bounded movement ... rather than replacing it for every qualifying
candidate", and recorded no flaw in the formula. The user chose the formula on 12 December. Fable's 12 December review
endorsed it with three fixes, all adopted: keep the shipped boost score unchanged, penalize only low headroom (never
pace), and use a few exact steps instead of a continuous value.

## Design

### Order

1. Unchanged: level, qualification bar, near-floor additions, billing and exhaustion gates, feedback-adjusted scores,
   effort per route, below-level strongest fallback, reviewer independent group, council seats.
2. Each candidate gets a usage multiplier `m` (next section).
3. Sort the level order by `effective price = price / m`, then the existing tie-breaks in `routing._tier`
   (score, score source, release), then home plan first, then route. Effective price replaces raw price in the tier,
   so home plan first applies only to exact effective-price ties.
4. With every `m` equal to 1 the order is identical to `routing.order` today.

### The multiplier

`m` takes one of four exact values, checked in this order:

| Condition on the route's fresh, applicable meters | `m` | Effect on price |
| --- | --- | --- |
| Any meter has fewer than 10 points left (more than 90% used) | 4/5 | counts 1.25× higher |
| Shipped `expiry_score` ≥ 1.5 | 3/2 | counts 1/1.5 |
| Shipped `expiry_score` ≥ 1.25 | 5/4 | counts 1/1.25 |
| Anything else: on pace, no boost, unknown, no meter, stale | 1 | unchanged |

- **Near the limit** means any fresh, recognized meter on the route with `used_percent > 90`. That includes 5-hour,
  weekly and monthly windows, `duration:` windows, Antigravity quota groups, and model-scoped meters, which
  `ranking_meters` already returns only for the models they cover. Window length, time to reset and pace do not
  matter. The 10-point threshold is the one approved on 26 November (`HEADROOM_USED`), the same for every window
  (user decision, 12 December).
- **Boost** reuses `usage_balance.expiry_score` unchanged: only verified 5-hour or weekly windows score, a missing
  expected longer sibling blocks, a longer verified window behind pace vetoes, scoped meters never grant. Every boost
  case pinned by the 26 November design keeps its outcome, capped at 1.5.
- **Steps (builder's call recorded here):** 1.25 and 1.5 match the shipped minimum gain of 0.25 and boost cap of 1.5.
  A score between 1 and 1.25 does nothing, so a 1.00 versus 1.01 difference never moves a pick.
- **Unknown is 1.** A route with no usable reading keeps its raw price. A measured, boosted route can pass it. This
  replaces "unknown keeps its slot" and is what lets a plan without a meter (or a winner without one) take part.
- **Exactness:** compare effective prices exactly on the catalog price grid with `Fraction`, as
  `usage_balance._price_units` does. No float boundary.

### Bounds

- A boost alone moves a pick at most 1.5× up in price. A boost against a penalized cheapest choice: at most
  1.5 × 1.25 = **1.875×**. This must stay below 2.
- Near-floor additions are priced at most half the cheapest qualifier's (`routing.NEAR_PRICE`) and always get `m = 1`.
  Because the worst swing is under 2, a near-floor winner keeps first place, matching today.
- Score is only a tie-break after effective price, as today. A qualifier never needs to be within 97% of another's
  score; both cleared the level. The 3% score bound, the 1.5× price bound and the 0.25 minimum gain are removed.

### When multipliers are computed

- Only for qualifying candidates (not near-floor, not below level) priced within 15/8 of the cheapest qualifier: the
  band where the worst swing can change an order. Every other candidate keeps `m = 1` and its hints are not read, so
  deeper alternatives keep today's order (designer's call: fewer reads and fewer settling participants).
- Only when at least two different subscription paths are in that band. Otherwise every `m` is 1 and nothing is read
  (as `_group` does today).
- A near-floor or below-level winner turns the whole step off, as today: no reads, no multipliers, no refresh
  (designer's call: keeps the shipped gate in `_group` and the refresh rule in `docs/development.md`).
- A review computes multipliers inside the qualified independent group only.
- Readings are the stored hints `ranking_meters` already returns. No new read.
- A background read (`_usage_refresh`, a list of plans) is wanted for ChatGPT or Antigravity when a qualifying route
  of that plan, priced within 15/8 of the cheapest qualifier, sits beside another subscription in that band and its
  read is due. Antigravity no longer needs that other subscription to have a usage score: a boosted Antigravity route
  can now pass an unmetered one (designer's call; it replaces the 0.21.0 rule, which existed only because the
  bounded reorder could not move an unmetered winner). The other read rules are unchanged: only `claude` and
  `gemini-pro` Antigravity routes ask, never with several plugin accounts, and a ChatGPT route held for quota still
  asks while its pause can be revised.

### Settling

Keep the shipped safety around a reorder (`_balance`, `_settle`):

- Participants are the baseline winner, as today, plus the routes whose `m` is not 1. A changed account among them
  restores the raw order without them.
- The readings that set a non-1 `m` support the order from the clock they were ranked at until the first of them
  resets or ages out. If that passes, or the clock steps back, before the final confirmation ends, confirm the raw
  order instead.
- A usage move never recomputes effort.

## Known-answer cases

Synthetic; identical billing, access and scores unless a case says otherwise.

1. Every `m` is 1 or unknown: the order equals `routing.order`.
2. One model on two plans at the same price, expiry scores 1.0 and 1.01: home plan first holds. Scores 1.0 and 1.3:
   the other plan goes first.
3. A boosted route (score 2) priced 1.4× the cheapest wins; priced 1.6× it loses even at score 100.
4. Cheapest qualifier has no reading; a rival on another plan, priced 1.3×, has expiry score 2: the rival wins.
5. Cheapest qualifier's plan has a weekly at 93%; an equal-score rival on a healthy plan priced 1.2× wins; priced
   1.3× it loses.
6. Worst swing: a penalized route at price 1 against a 3/2-boosted route at 1.85 loses; at 1.9 it wins.
7. A 5-hour window at 95% used with 6 minutes left: `m = 4/5`, no boost.
8. Go rolling at 60% with 1 hour left and weekly healthy: with monthly 50%, `m = 3/2`; with monthly missing, `m = 1`;
   with monthly at 98%, `m = 4/5` and the route still beats a 2× pricier rival.
9. A model-scoped meter at 98%: `m = 4/5` for the routes it covers only; the plan's other routes are unaffected.
10. A near-floor winner on a plan near its limit against a 3/2-boosted qualifier: the near-floor winner stays first.
11. Review: a boosted same-lab route never passes the qualified independent group; the no-independent fallback keeps
    its unbalanced order.
12. An aging reading never raises `m`; a reading that expires before final confirmation restores the raw order; an
    account change during the pick drops the moved routes as today.
13. Only one subscription path among qualifiers: no hint is read.
14. An Antigravity route beside only an unmetered plan (the Google AI plan), in either order, asks for its read;
    with a fresh 3/2 boost and a price within 1.5× it goes first.

## Files the change touches

- `runtime/selection/usage_balance.py`: add the multiplier (headroom check plus stepped `expiry_score`); remove
  `comparable`, `reorder`, `MIN_GAIN`, `PRICE_RATIO`, `SCORE_RATIO` once unused.
- `runtime/selection/routing.py`: let the level order take an effective price per route; keep `_home_first` on the new
  tier.
- `runtime/selection/selector.py`: `_group`, `_balance`, `_settle`, `_usage_refresh` as above.
- Tests in `tests/runtime/test_usage_balance.py` and `tests/runtime/test_selector.py`.
- `docs/development.md` "Subscription usage balance: what is known": restate the ordering and the refresh trigger.
- `README.md` step 3 ("Balance"): update only through the `impeccable` skill, per `AGENTS.md`.

Base: `main` at `b89af13` (release 0.21.0), with the runtime folder layout (PR #458) and the `agy` usage reader
(PR #459). The home-plan tie-break carries over. Antigravity's named `agy` meters score like Claude's and ChatGPT's
(`SIBLINGS['antigravity'] = {'5h': ('7d',)}`); a plugin-file meter alone, whose window is inferred, can only penalize
through headroom, never boost, which keeps that route's "a wrong guess only under-boosts" assumption.

## Left to the builder

- Function names and where the multiplier is computed, within the files above.
- How effective price enters the tier without changing `routing.order`'s output when every `m` is 1.
- Test fixture shapes.

## Limits

One reading is not a forecast. Concurrent picks share one cached reading and can favor the same plan for up to 15
minutes, bounded by the price cap. Usage outside OpenCode changes the next reading. The ChatGPT same-account
assumption still applies, but a ChatGPT reading can now penalize as well as promote; a wrong-account reading at more
than 90% could let a boosted rival up to 1.875× pricier win. Plans without a meter are never protected by this rule;
their pause-on-limit behavior is unchanged. The 10-point threshold and the step values are starting values, not live
calibration.
