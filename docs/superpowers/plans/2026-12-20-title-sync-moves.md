# Title Sync Moves Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Session moves start (1/5) and finish (5/5) the Title Sync meter, and the merge-watching that existed only to
reach 5/5 is removed.

**Architecture:** Each task remembers the checkout top the session last sat in (`task.at`). A `session.moved` event,
and every turn start and end, compare the session's current checkout with `task.at` and apply the move rules: into a
worktree binds or resumes a task, back to the main checkout marks it finishing, and a finishing task whose worktree is
gone shows 5/5 and retires. Then delivery recording, PR proofs, the followed-PR list and the cleanup inputs of
`cellsFor` are deleted.

**Tech Stack:** Node ESM plugin (`node:test`), git CLI via the injected `run`.

**Spec:** `docs/superpowers/specs/2026-12-20-title-sync-moves-design.md`

**Test commands:**
- Affected tier (every task unless it says otherwise):
  `node --test --test-timeout=120000 tests/plugin/session-titles.test.js tests/plugin/session-facts.test.js tests/plugin/pr-advice.test.js tests/plugin/cli-providers.test.js tests/plugin/plugin.test.js tests/plugin/onboarding.test.js`
- Full command: `set -e; out=$(cd "$(mktemp -d)" && pwd -P); trap 'rm -rf "$out"' EXIT; python3 -B scripts/validate.py; python3 -B -m unittest discover -s tests -t .; node --test --test-timeout=120000 "tests/**/*.test.js"; python3 -B scripts/package.py --output "$out/dist"; python3 -B scripts/validate.py --root "$out/dist"`
- Full gate runs on: `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)`. About 5 minutes per
  job, about 3 minutes locally. Node tests have a per-test timeout (`--test-timeout=120000`); Python tests have none
  (the queue's deadline stops a hung run).
- Queued local run: `python3 -B scripts/run_queued.py --deadline-minutes 10 -- sh -c '<full command>'`.

## Global Constraints

- Title text stays `<meter> [WAITING · ]<topic>`; no count is shown.
- Only root sessions (no `parentID`) take part in moves. Subagent worktrees never move the root's meter.
- A silenced session is never written to, except that a move into a different worktree starts a new task and clears
  the silence.
- No new GitHub or network read to spot a move. A finishing task makes no git or GitHub reads; it only `stat`s
  `task.top`.
- Only `ENOENT` from `stat(task.top)` counts as gone.
- 4/5 for a pull request: one `gh pr list --head <branch> --state all --limit 1` per turn end, only when the checkout
  has a branch with an upstream. Any PR state counts.
- Sessions that never move top out at 4/5.
- Every write after an `await` rechecks `current(sessionID, admitted)` and `sessions.get(sessionID) === entry`.

## Execution Strategy

Sequential, inline: `superpowers:executing-plans`. Every task edits `src/session-titles.js` and its test file, and each
removal task depends on the move behavior the earlier tasks add, so no two tasks can run at once.

## Review Focus

1. **A move the plugin never heard about** (no `session.moved`, or the destination copy loaded late): the next turn
   start or end sees the new checkout and applies the same rule. Test in Task 2 (`world.moveSilently`).
2. **Symlinked paths** (`/var` versus `/private/var` on macOS): `task.top`, `task.at` and the main checkout are
   compared after `realpath`, so a symlinked worktree is still the same checkout. Test in Task 1.
3. **A title renamed while finishing:** no 5/5 is written over it; the record is removed quietly. Test in Task 3.
4. **Back to main and straight back into the worktree in one turn:** never 5/5, cells kept. Test in Task 3.
5. **A finishing worktree that cannot be read** (`stat` fails with `EACCES`): not gone, no 5/5. Test in Task 3.

---

### Task 1: Classify a checkout

**Files:**
- Modify: `src/session-facts.js`
- Test: `tests/plugin/session-facts.test.js`

**Interfaces:**
- Consumes: existing `commonDir({ top, run })`.
- Produces: `export async function placeOf({ dir, main, run = defaultRun }) -> { kind: "main" | "worktree" | "other",
  top: string | null }`. `top` is the realpath'd checkout top (`git rev-parse --show-toplevel` in `dir`), `null` for
  `"other"`. `"main"` when `top` equals `realpath(main)`; `"worktree"` when it differs but `commonDir` of both is equal
  and non-null; `"other"` for any failure, a missing `main`, or another repository.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/session-facts.test.js`, using real temporary repositories (a
  main checkout plus `git worktree add`), as the file's existing helpers do:
  - `placeOf tells main, worktree and other apart`: main top → `{ kind: "main", top: main }`; a subfolder of main →
    `main`; the worktree and a subfolder of it → `{ kind: "worktree", top: <worktree top> }`; an unrelated repository,
    a folder with no git, a missing folder and `main: null` → `{ kind: "other", top: null }`.
  - `placeOf compares real paths`: a symlink to the worktree gives the worktree's real top; a symlink to main gives
    `main`.
- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/session-facts.test.js`. Expected: FAIL, `placeOf`
  is not exported.
- [ ] **Step 3: Implement `placeOf`** in `src/session-facts.js`. Throws nothing.
- [ ] **Step 4: Run** the affected tier. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(titles): tell the main checkout, worktrees and other folders apart" -- src/session-facts.js tests/plugin/session-facts.test.js`

### Task 2: Moving into a worktree starts or resumes the task

**Files:**
- Modify: `src/session-titles.js` (`restore`, `bind`, `evaluate`, `firstMeter`, the event loop, a new `locate`)
- Test: `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: `placeOf` (Task 1).
- Produces:
  - Task fields: `at: string | null` (checkout top the session last sat in), `finishing: boolean` (Task 3 sets it),
    `placeholder: string | undefined` (the fallback topic a spec or plan slug may replace; a stored `true` restores as
    `"Development"`). `restore` validates `at` (null or absolute, at most 4096 characters), `finishing` (boolean,
    default false) and `placeholder` (at most 200 characters) and keeps nothing else new.
  - `async function locate(sessionID, admitted, { from = null } = {})` in `registerSessionTitles`: reads the session,
    returns unless it is a root this copy owns and Title Sync is on, resolves `placeOf` for its directory (cached per
    directory, at most 256 entries, only `main`/`worktree` results cached), and applies the rules below with
    `previous = task?.at ?? from`. It always ends with `task.at = <current top>` and a save when the top is known.
  - `moveTopic(title, top) -> { slug, placeholder? }` (module-internal): `strip(title)` unless empty or `DEFAULT_TITLE`,
    then `basename(top)` with `placeholder` set to it.

Rules in `locate` when the current place is a worktree and its top differs from `previous` (or there is no task):
- Task already on that worktree (`task.top === top`): resume. Clear `finishing`; keep cells, spec, plan, topic and
  silence.
- Task on the main checkout with a spec or plan: carry it over. `top` becomes the worktree, `spec` and `plan` move to
  the same paths relative to the new top, cells become 1, `fresh: true`.
- Anything else, or no task: a new work task (`kind: "work"`, `top`, `cells: 1`, `slug` and `placeholder` from
  `moveTopic`, `fresh: true`, `spec: null`, `plan: null`), in a new entry with `silenced: false`, `last: null`. Remove
  the id from `retired`.
- Title: unless the session still has `DEFAULT_TITLE`, write `compose(slug, 1, waiting)` at once through
  `firstMeter`, where `waiting = pending.get(id)?.size > 0 || !running(info.time)`, and mark the task not fresh. With
  `DEFAULT_TITLE`, save only; the turn end writes it.

Wiring: on `session.moved`, after `forget`, enqueue `locate(id, admit(id), { from: realpath of event.location.directory })`
on the copy that owns the session after the move. At each turn start and end, call `locate` on the session's queue
before `evaluate` when the session has a task or a record. A planless task bound from edits sets `at` to its `top`
when the session sits there.

`bind` change: a spec or plan written in the task's worktree attaches to a move-bound work task (`at === top` and no
spec or plan yet) without the `seen`/`attempts` check, keeps the higher cells, and replaces the topic only while the
title's topic equals `task.placeholder`. `evaluate` uses `task.placeholder` in place of the literal `"Development"`
check.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/session-titles.test.js` with `world(t, { folders: ["main",
  "wt", "wt2"] })`. Extend the `world` fake `run` so `rev-parse --show-toplevel` answers the folder's top from a new
  `facts.tops` map (default: the folder itself), and `facts.common` defaults to one shared git folder for all three:
  - `a move into a worktree starts the meter at once`: session in main titled "Fix login flow", no spec, plan or edit;
    `w.move("ses_1", "wt")` → title `compose("Fix login flow", 1, true)` before any turn end; record `task.top ===
    dirs.wt`, `task.at === dirs.wt`.
  - `a default title waits for the turn end`: title `New session - 2026-12-20T10:00:00.000Z`; move into wt → no title
    write; host sets title "Fix login flow"; `w.end()` → `compose("Fix login flow", 1, true)`, record not silenced.
  - `an empty or default topic falls back to the worktree name, which a spec replaces`: title "", move into wt →
    `compose("wt", 1, true)`; `w.write(<wt>/docs/superpowers/specs/2026-12-20-add-cache-design.md)`, `w.end()` →
    topic `add cache`.
  - `a spec and plan in main carry over into the worktree`: replaces "the lab move sequence keeps the plan": spec and
    plan written under `dirs.main`, `w.end()`; move into wt; `facts.changed = ["src/app.js"]` with the plan declaring
    `src/app.js`; `w.end()` → 4/5; `record.task.plan === <dirs.wt>/docs/superpowers/plans/…`.
  - `a worktree-to-worktree move starts over`: task in wt at 3/5; move to wt2 → `compose(topic, 1, …)`, `task.top ===
    dirs.wt2`.
  - `a rename is cleared by a move into another worktree`: seed a silenced record in wt with title "[DONE] Fix login";
    move to wt2 → `compose("[DONE] Fix login", 1, true)`, `silenced: false`.
  - `moves of other repositories, folders without git and child sessions write nothing`: `facts.common[dirs.wt2] =
    "/other/.git"`; move into wt2 → no update, record unchanged; a child session (`parentID: "ses_1"`) moved into wt →
    no update for either session.
  - `a move the plugin missed is caught at the next turn boundary`: `w.moveSilently("ses_1", "wt")`; `w.start()` →
    1/5 in wt.
  - `a move into a subfolder binds the worktree top`: `facts.tops[<dirs.wt>/src] = dirs.wt`; session moved into
    `<dirs.wt>/src` (add the folder to the world) → `task.top === dirs.wt`.
  - `an AGY session gets the same 1/5 on a move`: the move test with `model: { providerID: AGY }`.
- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/session-titles.test.js`. Expected: the new tests
  FAIL.
- [ ] **Step 3: Implement** the task fields, `restore` changes, `moveTopic`, `locate`, the wiring and the `bind` and
  `evaluate` changes above.
- [ ] **Step 4: Run** the affected tier. Expected: PASS. Existing tests that expected a move to only forget the session
  change to the new rules; name each in the commit body.
- [ ] **Step 5: Commit** `git commit -m "feat(titles): a move into a worktree starts or resumes the meter" -- src/session-titles.js tests/plugin/session-titles.test.js`

### Task 3: Moving back to main finishes the task

**Files:**
- Modify: `src/session-titles.js` (`locate`, `evaluate`, `relabel`, turn wiring, a new `finish`)
- Test: `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: `locate`, `task.at`, `task.finishing` (Task 2).
- Produces: `async function finish(sessionID, entry, admitted) -> boolean` (true when it retired the session). It
  returns false unless `entry.task.finishing`. When `stat(task.top)` fails with `ENOENT`: if the session is silenced,
  or its title lost the meter (`entry.last !== null && !PREFIX.test(title)`), retire without writing; otherwise write
  `compose(topic, 5, false)` and retire. Any other result: return false and change nothing.

Rules: in `locate`, a current place of kind `main` with `previous` being the task's worktree (`task.top !== main top`)
sets `finishing: true` (cells unchanged), saves, then calls `finish`. `locate` on a worktree equal to `task.top` clears
`finishing` (Task 2's resume). `finish` also runs at every turn start and end, on the session's queue, right after
`locate`. In `evaluate`, a finishing task skips `readFacts` and `cellsFor`; it only updates the WAITING label at its
current cells. `relabel` never retires a finishing task.

- [ ] **Step 1: Write the failing tests** (world with main and wt; `rmSync(dirs.wt, { recursive: true })` removes the
  worktree):
  - `back to main with the worktree removed in the same turn shows 5/5 and retires`: task in wt at 4/5; `w.move(…,
    "main")`; remove wt; `w.end()` → `compose("Fix login flow", 5, false)`; `w.record()` undefined.
  - `back to main with the worktree still present keeps the meter until it goes`: move to main → 4/5 still after
    `w.end()`; no `gh` call and no `status` call at that turn end; remove wt; next `w.end()` → 5/5.
  - `a worktree removed before the move event finishes at the event`: remove wt, then `w.move(…, "main")` → 5/5 with no
    turn end (the AGY order).
  - `a visit to main and back never finishes`: task in wt at 3/5; move to main; move back to wt; `w.end()` → 3/5,
    plan kept, `finishing` false.
  - `a restart while finishing still finishes`: move to main; new world copies on the same storage; remove wt;
    `w.end()` → 5/5.
  - `a renamed title is not overwritten when the task finishes`: move to main; host sets title "Shipped it"; remove
    wt; `w.end()` → title "Shipped it", record removed.
  - `an unreadable worktree is not gone`: make `stat` fail with `EACCES` (chmod the parent to 0, restore after) → no
    5/5.
  - `a task in main is not finished by a move into main`: planless task bound in main; session moves into a subfolder
    of main → no `finishing`, no 5/5.
- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/session-titles.test.js`. Expected: the new tests
  FAIL.
- [ ] **Step 3: Implement** `finish`, the `locate` rule and the turn wiring above.
- [ ] **Step 4: Run** the affected tier. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(titles): a move back to main finishes the meter once the worktree is gone" -- src/session-titles.js tests/plugin/session-titles.test.js`

### Task 4: Remove delivery recording and the followed-PR list

**Files:**
- Delete: `src/session-prs.js`, `tests/plugin/session-prs.test.js`
- Modify: `src/session-titles.js`, `src/pr-advice.js`, `package.json`, `scripts/manifest.py`,
  `tests/tooling/test_package.py`, `tests/plugin/plugin.test.js`, `tests/plugin/onboarding.test.js`,
  `tests/plugin/pr-advice.test.js`, `tests/plugin/cli-providers.test.js`, `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: Tasks 2-3 (moves are now the only path to 5/5).
- Produces: `beginRun({ sessionID, cwd, readOnly })` returns `{ edit, finish }` only (no `delivery`). `src/pr-advice.js`
  no longer exports `titleActions`. Stored records are written without `items`, `shown`, `creation` and `proof`;
  `load` drops a record whose only content is a `creation`.

Remove from `src/session-titles.js`: `createdPull`, `RECORDING` and the `classify` import, `record`, `recordDelivery`,
`withHint`, `withError`, `refreshItems`, `shownCells` (use `task.cells`), `combine`/`counted`/`shown`/`joined`, the
subagent `hold`, late deliveries, the planless `creation` entry and every branch that reads it, the delivery parts of
`ingestAgyTurn` and the live AGY tool path, and the shell-hook block that builds actions. Remove from
`src/pr-advice.js`: `titleActions`, `deliveryOf`, `DELIVERY_VALUES`, `REF`, `REPO`, `PULL`, `MAX_ACTIONS` and
`isDelivery` if only they used it; `classify` and `isPreview` stay.

- [ ] **Step 1: Delete the tests of removed behavior first.** In `tests/plugin/session-titles.test.js`, delete tests
  whose subject is delivery recording, PR pins, creation records, followed items, the combined meter, the subagent
  hold or late deliveries (they call `h.shell` with `git push` / `gh pr …`, `fakeRunner(...).delivery`, or read
  `items`, `shown`, `creation`, `proof`). Rewrite every other test that reached 5/5 to reach it by moving back to main
  and removing the worktree. Delete `tests/plugin/session-prs.test.js` and the `titleActions` tests in
  `tests/plugin/pr-advice.test.js`. In `tests/plugin/cli-providers.test.js`, replace the `remembered` assertion after
  `git push` with a move into a worktree that shows 1/5.
- [ ] **Step 2: Run** the affected tier. Expected: PASS before any source change (only tests were removed or
  rewritten to the move path that Tasks 2-3 built). Any failure here is a Task 2-3 gap; fix it there first.
- [ ] **Step 3: Remove the code** listed above and `src/session-prs.js` with its entries in `package.json` `files`,
  `scripts/manifest.py`, `tests/tooling/test_package.py` and the copy lists in `tests/plugin/plugin.test.js` and
  `tests/plugin/onboarding.test.js`. Add one test, `an older record loads without delivery fields`: seed a record with
  `proof`, `items`, `shown` and a creation-only record; the first loads and the next save has none of them; the second
  is dropped.
- [ ] **Step 4: Run the full command through the queue** (this task changes the shipped file list). Expected: all
  pass.
- [ ] **Step 5: Commit** `git commit -m "refactor(titles): drop delivery recording and followed PRs; moves finish the meter"` with the files above
  (`git rm` for the two deleted files), listing the deleted and rewritten test names in the body.

### Task 5: Simplify the in-between checks and document moves

**Files:**
- Modify: `src/session-facts.js`, `src/session-titles.js`, `docs/development.md`
- Test: `tests/plugin/session-facts.test.js`, `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: Task 4.
- Produces: `cellsFor({ changed, declared, pr }) -> 1 | 2 | 3 | 4` (4 when `pr` is set or the plan is done, 3 at half,
  2 for non-docs changes, else 1). `readFacts({ top, plan, fallback, run, localOnly })`; `facts.pr` is
  `{ state, title } | null` from `gh pr list --head <branch> --state all --json state,title --limit 1`, run only when
  the checkout has a branch with an upstream that is not the base.

Remove from `src/session-facts.js`: `deliveryHead`, `validProof`, `verifiedPR`, `lookupPRs`, `choosePR`, `pinnedPR`,
`branchOf` if unused, and the `proof`, `followed`, `remembered`, `seen` and `bound` inputs of `readFacts` with the
gone/detached lookups. Remove from `src/session-titles.js`: `task.remembered`, the gone/detached lookup inputs, the
`cleanupOn`/`primary`/`gone` inputs to `cellsFor`, and the `evaluate` gate that skipped `readFacts` for planless
tasks without a proof (planless tasks now read facts at turn end like the others; finishing tasks still do not).
Keep `task.seen` only if `bind`'s planless upgrade still reads it.

- [ ] **Step 1: Write the failing tests:**
  - `session-facts.test.js` → `cellsFor never returns 5`: a merged PR with no plan → 4; a closed PR → 4; all
    declared paths changed → 4; half → 3; `src/a.js` only → 2; `docs/a.md` only → 1.
  - `session-titles.test.js` → `a planless task with a pushed branch reaches 4/5 from its PR`: planless task in wt,
    `facts.upstream = true`, `facts.prs["feat/x"] = [{ state: "OPEN", title: "x" }]`, `w.end()` → 4/5.
  - `session-titles.test.js` → `an unpushed planless task makes no gh call`: `facts.upstream = false`; `w.end()` →
    zero `gh` calls.
  Delete the `session-facts.test.js` tests for the removed exports.
- [ ] **Step 2: Run** the affected tier. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** the removals and the new `cellsFor` and `readFacts` signatures above.
- [ ] **Step 4: Replace the docs.** In `docs/development.md`, replace "Title Sync followed PRs" and the delivery
  paragraph of "Title Sync without a plan" with a section "Title Sync moves": 1/5 on a move into a worktree (resume,
  carry-over and new-task rules, the first-turn wait), 5/5 on a move to main once the worktree is gone (checked at the
  move and at every turn boundary, `ENOENT` only), the in-between cells and the single `gh pr list`, sessions without
  moves topping out at 4/5, and the accepted limits from the spec.
- [ ] **Step 5: Run** the affected tier and `python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 6: Commit** `git commit -m "refactor(titles): plain in-between checks; document moves" -- src/session-facts.js src/session-titles.js docs/development.md tests/plugin/session-facts.test.js tests/plugin/session-titles.test.js`
