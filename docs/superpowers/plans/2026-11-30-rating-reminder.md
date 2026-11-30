# Rating Reminder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remind the coordinator to rate a Smart Router pick once that pick's subagent finishes, and drop the pick-time `feedback_hint`.

**Architecture:** A small `src/rating-reminder.js` holds the child→pick links and ready marks. `index.js` feeds it from three host hooks it already uses elsewhere (`execute.after` for subagent dispatches, the `session.execution.*` events Title Sync uses, and the per-step `context` hook) and settles it from `smart_router_feedback`.

**Tech Stack:** JavaScript ES modules (Node 22 test runner), Python 3.11 package tooling.

**Spec:** `docs/superpowers/specs/2026-11-30-rating-reminder-design.md` (read it first).

## Global Constraints

- Read `AGENTS.md` and `docs/development.md` lines 1-86 and "Subagent model note: what is known" before editing.
- Reminder text, exactly: `vibe-workflow: ready to rate: <pick_id> (<model_ref>, <work_kind>)` with further picks joined by `; `, then `. Rate each finished subagent's work once with smart_router_feedback.` At most 3 picks, newest ready first.
- The line is appended (after one space) to the `subagent` tool's `model` parameter description (after the subagent model note, Task 4 amendment) in the `context` hook, only for the event's own `sessionID`; the previous line is stripped first, so it never duplicates and disappears when nothing is pending.
- Every hook stays fail-silent; no new message, turn or model call; the plugin never rates.
- New shipped file: list `src/rating-reminder.js` exactly in `package.json` `files` and in `scripts/manifest.py`; `tests/tooling/test_package.py` checks the pack list.
- `python3 -B scripts/live_check.py --injection` is pre-authorized (injected notes change). The one live qualification run in Task 3 is authorized by the user. No release.
- Checks: `node --test "tests/**/*.test.js"`, `python3 -B -m unittest discover -s tests -t .`, `python3 -B scripts/validate.py`.

## Review Focus

1. Two picks offering the same model, two dispatches: each child links to a different pick (Task 1).
2. A subagent dispatched with no `model`, or with a model no open pick offers: no link, no reminder (Task 1).
3. A run that ends before its dispatch is linked (a synchronous subagent: the end event precedes `execute.after`): the pick still becomes ready once linked (Task 1).
4. Another session's pick never appears in this session's line (Task 1 and Task 2).
5. A garbled host event, a missing `event.tools.smart_router_feedback` or a non-string description: nothing changes and nothing throws (Task 2).

---

### Task 1: The reminder state

**Files:**
- Create: `src/rating-reminder.js`
- Modify: `package.json` (`files`), `scripts/manifest.py` (`FILES`), `tests/tooling/test_package.py` if it lists files
- Test: `tests/plugin/rating-reminder.test.js`

**Interfaces:**
- Produces:
  - `export const REMINDER_PREFIX = "vibe-workflow: ready to rate: "`
  - `export function childSession(text: unknown): string | null` — the first `sessionID: ses_<id>` in a string (or in each `content[].text` of a tool result object), else null.
  - `export function reminderLine(items: Array<{ pickID, modelRef, workKind }>): string | null` — the Global Constraints text for the first 3 items, null for none.
  - `export function createRatingReminder({ open: (sessionID, pickID) => boolean, now = Date.now })` returning:
    `dispatched(sessionID, modelRef, childID, candidates)` where `candidates` is `Array<{ pickID, modelRef, workKind, t }>` (the session's rateable picks offering that model, from index.js); links `childID` to the newest candidate not already linked;
    `finished(childID)` marks the linked pick ready, or remembers `childID` (bounded, 256, oldest dropped) so a later `dispatched` with that child marks it ready at once;
    `pending(sessionID): Array<{ pickID, modelRef, workKind }>` — ready picks for which `open(sessionID, pickID)` is true, newest ready first;
    `settled(sessionID, pickID)`; `forgetSession(sessionID)`; `clear()`.
  - Bounds: at most 64 links per session and 128 sessions (oldest dropped).

- [ ] **Step 1: Write the failing tests:** `childSession` reads `"... (sessionID: ses_abc123). ..."` and a `{ content: [{ type: "text", text }] }` result, returns null otherwise; `reminderLine` exact text for one item and for four items (three shown, `; ` separated), null for `[]`; link → finish → pending shows the pick; finish before dispatch → pending after dispatch; two candidates with the same model and two dispatches → two different picks; no candidates → nothing; `open` false → hidden; `settled` removes; another session's `pending` is empty; `clear` empties all; a throwing `open` hides that pick without throwing.
- [ ] **Step 2: Run** `node --test tests/plugin/rating-reminder.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the module with plain `Map`s.
- [ ] **Step 4: Register** the file in `package.json` and `scripts/manifest.py` (and any explicit list in `tests/tooling/test_package.py`).
- [ ] **Step 5: Run** the new file, `python3 -B -m unittest discover -s tests -t .` and `python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 6: Commit** `git commit -m "feat: track finished subagents for Smart Router ratings"`.

### Task 2: Wire it into the plugin and drop the hint

**Files:**
- Modify: `index.js` (remove `FEEDBACK_HINT` at line 25 and `feedback_hint` at line 488; the picks block near 193-290; the feedback tool near 514-560; the `context` hook near 635), every test fixture that copies plugin source files (`grep -rn "src/council.js" tests` finds them)
- Test: `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: Task 1's exports.
- Produces, in `index.js`:
  - one `createRatingReminder({ open })`, where `open(sessionID, pickID)` is true when the session's book holds that pick, it is `rateable` and within `PICK_TTL_MS`;
  - a `ctx.tool.hook("execute.after", ...)` that, for `event.tool === "subagent"` with status completed, takes `input.model` without its `#variant`, collects the session's open picks whose `refs` has that key as `candidates`, and calls `dispatched` with `childSession(event.result)`;
  - a `ctx.event.subscribe({ types: ["session.execution.succeeded", "session.execution.failed", "session.deleted"] })` loop calling `finished(event.data.sessionID)` for the first two and `forgetSession(event.data.sessionID)` for `session.deleted` (same defensive pattern as the existing `session.step.failed` loop near line 427);
  - in the `context` hook, `notePick(event)` beside `noteModel`: on `event.tools.smart_router_feedback.input.properties.pick_id.description`, strip any text from ` vibe-workflow: ready to rate: ` onward, then append ` ` + `reminderLine(pending(event.sessionID))` when non-null;
  - `smart_router_feedback` calls `settled(sessionID, pickID)` when its answer is `recorded`, `refused`, or `ignored` for that pick; not on `failed`;
  - `forgetOff` and `close` call `clear()`.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/plugin.test.js`, with the existing fixtures plus a fake `ctx.tool.hook`, an async-iterable `ctx.event.subscribe` and the `context` hook: a selected pick no longer has `feedback_hint` (update the four existing assertions); dispatch with the pick's `model_ref#high` and a result naming `ses_child`, then a `session.execution.succeeded` for `ses_child` → the next `context` call for that session puts the exact line on `pick_id`'s description; a second `context` call does not duplicate it; another session's `context` gets no line; rating the pick (recorded) removes it on the next `context`; a `failed` rating keeps it; Smart Router turning off removes it; a `session.deleted` for the parent removes it; `event.tools` without `smart_router_feedback`, or with a non-string description, changes nothing and does not throw.
- [ ] **Step 2: Run** `node --test tests/plugin/plugin.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**, and add `src/rating-reminder.js` to every fixture copy list.
- [ ] **Step 4: Run** `node --test "tests/**/*.test.js"` and `python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: remind the coordinator to rate a pick when its subagent finishes"`.

### Task 3: Docs and qualification

**Files:**
- Modify: `docs/development.md` (a section "Rating reminder: what is known" after "Feedback cards"), `tests/tooling/opencode-verified.json` only if the injection check writes it

- [ ] **Step 1: Run** `python3 -B scripts/live_check.py --injection` (pre-authorized). Expected: all paths and the shell probe pass; commit the record if it changes (`test: record injection check`). On failure, stop and report.
- [ ] **Step 2: Live run (authorized by the user).** With `scripts/live_check.py --prompt ... --settings '{"version":1,"features":[{"smart_router":{"enabled":true}}]}'` (non-isolated, two prompts in one session): prompt 1 asks the agent to call `smart_router_select` for a one-file task (count the lines in README.md), dispatch one subagent with that pick's `model_ref`, and wait for its result; prompt 2 asks it to quote verbatim the description of `smart_router_feedback`'s `pick_id` parameter, rate that pick 4, and quote the description again. Pass: the first quote contains `vibe-workflow: ready to rate: <that pick_id>`; the second does not. Record setup, models, both quotes and the verdict; the sessions are deleted.
- [ ] **Step 3: Write** the development notes: the trigger, the channel and why, the clearing rules, the restart limit, and the live result (pass or fail, as observed).
- [ ] **Step 4: Run** both suites, `python3 -B scripts/validate.py`, `python3 -B scripts/package.py --output dist-rating` and `python3 -B scripts/validate.py --root dist-rating` (delete it). Expected: all pass.
- [ ] **Step 5: Commit** `git commit -m "docs: record the rating reminder and its live qualification"`.

### Task 4: Move the line to the subagent tool's `model` description (amendment)

The first live run (Task 3) showed the `pick_id` description is not seen through Code Mode. The user chose the `subagent` tool's `model` parameter description instead.

**Files:**
- Modify: `index.js` (`notePick` and `noteModel` in the `context` hook)
- Modify: `docs/development.md` (the rating reminder section's channel and live result)
- Test: `tests/plugin/plugin.test.js`

- [ ] **Step 1: Write the failing tests:** the line appears on `event.tools.subagent.input.properties.model.description` after `MODEL_NOTE` (and `ROUTER_NOTE` when present), separated by one space; it never duplicates across steps; it disappears when nothing is pending; `smart_router_feedback`'s `pick_id` description is left as registered; with no onboarding (model note absent) the line still appears for a ready pick; the model note and router note text and order are unchanged; a throwing getter still leaves the model note in place.
- [ ] **Step 2: Run** `node --test tests/plugin/plugin.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement:** compute one wanted `model` description: the bare description (stripping `ROUTER_NOTE`, `MODEL_NOTE` and any text from ` vibe-workflow: ready to rate: ` onward) plus the notes as today plus ` ` + the reminder line when non-null; write it once per step.
- [ ] **Step 4: Run** both suites and `python3 -B scripts/validate.py`; commit `git commit -m "fix: show the rating reminder on the subagent tool"`.
- [ ] **Step 5: Run** `python3 -B scripts/live_check.py --injection` (pre-authorized) and repeat Task 3 Step 2's live run, quoting the `subagent` tool's `model` parameter description instead of `pick_id`'s. Record both results in `docs/development.md` and commit `git commit -m "docs: record the rating reminder live result"`.
