# Council brief: reviewer independence and review level in Smart Router

## Role
You are one of 3 council members (Fable, Astra, Neon). Answer independently. You cannot
see the other members' answers.

## The user's standing instructions
From this session (verbatim):

> 2. I need your help evaluating how different we want a lab to be from the builder, even though it's three times more expensive. We need to rethink that because it's becoming expensive to keep that logic solely for the sake of requiring the reviewer to be from a different lab.
>
> 3. Also, decide whether a level 3 is really necessary. If a task is being done by a level 1, level 2 should be allowed to review it. Alternatively, we could leave that work to the orchestrator itself, which is more aware of the context, so we wouldn't have to use too much. The reviewer wouldn't need to read files to understand what it's about; the orchestrator is already there. But as a counterpoint, we would also use up the orchestrator's context faster.

Standing preferences recorded earlier:

> In Smart Router rules, notes, council items and decisions, speak in levels and facts, never model names; names only in evidence and labelled examples.

> The user wants usage readings and the whole Smart Router as lightweight as possible: on-demand reads, reuse existing data, no extra model calls, no polling.

## Bias
Weigh optimistic bias as well as pessimistic bias. Flag an item that flatters the
result as readily as one that is too cautious. Two members belong to labs whose
models gain or lose review work under these items; judge the rule, not your lab.

## Context
Smart Router is an advisory model picker for coding agents. A coordinator
("orchestrator") asks it for a model before each delegated task by describing the
task: `work_kind` and three facts (`files`, `spec`, `risk`). The router turns these
into a level and suggests the cheapest qualifying model across the user's
subscription plans. It never launches anything.

- Level rule: `runtime/selection/routing.py` (`task_level`, `BASE`, `BAR`, `order`).
  Level = max(base for the work kind, level of each fact). Base: planning 3, review 2,
  investigation 2, implementation/testing/writing 1. Facts: files `1-2`/`3+`/`cross-system`,
  spec `exact`/`prose`/`open`, risk `reversible`/`shared`/`critical` map to 1/2/3. With
  `spec: exact`, `files: 3+` counts as 1, and risk counts as 1 for implementation and
  testing only, never for reviews.
- Bars: the anchor is the third-highest per-lab best score in the public catalog
  (`runtime/selection/scores.py`, `anchor`). Level 3 needs 100% of the anchor, level 2
  80%, level 1 55%. Ratings from finished subagents can move a model's score a few
  points for one kind of work.
- Reviewer independence: `runtime/selection/selector.py`, `_choose`. When the caller
  passes `reviewing` (the author's model), the router keeps only qualifying models from
  other labs. If any qualify, same-lab models drop out entirely, regardless of price.
  Only when none qualify does it fall back to the normal order.
- Tool rubric the orchestrator reads: `index.js`, the `definitions` string. It says
  "Unsure whether it is critical: say critical", "Implementing or testing an exact plan
  stays at level 1 unless cross-system; its reviews carry the risk", and "To review a
  design or plan, use work_kind planning".
- Design history: `docs/superpowers/specs/2026-11-23-router-levels-design.md`,
  `docs/superpowers/specs/2026-11-23-stakes-sized-reviews-design.md`,
  `docs/superpowers/specs/2026-11-24-router-steering-design.md`.

The user runs a Claude plan (also hosting the orchestrator, at level 2 by score) and an
Antigravity plan (Google models at levels 2 and 3, plus some Anthropic models). A
ChatGPT plan also exists but reads as exhausted this week. The user's problem: the
Claude plan's weekly quota is draining fast, mostly on reviews by its most expensive
model, which threatens the orchestrator.

## Settled rules (not up for a vote)
- Selection only suggests. The user's explicitly named model always wins.
- Three levels and the max rule stay.
- A model never rates its own work in the feedback store.
- No extra model calls or polling inside the router.
- Separately from this council, the user is weighing changing the level-3 anchor from
  "third-best lab's flagship" to "the fifth-best model regardless of lab". Today that
  moves the anchor from 62 to 60. Treat it as possible, not decided; comment on how it
  compounds if relevant.

Earlier decisions these items may reverse (the user asked to revisit them):
- 2026-11-23 council (user accepted): design and plan reviews at level 3; each critical
  diff gets a level-3 review through the max rule; "spend the flagship on judging, not
  on writing code".
- 2026-11-24 steering design: the reviewer is drawn from another lab when one
  qualifies, because two coordinators asked for it. The README promises "that reviewer
  comes from a different AI company when possible".

## Measured facts
1. **Catalog scores and list prices** (`openrouter-models.json` cache fetched today;
   price index = (3 × input + output) / 4 per million tokens). Labelled examples:
   Fable 65 / 16, Astra 6.3 64 / 16, Neon 62 / 6, Astra 6.2 62 / 16, Carbon 60 / 8,
   Opus 59 / 8, Sonnet 55 / 4, Hydrogen 54 / 3, Terra 51 / 2, Haiku 37 / 0.2.
   Lab bests: Anthropic 65, OpenAI 64, Google 62, next lab 47.
2. **Bars today:** anchor 62 → level 3 ≥ 62, level 2 ≥ 49.6, level 1 ≥ 34.1. With the
   fifth-model anchor (60): 60 / 48 / 33. The orchestrator's model (59) stays below
   level 3 in both.
3. **Live router answers today** (measured by calling the router, no model call):
   - Review, `files 3+`, `spec prose`, `risk critical`, reviewing a Google-built change
     → level 3, pick Fable (68.4 with ratings, price 16); alternatives two Astra
     copies (66.8, price 16). Neon is not offered at all.
   - Same request naming both Neon and Fable → Fable.
   - Review, `files 1-2`, `spec exact`, `risk shared`, reviewing the same author →
     level 2, pick Terra (price 2); alternative Sonnet (price 4).
   - For a review of Anthropic- or OpenAI-built work at level 3, Neon (price 6)
     qualifies as the independent reviewer.
4. **Who builds:** in the last 2 days the router's picks were mostly Neon at level 3
   (24) and Hydrogen at level 2 (23), both Google. So most reviews need a non-Google
   level-3 reviewer, and only price-16 models qualify.
5. **Review spend, last 9 days** (OpenCode session database; child sessions whose title
   contains review/verify/check/audit; heuristic):
   - Fable: 134 review sessions, 34k output tokens each, 4.56M output total, about 64%
     of all Fable output in the period.
   - Output per review session for others: Neon 41k, Opus 15k, Hydrogen 17k,
     Sonnet 10.5k, Astra 6.3 7.7k, Terra 3.7k.
   - Input per review session (includes re-reading context each step): Fable 3.5M,
     Neon 5.2M, Astra 6.3 2.2M, Opus 1.4M, Sonnet 0.9M, Terra 1.2M.
6. **Router picks vs dispatches:** over 9 days the router picked Fable 15 times, yet
   Fable ran about 219 subagent sessions. Orchestrators reused one pick for many later
   reviews and re-reviews, and picked Fable themselves for tasks needing tools only
   available inside OpenCode. So part of the cost is caller behaviour, not the rule.
7. **Quota now:** Claude weekly meter 38% used about 19 hours into the week (Fable's
   own family meter 40%). Antigravity: Google 7-day 40%, 5-hour 0%; its Anthropic
   group 87% used. ChatGPT weekly meter reads 100% (about 3.8 days to reset).
8. **Review ratings** (feedback store; orchestrators rate 0–5 after each subagent;
   sessions with at least 3 votes count): Astra 6.2 4.94 (10 sessions), Fable 4.78 (10),
   Sonnet 4.62 (10), Neon 4.53 (10), Terra 4.29 (10), Hydrogen 4.26 (10), Astra 6.3
   3.57 (3), Opus 5.0 (2). No data separates same-lab from cross-lab reviews, and no
   record exists of defects that reviews missed. Ratings are the orchestrator's
   judgement, not ground truth.
9. **Orchestrator context** (Opus root sessions, 9 days): 46 sessions, average 395
   model steps, average 87M input tokens per session (mostly cache reads), so about
   220k tokens of context per step. Estimate: reading a 40k-token diff inline about 200
   steps before the session ends adds about 8M cache-read tokens, more than one
   delegated review's whole input. Not measured: how the Claude plan weights cache
   reads against its quota, and how often inline reading triggers compaction (36
   compactions across all sessions in the last day).
10. **Price ratio:** the cheapest independent level-3 reviewer for Google-built work
    costs 16; the cheapest same-lab level-3 reviewer costs 6 (2.7×). The cheapest
    level-2 reviewer costs 2 (8× cheaper than 16).

## Items
Point 2: how independent the reviewer must be.

- I1 — Keep the current rule: when another lab's model qualifies for the level, only
  other labs are considered, at any price. Direction: neutral. If wrong: review cost
  stays dominated by the most expensive models, draining the orchestrator's plan.
- I2 — Make lab independence price-bounded: prefer another lab only while its price is
  at most 2× the cheapest qualifying reviewer; beyond that, take the cheapest
  qualifying reviewer from any lab. Direction: looser. If wrong: same-lab blind spots
  pass review more often on the costliest choices.
- I3 — Whatever the lab rule, never suggest the exact author model (same catalog model
  or family) as its own reviewer when any other qualifying model exists. Direction:
  stricter. If wrong: little; it may block a strong cheap reviewer from its own family.
- I4 — Require lab independence only for `risk: critical` reviews and for design and
  plan reviews; `shared` and `reversible` diff reviews take the cheapest qualifying
  model from any lab except the author model. Direction: looser. If wrong: shared-code
  defects slip through more often.

Point 3: what level a review needs, and who does it.

- I5 — A diff review's level is the build's level plus one, capped at 3, instead of the
  reviewed work's facts (a level-1 build gets a level-2 review). Direction: looser.
  If wrong: critical diffs built at level 1 get a weaker review than today.
- I6 — Keep critical diff reviews at level 3 regardless of the build's level (the
  2026-11-23 decision). Direction: neutral. If wrong: every critical task keeps paying
  for a price-16 independent reviewer.
- I7 — Keep design and plan reviews at level 3 (planning base). Direction: neutral.
  If wrong: about one expensive review per task stays, but they are few and short.
- I8 — Escalate instead of starting high: a critical diff first gets a level-2 review;
  it goes to level 3 only when that review finds a blocking issue or reports low
  confidence, or the change touches money, credentials, or production data directly.
  Direction: looser. If wrong: a level-2 reviewer misses an issue and nothing escalates.
- I9 — Let the orchestrator review small diffs itself (for example at most about 300
  changed lines and not critical), delegating larger or critical reviews. Direction:
  looser. If wrong: the orchestrator's context and quota fill faster (fact 9), and the
  orchestrator checks work it briefed, which weakens independence.
- I10 — Keep reviews always delegated; the orchestrator never does the review itself.
  Direction: neutral. If wrong: delegated reviewers re-read files the orchestrator
  already holds.
- I11 — Change the rubric tie-break for diff reviews from "unsure whether it is
  critical: say critical" to "say shared", keeping "critical" for money, credentials,
  production data and irreversible actions. Direction: looser. If wrong: genuinely
  critical work gets rated shared and reviewed at level 2.

## Output format (strict)
Answer with at most 500 words, in this order:

1. One line per item, exactly:
   `<ID>: KEEP | CHANGE: <simplest change> | DROP | DEFER — <short reason>`
   Pick one verdict per line. Give a change only after CHANGE. KEEP means adopt the
   item as written (for I1, I6, I7 and I10, that keeps today's behaviour).
2. `Compounding`: 2 to 4 lines on how the items interact.
3. `Top 3`: the three items that matter most.

## Constraints
- Read-only. No edits, no Git writes, no subagents.
- Forbidden paths: `~/ai-memory-vault`, `~/.local/state`, `~/.local/share/opencode`,
  `~/.config`, `~/.cache`, any `.env` file, any credential or token file, and any
  `answers/` folder under `docs/vibe-workflow/council-sessions/`. Do not read them.
- Use the network only if you need it.
- Use about 15 tool calls.
- Answer in your final message.
