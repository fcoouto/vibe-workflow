AGY session_id: 735b4505-0716-4bb3-8d6f-3e75b546be82

I1: DROP — Unbounded cross-lab preference forces a 2.7× price jump (16 vs 6) onto the bottleneck plan with no measured defect-catch advantage over cross-model review.
I2: KEEP — Capping cross-lab preference at 2× removes today's 2.7× cliff when another same-lab family qualifies, and automatically restores cross-lab picks if a ≤12-priced level-3 option enters.
I3: KEEP — Blocks same-model/family self-review (matching the feedback rule) while allowing a stronger same-lab family on cheaper builds; the brief understates its cost when a level-3 build's lab has only one level-3 family.
I4: DROP — Requiring lab independence on critical and planning reviews leaves the 2.7× spike untouched where it actually occurs, while level-2 shared/reversible reviews already sit in a narrow price band.
I5: DROP — `build_level + 1` backfires: it promotes reversible/shared level-2 builds (23 recent picks) to level-3 reviews while downgrading critical level-1 builds, and breaks the stateless max-rule contract.
I6: KEEP — Keep genuine critical diffs at level 3; level-1 builders still fail nontrivial exact tasks, and I11 plus I2/I3 cut volume and cost without weakening the safety net.
I7: KEEP — Few, short, high-leverage checks that make level-1 exact-plan implementation viable; plans authored by the level-2 orchestrator already qualify for the cheapest cross-lab level-3 reviewer.
I8: DROP — Redundant once I11 narrows `critical` to direct high-stakes paths, relies on uncalibrated level-2 self-confidence to escalate, and adds double-spend plus caller-drift risk.
I9: DROP — Inline ~300-line diffs persist across ~200 orchestrator steps (~8M cache-read tokens on the bottleneck plan), worsen compaction, and lose independence; delegated level-2 reviews use ~1M disposable input, often off-plan.
I10: KEEP — Delegated reviews protect orchestrator context, compaction headroom, and independence; cache-read quota weighting is unmeasured, so inline review is the riskier bet (trivial reversible edits can skip review).
I11: KEEP — Flipping the diff-review tie-break to `shared` stops defensive inflation from sending routine diffs to level 3 (up to 8× price jump), while keeping explicit high-stakes and indirect-helper rules.

Compounding:
- I3 filters before I2: excluding the author's family lets level-1/2 builds drop the 2.7× lab tax, while level-3 builds avoid self-review (still hitting price 16 at anchor 62 if no second same-lab family qualifies).
- I11 and I6 pair together: narrowing `critical` cuts avoidable level-3 volume so true high-stakes diffs stay at level 3 alongside I7's upfront plan check.
- A fifth-model anchor (62→60) compounds cleanly with I2+I3: a price-8 level-3 model cuts a cross-lab premium to 1.33× (≤2×), restoring cross-lab picks automatically.
- Scope limit (Fact 6): 15 picks became 219 sessions via pick reuse and tool overrides; router rules lower per-pick cost, not caller reuse.

Top 3:
1. I2 — Eliminates the 2.7× cross-lab price cliff and adapts automatically as prices or anchor shift.
2. I11 — Cuts the largest avoidable volume of level-3 reviews by fixing defensive `critical` inflation.
3. I3 — Essential guardrail once lab independence is price-bounded, preventing self-review without a blanket lab tax.
