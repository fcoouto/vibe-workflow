# Project-local frontend skills Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Set up Impeccable and Vercel React Best Practices together at project scope during onboarding.

**Architecture:** Add a read-only frontend readiness preview to the existing onboarding tool. Reuse checkout discovery, the native skill catalog, and the shared project partner installer. Workspace preparation routes the pair to project setup instead of global installation.

**Tech Stack:** JavaScript ES modules, Python standard library, bundled skill procedures.

**Spec:** `docs/superpowers/specs/2026-12-10-project-frontend-skills-design.md`

**Affected tier:** `node --test tests/plugin/onboarding.test.js tests/plugin/plugin.test.js tests/plugin/skill-advice.test.js tests/skills/workspace-skill.test.js` and `python3 -B -m unittest tests.tooling.test_workspace_check tests.tooling.test_package`.

**Full gate:** CI `test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`, `test (macos-latest, Python 3.11)`, and `test (macos-latest, Python 3.x)`. Each runs source validation, Python discovery, Node discovery, and export validation. Typical runtimes observed on PR #445: 4–8 minutes once a runner starts. No suite-wide per-test timeout is configured; the local full-gate fallback uses the repository's queued run deadline.

## Global Constraints

- Project-local only. No user-level changes, no implicit upgrades, no tracked downloads or installer lockfiles.
- Native edit permission, exact checkout identity, and confirmed onboarding or an explicit setup request on an already onboarded project are required.
- Preserve existing settings and opt-in behavior. Do not edit the injected notes.

## Review Focus

- A proposed setting or worktree-only save must not authorize later setup in another checkout.
- A globally available skill must not count as installed in this checkout.
- A local file that the native catalog hides must not invite replacement.
- One missing skill must be independently repairable when the other is already ready.
- The new preview must not save settings or attempt installation.

### Task 1: Route the frontend pair through the project installer

**Files:** `index.js`, `src/onboarding.js`, `src/skill-advice.js`, `skills/vibe-onboard-project/references/procedure.md`, `skills/vibe-prepare-my-workspace/{partners.json,references/procedure.md}`, and the affected tests above. No new shipped files.

**Interfaces:** Add only `{v: 1, op: "preview", feature: "frontend_skills"}`. Return `root`, `project`, `project_onboarded`, `checkout_onboarded`, and `readiness` with a state and reason for each member. Reject apply and preference arguments. Reuse the shared checkout reader and its validated saved-feature list to distinguish a local onboarding save from primary-checkout eligibility.

- [ ] Add failing tests in `tests/plugin/onboarding.test.js` for the neutral preview, the canonical/worktree distinction, one ready plus one missing, and a global or hidden copy. Assert no permissions or file writes on preview and no accepted apply.
- [ ] Add a failing test in `tests/tooling/test_workspace_check.py` showing that the real partner catalog excludes both skills from the user install gate. In `tests/skills/workspace-skill.test.js`, pin the new targeted route to the onboarding procedure and verify the two fixed upstream selectors in that procedure.
- [ ] Run the affected tests and confirm the new assertions fail on the base behavior.
- [ ] Implement the preview and reuse the per-skill project readiness check for both names. Keep the existing Creative Tim response intact. Read the native catalog once for the pair; preserve missing, hidden, and unavailable outcomes.
- [ ] Extend the existing project setup and read-back steps for both names. Disclose the automatic onboarding setup before saving; the no-change path also checks the pair. Standalone repair requires canonical onboarding, the matched checkout, and the existing install permissions. Mark both entries project-managed.
- [ ] Run the affected checks and source validation, commit, then repeat the affected tier. Get independent behavior and security review and run the full gate before integration.
