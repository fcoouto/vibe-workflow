AGY session_id: 59d7dc42-4786-4c6e-b0d0-0b6649bce510

I1: DROP — Uncapped lab independence forces a 2.7× jump (price 6 to 16) onto the orchestrator's plan when the cheapest lab builds, without defect evidence (facts 4, 8, 10).
I2: CHANGE: prefer another lab only within the 15/8 price band of the cheapest qualifying non-author reviewer, and quota-balance fallbacks — Cuts level-3 reviews of level-1/2 builds from 16 to 6, keeps cheap cross-lab picks (≤1.5×), and avoids the 16 = 2×8 cliff at anchor 60.
I3: KEEP — Once I2 caps cross-lab price, fallback would otherwise let a builder review its own diff with identical blind spots.
I4: DROP — Flatters savings: `shared` and `reversible` diff reviews are mostly level 2 (cross-lab already costs 2–4), while `critical` level-3 reviews drive price-16 spend.
I5: DROP — Breaks the stateless `max` rule and inverts stakes: routine level-2 prose builds escalate to level 3 while critical exact-plan level-1 builds drop to level 2.
I6: KEEP — Safe level-1 execution of exact plans relies on level-3 review of critical diffs; with I2 and I11, those cost 6 instead of 16.
I7: KEEP — One short level-3 review per design or non-reversible plan keeps level-1 execution safe, and orchestrator plans already route cross-lab at price 6 (fact 3).
I8: DROP — Indirect critical bugs (auth helpers, billing config) risk confident level-2 misses that never escalate, while escalations double 1–5M input reads (fact 5) once level 3 costs 6.
I9: DROP — Shifts small reviews from price-2/3 plans onto the strained price-8 orchestrator plan, adds ~8M cache reads (fact 9), worsens compactions, and checks work it briefed.
I10: KEEP — Isolated level-2 reviews read ~1M tokens once on cheaper plans (prices 2–4, facts 5, 10), protecting the orchestrator's quota, context, and independence.
I11: CHANGE: use one "say shared unless a concrete path reaches those harms" tie-break for `risk` everywhere, keeping indirect feeders — Curbs speculative `critical` inflation without splitting the rubric or dropping indirect money/credential paths.

Compounding:
- I11 shifts borderline reviews to level 2 (prices 2–4), I2 + I3 price critical and plan reviews (I6, I7) at 6 instead of 16 for level-1/2 builds, and I10 protects the orchestrator's 220k-token context.
- At anchor 60, a second model on the cheapest lab's plan clears level 3 at price 8 (the score-59 orchestrator stays level 2); the 15/8 band (unlike ≤2×, as 16 = 2×8) avoids price 16 even reviewing the price-6 builder.
- Router rules alone flatter savings: 15 picks drove ~219 price-16 runs via caller `model_ref` reuse and host-tool dispatches (fact 6); fewer price-16 picks starve reuse, but caller discipline bounds real gain.

Top 3:
1. I2 — Cuts the 2.7× cross-lab surcharge pushing level-3 reviews onto the orchestrator's plan.
2. I11 — Stops uncertain `shared` work from defaulting into level-3 reviews.
3. I10 — Keeps non-critical reviews off the orchestrator's context, compactions, and quota.
