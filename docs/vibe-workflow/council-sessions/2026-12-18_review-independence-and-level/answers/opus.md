**Verdicts**

I1: DROP — I2 and I3 replace it. Paying 2.7× for a different lab is not justified by any data: fact 8 has no cross-lab vs same-lab evidence and no record of missed defects.
I2: CHANGE: compare the router's effective price, which already accounts for quota, not list price; keep the 2× bound — The independence premium is the main cost lever. A fixed bound is simple and needs no extra calls.
I3: CHANGE: define "same model" with the existing `routing._identity` (same key, tiers folded), not a broad family — A broad family rule would also block same-lab siblings, and I2 would then save nothing. Self-review is the best-known blind spot, so I3 is the floor I2 relies on.
I4: DROP — At level 2 the independent pick (price 2) is already the cheapest, so I4 saves almost nothing. The cost is in critical reviews, which I4 leaves untouched.
I5: DROP — An exact-plan build is level 1 even when critical, so +1 would review critical diffs at level 2. Review level should follow the risk of the reviewed work, not the build's level. The user's wish already holds: non-critical diff reviews are level 2 today.
I6: KEEP — Once I11 narrows "critical", a level-3 review is justified where a mistake costs money, credentials, data or something irreversible.
I7: KEEP — Few and short. Design errors are the costliest to fix later.
I8: DROP — After I11 it is mostly redundant, because its escalation triggers match the narrowed "critical". "Low confidence" is an unreliable self-report, and escalating adds a second review. This item flatters the result.
I9: DROP — Fact 9: reading inline costs about 8M cache-read tokens on the very plan under pressure, more than a whole delegated review. The orchestrator would also check work it briefed itself.
I10: KEEP — Delegation keeps the orchestrator's context and plan safe. Re-reading files in a separate reviewer costs less.
I11: KEEP — "Unsure: say critical", plus a definition that already includes "helpers or fixtures that feed such a path", inflates level-3 reviews. Ending the doubt at "shared" keeps critical for its named cases. Weakness: it depends on the orchestrator's honesty, with no ground truth.

**Compounding**
- I2+I3 together: for work built by a level-3 model, banning the author model still forces a price-16 reviewer unless a second same-lab model qualifies at level 3. Savings land mainly on level-2-built critical work. I11 does more, because it moves reviews to level 2 (8× cheaper).
- The fifth-model anchor (62→60) lets more price-6 to price-8 models clear level 3. With I2 that pushes reviews further away from price 16. The orchestrator's model (59) still misses, so the orchestrator's plan gains nothing directly.
- The largest cost in fact 6 sits outside these items. Orchestrators reused one level-3 pick across about 15× more sessions and re-reviews. The rubric already says "One request per delegated task". Enforce it, and rate fix re-reviews by their own facts (usually `files 1-2`, `spec exact` → level 2). That may save more than any rule change.
- Bias check: I8, I9 and a broad I3 "family" each look cheaper or safer on paper but fail under the measured facts. I1/I6 caution is only justified where the stakes are real, so keep it there.

**Top 3**
1. I11 — moves most reviews from price 16 to price 2.
2. I2 (with I3 as its floor) — caps the cost of independence.
3. I9 DROP / I10 KEEP — protects the orchestrator's context and the Claude plan.
