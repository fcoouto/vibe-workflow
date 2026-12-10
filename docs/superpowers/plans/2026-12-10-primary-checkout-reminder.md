# Primary checkout note on the first edit Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The first completed `edit`, `write` or `patch` a session makes inside the primary checkout of a project with the git workflow on gets one `vibe-workflow:` note; that session never gets a second one from this trigger.

**Architecture:** A new `src/primary-edit-note.js` extracts edited paths from a tool call and decides the note from three injected reads: git-workflow settings, the session's directory, and a directory's checkout top. It remembers warned sessions. `src/advice.js` calls it from its existing `execute.after` hook and appends the note with the existing `appendNote`. `index.js` is unchanged.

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
- The note, exactly (`<path>` is the primary checkout's absolute real path, no backticks, matching `src/pr-advice.js`'s note style):
  `vibe-workflow: you just changed a file in the primary checkout (<path>). Your human partner's declared preference, set during onboarding: do task work in a worktree, never in the primary checkout. Create a worktree, move this session into it, redo this change there, and undo only your own edit here. Never discard changes you did not make; if the checkout had other changes, tell your human partner. An explicit request from your human partner in this session overrides this.`
- Tools: `edit`, `write`, `patch`, only with `status === "completed"`.
- A note only when git-workflow `state === "on"` and an edited path's checkout top equals the settings' `project`.
- One note per session; a session is remembered only when the note is returned.
- Every new shipped file is listed in `package.json` `files`, `scripts/manifest.py` and `tests/tooling/test_package.py` in the same commit.
- `scripts/live_check.py` is unchanged.

## Review Focus

1. **Two edits finishing at once in one session** must yield one note, not two. Test in Task 1 (`concurrent edits in one session get one note`).
2. **A new file in a folder that does not exist yet** (`write` to `src/new/dir/a.js`) is judged by its nearest existing parent. Test in Task 1 (`a new file in a new folder counts`).
3. **A slow or hung Git read** yields no note within the deadline, and the session stays un-warned. Test in Task 1 (`a hung read gives no note and a later edit still can`).
4. **A patch that touches only worktree files plus one primary-checkout file** still triggers. Test in Task 1 (`any primary path in a patch triggers`).
5. **The plugin's own shell steps in the primary checkout** (fast-forward, cleanup) must not trigger. Test in Task 2 (`shell commands in the primary checkout get no edit note`).

---

### Task 1: The note module

**Files:**
- Create: `src/primary-edit-note.js`
- Create: `tests/plugin/primary-edit-note.test.js`
- Modify: `package.json` (`files`, after `"src/advice.js"`), `scripts/manifest.py:9`, `tests/tooling/test_package.py:120`

**Interfaces:**
- Produces:
  - `export function editedPaths(tool: unknown, input: unknown): string[]`: for `edit` or `write`, `[input.path]` when it is a non-empty string; for `patch`, every path after `*** Add File: `, `*** Update File: `, `*** Delete File: ` or `*** Move to: ` at line start in `input.patchText`, trimmed; otherwise `[]`. Never throws.
  - `export function primaryEditNote(primary: string): string`: the exact Global Constraints note.
  - `export function createPrimaryEditNote({ settings, sessionDirectory, checkout, exists = <fs.stat is a directory>, deadlineMs = 1000 })` returning `{ note({ tool, input, status, sessionID }): Promise<string | null>, clear(): void }`, where `settings: () => Promise<{ state: string, project?: string | null }>`, `sessionDirectory: (sessionID: string) => Promise<string | null>`, `checkout: (directory: string) => Promise<{ top: string } | null>`, `exists: (directory: string) => Promise<boolean>`. `note` never rejects.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/primary-edit-note.test.js`. Stub reads where `checkout(dir)` maps `/p` and below to `{ top: "/p" }`, `/wt` and below to `{ top: "/wt" }`, else `null`; settings default `{ state: "on", project: "/p" }`; session directory `/p`.
  - `editedPaths reads edit, write and patch inputs`: `editedPaths("edit", { path: "a.js" })` → `["a.js"]`; `write` the same; `patch` with a patchText holding `*** Update File: a.js`, `*** Add File: b/c.js`, `*** Delete File: d.js`, `*** Move to: e.js` → those four; `editedPaths("read", { path: "a.js" })`, `("edit", {})`, `("patch", { patchText: 7 })` → `[]`.
  - `primaryEditNote keeps the exact wording`: equals the full Global Constraints literal with `/p`.
  - `the first edit in the primary checkout gets the note, the second does not`: two `note({ tool: "edit", input: { path: "app/x.py" }, status: "completed", sessionID: "s1" })` calls → `primaryEditNote("/p")`, then `null`; another session `s2` → the note again.
  - `relative paths resolve against the session directory`: session directory `/wt`, path `x.py` → `null`; absolute `/p/x.py` from the `/wt` session → the note.
  - `no note in a worktree, another repository or outside Git`: paths `/wt/x`, `/other/x`, and settings `project: "/p"` with `checkout` returning `null` → `null`; those sessions stay un-warned (a later `/p/x` edit gets the note).
  - `no note unless the workflow is on`: states `off`, `not_onboarded`, `blocked`, and `on` with `project: null` → `null`.
  - `failed or non-edit calls get no note`: `status: "error"`, tool `read`, tool `bash` → `null`, `settings` not called.
  - `any primary path in a patch triggers`: patch with `/wt/a` and `/p/b` → the note.
  - `a new file in a new folder counts`: `checkout` throws or returns `null` for the missing folder `/p/new/dir`, then answers for `/p`; the implementation walks up to the nearest existing folder (inject `exists: (dir) => Promise<boolean>` defaulting to an `fs.stat` check, stubbed in tests) → the note.
  - `concurrent edits in one session get one note`: `Promise.all` of two `note` calls for `s1` → exactly one non-null.
  - `any read that throws gives no note`: each of `settings`, `sessionDirectory`, `checkout` throwing → `null`, no rejection; the session stays un-warned.
  - `a hung read gives no note and a later edit still can`: `checkout` never resolves, `deadlineMs: 20` → `null` in under 500 ms; then with a working `checkout` the same session gets the note.
  - `clear forgets warned sessions`: after a note, `clear()`, then the same session gets it again.

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/plugin/primary-edit-note.test.js`
Expected: FAIL, cannot find module `src/primary-edit-note.js`.

- [ ] **Step 3: Implement `src/primary-edit-note.js`** with the exports above. The decision:
  1. return early for a non-edit tool or a status other than completed;
  2. read the settings;
  3. resolve the paths against `sessionDirectory(sessionID)`;
  4. walk each path up to its nearest existing folder and read its `checkout`;
  5. match the result's `top` against `project`.

  Race the whole decision against `deadlineMs`, and clear the timer. After the race, check and set the warned set in one synchronous step, so concurrent calls yield one note. Bound the warned set at 500 sessions, dropping the oldest, the same way `remember` does in `src/pr-advice.js`. Cache checkout tops per folder, up to 64 entries, and only cache non-null results.

- [ ] **Step 4: Register the file** in `package.json` `files`, `scripts/manifest.py` and the `expected` set in `tests/tooling/test_package.py`.

- [ ] **Step 5: Run to verify they pass**

Run: `node --test tests/plugin/primary-edit-note.test.js && python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . -p 'test_package.py'`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add src/primary-edit-note.js tests/plugin/primary-edit-note.test.js package.json scripts/manifest.py tests/tooling/test_package.py
git commit -m "feat: primary checkout note for the first edit"
```

### Task 2: Wire it into the advice hook, and document it

**Files:**
- Modify: `src/advice.js` (build the note in `registerAdvice`; a new branch in the `execute.after` handler before the shell-command branch; `close` also calls `clear()`)
- Test: `tests/plugin/pr-hook.test.js`
- Modify: `docs/development.md` (a paragraph beside the existing advisory-note docs), `PRODUCT.md` (the advisory-notes line near line 55)

**Interfaces:**
- Consumes: `createPrimaryEditNote` from Task 1; `registerAdvice`'s existing `settings` and `checkout` arguments; `appendNote`.
- `sessionDirectory` in `advice.js` reads `(await ctx.session?.get?.({ sessionID }))?.location?.directory` when it is a string, else `ctx.location?.directory`, else `null`.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/pr-hook.test.js`, using its `fixture` (real Git, `git_workflow` on, optional linked worktree). Add a small helper `edit(path, more)` that fires `{ tool: "edit", status: "completed", sessionID: "ses_1", input: { path }, result: "done", ...more }` through `hooks.get("execute.after")` and returns `event.result`:
  - `the first edit in the primary checkout gets the note once`: plugin at `root`; `edit(join(root, "a.txt"))` → its result ends with `"\n\n" + primaryEditNote(root)`; a second `edit` → result stays `"done"`.
  - `an edit in a linked worktree gets no note`: `fixture(t, { worktree: {} })`; `edit(join(location, "a.txt"))` → `"done"`.
  - `no edit note when the workflow is off`: `settings: { enabled: false }` → `"done"`.
  - `shell commands in the primary checkout get no edit note`: `fire("git merge --ff-only origin/main")` with plugin at `root` → the result contains no `"you just changed a file in the primary checkout"`; a later `edit` still gets the note.
  - `a failed edit gets no note`: `edit(join(root, "a.txt"), { status: "error" })` → no note; the next completed edit gets it.

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/plugin/pr-hook.test.js`
Expected: the new tests FAIL (no note); the others PASS.

- [ ] **Step 3: Implement** the branch in `src/advice.js`. When `editedPaths(event.tool, input).length` is non-zero, `await` `note({ tool: event.tool, input, status: event.status, sessionID: event.sessionID ?? event.session?.id })`, append the note when it is non-null, and return. Keep the existing skill and shell branches unchanged.

- [ ] **Step 4: Update the docs.** In `docs/development.md`, describe the trigger and tools, once per session in memory, the deadline, that shell writes are not seen, and that the existing `--injection` shell probe covers the same `execute.after` delivery path. In `PRODUCT.md`, add "a one-time note on the first file edit in the primary checkout" to the advisory-notes list.

- [ ] **Step 5: Run to verify they pass**

Run: `node --test tests/plugin/pr-hook.test.js tests/plugin/primary-edit-note.test.js && python3 -B scripts/validate.py`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add src/advice.js tests/plugin/pr-hook.test.js docs/development.md PRODUCT.md
git commit -m "feat: note the first edit a session makes in the primary checkout"
```

- [ ] **Step 7: Live check.** `AGENTS.md` pre-authorizes this run because the plan changes the injected notes.

Run: `python3 -B scripts/live_check.py --injection`
Expected: every model and the shell probe pass, and the record in `tests/tooling/opencode-verified.json` updates; commit that change. If it fails, stop and tell the user.
