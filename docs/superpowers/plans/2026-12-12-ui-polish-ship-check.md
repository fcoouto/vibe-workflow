# UI Polish Ship Check Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In onboarded projects, the `finishing-a-development-branch` skill note asks for one fresh-agent Impeccable `polish` pass over the branch's changed user-facing surfaces and a `UI polish` section in the PR body.

**Architecture:** One new onboarded-gated note map in `src/skill-advice.js`, joined into `skillNote`'s output for the finishing key between the test-scope note and the security ship note. Tests pin the exact text, the gate and the order. README gets one clause through the `impeccable` skill.

**Tech Stack:** Node ESM plugin, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-12-ui-polish-ship-check-design.md`

**Tests:**
- Affected tier: `node --test tests/plugin/skill-advice.test.js`
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`
- Full gate runs: `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x), test (macos-latest, Python 3.11), test (macos-latest, Python 3.x)` (`.github/workflows/check.yml`).
- Expected full-run duration: unknown.
- Per-test timeout: none globally (a few Node tests set `{ timeout: 5000 }`). Proposal for the user: none needed for this change.

## Global Constraints

- The note applies only when `onboarded()` resolves `true`. No setting, no onboarding question.
- The note text, exactly (the last sentence is the existing `OVERRIDE` constant):
  `vibe-workflow: before Step 1, if this branch changes anything a person sees or interacts with, dispatch one fresh agent that loads impeccable and any UI foundation skill this project requires, and runs \`polish\` on the changed surfaces only, with \`harden\` first when the branch adds input, data display or network calls. It may start the project's documented dev command with the existing local env and stops it after. It never adds secrets, never prints, logs, screenshots or copies environment values, and skips the server when starting it would need credentials. It commits its fixes and runs their affected tests. Add a \`UI polish\` section to the PR body: surfaces checked, what was fixed, what stayed open or unverified and why. Findings do not block [READY]. An explicit request from your human partner in this session overrides this.`
- No other skill key gets this note. `FRONTEND_GUIDANCE` and `FRONTEND_CONTEXT` stay unchanged.
- The note names no model.
- README changes only through the `impeccable` skill.

## Review Focus

- `onboarded()` throws or returns a non-`true` value: no UI note, and `skillNote` never throws.
- Onboarded with the git workflow off (`settings` returns `{ state: "off" }`): the UI note still appears, because its gate is onboarding, not the git workflow.
- Prefixed keys (`superpowers:finishing-a-development-branch`) get the note; near-miss keys (`finishing-a-development-branch-old`) get nothing.
- Order for the finishing key is `[workflow note, test-scope note, UI note, ship note, Creative Tim note]`.
- `verification-before-completion`, `requesting-code-review` and `subagent-driven-development` never carry the UI note.

---

### Task 1: The UI polish note on finishing a branch

**Files:**
- Modify: `src/skill-advice.js` (new constant and map after `SHIP_NOTES`, line ~174; `skillNote` at lines 205-234)
- Test: `tests/plugin/skill-advice.test.js`

**Interfaces:**
- Consumes: existing `OVERRIDE` constant and `createSkillAdvisor({ settings, onboarded, shipCheck, creativeTimOn, sweep })`.
- Produces: `const UI_NOTES = { "finishing-a-development-branch": <note> }` (module-private). `skillNote(skill)` returns `[note, scope, ui, ship, creative].filter(Boolean).join("\n") || null`.

- [ ] **Step 1: Write the failing tests**

In `tests/plugin/skill-advice.test.js`, add a `UI_FINISH` constant holding the exact note from Global Constraints, written as `"... Findings do not block [READY]. " + LAST`.

Update the two finishing expectations in the test "skillNote states the onboarding decision for the finishing and worktree skills only" (lines ~42-46) so each ends `... + TEST_FINISH + "\n" + UI_FINISH + "\n" + SHIP_FINISH`.

Add a test `"skillNote asks for a UI polish pass when finishing a branch in an onboarded project only"` asserting:
- `assert.doesNotMatch(UI_FINISH, MODEL_NAME)`
- `advisor({ state: "off" })` → `skillNote("superpowers:finishing-a-development-branch")` equals `TEST_FINISH + "\n" + UI_FINISH + "\n" + SHIP_FINISH`
- `advisor(on, { isOnboarded: false, shipCheck: async () => true })` → finishing note equals `SHIP_FINISH`
- `advisor(on, { onboarded: async () => { throw new Error("boom") }, shipCheck: async () => false })` → finishing note equals the workflow note alone, i.e. it does not include `UI_FINISH` (use `assert.ok(!note.includes(UI_FINISH))`) and the call does not throw
- `advisor(on)` → for each of `"verification-before-completion"`, `"requesting-code-review"`, `"subagent-driven-development"`, `"finishing-a-development-branch-old"`: `(await skillNote(key)) ?? ""` does not include `UI_FINISH`
- `advisor(on, { creativeTimOn: async () => true })` → finishing note matches `/UI polish.*vibe-security-review ship.*creative-tim-ui load/s` (order: UI, ship, Creative Tim)

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test tests/plugin/skill-advice.test.js`
Expected: FAIL on the new test and the two updated finishing expectations (no `UI_FINISH` in the output).

- [ ] **Step 3: Add the note in `src/skill-advice.js`**

After `SHIP_NOTES`, add `UI_NOTES` with the exact text, ending `"... Findings do not block [READY]. " + OVERRIDE`. In `skillNote`:
- include `Object.hasOwn(UI_NOTES, key)` in the condition that awaits `onboarded()` (line 212);
- set `ui = Object.hasOwn(UI_NOTES, key) && isOnboarded ? UI_NOTES[key] : null`;
- join `[note, scope, ui, ship, creative]`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test tests/plugin/skill-advice.test.js`
Expected: PASS, 0 failures.

- [ ] **Step 5: Commit**

```bash
git add src/skill-advice.js tests/plugin/skill-advice.test.js
git commit -m "feat(advice): ask for an Impeccable polish pass when finishing a UI branch"
```

### Task 2: README line and live injection check

**Files:**
- Modify: `README.md:205-207`
- Record (only if the check rewrites it): `tests/tooling/opencode-verified.json`

**Interfaces:**
- Consumes: Task 1's note text, for the README wording.

- [ ] **Step 1: Edit the README through the `impeccable` skill**

Load `impeccable`, then extend the sentence at `README.md:205-207` with one clause saying that, in onboarded projects, a branch that changes the UI gets an Impeccable polish pass before its pull request, and the PR lists what it fixed. Keep it to one sentence; change nothing else.

- [ ] **Step 2: Run the live injection check**

Run: `python3 -B scripts/live_check.py --injection`
Expected: exit 0 with a passing summary. If it fails, stop and report the output to the user; do not change the note to make it pass.

- [ ] **Step 3: Run the affected tests**

Run: `node --test tests/plugin/skill-advice.test.js && python3 -B scripts/validate.py`
Expected: both PASS.

- [ ] **Step 4: Commit**

```bash
git add README.md
git add tests/tooling/opencode-verified.json 2>/dev/null || true
git commit -m "docs: mention the UI polish pass in the README"
```
