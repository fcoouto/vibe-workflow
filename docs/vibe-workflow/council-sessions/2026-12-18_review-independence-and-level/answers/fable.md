Reading done; here is my answer as council member Fable.

I1: DROP — pays price 16 instead of 6 with no evidence that cross-lab reviews catch more (fact 8), and it drains the scarce plan.
I2: KEEP — the fall-through fires only on the 2.7× case today; return `reviewer_independent: false` and reword the README promise.
I3: KEEP — reuse the identity check that already blocks self-rating (`selector.py:802`); it cancels I2's saving when the author is its lab's only level-3 model.
I4: DROP — it keeps independence exactly where it costs 16 (critical); at level 2 the cross-lab pick is already the cheapest (price 2).
I5: DROP — as written, every level-2 and level-3 build gets a level-3 review, which raises cost; non-critical level-1 builds already get level-2 reviews (fact 3).
I6: KEEP — with I2 the price falls to 6 unless the level-3 Google model built the work; no missed-defect record justifies loosening irreversible work.
I7: KEEP — few and short, and every exact-plan level-1 build rests on that plan review.
I8: DROP — a silent miss never escalates, a finding costs two reviews, the carve-out duplicates the critical definition, and the router cannot enforce it.
I9: DEFER — cache-read weighting and compaction are unmeasured (fact 9); inline reading lands on the scarce plan, while a delegated level-2 review costs price 2.
I10: KEEP — until those two measurements exist.
I11: KEEP — likely the largest volume lever, but unmeasured: no fact gives the share of reviews rated critical.

Compounding:
- I2 + I3: when the level-3 Google model builds, the only same-lab level-3 reviewer is the author, so that review stays at 16. The saving reaches only level-1 and level-2 builds with critical risk (reviewer at 6, on the plan at 40%). I11 must shrink the rest.
- Anchor 60: one more model (price 8) reaches level 3. If it is not Google's, I2 keeps independence at 1.3×. Anchor 60 and I11 already loosen; adding I5 or I8 stacks three loosenings on critical reviews with no missed-defect record.
- Fact 6: the router picked the price-16 model 15 times, yet 219 sessions ran. Rule changes touch fresh picks only. Expecting I2 and I11 alone to stop the drain is optimistic; caller reuse of one pick is the larger part.
- I2 bounds list price, but the scarce resource is one plan's quota, so list price is only a proxy. Fact 8 ratings are orchestrator judgement and flatter cheap reviewers.

Top 3: I2, I11, I6.

Note: the worktree sits under the forbidden `~/.local/share/opencode`. I read the brief plus `runtime/selection/routing.py`, `runtime/selection/selector.py`, `index.js` and `README.md` inside the worktree, and nothing else under that path.
