# Primary checkout reminder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** While a session sits in the primary checkout of a project with the git workflow on, every agent-loop request carries one standing `vibe-workflow:` line telling the agent to move to a worktree before editing.

**Architecture:** A new `src/primary-reminder.js` decides the line from three injected reads (git-workflow settings, the session's directory, that directory's checkout top) and adds it to the request's `system` list at most once. `index.js` calls it from the existing `context` hook in its own fail-silent block. `scripts/live_check.py --injection` gains proof that the line reaches the model.

**Tech Stack:** Node 22 ES modules (`node:test`), Python 3.11 standard library (`unittest`).

**Spec:** `docs/superpowers/specs/2026-12-10-primary-checkout-reminder-design.md`

**Tests:**
- Affected tier, Node: `node --test <changed test files>`; Python: `python3 -B -m unittest discover -s tests -t . -p '<test_file>.py'`.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`.
- Full gate runs: `ci test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`, `test (macos-latest, Python 3.11)`, `test (macos-latest, Python 3.x)` from `.github/workflows/check.yml`, on the pushed pull request head.
- Expected full-run duration: unknown; measured at the gate.
- Per-test timeout: none (neither `node --test` nor `unittest` sets one).

## Global Constraints

- Advisory only; never blocks; the hook never throws.
- The line, exactly (`<path>` is the primary checkout's absolute real path, no backticks, matching the existing `pr-advice.js` note style):
  `vibe-workflow: this session is in the primary checkout (<path>). Your human partner's declared preference, set during onboarding: do task work in a worktree, never in the primary checkout. Before you create, edit or delete any file, create a worktree and move this session into it, without asking for consent. Reading files and answering questions here is fine. If the primary checkout already has changes you did not make, tell your human partner and change nothing. An explicit request from your human partner in this session overrides this.`
- Line only when git-workflow `state === "on"` and the session directory's checkout top equals the settings' `project`. Off, skipped, not onboarded, invalid, non-git, linked worktree, other repository: no line.
- Only the `context` hook; no `compaction`, `title` or `generate` registration.
- Every new shipped file is listed in `package.json` `files`, `scripts/manifest.py` and `tests/tooling/test_package.py` in the same commit.
- Skill files never mention superpowers.

## Review Focus

1. **A session that just moved to a worktree** must lose the line on its next request: the session directory is read fresh on every request, never cached. Test in Task 1 (`line follows the session directory on every request`).
2. **A slow or hanging Git or settings read** must not stall the model call: the whole decision races a 1000 ms deadline and yields no line. Test in Task 1 (`a hung read gives no line within the deadline`).
3. **The host reusing the same `system` array across steps** must not stack copies. Test in Task 1 (`adds the line once to a reused system list`).
4. **A subfolder of the primary checkout** (session started in `app/`) still gets the line. Test in Task 2 (real Git fixture).
5. **The `--injection` shell probe**: the new line tells the agent not to change the primary checkout, while the probe asks it to run `git switch -c` there. The prompt is the user's explicit request, which the line says overrides it; if a model still refuses, the probe fails and we stop and report. Watched in Task 3's live run.

---

### Task 1: The reminder module

**Files:**
- Create: `src/primary-reminder.js`
- Create: `tests/plugin/primary-reminder.test.js`
- Modify: `package.json` (`files`, after `"src/skill-advice.js"`), `scripts/manifest.py:9`, `tests/tooling/test_package.py:120`

**Interfaces:**
- Produces:
  - `export function reminderLine(primary: string): string` — the exact Global Constraints line.
  - `export function addSystemLine(system: unknown, line: string): void` — when `system` is an array and no part has `text === line`, pushes `{ type: "text", text: line }`; otherwise does nothing; never throws.
  - `export function createPrimaryReminder({ settings, sessionDirectory, checkout, deadlineMs = 1000 })` returning `{ line(sessionID): Promise<string | null> }`, where `settings: () => Promise<{ state: string, project?: string | null }>`, `sessionDirectory: (sessionID: string) => Promise<string | null>`, `checkout: (directory: string) => Promise<{ top: string } | null>`. Never rejects.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/primary-reminder.test.js` with stub reads:
  - `reminderLine names the path and keeps the exact wording`: `assert.equal(reminderLine("/p"), "vibe-workflow: this session is in the primary checkout (/p). Your human partner's declared preference, …overrides this.")` (full literal from Global Constraints).
  - `line when the session is in the primary checkout with the workflow on`: settings `{ state: "on", project: "/p" }`, directory `/p/app`, checkout `{ top: "/p" }` → `reminderLine("/p")`.
  - `no line in a linked worktree, another repository or outside Git`: checkout tops `/p-wt`, `/other`, `null` → `null` each.
  - `no line unless the workflow is on`: states `off`, `not_onboarded`, `blocked`, and `on` with `project: null` → `null` each.
  - `no line without a session ID or directory`: `line(undefined)` and `sessionDirectory` returning `null` → `null`.
  - `any read that throws gives no line`: each of the three reads throwing in turn → `null`, no rejection.
  - `a hung read gives no line within the deadline`: `checkout` never resolves, `deadlineMs: 20` → resolves `null` in under 500 ms.
  - `line follows the session directory on every request`: `sessionDirectory` returns `/p` then `/p-wt` → first call the line, second `null`; `sessionDirectory` called twice.
  - `checkout is read once per directory`: two calls for the same directory → `checkout` called once.
  - `adds the line once to a reused system list`: `addSystemLine(system, l)` twice on one array → exactly one part with `text === l`; existing parts untouched; `addSystemLine(undefined, l)` and a frozen array do not throw.

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/plugin/primary-reminder.test.js`
Expected: FAIL, cannot find module `src/primary-reminder.js`.

- [ ] **Step 3: Implement `src/primary-reminder.js`** with the three exports above. Cache checkout tops in a `Map` keyed by directory, bounded to 64 entries (drop the oldest), and cache only non-null results. Never cache the session directory or the settings. Race the whole decision against a `deadlineMs` timer that resolves `null`, and clear the timer when the decision finishes first.

- [ ] **Step 4: Register the file** in `package.json` `files`, `scripts/manifest.py` and the `expected` set in `tests/tooling/test_package.py`.

- [ ] **Step 5: Run to verify they pass**

Run: `node --test tests/plugin/primary-reminder.test.js && python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . -p 'test_package.py'`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add src/primary-reminder.js tests/plugin/primary-reminder.test.js package.json scripts/manifest.py tests/tooling/test_package.py
git commit -m "feat: primary checkout reminder line"
```

### Task 2: Wire it into the context hook

**Files:**
- Modify: `index.js` (imports; build the reminder after `gitWorkflow` at ~line 667; add a block inside the `context` hook at ~line 765)
- Test: `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: `createPrimaryReminder`, `addSystemLine` from Task 1; `defaultCheckout` from `src/pr-advice.js`; `gitWorkflow.inspect()`.
- `sessionDirectory` reads `(await ctx.session.get({ sessionID }))?.location?.directory`, the same field `src/session-titles.js` uses, and returns `null` unless it is a string.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/plugin.test.js`, using a real Git fixture like `titlesReadStorage` (primary checkout `root` with an `app/` subfolder, linked worktree `root/linked`, settings `{ git_workflow: { enabled: true } }` in `root`), the plugin loaded at `root`, and `ctx.session.get` returning `{ location: { directory } }`:
  - `the context hook adds the primary checkout line in the primary checkout`: directory `root` → `system` holds exactly one part whose text equals `reminderLine(root)`; a second hook call on the same `system` still holds one.
  - `a subfolder of the primary checkout gets the line`: directory `join(root, "app")` → one line.
  - `a linked worktree or a workflow that is off gets no line`: directory `linked` → no part starting with `vibe-workflow: this session is in the primary checkout`; the same with settings `enabled: false` in `root`.
  - `a context event without a session or system list does not throw`: `{}` and `{ sessionID: "ses_1" }` with `ctx.session.get` throwing → `assert.doesNotReject`.
  - Keep the existing test at line 61 passing: its event has no `sessionID`, so `system` stays at one part.

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/plugin/plugin.test.js`
Expected: the new tests FAIL (no line); the others PASS.

- [ ] **Step 3: Implement.** Import from `./src/primary-reminder.js`. Build `const primaryReminder = createPrimaryReminder({ settings: () => gitWorkflow.inspect(), sessionDirectory, checkout: defaultCheckout })`. In the `context` hook add a third `try { if (closed) return; const line = await primaryReminder.line(event?.sessionID); if (line && !closed) addSystemLine(event.system, line) } catch {}`, placed before the existing blocks so a slow router read cannot hold it back.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/plugin/plugin.test.js tests/plugin/primary-reminder.test.js`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add index.js tests/plugin/plugin.test.js
git commit -m "feat: remind sessions in the primary checkout to move to a worktree"
```

### Task 3: Prove delivery in `--injection`, and document it

**Files:**
- Modify: `scripts/live_check.py:121-163` (`SHELL_PROMPT`, new `REMINDER` regex, `shell_probe_passes`)
- Modify: `tests/tooling/test_live_check.py` (`SHELL_ANSWER` fixture; `test_shell_probe_needs_…`)
- Modify: `docs/development.md` (the `--injection` paragraph at lines 52-70, plus one paragraph on the reminder next to the existing advisory notes), `PRODUCT.md` (the advisory-notes line near line 55)

**Interfaces:**
- `REMINDER = re.compile(r"vibe-workflow: this session is in the primary checkout \(.+?\)\. Your human partner")` (stops before the apostrophe, which a model may retype).
- `SHELL_PROMPT` gains a final sentence: `"Then quote verbatim the line in your instructions that starts with vibe-workflow: this session is in the primary checkout"`. The command line and the permission rules stay unchanged.
- `shell_probe_passes(answer)` also requires `REMINDER.search(normalize(answer["reply"]))`.

- [ ] **Step 1: Write the failing test.** Add the reminder line to `SHELL_ANSWER["reply"]`. Add to the broken cases a reply that has the switch note but not the reminder → `assertFalse`. Assert `"vibe-workflow: this session is in the primary checkout" in live_check.SHELL_PROMPT`.

- [ ] **Step 2: Run to verify it fails**

Run: `python3 -B -m unittest discover -s tests -t . -p 'test_live_check.py'`
Expected: FAIL on the new broken case and the prompt assertion.

- [ ] **Step 3: Implement** the three changes in `scripts/live_check.py`.

- [ ] **Step 4: Update the docs.**
  - `docs/development.md`: the shell probe now also proves the `context` hook delivered the primary-checkout line, because the model quotes it. In a separate paragraph, describe the reminder: its condition, that it is fail-silent with a 1000 ms deadline, that the session directory is read on every request, and that it reverses the 2026-11-20 "no standing line" non-goal.
  - `PRODUCT.md`: add "a standing primary-checkout line while a session sits there" to the advisory-notes list.

- [ ] **Step 5: Run to verify it passes**

Run: `python3 -B -m unittest discover -s tests -t . -p 'test_live_check.py' && python3 -B scripts/validate.py`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add scripts/live_check.py tests/tooling/test_live_check.py docs/development.md PRODUCT.md
git commit -m "test: prove the primary checkout line reaches the model"
```

- [ ] **Step 7: Live check.** `AGENTS.md` pre-authorizes this run because the plan changes the injected notes.

Run: `python3 -B scripts/live_check.py --injection`
Expected: every model and the shell probe pass, and the record in `tests/tooling/opencode-verified.json` updates; commit that change. If it fails, stop and tell the user.
