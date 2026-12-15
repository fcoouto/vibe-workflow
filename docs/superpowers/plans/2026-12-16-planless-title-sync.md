# Planless Title Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Track confirmed development and delivery in the original chat without requiring a design, plan, skill or particular CLI.

**Architecture:** Match native edits with their own step, or accept completed operations from a host-scoped runner adapter. Verify paths locally, then use the existing root queue, storage, meter and gated PR checks. Only the root's current owner writes titles.

**Tech Stack:** OpenCode V2, JavaScript ES modules, Node 22.20+ `node:test`, local Git, existing `gh` integration, Python 3.11+ tooling.

**Spec:** [Approved design, Phases 1 and 2](../specs/2026-12-15-planless-title-sync-design.md). Read both documents and `docs/development.md` before implementation.

## Global Constraints

- One task per root. Planless progress is 2, 4, 5; do not estimate 3. Keep `WAITING`, explicit artifacts, user text and manual opt-out.
- No extra inference, polling, dependencies, transcript reads, injected notes, settings writes or new event subscriptions. No shell-only edit inference or Phase 3 work.
- Limit pending evidence to 128 sessions and 128 paths per batch. One early verification per root turn, at most one final verification on later matches. No per-edit Git or mid-turn GitHub progress queries.
- Keep candidate paths, prompts, output, commands and credentials out of storage and diagnostics. No live delegation, installs, PRs or publication for tests. Use isolated temporary repositories, synthetic events and fake transports.
- Delivery is best effort. Title failures cannot alter tool outcomes, permission decisions, dispatch or cleanup.

## Review Focus

1. A delayed or reordered step must never attach yesterday's edit to today's rebase (Task 2).
2. A closed PR on a reused branch must not complete new work, even after restart or upgrade (Task 4).
3. Disabling inheritance while verification is pending must suppress only affected writers (Task 5).
4. An old child finishing after retirement or a move must not restart the meter (Task 6).
5. A resumed CLI reusing a call ID must not inherit previous permissions or paths (Tasks 7–8).

## Schedule and gates

**Scope decision before review:** keep both approved phases. The minimum useful path
is a confirmed edit, one owner, one durable meter and verified closure. Wrong-chat
updates, late results and stale PRs are correctness issues, not optional polish.
Keep preference inheritance and the CLI seam because work moves across runners.

- **Simplify:** one native path intersection and one shared Git verifier. Use the
  existing serial queue and generation guards, not a second scheduler or database.
  Keep strict delivery evidence for planless work and upgrades; leave ordinary
  planned-task branch lookup and reminder classification alone. Save a pending
  PR creation as a validated `creation` field alongside a null task until verified.
  Use the existing settings readers and a short-lived invocation closure, not a
  settings overlay, new transport, runner registry or public extension API.
- **Defer:** unsupported runner events (especially shell exit without evidence),
  complex pushes, unverified forks, shell scripting, cross-process/cold-owner
  dispatch, speculative timers and Phase 3. Add those only with a reproducible miss
  and trustworthy attribution. A fake second CLI tests the seam; do not ship one.

**Review decisions (binding on the tasks below):**

- Before Task 2 verify `input.path`, patch results, shell exit and step IDs against the
  host contract. Before Task 7 verify ACP fields. Implement only proven shapes.
  Keep the optional delivery seam for other runners; **defer ACP shell delivery**.
- Tasks 1–2: parse fixed porcelain fields without splitting path text, reject
  incomplete rename pairs; dirty matches need status, not `validLocal`. Test
  same-branch first spec and plan, rejected unrelated plan, binding-turn and reused
  topics (`strip(title)` before fallback, `task.cells` for early work). Count store,
  rename and command deltas on read-only, repeated and final-batch checks.
- Tasks 3–4: test environment, refspec and auto-merge rejection, corrupt proof,
  and opt-out coinciding with completion. Keep silence after delivery for work
  and its upgrades only. Pass `facts.gone` to cleanup, defaulting to `!exists`
  only for legacy callers without `gone`.
- Tasks 5–6: keep `onboarded()` on its original local reader. Check source changes
  during shell grace. Task 6 uses the settings reader directly, no `index.js` edit.
  Reject mixed-checkout batches. Run `python3 -B -m unittest tests.tooling.test_package`
  alongside affected tests whenever changing `index.js`.
- Task 8: give the launch fixture a Git checkout, enabled settings, hooks, event
  stream, storage and session updates. Exercise child calls, terminal errors after
  edits and unchanged plugin behavior without title hooks.

**Native, one writer.** Before starting or resuming, reconcile outstanding jobs, `git worktree list`, `git status -sb`, `git log` and completed task commits. Continue from the reviewed branch in its isolated worktree. Never replay a completed commit or overwrite unrelated work.
Phase 1: 1 → 2 → 3 → 4. Phase 2: 5 → 6 → 7 → 8. Task 3's scanner and Task 5's reader could be designed independently, but integration shares `src/session-titles.js` and its host fixtures. No parallel implementers. One independent whole-branch review plus the project's applicable security check before delivery.

**File ownership:** `src/session-facts.js` owns Git/PR facts; new `src/session-evidence.js` owns path checks and native correlation; `src/session-titles.js` owns task state, admission, routing and the runner sink. Keep command lexing in `src/pr-advice.js`, preference reads in `src/project.js`, runner wiring in `index.js` and ACP decoding in `src/agy-acp.js`. Extend the corresponding tests under `tests/plugin/`.

**Per task:** Use the named affected command for red (the new assertion must fail for the stated reason) and green (zero failures). Run `python3 -B scripts/validate.py`, commit only the listed paths with the indicated subject, then run that affected command again. Use `node --test tests/plugin/*.test.js` for the whole plugin caller set. Keep test helpers local to their suite.

**Full gate, once on the final tree:** After the CI cutover in #488, CI `Check / test` runs on `ubuntu-latest` with Python `3.11` and `3.x` (Node 24). Check both on the pushed SHA and run the affected macOS checks from `docs/development.md` locally. Without publishing authorization, run this local equivalent through the queue:

```sh
python3 -B scripts/run_queued.py --deadline-minutes 60 -- sh -c 'set -e
OUT=$(mktemp -d)/dist
python3 -B scripts/validate.py
python3 -B -m unittest discover -s tests -t .
node --test "tests/**/*.test.js"
python3 -B scripts/package.py --output "$OUT"
python3 -B scripts/validate.py --root "$OUT"'
```

Baseline Python took 153 seconds; total varies. No universal per-test timeout. Use `{ timeout: 10000 }` on new asynchronous race tests, release gates in teardown, and use the queue deadline for the full run. Follow `AGENTS.md` if the version gate fails.

---

## Phase 1

### Task 1: Verify actual changed paths without requiring a remote

**Files:**
- Modify: `src/session-facts.js`
- Test: `tests/plugin/session-facts.test.js`

**Interfaces:** Extend `readFacts({top, run, localOnly, ...})` with `dirty: string[]` and `oid: string | null`. Export `matchesWork(facts, paths: Set<string>): boolean`. Preserve `changed`, `declared` and legacy errors.

- [ ] In `setup(t)` test **work paths require positive Git evidence**. With no `origin/main`, create `docs/x.md`, leave a second ignored file, and assert:
  ```js
  assert.equal(matchesWork(facts, new Set(["docs/x.md"])), true)
  assert.equal(matchesWork(facts, new Set(["ignored", "other.md"])), false)
  assert.equal(calls.length, 0) // recorder's gh calls
  ```
  Cover staged and unstaged changes, untracked, delete, rename, detached HEAD, reverted change, valid committed diff, failed status and malformed NUL records. Use filenames containing spaces, newlines and header-like text.
- [ ] Run `node --test tests/plugin/{session-facts,session-titles,plugin}.test.js`. Expect missing `matchesWork`.
- [ ] Parse porcelain v2 `-z` once, consuming both rename paths and preserving literal names. Do not count ignored or malformed entries. Use successful status first, then a successful merge-base diff for committed changes. Require exact path equality; never treat an unavailable checkout as changed. Keep optional locks disabled.
- [ ] Run the affected command green and validate.
- [ ] Commit `feat: verify session edits against local Git facts`; rerun affected tests.

### Task 2: Correlate native edits and persist the root's work

**Files:**
- Create: `src/session-evidence.js`, `tests/plugin/session-evidence.test.js`
- Modify: `src/session-titles.js`, `package.json`, `scripts/manifest.py`
- Test: `tests/plugin/session-titles.test.js`, `tests/plugin/plugin.test.js`, `tests/plugin/onboarding.test.js`, `tests/tooling/test_package.py`

**Interfaces:** `createEvidence()` returns `after(event, directory)`, `take(step): string[]`, `forget(sessionID)` and `clear()`; `workPaths(top, cwd, paths): Promise<Set<string>>` validates paths. In `registerSessionTitles`, `acceptWork(root, top, paths, admitted): Promise<void>` consumes Task 1 facts on the root queue. Expose no new tool.

- [ ] Check the host hook shape against installed types or sanitized fixtures. Match `execute.after.messageID` to `session.step.ended.data.assistantMessageID`, session and canonical directory. Test **only an exact native step consumes an edit** with both orders, missing IDs, wrong session, duplicate, rebase-only, no-op, failures, cap overflow and invalidation. An unmatched end consumes no future action. Assert `assert.deepEqual(batch.take(otherStep), [])` and `assert.deepEqual(batch.take(matchingStep), ["src/a.js"])` for distinct keys.
- [ ] In `host(t)` use `h.write("src/a.js", "ses_1", {tool:"edit", messageID:"m1"})`, set `h.facts.changed`, emit the matching step through `h.push` and end the turn. Test **planless root survives restart**:
  ```js
  assert.equal(h.titles.get("ses_1"), compose("Fix login flow", 2, true))
  assert.equal(h.storage.data.get(KEY).task.kind, "work")
  assert.equal(h.calls.gh.length, 0)
  ```
  Repeat with absolute `write`, patch-only add/modify/delete/move, docs-only, tracked configuration and a temporary plan. Assert zero activation reads for excluded, malformed or unmatched results. Test traversal, symlink escape, nested repo, deleted parent and unrelated dirty files.
- [ ] Run `node --test tests/plugin/*.test.js` and `python3 -B -m unittest tests.tooling.test_package`. Expect missing helper or plain root title. Add the new shipped path to both manifests, the export expectation and the two plugin copy lists.
- [ ] In `src/session-evidence.js` collect only successful native mutations after artifact selection. Enforce the spec's exact exclusions and bounds. Reject `..` before resolution; check containment by path components, real existing ancestors and nested `.git` boundaries. Use step-relative exact paths; discard uncorrelatable input. Never infer intent from source text.
- [ ] Wire the existing hook and step subscription to `acceptWork` for roots. Capture admission before asynchronous work; coalesce matches, share final facts with `evaluate`, and clear batches on every specified boundary. Bind a confirmed task with `kind:"work"`, `spec:null`, `plan:null`, `cells:2`, checkout, branch, bound time and topic. Skip legacy branch-only PR matching for these tasks until Task 4.
- [ ] Test **planless lifecycle**: `assert.equal(h.calls.update.length, 0)` before first turn end, early two on a prior idle topic or own completed meter, `Development` on default, no downgrade on same-branch plan upgrade, unrelated spec replacement, manual removal across restart, no resurrection on ordinary edits. Assert at most two activation checks and no persisted candidates. Run affected tests red for the missing cases.
- [ ] Extend `restore`, `bind`, `firstMeter`, `evaluate` and `retire`. Reject malformed null-artifact records. Only upgrade on verified same checkout/branch or same binding turn without branch identity. Preserve topic and strict delivery mode after upgrade. Fence operations by root turn and generation; retain silenced entries until explicit replacement/deletion. Keep the existing planned flow and `WAITING`.
- [ ] Run both affected commands green and validate.
- [ ] Commit `feat: start Title Sync from attributable native edits`; rerun both affected commands.

### Task 3: Recognize successful delivery actions before cleanup

**Files:**
- Modify: `src/pr-advice.js`, `src/session-facts.js`, `src/session-titles.js`
- Test: `tests/plugin/pr-advice.test.js`, `tests/plugin/session-facts.test.js`, `tests/plugin/session-titles.test.js`

**Interfaces:** `titleAction(command): {kind, dir?, number?, head?} | null` in `pr-advice.js`, using existing action kinds. `deliveryHead({top,run}): Promise<{branch,oid,repo} | null>` in `session-facts.js`. `recordDelivery(root, top, action, admitted)` in `session-titles.js` receives a validated action with optional `createdNumber`.

- [ ] Test **single foreground command only**: `assert.equal(titleAction("false && gh pr merge 3 || true"), null)`; also reject substitutions, background, overrides, help, quoted dry runs, ready undo, ambiguous targets and multi-command strings. Assert `assert.equal(titleAction("gh pr ready 3").kind, "pr_ready")`. Keep `classify` advice output unchanged.
- [ ] Test **completed does not mean exit zero** in `host`: explicit zero records a bound branch without upstream; missing, conflicting or nonzero exits do not. `assert.deepEqual(h.calls.update, [])` after push alone. Keep planned regression fixtures; test strict negative cases separately on work records.
- [ ] Run `node --test tests/plugin/*.test.js`. Expect premature recording or missing ready action.
- [ ] Reuse the scanner with a strict mode that retains ambiguity before flattening commands. Accept direct or `rtk`-wrapped Git push and PR create/ready/merge only. Check completed foreground and numeric exit at the hook. Reject dynamic or conflicting directories. Until Task 6, accept only the verified current checkout.
- [ ] Read the checked-out non-default branch, full OID and canonical repository identity with bounded local Git calls. Never retain credential-bearing remote URLs. Only record a pushed OID for an unambiguous push of this head to the matching repository and branch. Keep unbound push evidence only for pending edits in that turn; never start on push, ready or merge alone. Save bound evidence before returning from the hook.
- [ ] Run affected tests green and validate.
- [ ] Commit `fix: record only attributable delivery actions`; rerun affected tests.

### Task 4: Pin the PR and close the correct task

**Files:**
- Modify: `src/session-facts.js`, `src/session-titles.js`
- Test: `tests/plugin/session-facts.test.js`, `tests/plugin/session-titles.test.js`

**Interfaces:** Extend `readFacts` with optional `proof: {repo,branch,pushedOid?,createdNumber?,mergedNumber?,pinnedNumber?}` and return a verified `pr.number` in strict mode. Persist validated proof on the task; its presence survives upgrade. `recordDelivery` supplies hints; only verified identities count.

- [ ] Extend fake `gh` responses for exact-number and open-list queries. Test **reused branch after restart**: `assert.equal(facts.pr, null)` for stale closed/merged PRs through live, seen and remembered paths, including upgraded records. Cover wrong head repo, fork ambiguity, wrong OID, two matches, malformed response, pinned lookup failure and a resumed open PR after a new local commit.
- [ ] Test **create, merge and remove in one turn** with separate successful calls and `cleanup:true`. Assert `assert.equal(h.titles.get("ses_1"), compose("Fix login flow", 5, false))` only after verified delivery and removal. Assert four while cleanup remains, no five on access error or removal alone, no credit from foreign URLs, and no new task from late events. Cover creation-only fallback, numbered merge, supersession, opt-out, branch switch and the next root turn.
- [ ] Run `node --test tests/plugin/{session-facts,session-titles,plugin}.test.js`. Expect stale match or absent fallback.
- [ ] Validate a single creation URL against the known repository; use only the positive integer number. Save a pending creation hint before cleanup, separate from a visible task. Reconcile from the surviving primary checkout at the normal gated turn end. Use an exact-number query for pin/create/numbered merge, otherwise a bounded open query with unique matching pushed OID. Verify base and head repositories and branch. Require recorded head equality for numbered merge without creation or pin. Reject nonmatching or incomplete identities; no output-derived URLs as destinations.
- [ ] Bind creation fallback at four only after verification. Persist the pin, clear incompatible proof on confirmed branch changes, keep the last meter on lookup failure and use positive `gone` rather than `!exists` for required removal. Preserve normal planned gates; never let missing strict proof fall back to legacy matching. Retire only on verified closure.
- [ ] Run affected tests green and validate.
- [ ] Commit `fix: pin planless delivery to verified pull requests`; rerun affected tests.

## Phase 2

### Task 5: Resolve the effective preference without writing settings

**Files:**
- Modify: `src/project.js`, `index.js`, `src/session-titles.js`
- Test: `tests/plugin/project.test.js`, `tests/plugin/plugin.test.js`, `tests/plugin/session-titles.test.js`

**Interfaces:** `createTitleSettings(directory).inspect()` returns the checkout state with `root` kept local and `source` identifying the effective settings root. Consume existing `createProjectSettings` readers. Preserve onboarding's separate saving instance.

- [ ] Extend `titlesReadStorage` to omit the local file. Test **missing inherits but explicit wins**: `assert.ok((await titlesReadStorage(t,{own:undefined,main:true})).length > 0)`. Cover absent both, invalid local, invalid inherited, explicit false and valid local over broken main. Assert no file creation.
- [ ] In `world` pause a lookup and disable main. Assert `assert.equal(w.copies.wt.calls.update.length, 0)` for an inheriting owner; explicit overrides remain independent. Test source changes during pending writes.
- [ ] Run `node --test tests/plugin/*.test.js`. Expect the missing checkout to stay off.
- [ ] Read locally first, consulting the project only for `not_onboarded`. Track effective source plus local and applicable primary revisions; recheck after awaits and before saving or publishing. Release registrations on close. Leave other features' readers untouched.
- [ ] Run affected tests green and validate.
- [ ] Commit `fix: inherit missing title preferences in linked worktrees`; rerun affected tests.

### Task 6: Route child and explicit-directory work to one owner

**Files:**
- Modify: `src/session-titles.js`, `src/session-facts.js`
- Test: `tests/plugin/session-titles.test.js`, `tests/plugin/session-facts.test.js`

**Interfaces:** `forward(sourceID, cwd, evidence, admitted): Promise<void>` routes normalized paths or a Task 3 action. Consume `rootOf`, `commonDir`, `createTitleSettings`, `acceptWork` and `recordDelivery`. Key active receivers by project and canonical location.

- [ ] Extend `world` with `hook` and an optional assistant ID on `step`. Test **child delivery belongs to the root**: `assert.equal(w.record("ses_1").task.top, w.dirs.wt)` and `assert.equal(w.record("child_1"), undefined)`. Count writes across copies. Cover same-folder, sibling worktrees, conflicting checkouts, disabled target, wrong project, missing owner and foreign Git directory.
- [ ] Test **old operations cannot start a second task**. Gate a child, move or retire the root, then release it. Assert `assert.equal(w.title(), before)` and no stale storage write. Include cold restore, explicit `workdir`, `cwd`, literal `git -C`, rejected shell `cd` and a successful new-turn edit.
- [ ] Run `node --test tests/plugin/*.test.js`. Expect dropped child work or wrong branch.
- [ ] Reuse the in-process preference registry pattern with owner-specific unregister. Capture the source and root epoch at admission; recheck current parentage and all three preferences inside the owner's queue. Verify checkout toplevel and common Git directory on relevant cross-folder evidence only. Resolve a single literal `-C` relative to the effective shell directory. Never redirect a bound task. First verified checkout wins. Flush pending state on moves and shutdown; recover saved evidence at the next owner event.
- [ ] Run affected tests green and validate.
- [ ] Commit `feat: route worktree evidence to the owning root chat`; rerun affected tests.

### Task 7: Provide a runner-neutral evidence sink

**Files:**
- Modify: `src/session-titles.js`, `src/session-evidence.js`
- Test: `tests/plugin/session-titles.test.js`, `tests/plugin/session-evidence.test.js`

**Interfaces:** `registerSessionTitles` returns optional `beginRun({sessionID, cwd, readOnly})`. Each invocation gets a distinct closure with `edit(callID, paths)`, optional `delivery(callID, action, exit)` and idempotent `finish()`. Only the host creates it. Input is completed operations, not permission requests.

- [ ] Drive a fake non-ACP runner using `h.registered.beginRun`. Test **no snapshot required**: `assert.equal(h.storage.data.get(KEY).task.cells, 2)` after two identical edit completions and finish. Assert one verification after a native echo. Test delivery-only, overlapping invocations, repeated IDs on resume, read-only, empty paths, nonzero exit, late calls, move, shutdown and cancellation after an earlier successful edit.
- [ ] Run `node --test tests/plugin/{session-evidence,session-titles,plugin}.test.js`. Expect missing `beginRun`.
- [ ] Capture host generation, root turn and validated cwd per invocation. Bound deduplication to the invocation and existing caps. Use `workPaths` and `forward`; queue delivery as observed and flush paths once before release. Never wait for the enclosing step. Drop stale callbacks and make unavailable or failing tracking inert. Give adapters no title, settings, permission or session-selection controls.
- [ ] Run affected tests green and validate.
- [ ] Commit `feat: accept confirmed work from delegated CLI runners`; rerun affected tests.

### Task 8: Connect both current launch paths and prove compatibility

**Files:**
- Modify: `index.js`, `src/agy-acp.js`, `docs/development.md`
- Test: `tests/plugin/agy-acp.test.js`, `tests/plugin/plugin.test.js`

**Interfaces:** `executeAgy` supplies an optional `context.beginEvidence(cwd)` returning Task 7's sink, bound to the calling session and actual role. The runner opens it only for a validated dispatch; each resume starts fresh.

- [ ] Check available sanitized ACP payloads before enabling each operation. Document supported fields and unverified capabilities. If evidence is insufficient, keep that capability inert and report the gap; never substitute permission or prose. No live model call without authorization.
- [ ] Extend `fakeCommand`, `noticeHarness` and `directHarness` locally. Test **same work, same root meter** through `task` and `agy_subagent` with Task 7's scenarios. Assert `assert.deepEqual(legacyTitles, directTitles)` and the actual two-cell title. Cover split permission/completion, denied/absent authorization, mismatched paths, duplicate completion, cancelled turn, pathless result, missing exit, text-only output and resumed ID reuse. Inject a throwing sink and assert unchanged replies and permission decisions.
- [ ] Run `node --test tests/plugin/*.test.js`. Expect no delegated meter.
- [ ] In `src/agy-acp.js` correlate validated operations and terminal updates by live invocation and call ID. Require successful completion; allow path reuse only for that authorized call. Reject inconsistent fields. Ignore shell operations. Flush in the turn's `finally` before release, including error paths. Never forward provider text or raw payloads to title storage.
- [ ] Wire both launches through `executeAgy` without changing tool schemas or imported sessions. Document the two capabilities, unsupported evidence, fallback limits and cost counters in `docs/development.md`. Verify new runners require no edits in `src/session-titles.js`.
- [ ] Run affected tests green and validate.
- [ ] Commit `feat: report verified CLI operations to Title Sync`; rerun affected tests. Apply the branch gates above.
