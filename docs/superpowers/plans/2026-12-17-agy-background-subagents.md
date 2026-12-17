# AGY Background Subagents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** AGY tasks return at once like native subagents, deliver a native `<background-result kind="subagent">`, and continue after an OpenCode restart without repeating work.

**Architecture:** `createAgySubagent.run` stays a single awaited turn; `index.js` `executeAgy` returns when the prompt is sent and finishes delivery in the background. A new `src/agy-runs.js` keeps one record per running turn on disk and claims records whose owner process died; plugin setup continues those turns with `session/load` and a continuation prompt.

**Tech Stack:** Node 24 ESM, `node:test`; OpenCode 2.6.x plugin API (`ctx.session.synthetic`, `ctx.session.get`, `ctx.permission.assert`, `ctx.event.subscribe`); AGY ACP over stdio.

**Spec:** `docs/superpowers/specs/2026-12-17-agy-background-restart-design.md`

**Tests:**
- Affected tier: `node --test <changed test files>`; when `package.json` or `scripts/manifest.py` changes, also `python3 -B -m unittest discover -s tests/tooling -t . -p "test_package.py"` and `python3 -B scripts/validate.py`.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && out=$(mktemp -d) && python3 -B scripts/package.py --output "$out/dist" && python3 -B scripts/validate.py --root "$out/dist"; rm -rf -- "$out"`
- Full gate: `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` from `.github/workflows/check.yml`, plus the project's local macOS run through `scripts/run_queued.py` before `[READY]` (`docs/development.md`). Expected local duration about 3 minutes. Locally, `tests/tooling/test_opencode_version.py` fails until the 2.6 injection check passes (PR #494); CI skips it.
- Hung tests: only tests that pass `{ timeout }` are stopped; there is no global `--test-timeout`. Give every new test `{ timeout: 10000 }`.

## Global Constraints

- Plugin API of OpenCode 2.6.x only: `ctx.session.synthetic`, `ctx.session.get`, `ctx.permission.assert`, `ctx.event.subscribe`. No private routes.
- New domain code goes in `src/agy-runs.js`, listed in `package.json` `files` and in the `scripts/manifest.py` list that names `src/agy-acp.js`. `src/agy-acp.js` gets only the hooks of Task 3 (the project's 1000-line cap is for Python modules; do not split JS files without the user's approval).
- No prompts, replies or credentials on disk. Record files mode `0600`, folder `0700`, written atomically (temp file + rename).
- Every AGY tool request still goes through `ctx.permission.assert`; a recovered run never gains a permission the original lacked.
- Never run one AGY turn twice, never take over a record owned by a live process, never send a `sessionID` attribute or `metadata.childID` naming an AGY ID.
- Do not change `MODEL_NOTE`, `ROUTER_NOTE` or the frontend notes (a change needs `live_check.py --injection`).
- Tests first for every behaviour change; commit after each task.

## Execution Strategy

Skill: `subagent-driven-development`, one orchestrator.

- Task 1 (live checks) runs first, by the orchestrator, not an implementer: it spends AGY inference and starts a private OpenCode server. It gates all building: if check 1 fails, stop and return to the user before any implementer starts.
- Stream A: Task 2 (`src/agy-runs.js`, new test file; exclusive writes: `src/agy-runs.js`, `tests/plugin/agy-runs.test.js`, `package.json`, `scripts/manifest.py`).
- Stream B: Task 3 (`src/agy-acp.js` and the fake ACP in `tests/plugin/agy-acp.test.js`; exclusive writes: those two files).
- Peak overlap: Tasks 2 and 3 together (2 implementers), after Task 1 passes.
- Then serial: Task 4 (needs 1, 2, 3) → Task 5 (needs 4) → Task 6 (needs 5). Tasks 4–6 share `index.js` and `tests/plugin/agy-acp.test.js`.
- Integration order: 2, 3, 4, 5, 6, each after its review clears, on branch `feat/agy-background-subagents` in worktree `/Users/fcouto/.local/share/opencode/worktree/13464e/agy-background-subagents`.

Approve the plan with one orchestrator and up to 2 concurrent implementation subagents across streams A (run records) and B (ACP bridge), one per stream with review before the next task?

## Review Focus

- Two processes, or two plugin locations in one process, find the same dead-owner record: exactly one recovers it, and only the instance whose location matches the record. (Task 2, Task 5)
- A label with `"`, `<`, a newline or 100 characters: the background-result stays one well-formed tag with the label readable. (Task 2)
- The parent session is deleted while a launched or recovered turn runs: the turn is cancelled, nothing is delivered, the record is removed, no unhandled rejection. (Task 4, Task 5)
- `ctx.session.synthetic` throws something other than a conflict (server shutting down): the record stays `delivering`, no unhandled rejection, the next start repeats only the delivery. (Task 4, Task 5)
- A record's owner PID is reused by an unrelated process, or `ps` is unavailable: identity mismatch means dead (recover); `ps` failing with the PID still present means alive (leave it). (Task 2)

---

### Task 1: Live checks the design depends on (orchestrator)

**Files:**
- Modify: `docs/development.md` (record results under the AGY section, "Observed live" style)

Run with the user's authorization (given at plan approval). Scripts live in the session scratchpad, not the repository.

- [ ] **Step 1: Idle-parent permission prompt.** Start a private `opencode serve --stdio` (OpenCode 2.6.x CLI from `live_check.newest_opencode`) with a throwaway local plugin that, at setup, creates a session with `ctx.session.create` (idle: no turn ever runs, so no model call) and calls `ctx.permission.assert({ sessionID, agent: "general", source: { type: "tool", messageID: "msg_probe", id: "call_probe" }, action: "read", resources: ["probe.txt"], save: ["*"] })` on it. From a second client, list pending permission requests on that session through the server API and reply `once`. Pass: the request is listed for the idle session and `assert` resolves after the reply. Also read `build/opencode-ref/v2.6.0/packages/desktop/crates/session-view/src/dock/` for the condition that shows a permission prompt; pass if it does not require a running execution.
- [ ] **Step 2: Interrupted-turn history.** With `agy acp --stdio --process-per-session`: `session/new`, send a prompt that takes over 20 s ("Count slowly from 1 to 200, one number per line"), kill the worker's process group after the first `agent_message_chunk`, start a new worker, `session/load` the same ID, and record every `session/update` `sessionUpdate` kind received before the load response. Pass: at least one `user_message_chunk` replays the interrupted prompt.
- [ ] **Step 3: Decide.** If Step 1 fails, stop and tell the user (the background approach needs another permission path). If Step 2 fails, Task 5 still ships: every recovery then reports `agy_restart_lost`; tell the user. Record both outcomes with versions (OpenCode, `agy`) and date in `docs/development.md`, then commit `docs: record AGY restart live checks`.

### Task 2: Run records (`src/agy-runs.js`)

**Files:**
- Create: `src/agy-runs.js`
- Create: `tests/plugin/agy-runs.test.js`
- Modify: `package.json` (`files`, after `src/agy-acp.js`), `scripts/manifest.py` (same list as `src/agy-acp.js`)

**Interfaces:**
- Produces:
  - `messageID(now = Date.now()) -> string` — `"msg_"` + 12 hex digits of `BigInt(now) * 0x1000n + counter` (counter resets when `now` changes, as upstream `Identifier.ascending`) + 14 random characters from `0-9A-Za-z`. Sorts after IDs made earlier in the process.
  - `renderResult({ state, label, sessionId, body }) -> string` — `<background-result kind="subagent" state="${state}" description="${clean label}">\n` + `AGY session_id: ${sessionId}\n\n` + body + `\n</background-result>`. Clean label: `agyLabel` then `"` → `'`, `<` → `‹`, `>` → `›`. No `sessionID` attribute. Upstream `BackgroundResult.render` escapes nothing; the only body change is `</background-result>` → `<\/background-result>`, so a reply cannot close the envelope.
  - `answerBody(answer) -> string` — `answer.reply` when `answer.status === "completed"`; otherwise `JSON.stringify` of the answer's `status, error, hint, operation, model_ref, work_started, stop_reason` (present keys only).
  - `ownerIdentity(pid) -> string | null` — trimmed `ps -o lstart= -p <pid>` (execFileSync, 2 s timeout); `null` on any failure.
  - `ownerAlive({ pid, start }, identity = ownerIdentity) -> boolean` — never throws. `false` if `process.kill(pid, 0)` throws `ESRCH`; `true` for any other `kill` error (`EPERM`); `true` if `identity(pid)` is `null` (cannot tell: never steal); else `identity(pid) === start`.
  - `createAgyRuns({ dir, pid = process.pid, identity = ownerIdentity }) -> { save(record), mark(sessionId, state), remove(sessionId), list(), orphans(location) }`
    - File: `join(dir, sha256(sessionId).hex.slice(0, 32) + ".json")`.
    - Record (`v: 1`): `{ v, owner: { pid, start }, created, state: "running" | "delivering", location, parent, ownerScope, cwd, readOnly, role, sessionId, modelRef, label, nativeLaunch, deliveryID, source: { messageID, id }, worker: { pid, start } | null }`. `save` fills `owner` with this process.
    - `list()` returns parsed valid `v: 1` records; malformed files are skipped, never thrown.
    - `orphans(location)` (synchronous `fs` calls inside, async signature) returns records with `record.location === location` whose owner is not alive, each claimed: `renameSync(file, file + ".claim-" + pid + "-" + random)`; a losing rename (`ENOENT`) skips. After winning, re-read the claimed file and re-check `ownerAlive`: if its owner is now alive (another instance rewrote it first), rename it back and skip. Otherwise write the record with this process as owner to the original name and unlink the claim file. Claim files whose embedded PID is dead (a crash mid-claim) are treated as records to claim.
- Consumes: `agyLabel` from `src/agy-acp.js`.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/agy-runs.test.js`:
  - `messageID` matches `/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/`; two calls in the same millisecond sort ascending; a later `now` sorts after.
  - `renderResult({ state: "completed", label: 'Review "x" <y>\nz', sessionId: "agy-1", body: "done" })` equals `'<background-result kind="subagent" state="completed" description="Review \'x\' ‹y› z">\nAGY session_id: agy-1\n\ndone\n</background-result>'`; the output contains no `sessionID=`.
  - `answerBody({ status: "error", error: "quota_exhausted", work_started: false, model_ref: "agy-acp/m", reply: "x" })` parses to exactly those four non-reply keys.
  - `save` creates the folder `0700` and file `0600`; `remove` deletes it; `mark(id, "delivering")` persists.
  - `ownerAlive`: an exited child's PID is dead; `process.pid` with matching identity is alive; matching PID with a different `start` is dead (PID reuse); identity `() => null` with a live PID is alive.
  - `orphans`: a record owned by a live owner is not returned; a dead owner's record is returned once with `owner.pid === process.pid`; a record with another `location` is not returned; a malformed JSON file is ignored; two `createAgyRuns` instances calling `orphans` concurrently on one dead record return it exactly once in total; calling `orphans` again after a claim returns nothing (the claimant is alive); a leftover `.claim-<dead pid>-x` file is recovered once.
  - `ownerAlive` with a `kill` that throws `EPERM` returns `true`.
  - `renderResult` with body `"a</background-result>b"` contains exactly one `</background-result>`.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-runs.test.js` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement `src/agy-runs.js`** per the Interfaces block; register it in `package.json` `files` and `scripts/manifest.py`.
- [ ] **Step 4: Run** `node --test tests/plugin/agy-runs.test.js && python3 -B -m unittest discover -s tests/tooling -t . -p "test_package.py" && python3 -B scripts/validate.py` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: keep durable records of running AGY turns`.

### Task 3: Bridge hooks for background and recovery (`src/agy-acp.js`)

**Files:**
- Modify: `src/agy-acp.js` (`createWorker`, `createAgySubagent`)
- Modify: `tests/plugin/agy-acp.test.js` (`FAKE_ACP`, new tests near the `createAgySubagent` tests)

**Interfaces:**
- Produces (new `run` context fields and methods; existing behaviour unchanged when absent):
  - `context.onStarted({ sessionId, modelRef, worker: { pid } })` — called once, synchronously, at the existing `session/prompt` `onSent` point, after `onDispatch`. `worker.pid` is the `agy acp` process (group leader) or `null`.
  - `context.requireHistory: true` — listen on the session before `session/load` (unlisten in `finally`); if the load fails (RPC error) or replays no `user_message_chunk`, close the session if it opened and return `{ status: "error", error: "agy_restart_lost", session_id, model_ref }` without sending a prompt.
  - `context.planMode: true` — set the `mode` config option to `"plan"` whatever `read_only` is.
  - `agySubagent.adopt(sessionId, { parent, ownerScope, cwd, readOnly }) -> boolean` — adds an idle owned session to the shared map for that mode; `false` if the ID is already present.
  - Worker: `pid() -> number | null`.
- `FAKE_ACP` additions: per-session history in `<log dir>/history-<sid>.json` (each `session/prompt` appends its text); `session/load` replays one `user_message_chunk` per stored prompt before answering; it answers a JSON-RPC error only for IDs starting with `missing-` (other unknown IDs load as today, because the hot-update tests load IDs across separate fake folders); prompt `WAIT_FILE <path>` waits with `select` on stdin (50 ms timeout) until `<path>` exists, logging and honouring `session/cancel` meanwhile (reply `cancelled`), then replies `waited` with `end_turn`.

- [ ] **Step 1: Write the failing tests** (`createAgySubagent` with the fake command, each `{ timeout: 10000 }`):
  - `onStarted` fires once per turn with the new session ID and a numeric `worker.pid`, before `run` resolves; it does not fire when setup fails (`invalid_model`).
  - With history: `adopt` then `run({ session_id, prompt: "continue" }, { requireHistory: true, sessionID: parent, ownerScope, directory })` sends `session/load` then `session/prompt` and completes.
  - Without history (an adopted `missing-1` the fake rejects, and an adopted ID with an empty history file): returns `agy_restart_lost`, and the log has no `session/prompt` for that ID.
  - `WAIT_FILE` with an aborted signal: the fake logs `session/cancel` and `run` returns `cancelled`.
  - `planMode: true` on a write session sets `mode` to `plan` (visible in the fake's `Part 2 (…/plan)` reply).
  - `adopt` returns `false` for an ID already owned; a resume after `adopt` with another parent returns `invalid_session`.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-acp.test.js` — Expected: the new tests FAIL; existing tests pass.
- [ ] **Step 3: Implement** the context fields, `adopt` and `pid()` in `src/agy-acp.js`; keep the file under 1000 lines (`wc -l`).
- [ ] **Step 4: Run** `node --test tests/plugin/agy-acp.test.js` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: let AGY turns report their start, require history and run in plan mode`.

### Task 4: Background launch, delivery and cancel (`index.js`, `src/agent-sessions.js`)

**Files:**
- Modify: `index.js` (`executeAgy`, AGY tool inputs and descriptions, `execute.after` AGY branch, `session.deleted` handling)
- Modify: `src/agent-sessions.js` (`start` → background delivery; new `deliver`)
- Modify: `tests/plugin/agy-acp.test.js`, `tests/plugin/agent-sessions.test.js`, `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: Task 2 `createAgyRuns`, `messageID`, `renderResult`, `answerBody`; Task 3 `onStarted`, `adopt`.
- Produces:
  - Tool answer on launch: `{ status: "started", session_id, model_ref, note }`, `note` = `"The subagent is working in the background. You will receive a <background-result kind=\"subagent\"> message when it finishes. Cancel it with agy_subagent { session_id, cancel: true }."`. `task` adds metadata `{ runner: "agy_subagent" }`. Setup failures before the prompt is sent are answered as today (thrown for `task`, JSON for `agy_subagent`).
  - Runs folder: `join(state, "agy-runs")` (`state` as in `index.js`).
  - `agentSessions.deliver({ parent, label, deliveryID, sessionId, answer, model, offer }) -> Promise<boolean>` — calls `ctx.session.synthetic({ sessionID: parent.id, id: deliveryID, text: renderResult(...), description: label, metadata: { source: "subagent", agent: "Vibe", state, ...(verified Desktop childID && { childID }) } })` without `resume: false`; `true` when admitted, or when the error is a synthetic conflict: `name` or `_tag` equal to `"SyntheticConflictError"`, or a message containing `SyntheticConflict`; `false` for any other error. `state` is `completed`, `cancelled` or `error`.
  - `agy_subagent` input gains `cancel: { type: "boolean" }`; `required` becomes `[]` (prompt validated in code as today). `cancel: true` needs `session_id`; answers `{ status: "cancelled", session_id }` or `{ status: "error", error: "invalid_session" }`.
- Cancel path: right after the input-shape check and the `sessionID` context check, before `agyEnabled`, the session lookup, the depth check and the launch permission (native `cancel` needs none of them).
  - Running in this process: the `background` entry's `parent` must equal the caller's `sessionID`; mark cancelled, abort, `runs.remove`.
  - Not running here: a record from `runs.list()` with that `sessionId` and `parent` is removed (a record waiting for its location to recover). Either way answer `cancelled`.
- Flow in `executeAgy` after the existing checks: create an `AbortController` linked to the tool signal until started; `deliveryID = messageID()`; start `agySubagent.run(..., { signal, onStarted })`; await whichever comes first, start or answer. On start: `runs.save(record)` (`location: ctx.location.directory`, `source: { messageID, id }`, `worker` with `ownerIdentity(pid)`), unlink the tool signal, keep `{ controller, parent, cancelled }` in a `background` map by AGY session ID, call `reminder.dispatched(sessionID, ref, "agy:" + id, candidates, resumed)` here (moved from `execute.after`, with the candidates computed as there from `request.model`), return the started answer. When the run ends: skip delivery if cancelled; else `runs.mark(id, "delivering")` → `deliver` (with `offer` for completed native launches; a verified Desktop child is passed to the existing `link` callback so `task sessionID=<childID>` resumes later) → on `true` `runs.remove(id)` → `reminder.finished("agy:" + id)`. Always end with `releaseAgyCall()`; `agyCalls` counts a run from launch until this end, cancelled or not.
- `execute.after`: remove the AGY branch (dispatch now happens in `executeAgy`, before `finished` can run).
- `session.deleted` for a parent: abort and mark cancelled its background runs, and remove every record in `runs.list()` with that `parent`.
- `agy_subagent` keeps its "Started/Updated Vibe Agent" notice (`agentSessions.start`); the final notice becomes the background-result.

- [ ] **Step 1: Write the failing tests** (plugin harness with fake ACP, captured `session.synthetic`; add a helper `untilResult(synthetics, sessionId)` that resolves with the parsed delivery, and use it to convert the existing synchronous call sites in `agy-acp.test.js` and `plugin.test.js`):
  - `agy_subagent` with `WAIT_FILE` answers `started` before the file exists; a record file exists in `<state_dir>/agy-runs`; after the file appears exactly one background-result synthetic arrives (besides the existing "Started Vibe Agent" notice) with `id` matching `messageID`'s pattern, `text` from `renderResult` (state `completed`, body `waited`), `metadata` `{ source: "subagent", agent: "Vibe", state: "completed" }`, no `resume` key and no `childID`; the record is gone.
  - `task` answers `started` with metadata `runner`; `invalid_model` still throws before any record.
  - Quota failure (`QUOTA_FAIL`): `onQuotaError` runs before the synthetic; the body parses to `status`, `error`, `work_started`, `model_ref`.
  - Cancel: `{ session_id, cancel: true }` from the launching parent answers `cancelled`, the fake logs `session/cancel`, no synthetic arrives, the record is gone; from another parent answers `invalid_session` and the run continues.
  - Parent `session.deleted` event during `WAIT_FILE`: no background-result, record gone, no unhandled rejection (`process.on("unhandledRejection")` spy); a second record of that parent not running here is removed too.
  - Cancel of a record on disk that is not running here (written by the test) answers `cancelled` and removes it; cancel works with AGY disabled and from a session at the depth limit.
  - After a cancel and after `session.deleted`, plugin cleanup completes and the fake worker exits (`agyCalls` drained).
  - `synthetic` throwing `new Error("server already closing")` keeps the record `delivering`.
  - `task` resume: when the Desktop harness links a child at delivery, `metadata.childID` is that child and `task { sessionID: childID }` resumes the same AGY session.
  - `synthetic` throwing `new Error("server closing")`: record stays with `state: "delivering"`; throwing an error named `SyntheticConflictError`: record removed.
  - Smart Router: a started AGY answer marks the pick dispatched; it becomes finished only after delivery (existing rating-reminder assertions moved accordingly).
  - Every existing AGY permission, depth and parity test passes through `untilResult` with unchanged expectations, except `task` answers, which no longer carry `sessionID` in the tool result (the direct-harness tests read the linked child from the delivery instead).
  - `tests/plugin/agent-sessions.test.js`: `deliver` sends the exact text, `id`, `description` and `metadata`; it returns `true` on admission and on `SyntheticConflictError`, `false` on another error; no `resume` key.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-acp.test.js tests/plugin/agent-sessions.test.js tests/plugin/plugin.test.js tests/plugin/rating-reminder.test.js` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** the flow above in `index.js` and `src/agent-sessions.js`; update both AGY tool descriptions to say calls return at once, results arrive as `<background-result kind="subagent">`, and `cancel: true` stops a run.
- [ ] **Step 4: Run** the Step 2 command — Expected: PASS.
- [ ] **Step 5: Commit** `feat: run AGY tasks in the background like native subagents`.

### Task 5: Restart recovery (`index.js`)

**Files:**
- Modify: `index.js` (setup: recovery after the AGY tools are registered)
- Modify: `tests/plugin/agy-acp.test.js`

**Interfaces:**
- Consumes: Task 2 `orphans`, `ownerAlive`, `ownerIdentity`; Task 3 `adopt`, `requireHistory`, `planMode`; Task 4 `deliver`, the `background` map and `agyCalls` accounting.
- Prompts (exact):
  - `CONTINUE_PROMPT = "OpenCode restarted and interrupted your previous turn. Continue the task from where you stopped and give your final answer."`
  - `REPEAT_PROMPT = "Your final answer was not delivered. Repeat your final answer exactly. Do no other work."`
- Flow, started at the end of `setup` (after every tool, hook and event subscription is registered), without blocking it: for each `runs.orphans(ctx.location.directory)` record, with `agyCalls++` first and `releaseAgyCall()` when the record is done, whatever the outcome; each record in its own `try`, so one failure never stops the loop:
  1. `ctx.session.get({ sessionID: record.parent })`; on error, or when `JSON.stringify([session.projectID ?? null, session.location.directory, session.location.workspaceID ?? null])` differs from `record.ownerScope`, `runs.remove` and skip.
  2. If AGY is disabled: `deliver` the disabled answer (`agyDisabled()`), remove, skip.
  3. If `record.worker` is alive per `ownerAlive(record.worker)`: `process.kill(-record.worker.pid, "SIGTERM")`, ignoring any error.
  4. `agySubagent.adopt(record.sessionId, { parent, ownerScope, cwd, readOnly })`.
  5. Run `{ session_id, prompt: delivering ? REPEAT_PROMPT : CONTINUE_PROMPT, model: record.modelRef, read_only: record.readOnly, cwd: record.cwd, description: record.label }` with `assert` using `record.role` and `record.source`, `requireHistory: !delivering`, `planMode: delivering`, a fresh `AbortController` in the `background` map, and `onStarted` saving the record with the new worker.
  6. Deliver exactly as Task 4 with `record.deliveryID`.

- [ ] **Step 1: Write the failing tests** (pre-write the record JSON and the fake's history file into the test's state and log folders; owner = an exited child's PID):
  - Running record → fake log shows `session/load` then a prompt equal to `CONTINUE_PROMPT`; one synthetic with the record's `deliveryID`; record gone.
  - `delivering` record → prompt `REPEAT_PROMPT`, mode `plan`; one synthetic with the record's `deliveryID`.
  - No history → one synthetic with state `error` and body error `agy_restart_lost`; no prompt sent.
  - Parent missing (`session.get` throws) → no ACP traffic, no synthetic, record gone.
  - AGY disabled (grant file `false`) → one error synthetic, no ACP traffic.
  - Live owner (`process.pid` with its own identity) and a record for another `location` → untouched, no ACP traffic.
  - Old worker alive: spawn `sleep 30` detached, record it as `worker` with its identity → it is gone after recovery starts.
  - Two plugin setups for the same location in one test → one recovery (one `session/load` for that ID).
  - Parent in another workspace or project (same directory) → record removed, no ACP traffic.
  - A record whose `session.get` throws does not stop the next record from recovering.
  - Parent `session.deleted` during a recovered `WAIT_FILE` run → no background-result, record gone.
  - Cancel with `{ session_id, cancel: true }` during a recovered `WAIT_FILE` run → no synthetic, record gone.
  - Recovered tool requests go through `ctx.permission.assert` with the record's `agent` role and `source`.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-acp.test.js` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** the recovery flow in `index.js`.
- [ ] **Step 4: Run** `node --test tests/plugin/agy-acp.test.js tests/plugin/agy-runs.test.js tests/plugin/agent-sessions.test.js tests/plugin/plugin.test.js` — Expected: PASS.
- [ ] **Step 5: Commit** `feat: continue interrupted AGY turns after an OpenCode restart`.

### Task 6: Docs, Council procedure and live restart check

**Files:**
- Modify: `docs/development.md` (AGY sections: "Package updates" gains "Process restarts"; tool contract; cancel; limits)
- Modify: `skills/vibe-council/references/procedure.md` (AGY seats answer through `<background-result>` messages; wait for one per seat)
- Modify: `README.md` only if it describes AGY calls as synchronous (update through the `impeccable` skill)

- [ ] **Step 1: Update the docs** to the behaviour of Tasks 4–5, including what is not covered (OpenCode's `cancel` tool and job list; Desktop transcript links; AGY losing history).
- [ ] **Step 2: Live restart check** (authorized at plan approval): private `opencode serve` on the 2.6.x CLI with the packaged plugin in a throwaway clone (as `scripts/live_check.py prepare`), launch an AGY `WAIT`-style long task through the plugin from a session, send SIGTERM to the server mid-run, start it again, and confirm: one `<background-result kind="subagent">` in the parent, no second launch, record folder empty. Record the result and versions in `docs/development.md`.
- [ ] **Step 3: Run** `python3 -B scripts/validate.py && node --test tests/plugin/agy-acp.test.js tests/plugin/agy-runs.test.js tests/skills/council-skill.test.js` — Expected: PASS.
- [ ] **Step 4: Commit** `docs: describe AGY background runs and restart recovery`.
