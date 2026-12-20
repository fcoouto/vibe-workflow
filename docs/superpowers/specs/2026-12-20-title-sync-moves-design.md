# Title Sync: session moves start and finish the meter

Date: 2026-12-20. Status: design for approval.

## Intent

Title Sync shows a five-cell meter in front of each session title. The meter should be right at a glance, without
anyone fixing titles by hand. Today the fifth cell depends on watching delivery commands and proving merged pull
requests on GitHub. That machinery is large, and titles still end wrong.

The session's own moves are a better signal. In this workflow every task runs in its own worktree. The agent moves the
session into the worktree to start, and back to the main checkout once the pull request is merged and the worktree is
cleaned up. So:

1. A session moved into a worktree: the meter is set to 1/5.
2. A session moved back to the main checkout: the meter is set to 5/5.

The checks in between still fill the meter: 2 for code changes, 3 for half the plan, 4 for all of the plan or an
existing pull request.

## Evidence

The 30 most recent real sessions (four projects, all with the git workflow, worktree cleanup and Title Sync on) had 63
worktree tasks:

- 46 merged, then moved to main; 3 merged, then moved straight to the next worktree; none merged without a move.
- 4 moved to main without the session running a merge. One was confirmed merged by another path (the user), two are
  unknown, and one was a three-minute visit to main with no merge.
- 7 moved from one worktree to another without a merge; 3 are still open.

Of the 19 sessions whose last task merged and moved to main, 13 ended at 5/5 by themselves, 3 had their titles fixed by
hand, and 3 are still wrong: one has no meter (Title Sync never saw the work start, an AGY session), one is stuck at
2/5 (the task stayed bound to its first worktree while six later tasks merged elsewhere), and one was silenced by a
rename. Move events come from OpenCode itself, so they work the same on every provider, AGY included.

## Goals

- A move into a worktree starts a task at 1/5 in that worktree, whatever the provider and whether or not Title Sync saw
  any edit, spec or plan.
- A move back to the main checkout finishes the task at 5/5 once the worktree it came from is gone.
- The cells in between keep their current meaning and only go up within a task.
- Remove the merge-watching that existed only to reach 5/5.

## Non-goals

- No 5/5 without a move. Sessions that never move (worktree cleanup off, work done in the main checkout) top out at
  4/5. The user chose this over keeping merge-watching as a fallback.
- Subagent worktrees do not move the root session's meter. In the 30 sessions, subagents merged nothing.
- No change to the title text: `<meter> [WAITING · ]<topic>`.

## Anti-goals

- A meter that fills on a move that did not finish anything: a short visit to main must not show 5/5.
- Overwriting a title the user renamed: a silenced session stays silenced.
- A new GitHub or network read to spot a move.

## Decisions

Made with the user:

- Moves are the start and finish signals, as listed under Intent.
- 5/5 comes only from a move. Merged-PR proofs, PR pins, the planless creation record, the followed-PR list and
  cleanup detection are removed.
- One branch: first add moves, then remove the old code in later commits on the same pull request (approach 1 below).

Proposed by the designer (the user may correct these):

- **Main checkout** is the project's primary checkout, the `project` path that `gitWorkflow.inspect()` returns.
  **Worktree** is a linked checkout of the same repository: its git folder (`commonDir`) equals the main checkout's,
  and it is not the main checkout. Any other destination (another repository, a folder with no git) forgets the
  session, as today.
- **Moving into a worktree** binds a work task with `top` set to the destination and cells set to 1. This holds whether
  the session had no task, a task in the main checkout, or a task in another worktree. The topic is the current title
  text (meter and `WAITING · ` removed). If that is empty or the host default, use the worktree folder's name. A spec or
  plan written later in that worktree sets the topic and plan as today. The title is written at once, not at the next
  turn end.
- **Moving back to main** marks the task as finishing, without changing its cells. At each turn end, a finishing task
  whose `top` is missing (`stat` gives `ENOENT`) shows 5/5 and retires (the record is removed). While the folder still
  exists, the meter keeps its value and is checked again at later turn ends. Any other `stat` failure counts as not
  gone. The cleanup procedure moves the session first and removes the worktree in the same turn, so in practice the
  5/5 comes at that turn's end.
- **Moving from a worktree straight to another worktree** starts the new task at 1/5. The previous task is dropped,
  not finished.
- **4/5 for a pull request** comes from one `gh pr list --head <branch> --state all --limit 1` at the turn end, run
  only when the checkout has a branch with an upstream (today's lookup in `readFacts`). Any pull request on that branch
  counts. No proof, pin or GitHub verification beyond that.
- **Only root sessions** (no parent) take part. A silenced session is never written to, moves included.
- **Older records** are restored without `proof`, `creation`, `items` and `shown`. A restored task keeps its `top`,
  cells (1-4) and topic. A stored record holding only a `creation` (no task) is dropped.
- **Planless binding stays.** A session that never moves still binds a work task from edit evidence and fills to 4/5 by
  the in-between checks, as today.

## Approaches considered

1. **One branch, moves first, then removal (chosen).** One pull request. The first commit adds the move behavior with
   tests. Later commits remove the merge-watching and simplify the 4/5 lookup, each passing on its own. Main never has
   two competing ways to reach 5/5. Cost: a large pull request with many test changes.
2. **Two pull requests.** Moves now, removal later. Smaller steps, but until the second lands both paths reach 5/5 and
   the old one keeps producing wrong titles.
3. **Revert #518 first.** Removes the followed-PR list, but the older proof and creation code predates #518 and would
   still need removing. Little saved, tested work thrown away.

## What is removed

As the builder finds it; this list is a guide, not a contract:

- `src/session-prs.js`, its tests and its entries in `package.json`, `scripts/manifest.py`,
  `tests/tooling/test_package.py`, and the copy lists in `tests/plugin/plugin.test.js` and
  `tests/plugin/onboarding.test.js`.
- In `src/session-facts.js`: `deliveryHead`, `validProof`, `verifiedPR`, `lookupPRs`, `choosePR`, `pinnedPR`, and the
  `proof`, `followed`, `remembered`, `seen` and `bound` inputs of `readFacts` that served them.
- In `src/pr-advice.js`: `titleActions` and `deliveryOf` with their constants. `classify` and the advice notes stay.
- In `src/session-titles.js`: delivery recording (`record` for actions, `recordDelivery`, `withHint`, `createdPull`,
  the `delivery` method of `beginRun`), the turn-end PR refresh, the combined and shown meter, the subagent hold, late
  deliveries, the planless creation record, the branch-remembering path, and the 5/5 branch of `cellsFor` with its
  cleanup inputs.
- Tests that cover only removed behavior. Tests of kept behavior that assumed the old 5/5 are rewritten to reach 5/5
  by a move.
- `docs/development.md`: the "Title Sync followed PRs" section and the delivery parts of "Title Sync without a plan"
  are replaced by a short section on moves.

## Kept

- Spec and plan binding, topics, plan progress (cells 2-4), the WAITING label, requests, shell and job tracking, AGY
  turn ingestion for edits, the 128-record cap, preference handling, and the advice notes in `src/pr-advice.js`.

## Tests the builder must add

Using the existing `world` fixture (several folders and plugin copies, `session.moved` events):

- A move from main into a worktree of the same repository sets the title to 1/5 at once, with the current topic, and
  binds the task to that worktree, with no edit, spec or plan seen.
- A move back to main with the worktree removed in the same turn shows 5/5 at that turn end and removes the record.
- A move back to main with the worktree still present keeps the meter. A later turn end after its removal shows 5/5.
- A visit to main and back into the same worktree never shows 5/5.
- A worktree-to-worktree move starts the new task at 1/5, and the old task's progress does not count.
- A move into a folder of another repository, or with no git, forgets the session and writes nothing.
- A silenced session and a child session are never written to on a move.
- Plan progress after a move fills the meter (2, 3, 4) in the new worktree. A pull request on its branch gives 4/5.
- A restart between the move to main and the worktree removal still finishes at 5/5 (the finishing state is saved).
- An older record with `proof`, `creation` or `items` loads without them, and a creation-only record is dropped.
- The same move behavior on an AGY session.

## Left to the builder

- Which plugin copy acts on a move (the one that owns the session after the move, by today's ownership rules), and how
  the finishing state is stored in the record.
- Whether the title on a move-in is written from the event handler or a queued job, as long as it lands before the
  next turn end and respects the session queue.
- The exact wording of the new `docs/development.md` section.

## Accepted limits

- Removing a worktree by hand without merging, then moving back to main, shows 5/5. Cleanup only runs after a confirmed
  merge in this workflow, so this needs a manual step.
- Sessions without moves never reach 5/5.
- A move recorded while the plugin was not loaded is missed. That session's meter keeps its last value until the next
  move.
