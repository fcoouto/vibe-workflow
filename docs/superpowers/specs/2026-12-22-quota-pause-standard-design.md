# Quota pause standard for every plan

## Outcome

Smart Router does not offer a subscription route whose plan it already knows is
exhausted. It offers the route again as soon as newer evidence proves the plan
has quota, even when that happens before the scheduled reset.

Why now: on 22 December a Codex reading showed the weekly ChatGPT window at 100%
sixteen minutes before a ChatGPT request failed on the usage limit. The reading
only reordered routes. The pause that followed lasted four hours, although the
window resets four days later.

## The standard

Every plan adapter that has a usage reading follows these rules. They extend
"Quota cooldowns for every plan" in `docs/development.md`.

1. **A reading starts a pause.** A complete reading that shows a window at 100%
   with a valid future reset pauses the routes that window covers until that
   reset. No failed request is needed first.
2. **A failure uses the real reset.** A pause started by a provider limit error
   uses the provider's reset when one is available, and the four-hour fallback
   only when none is.
3. **A later reading can lengthen a pause.** A reading at 100% with a later
   reset extends an active pause, including a fallback one. No reading shortens
   a pause except by rule 4.
4. **Only newer proof releases early.** A pause ends before its deadline only
   when a reading taken strictly after the evidence that started it shows the
   window below 100%, or a new window. A new limit error cancels that release.
   Missing, stale or failed readings release nothing.
5. **No polling.** Readings happen only because a pick asked, as today.

A plan with no usage reading is exempt from rules 1 and 3 and from the
reading-based part of rule 4. The exemption is listed by plan name in the
conformance test, so a new plan must either conform or be exempted on purpose.

## Where each plan stands today

This table is the current behavior, before this change. After it, every bold
ChatGPT cell is "yes".

| Plan | Rule 1 | Rule 2 | Rule 3 | Rule 4 |
|---|---|---|---|---|
| Claude | yes | yes, usage probe after the error | yes, longer reset wins | yes, newer reading |
| Go | yes, on the provider's `rate-limited` status | no failure event is handled | yes | yes |
| Antigravity | yes | yes, the error's retry time | yes | yes |
| Google AI | exempt, no reading | yes, Google's countdown | exempt | a live success clears |
| ChatGPT | **no** | **only when the account proof is fresh** | **no** | only for a Codex-sourced pause |

The "yes" cells come from reading the adapters. The conformance test below
proves them; any plan that fails it is fixed in this change.

## Approaches

- **One stored pause per plan, started by a failure or by a reading (chosen).**
  ChatGPT gains the reading start and reuses its existing pause record and
  release rule. The other plans already work this way.
- **A pause derived live from the latest reading, nothing stored.** Rejected: a
  reading expires after 900 seconds, so the route would return and fail again.
- **One shared pause module for all plans.** Rejected: the evidence differs per
  plan (account windows, model scopes, quota groups, a limit event). A shared
  conformance test enforces the rules without merging the adapters.

## ChatGPT behavior

- When a Codex read stores a complete quota batch with a window at 100% and a
  reset in the future (within the existing eight-day bound), Smart Router writes
  a Codex-sourced pause in `chatgpt-limit.json` until the latest such reset. The
  pause stores the meter it rests on and the account binding, like a
  failure-started Codex pause does today.
- The same step runs when a pause is already active. A fallback pause becomes
  Codex-sourced when the reading's reset is later than its deadline. A deadline
  already later than the reading's reset is kept.
- A held ChatGPT route asks for the due background read under a fallback pause
  too, not only under a Codex-sourced one. This is how a fallback written with a
  stale account proof gets its real reset: the next pick renews the proof and
  requests the read.
- Early release is unchanged: the inline recheck when a pick needs the route,
  the background read otherwise, and `revised_end` as the only release rule. A
  reading-started pause is released by the same rule.
- A limit error that arrives during a reading-started pause keeps the stored
  deadline and its meter.
- The reading stays a ranking hint as well. Nothing changes in ranking.

## Conformance test

`tests/runtime/test_quota_cooldown.py` gains one test per rule that runs each
plan's real adapter, next to the existing four-hour fallback test:

- a reading at 100% with a future reset blocks the route until that reset;
- a newer reading below 100% releases it, and an older or equal-time one does not;
- a later reset extends an active fallback pause.

Each test lists every path in `config/routes.json` as conforming or exempt.

## Documentation

`docs/development.md`: add the five rules to "Quota cooldowns for every plan";
replace "a hint at 100% creates none" and "A fallback pause ... asks for
nothing"; state that a ChatGPT pause can now start from a Codex reading.

## Accepted limits

- Codex and OpenCode are still assumed to share one ChatGPT account, and a
  Codex window is still not OpenCode's own allowance. A wrong reading can now
  pause ChatGPT until a newer reading drops below 100%, where before it could
  only reorder routes.
- The ChatGPT reading is read in the background and a pick never waits for it.
  When the plan runs out between two readings, one request can still fail
  before the pause starts.

## Not in this change

- A Go limit-error handler. Go starts a pause only from its usage reading, which
  arrives with the next account read.
- Go readings that state `ok` at 100%. They stay unknown: the provider's own
  status is the authoritative signal.
- Any wait for a usage read inside a pick, any timer or poll, any new live call
  in the limit-mark worker.
