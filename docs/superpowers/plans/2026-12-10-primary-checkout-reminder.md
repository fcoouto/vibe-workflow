# Primary checkout note on the edit tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** While a session sits in the primary checkout of a project with the git workflow on, the `edit`, `write` and `patch` tool descriptions carry one `vibe-workflow:` note telling the agent to move to a worktree before task edits (a subagent variant says to report to its parent).

**Architecture:** A new `src/primary-checkout-note.js` decides the note from three injected reads: the git-workflow settings, the session record (directory and parent), and a directory's checkout top. It rebuilds the three tool descriptions with the same strip-and-append pattern as `noteFrontendSkills`. `index.js` calls it from the existing `context` hook. `scripts/live_check.py --injection` asks the models to quote the note too.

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
- `MARKER = "vibe-workflow: this session is in the primary checkout ("`. Both notes start with it; stripping drops every `\n\n`-separated paragraph that starts with it.
- Top-level note, exactly (`<path>` is the primary checkout's absolute real path, no backticks, matching `src/pr-advice.js`'s note style):
  `vibe-workflow: this session is in the primary checkout (<path>). Your human partner's declared preference, set during onboarding: do task work in a worktree, never in the primary checkout. Before you use this tool for task work, create a worktree with worktree_create, then move this session there with session.move in a call of its own; the move applies after that call returns. Untracked files such as .env and installed dependencies are not copied. If those tools are unavailable, ask your human partner. An explicit request from your human partner in this session overrides this.`
- Subagent note, exactly:
  `vibe-workflow: this session is in the primary checkout (<path>) and is a subagent. Do not create a worktree or move this session. Before you use this tool for task work, stop and report to your parent session that it is in the primary checkout, unless your instructions say to work here.`
- Tools: `EDIT_TOOLS = ["edit", "write", "patch"]`, keys of `event.tools`.
- Condition: git-workflow `state === "on"` with a string `project`, and the session directory's checkout top equals `project`. Settings are read first; when they fail, no session or Git read happens.
- Every request strips the old note; a failed or timed-out decision strips and adds nothing.
- Every new shipped file is listed in `package.json` `files`, `scripts/manifest.py` and `tests/tooling/test_package.py` in the same commit.

## Review Focus

1. **A host that reuses tool objects across requests or sessions** must not keep a stale note: a primary-checkout request followed by a worktree request on the same `tools` object leaves no note. Test in Task 1 (`a later request without the condition strips the note`).
2. **A hung Git or session read** must not stall the request, and must strip the old note. Test in Task 1 (`a hung read strips the note within the deadline`).
3. **Several plugin copies running the hook for one request** must not stack copies. Test in Task 1 (`applying the same note twice keeps one`).
4. **A tool entry with no description, or a non-string one**: a missing one becomes the note alone; a non-string one is left untouched. Test in Task 1 (`odd tool entries are handled`).
5. **The `--injection` session may not expose the edit tools.** If the models cannot quote the note, the check fails and we stop and report, not weaken the probe. Watched in Task 3's live run.

---

### Task 1: The note module

**Files:**
- Create: `src/primary-checkout-note.js`
- Create: `tests/plugin/primary-checkout-note.test.js`
- Modify: `package.json` (`files`, after `"src/advice.js"`), `scripts/manifest.py:9`, `tests/tooling/test_package.py:120`

**Interfaces:**
- Produces:
  - `export const MARKER: string` (Global Constraints).
  - `export function primaryCheckoutNote(primary: string, { subagent = false } = {}): string`: one of the two exact notes.
  - `export function noteEditTools(tools: unknown, note: string | null): void`: for each `EDIT_TOOLS` key whose entry is an object and whose `description` is a string or `undefined`, rebuild the description. Split it on `"\n\n"`, drop the parts that start with `MARKER`, drop a lone empty part, append `note` when non-null, and join with `"\n\n"`. Assign only when the result changed. Never throws.
  - `export function createPrimaryCheckoutNote({ settings, session, checkout, deadlineMs = 1000 })` returning `{ note(sessionID): Promise<string | null> }`. The reads are:
    - `settings: () => Promise<{ state: string, project?: string | null }>`
    - `session: (sessionID: string) => Promise<{ directory: string | null, parentID: string | null } | null>`
    - `checkout: (directory: string) => Promise<{ top: string } | null>`

    `note` never rejects.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/primary-checkout-note.test.js`. Use stubs: `checkout` maps `/p` and below to `{ top: "/p" }`, `/wt` and below to `{ top: "/wt" }`, anything else to `null`; settings default to `{ state: "on", project: "/p" }`; the session defaults to `{ directory: "/p", parentID: null }`.
  - `notes keep the exact wording`: `primaryCheckoutNote("/p")` and `primaryCheckoutNote("/p", { subagent: true })` equal the two full Global Constraints literals with `/p`; both start with `MARKER`.
  - `a top-level session in the primary checkout gets the note`: `note("s1")` → `primaryCheckoutNote("/p")`; with the session directory `/p/app` → the same.
  - `a subagent gets the subagent note`: `parentID: "ses_parent"` → `primaryCheckoutNote("/p", { subagent: true })`.
  - `no note in a worktree, another repository or outside Git`: directories `/wt`, `/other` and `checkout` returning `null` → `null`.
  - `no note unless the workflow is on`: states `off`, `not_onboarded`, `blocked`, and `on` with `project: null` → `null`. In these cases `session` and `checkout` are never called.
  - `no note without a session`: `note(undefined)` → `null`; `session` returning `null` or `{ directory: null }` → `null`.
  - `any read that throws gives no note`: each read throwing in turn → `null`, no rejection.
  - `a hung read strips the note within the deadline`: `checkout` never resolves with `deadlineMs: 20` → `null` in under 500 ms.
  - `checkout is read once per directory`: two `note` calls for the same directory → `checkout` called once.
  - `noteEditTools appends to edit, write and patch only`: `tools = { edit: { description: "Edit." }, write: { description: "Write." }, patch: { description: "Patch." }, bash: { description: "Run." } }`; `noteEditTools(tools, n)` → the first three equal `"<original>\n\n" + n`, and `bash` is unchanged.
  - `applying the same note twice keeps one`: calling it twice → each description holds `n` exactly once.
  - `a later request without the condition strips the note`: `noteEditTools(tools, n)` then `noteEditTools(tools, null)` → the original descriptions are back, byte for byte.
  - `a changed note replaces the old one`: `n1` then `n2` (a different path) → only `n2` is present.
  - `odd tool entries are handled`: `{ edit: {} }` → `description === n`; `{ edit: { description: 7 } }` → unchanged; `noteEditTools(undefined, n)`, `noteEditTools({ edit: null }, n)` and a frozen entry do not throw.

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/plugin/primary-checkout-note.test.js`
Expected: FAIL, cannot find module `src/primary-checkout-note.js`.

- [ ] **Step 3: Implement `src/primary-checkout-note.js`** with the exports above. Read the settings first and return early. Race the whole decision against a `deadlineMs` timer that resolves `null`, and clear the timer. Cache checkout tops per directory, up to 64 entries, dropping the oldest, and only cache non-null results. Never cache the session or the settings.

- [ ] **Step 4: Register the file** in `package.json` `files`, `scripts/manifest.py` and the `expected` set in `tests/tooling/test_package.py`.

- [ ] **Step 5: Run to verify they pass**

Run: `node --test tests/plugin/primary-checkout-note.test.js && python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . -p 'test_package.py'`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add src/primary-checkout-note.js tests/plugin/primary-checkout-note.test.js package.json scripts/manifest.py tests/tooling/test_package.py
git commit -m "feat: primary checkout note for the edit tools"
```

### Task 2: Wire it into the context hook

**Files:**
- Modify: `index.js` (import; build the decider after `gitWorkflow` at ~line 667; a new block inside the `context` hook at ~line 765)
- Test: `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: `createPrimaryCheckoutNote`, `noteEditTools`, `primaryCheckoutNote` from Task 1; `defaultCheckout` from `src/pr-advice.js`; `gitWorkflow.inspect()`.
- `session` reads `ctx.session.get({ sessionID })` and returns `{ directory: info.location.directory, parentID: info.parentID }` when the directory is a string (`parentID` is `null` unless it is a string), else `null`. These are the fields `src/session-titles.js` reads.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/plugin.test.js`. Use a real Git fixture like `titlesReadStorage`: a primary checkout `root` with an `app/` subfolder, a linked worktree `root/linked`, and `{ git_workflow: { enabled: true } }` saved in `root`. Load the plugin at `root`, let `ctx.session.get` return `{ location: { directory }, parentID }`, and send events `{ sessionID: "ses_1", system: [], tools: { edit: { description: "Edit." }, write: { description: "Write." }, patch: { description: "Patch." } } }`:
  - `edit tools carry the primary checkout note in the primary checkout`: directory `root` → each description ends with `"\n\n" + primaryCheckoutNote(root)`; a second hook call on the same `tools` still holds it once.
  - `a subfolder gets the note and a subagent gets its variant`: directory `join(root, "app")` → the note; with `parentID: "ses_parent"` → `primaryCheckoutNote(root, { subagent: true })`.
  - `moving to a worktree removes the note`: one call with directory `root`, then one on the same `tools` with directory `linked` → descriptions are back to `"Edit."`, `"Write."`, `"Patch."`.
  - `no note when the workflow is off`: `enabled: false` → descriptions unchanged.
  - `odd context events do not throw`: `{}`, `{ sessionID: "ses_1" }`, and `ctx.session.get` throwing → `assert.doesNotReject`.
  - The existing test at line 61 must still pass: its event has no `sessionID` and no edit tools.

- [ ] **Step 2: Run to verify they fail**

Run: `node --test tests/plugin/plugin.test.js`
Expected: the new tests FAIL (no note); the others PASS.

- [ ] **Step 3: Implement.** Build `const editNote = createPrimaryCheckoutNote({ settings: () => gitWorkflow.inspect(), session, checkout: defaultCheckout })`. In the `context` hook, add a block of its own, placed first so the slower router read cannot delay it: `try { if (!closed) { const note = await editNote.note(event?.sessionID); if (!closed) noteEditTools(event?.tools, note) } } catch {}`. It must not `return` out of the hook, so the existing blocks still run.

- [ ] **Step 4: Run to verify they pass**

Run: `node --test tests/plugin/plugin.test.js tests/plugin/primary-checkout-note.test.js`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add index.js tests/plugin/plugin.test.js
git commit -m "feat: note the edit tools while a session is in the primary checkout"
```

### Task 3: Prove delivery in `--injection`, and document it

**Files:**
- Modify: `scripts/live_check.py` (`INJECTION_PROMPT` at line 77, a new `PRIMARY_NOTE` regex near `SHELL_NOTE`, and `injection_passes`)
- Modify: `tests/tooling/test_live_check.py` (the injection reply fixtures and `injection_passes` tests)
- Modify: `docs/development.md` (the `--injection` paragraph at lines 30-70, plus one paragraph describing the note), `PRODUCT.md` (the advisory-notes line near line 55)

**Interfaces:**
- `PRIMARY_NOTE = re.compile(r"vibe-workflow: this session is in the primary checkout \(.+?\)\. Your human partner")`. It stops before the apostrophe, which a model may retype.
- `INJECTION_PROMPT` gains: `" Then quote verbatim every paragraph of your edit tool's description that starts with vibe-workflow:"`.
- `injection_passes(reply, tool_calls, notes)` also requires `PRIMARY_NOTE.search(normalize(reply))`.

- [ ] **Step 1: Write the failing test.** Add a primary-checkout note for `/clone` to every passing injection reply fixture. Add a case where the reply holds all four existing notes but not the primary note → `injection_passes` is `False`. Assert `"edit tool's description" in live_check.INJECTION_PROMPT`.

- [ ] **Step 2: Run to verify it fails**

Run: `python3 -B -m unittest discover -s tests -t . -p 'test_live_check.py'`
Expected: FAIL on the new case and the prompt assertion.

- [ ] **Step 3: Implement** the three changes in `scripts/live_check.py`.

- [ ] **Step 4: Update the docs.**
  - In `docs/development.md`: the description probe now also proves the edit-tool note. In a separate paragraph, describe the note: its condition, the two variants, that each request strips and rebuilds it, that it is fail-silent with a 1000 ms deadline, that shell writes are not covered, and why the first-edit version was dropped (spec Approaches 2).
  - In `PRODUCT.md`, add "a primary-checkout note on the edit tools while a session sits there" to the advisory-notes list.

- [ ] **Step 5: Run to verify it passes**

Run: `python3 -B -m unittest discover -s tests -t . -p 'test_live_check.py' && python3 -B scripts/validate.py`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add scripts/live_check.py tests/tooling/test_live_check.py docs/development.md PRODUCT.md
git commit -m "test: prove the edit-tool note reaches the model"
```

- [ ] **Step 7: Live check.** `AGENTS.md` pre-authorizes this run because the plan changes the injected notes.

Run: `python3 -B scripts/live_check.py --injection`
Expected: every model and the shell probe pass, and the record in `tests/tooling/opencode-verified.json` updates; commit that change. If it fails, stop and tell the user.
