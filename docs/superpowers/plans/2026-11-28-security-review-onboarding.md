# Security Review Onboarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the security review an onboarding choice (default ON) whose ON answer installs the four Trail of Bits skills, and gate the ship-check notes on that choice.

**Architecture:** A fourth onboarding feature `security_review` saved like `session_titles`; a small readiness module checks the four skills; the ship-check notes read a new `shipCheck()` gate built from the main checkout's setting; the onboarding procedure asks question 6 and has the agent install missing skills in the chat.

**Tech Stack:** JavaScript ES modules (Node 22 test runner), Markdown skills, Python 3.11 package tooling.

**Spec:** `docs/superpowers/specs/2026-11-28-security-review-onboarding-design.md` (read it in full first). Background: `docs/superpowers/specs/2026-11-27-security-review-design.md`.

## Global Constraints

- Read `AGENTS.md` and `docs/development.md` lines 1-86 before editing.
- The four skills, in this order: `differential-review`, `sharp-edges`, `agentic-actions-auditor`, `supply-chain-risk-auditor`.
- Trusted roots: `~/.config/opencode/skills/` and `~/.agents/skills/`; a skill counts only with a regular `SKILL.md` and a folder that, after resolving links, lies inside one of the two roots.
- Install command, exactly: `DISABLE_TELEMETRY=1 npx --yes skills@1.9.1 add https://github.com/trailofbits/skills --skill <name> -g -a opencode -y`, run from the user's home directory, one command per missing skill.
- The plugin never installs anything; only the agent does, in the chat.
- New shipped files go in `package.json` `files` and `scripts/manifest.py` `FILES` in the same commit.
- Onboarding question copy is fixed by the spec (§ Onboarding question 6); use it verbatim.
- `README.md` changes only through the `impeccable` skill.
- `python3 -B scripts/live_check.py --injection` is pre-authorized (`AGENTS.md`: this plan changes when injected notes appear). Any other live check needs the user.
- Checks: `node --test "tests/**/*.test.js"`, `python3 -B -m unittest discover -s tests -t .`, `python3 -B scripts/validate.py`.

## Review Focus

1. Main saved `security_review` OFF, task worktree with no entry: no ship notes; a fresh project onboarded only in a worktree: no ship notes until merged (pinned in Task 3).
2. A project with no settings at all: no ship notes, even with the four skills installed (Task 3).
3. A partner folder that is a link pointing outside both roots: reported missing (Task 1).
4. The `security_review` preview is blocked (invalid settings): question 6 is skipped and the report says `Security review: not saved.` (Task 4).
5. Node missing or a failed install command: reported, not retried, readiness stays `setup_needed` (Task 4).

---

### Task 1: Partner readiness check

**Files:**
- Create: `src/security-partners.js`
- Modify: `package.json` (`files`), `scripts/manifest.py` (`FILES`), `tests/tooling/test_package.py` (export set)
- Test: `tests/plugin/security-partners.test.js`

**Interfaces:**
- Produces: `export const SECURITY_PARTNERS` (the four names, in the Global Constraints order) and `export async function checkSecurityPartners({ home = os.homedir() } = {}): Promise<{ state: "ready" | "setup_needed", reason: null | "partner_skills_missing", missing: string[] }>`. Never throws: an unreadable root counts as missing. `missing` keeps `SECURITY_PARTNERS` order.

- [ ] **Step 1: Write the failing tests** (fixture homes under `mkdtemp`):
  - all four under `<home>/.agents/skills/<name>/SKILL.md` → `{ state: "ready", reason: null, missing: [] }`;
  - `sharp-edges` absent → `setup_needed`, `partner_skills_missing`, `missing: ["sharp-edges"]`;
  - `SKILL.md` is a directory, or the folder is empty → that name missing;
  - `<home>/.config/opencode/skills/differential-review` is a link into `<home>/.agents/skills/dr-target` (a different folder name) → counts;
  - a folder that is a link to a directory outside both roots (with a valid `SKILL.md`) → missing;
  - a trusted folder whose `SKILL.md` is a link to a file outside both roots → missing;
  - `home` that does not exist → all four missing, no throw.
- [ ] **Step 2: Run** `node --test tests/plugin/security-partners.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** with `fs/promises` `realpath` and `lstat`/`stat`: resolve each candidate folder (OpenCode root first, then shared root), require the folder's real path to start with one of the two real roots plus a separator, and `SKILL.md` to be a regular file whose real path lies inside that real folder.
- [ ] **Step 4: Register** the file in `package.json`, `scripts/manifest.py` and the export set in `tests/tooling/test_package.py`.
- [ ] **Step 5: Run** the new test file and `python3 -B -m unittest discover -s tests -t .`. Expected: PASS.
- [ ] **Step 6: Commit** `git commit -m "feat: check the Trail of Bits skills for the security review"`.

### Task 2: The `security_review` setting and onboarding tool

**Files:**
- Modify: `src/project.js:79` (`FEATURES`), `src/onboarding.js` (`features`, `registerOnboarding`, tool description, readiness), `index.js:557-590`
- Modify: `tests/plugin/onboarding.test.js`, `tests/plugin/plugin.test.js` (fixture copy lists add `src/security-partners.js`; `onboarding.test.js` has a second list near line 525)
- Test: `tests/plugin/onboarding.test.js`

**Interfaces:**
- Consumes: `checkSecurityPartners` (Task 1).
- Produces: feature name `security_review` (key `enabled`); `registerOnboarding(ctx, projects, checkSetup, prGuard, titlesGuard, inspectGitWorkflow, securityGuard)` where `securityGuard: () => Promise<{state, reason, missing}>`; tool readiness for `security_review` is `securityGuard()` when enabled, `{ state: "off", reason: null }` when not. In `index.js`: `securityReview = createProjectSettings(directory, "security_review", { atProject: true })` (read instance, main checkout) and `saving("security_review")` passed as `projects.security_review`; `onboarded()` also counts `securityReview.inspect()`.
- Produces in `index.js`: `mainOnboarded()` — true when any of `smart_router`, `git_workflow`, `session_titles` read from the main checkout (`createProjectSettings(..., { atProject: true })`) is `on` or `off`; and `shipCheck(): Promise<boolean>` — `securityReview.inspect()` state `on` → true, `off` → false, `not_onboarded` → `await mainOnboarded()`, `blocked` or any throw → false. `registerOnboarding` gains `shipCheck` as its last argument; `op: "inspect"` with `feature: "security_review"` (and no other keys) returns `{ state, reason, enabled, ship_check }`.

- [ ] **Step 1: Write the failing tests**, following the `session_titles` tests at lines 440-520:
  - `security_review` preview defaults on, writes nothing, readiness from `securityGuard` (including `missing`);
  - apply saves only `{ security_review: { enabled: true } }` after edit permission;
  - `agent_merge` with `security_review` → `invalid_request`;
  - it never runs the Smart Router setup check;
  - the linked-worktree test (line 219) covers all four features;
  - `inspect` with `security_review` returns `ship_check` and rejects extra keys; `inspect` still rejects `smart_router` and `session_titles`.
- [ ] **Step 2: Run** `node --test tests/plugin/onboarding.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** Tool description adds "security review". Wire `index.js` with `securityGuard: () => checkSecurityPartners()`.
- [ ] **Step 4: Run** `node --test "tests/**/*.test.js"`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: save the security review as an onboarding feature"`.

### Task 3: Gate the ship-check notes on the setting

**Files:**
- Modify: `src/skill-advice.js` (`createSkillAdvisor`), `src/pr-advice.js` (`createAdvisor`), `src/advice.js` (`registerAdvice`), `index.js` (`shipCheck`)
- Test: `tests/plugin/skill-advice.test.js`, `tests/plugin/pr-advice.test.js`, `tests/plugin/pr-hook.test.js`

**Interfaces:**
- Consumes: `shipCheck()` (Task 2).
- Produces: `shipCheck` passed through `registerAdvice(ctx, { ..., shipCheck })` to `createSkillAdvisor({ ..., shipCheck = async () => false })` and `createAdvisor({ ..., shipCheck = async () => false })`. The `SHIP_NOTES` and `SHIP_PR` gates use `shipCheck() === true`; every other note keeps its gate.

- [ ] **Step 1: Write the failing tests:**
  - advisor unit tests: with `shipCheck` false and `onboarded` true, no ship note on `requesting-code-review`, `subagent-driven-development`, `finishing-a-development-branch` or `gh pr create`; with `shipCheck` true they appear; a throwing `shipCheck` adds nothing and never throws;
  - integration (pr-hook fixtures, real settings files, with the plugin started in the linked worktree itself, not only an event `workdir` pointing there): main saves `security_review` `false` → no `SHIP_PR` and no finishing ship note, also when the worktree's own file has no entry; `true` → both; main has only `smart_router` and the worktree has nothing → both (legacy); the worktree has `smart_router` and main has nothing → neither; main's settings file is invalid → neither; no settings file → neither.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `node --test "tests/**/*.test.js"`. Expected: PASS (update only expectations this gate legitimately changes).
- [ ] **Step 5: Commit** `git commit -m "feat: show ship-check reminders only when the security review is on"`.

### Task 4: Onboarding question 6 and the install

**Files:**
- Modify: `skills/vibe-onboard-project/references/procedure.md`
- Test: `tests/plugin/onboarding.test.js` (procedure tests at lines 317-440)

**Interfaces:**
- Consumes: the tool's `security_review` preview and apply (Task 2), its readiness `missing` list (Task 1).

Content (copy from the spec, § Onboarding question 6 and § Onboarding steps):
- Question 6 block with the spec's Header, Question, Context, Choices and "Choices when it is saved on".
- Opening line: `**Project: <project>. Client: <client>. Up to six short questions.**`
- New step after the session titles step: preview `{"v":1,"op":"preview","feature":"security_review"}`, ask question 6 (also when git guidance is off or skipped); if blocked, skip it, leave it unsaved and report `**Security review: not saved.**` with the fixed reason.
- Step 7 change detection and the Saving line include it; step 8 applies it first, before Smart Router, git workflow and session titles, with the same re-preview and `previous_enabled` comparison.
- Replace, do not append: line 209's "Do not install anything" becomes "Do not install anything except question 6's skills, as its install step says"; step 7's "Then stop." gains "except for question 6's install step".
- Install step: when the effective answer is ON (saved now, or saved and kept) and a fresh preview's readiness is `setup_needed`, run the Global Constraints install command once per name in `missing`, from the user's home directory; this runs even after "Nothing to change"; never when the answer was OFF, an apply failed, or the user cancelled; a missing or old Node (below 22.20) or a failed command is reported and not retried another way.
- After the install, preview again and report step 11's line from that readiness: `Security review: Off — no security reminders.`, `Security review: On · Ready — four Trail of Bits skills installed.`, `Security review: On · Setup needed — missing: <names>.`

- [ ] **Step 1: Write the failing tests:** six questions in control form, headers and questions exact (question 6: `Security review` / `Check security before work ships in this project?`), four "Choices when it is saved on" lists, the opening line with "six", and the phrases: `"feature":"security_review"`, `Security review: not saved.`, `applies it first`, `skills@1.9.1`, `DISABLE_TELEMETRY=1`, `-g -a opencode -y`, `home directory`, `Nothing to change`, `22.20`, and the three readiness lines verbatim. Update the old "Up to five" assertions. Also assert by block, not whole file: question 6's Context contains `installs four Trail of Bits security skills`; the install step's paragraph contains `never when the answer was OFF`, `an apply failed`, `cancelled`, `once per name in`, `not retried` and `preview again`; the file no longer contains `Do not install anything,`.
- [ ] **Step 2: Run** `node --test tests/plugin/onboarding.test.js`. Expected: FAIL.
- [ ] **Step 3: Edit** the procedure.
- [ ] **Step 4: Run** `node --test "tests/**/*.test.js"`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: ask about the security review during onboarding and install its skills"`.

### Task 5: Pull request rules and Prepare Workspace

**Files:**
- Modify: `skills/vibe-pull-requests/references/procedure.md` (Readiness), `skills/vibe-pull-requests/references/pull-request-template.md` (`## Security`)
- Modify: `skills/vibe-prepare-my-workspace/partners.json` (remove the four `tob-*` rows), `skills/vibe-prepare-my-workspace/references/procedure.md` (remove the skills.sh install sentence)
- Test: `tests/skills/pull-request-skill.test.js`, `tests/tooling/test_workspace_check.py`, `tests/skills/workspace-skill.test.js`

- [ ] **Step 1: Write the failing tests:** the PR procedure says the `Security` section is required only when the security review is on, read with `{"v":1,"op":"inspect","feature":"security_review"}` and its `ship_check` (Task 2), and the template marks the section with "when the security review is on"; the partner id list has no `tob-` ids; the workspace procedure contains no `skills.sh` and no `npx skills add`; `check.py`'s two-folder skill discovery tests stay.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Edit** the four files.
- [ ] **Step 4: Run** both suites. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: tie the Security section and Trail of Bits skills to the security review choice"`.

### Task 6: Docs and final checks

**Files:**
- Modify: `README.md` (through `impeccable`), `PRODUCT.md`, `docs/development.md` (Security review section), `docs/superpowers/specs/2026-11-27-security-review-design.md` (one note: D2 and the Prepare Workspace listing are superseded by the 2026-11-28 design)

- [ ] **Step 1: Update** `PRODUCT.md` and `docs/development.md`: onboarding question 6, the gate, the install command and where the skills live; not observed live.
- [ ] **Step 2: Load `impeccable` and update the README**: the onboarding list gains the security review question; the security section says ON installs the four skills. Keep the change under 10 lines.
- [ ] **Step 3: Add the supersede note** to the 2026-11-27 design.
- [ ] **Step 4: Run every check**: both suites, `python3 -B scripts/validate.py`, `python3 -B scripts/package.py --output dist-onboarding` then `python3 -B scripts/validate.py --root dist-onboarding` (delete it). Expected: all pass.
- [ ] **Step 5: Commit** `git commit -m "docs: describe the security review onboarding choice"`.
- [ ] **Step 6: Run** `python3 -B scripts/live_check.py --injection` (pre-authorized). Expected: all paths and the shell probe pass; commit `tests/tooling/opencode-verified.json` if it changes (`test: record injection check`). If it fails, stop and report.
