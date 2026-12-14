# Antigravity Update Continuity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep active AGY turns running during a Vibe Workflow package update and let their parent resume the same AGY session afterward.

**Architecture:** Each plugin generation retires its own workers only after its admitted calls and bounded cleanup settle. A process-local ownership map lets the replacement runner load existing AGY history without inheriting the previous generation's worker or permission callbacks.

**Tech Stack:** OpenCode V2 (pre-plan qualification on 2.5.1), JavaScript ES modules, Node 24 in CI, Python 3.11+ standard library for the ACP fixtures.

**Spec:** [Antigravity update continuity design](../specs/2026-12-14-agy-update-continuity-design.md).

**Execution method:** Native. Both tasks touch the same call and cleanup paths; implement them in order, then get independent behavior and security review.

**Affected tier:** `node --test "tests/plugin/*.test.js" "tests/skills/*.test.js"` for the entry and callers. Use `node --test --test-name-pattern='AGY hot update' tests/plugin/agy-acp.test.js tests/plugin/plugin.test.js` for red/green iteration. New asynchronous cases get a 10-second test timeout; there is no suite-wide per-test timeout.

**Full gate:** CI `Check` at the final branch head: `test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`, `test (macos-latest, Python 3.11)`, and `test (macos-latest, Python 3.x)`. Recent AGY plan estimate: about eight minutes. If the normal Git workflow cannot run CI, use the installed `scripts/run_queued.py --deadline-minutes 60 -- sh -c '<full command>'`; use a fresh package output path.

```sh
python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output dist && python3 -B scripts/validate.py --root dist
```

## Global Constraints

- Same-process package updates only. No new dependency, config setting, disk store, provider path or update command.
- Keep the 120-minute AGY prompt timeout and existing bounded ACP setup and close deadlines. Bound the shared records to 64 idle AGY IDs per mode across the process. Never evict active turns or ownership awaiting `session/close`.
- Recheck AGY opt-in and native launch permission on every resume. Keep owner, scope, working directory, mode, forwarded permission translation, and original cancellation signal.
- Never replay a prompt or replace a missing AGY session with a new one. Do not copy prompts, replies, credentials or grants into shared state.
- Preserve prompt/reply delivery and existing completion notices. Use the existing plain outcome if Desktop RPC cannot finish after unload.

## Review Focus

- A captured old tool starts or receives launch approval after unload: it returns a retryable-to-the-caller error without dispatch (Task 1).
- A dispatched turn is cancelled while waiting on old permission: its late approval cannot send an allow or revive the turn (Task 1).
- The old worker's close and the new worker's load overlap: the replacement waits for the exact close, and simultaneous resumes cannot both dispatch (Task 2).
- An AGY ID is reused in another parent, scope, directory or mode: reject before sending a load or prompt (Task 2).
- An abort, timeout or cache overflow occurs during a version change: a retired ID cannot resume and idle eviction cannot drop unfinished turns (Task 2).

## File Map

| File | Responsibility |
| --- | --- |
| `index.js` | Admit AGY calls, retire an old plugin instance and keep native completion handling alive. |
| `src/agy-acp.js` | Release a generation's ACP workers and enforce shared ownership, close ordering and capacity. |
| `tests/plugin/agy-acp.test.js` | Register two plugin generations against controlled ACP processes and pin lifecycle and ownership outcomes. |
| `tests/plugin/plugin.test.js` | Verify a retiring instance still records the quota failure of its admitted turn. |
| `docs/development.md` | Record verified behavior, rollout limits and qualification evidence. |

No new shipped files or package inventory changes.

### Task 1: Finish admitted turns before closing old workers

**Files:** `index.js`, `src/agy-acp.js`, `tests/plugin/agy-acp.test.js`, `tests/plugin/plugin.test.js`.

**Interfaces:** Keep `createAgySubagent(...).run(input, context)`. Add `drain(): Promise<void>` beside the existing immediate `close()`. The tool returns `{status: "error", error: "agy_plugin_reloading"}` when an old invocation has not been admitted before unload.

- [ ] Add `AGY hot update drains the old tool call and keeps its outcome`. Capture both `setup()` cleanups and tools. Hold a v1 `EDIT_FIRST` turn at fake ACP permission. Call old cleanup twice; both return without waiting. Run a v2 turn before releasing v1. Assert both complete, v1 returns `"allow_once"`, and its log has one `session/prompt` and one `session/close`. Hold the close acknowledgment and prove the tool returns before it; prove the old worker exits after acknowledgment or the existing deadline.
- [ ] Add `AGY hot update keeps transcript delivery off the reply path`. Hold the existing Desktop handoff acknowledgment through retirement. Assert the tool result arrives first, and a valid acknowledgment yields exactly one completion with `metadata.childID`. Simulate an RPC registration disposed by the host; assert exactly one plain completion with no `childID` and no second notice on late acknowledgment.
- [ ] Add `AGY hot update refuses stale calls and honours cancellation`. Check a captured old executor and a v1 launch approval resolved after cleanup both return `agy_plugin_reloading` without sending `session/prompt`. Separately abort an admitted v1 turn after reload while its forwarded permission is pending. Assert `status === "cancelled"`, one `session/cancel`, and no ACP `allow_once` when permission resolves late.
- [ ] Add `AGY hot update records quota from a retiring turn` beside the existing group-pause test in `tests/plugin/plugin.test.js`. Have the fake send a work update, wait for a fixture gate, then send its 429 after cleanup starts. Assert `error === "agy_quota_interrupted"` and one recorded `gemini-pro` mark with `retry_after_seconds === 480` before the tool returns.
- [ ] Run the focused command from the header; expect the old admitted call to return `agy_acp_closed` before the fix.
- [ ] In `index.js`, use the existing `closed` flag at entry and after awaited preflight checks. Admit synchronously after the native `subagent` assertion and last closed check. Count admitted AGY calls separately from unrelated workers. On unload, stop admitting old calls and close unrelated resources immediately. The unload callback is synchronous and idempotent. Keep `agySubagent`, `agyModels` and the existing `agentSessions` Desktop/RPC bridge for admitted calls. Keep bounded outcome delivery detached from the reply, including the existing plain fallback if the host disposed the old RPC. Release the call on every path. When retired and idle, start `agySubagent.drain()` once without awaiting it in unload; release those helpers in its `finally` and handle rejection. Preserve the permission closure and tool signal.
- [ ] In `src/agy-acp.js`, track each generation's own in-flight `session/close` promises where `run()` already schedules them. `drain()` rejects new runs on that instance, waits for those bounded close attempts, then hard-closes only that instance's workers. Keep direct `close()` for immediate teardown. A close error must never strand a worker or change a delivered result.
- [ ] In `index.js`, keep `onQuotaError` and `runRouter`'s `agy_limit` operation available after `closed` only for an admitted AGY turn. Exclude that bounded mark from the generic stop-on-unload set. Keep the current project setting check, timeout and await-before-return. All other router operations retain the existing unload behavior.
- [ ] Run the focused command, `python3 -B scripts/validate.py` and `git diff --check`. Commit by path as `fix(agy): drain active turns on plugin unload`; run the affected tier and require zero failures.

### Task 2: Resume existing AGY sessions from the replacement version

**Files:** `index.js`, `src/agy-acp.js`, `tests/plugin/agy-acp.test.js`, `docs/development.md`.

**Interfaces:** Consume `drain()` and the existing `run()` result. Extend `createAgySubagent` options with `sessionMaps`, a `Map<boolean, Map<string, Ownership>>`, defaulting to fresh maps for standalone fixtures. Export `sharedAgySessionMaps()` to return the process-local maps for the plugin. Pass `ownerScope` to `run()` from the authoritative OpenCode session record. An `Ownership` entry adds `ownerScope` to the existing `parent`, `cwd`, `busy`, `closing` and `description` fields.

- [ ] Add `AGY hot update resumes the same ID from the same parent`. Finish v1 and unload between turns. From v2 with the same parent, assert `status === "completed"` and `session_id === original.session_id`. Assert `session/load` for that ID, then one `session/prompt`, and no `session/new`. Repeat where v1 completes after v2 loads and the parent resumes after v1 retires. Verify forwarded permission on v2 resume calls v2's host callback with that turn's source. Use private maps for adapter fixtures; clear shared maps after each two-generation plugin test.
- [ ] Add `AGY hot update serializes resume with the previous close`. While v1 is active, v2 gets `session_busy` without affecting v1. Hold v1's fake `session/close`; assert v2 reserves the ID and waits to load, and a second resume gets `session_busy`. Make close reject in a separate case; v2 may try `session/load`. If load fails, verify no new session and that a subsequent attempt is not stuck in `session_busy`. Verify direct `close()` during a held turn also releases the busy record.
- [ ] Add `AGY hot update keeps ownership, opt-in and cancellation checks`. Use the same ID with different parent, project/location/workspace, `cwd`, or mode: `invalid_session`, no load/prompt. A missing parent record also returns `invalid_session`, an opt-out returns `agy_disabled`, and a denied native launch propagates without ACP activity. Abort and timeout retire the original ID across generations. At capacity, verify an idle ID can be evicted while busy entries and pending closes remain.
- [ ] Assert ownership records contain only owner, directory, busy/close state and the existing sanitized public description capped at 100 characters. Use different markers for the description, prompt and reply; no prompt, reply, credentials, grant, worker or callback enters the map.
- [ ] Run the focused command from the header; expect the matching old ID to fail with `invalid_session` before ownership sharing.
- [ ] In `src/agy-acp.js`, use `Symbol.for("vibe-workflow.agy-session-ownership.v1")` for the maps. Separate modes as today. Key by the raw AGY ID within each mode and store `ownerScope` on the record. Check it before resume; reject duplicate IDs from `session/new`, including across scopes, because the ACP wire carries only the raw ID. Reserve the entry before any async resume step and wait for its captured close before loading. If this wait is cancelled, send no ACP calls and leave the prior owner record usable. Release a reserved entry in `run()`'s `finally` on every exit, including load failure and direct `close()`; retire the entry on prompt cancellation or timeout. Keep at most 64 idle entries per mode across the process; exclude active and unsettled closes. Clear a settled close reference only if it is still current, prune, and never recreate deleted entries from late cleanup. `close()` and `drain()` stop workers without clearing shared ownership.
- [ ] In `index.js`, supply `sharedAgySessionMaps()`. Use the existing `session?.location?.directory` guard; return `invalid_session` if missing or invalid. Then set `ownerScope = JSON.stringify([session.projectID ?? null, dir, session.location.workspaceID ?? null])`. Scope never comes from tool input. Keep launch policy and AGY consent in force for known IDs.
- [ ] Run the focused command, `python3 -B scripts/validate.py` and `git diff --check`. Commit the code/tests by path as `fix(agy): preserve session ownership across package updates`; run the affected tier and require zero failures.
- [ ] Get independent behavior/security review against `74db5b07` and resolve findings before the final live proof.
- [ ] Repeat the pre-plan proof against **the shipped entry point**, with authorization for final-code live inference. Serve two versions of the implemented package from a private loopback registry and update a private OpenCode server. If needed, use the existing `VCW_TEST_HOME` test command seam to give the real AGY subprocess access to its login without sharing OpenCode's home. Use a scripted coordinator and scratch files. Update with an actual native permission prompt pending, complete a fresh call on the new version, approve and finish the old turn once, then resume the same AGY ID and recall a code absent from the resume prompt. Confirm a different parent, directory and mode are rejected without inference. Record actual versions and results, including whether Desktop transcript import was exercised.
- [ ] Record the limits and live evidence in `docs/development.md`, commit the record, and run the full gate on the final tree.
