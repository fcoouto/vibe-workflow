# Proactive Frontend Skills Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` to implement this plan inline, followed by an independent whole-change review.

**Goal:** Route ordinary frontend requests to the right installed skills without slash commands.

**Architecture:** Keep native skill discovery and reuse Vibe Workflow's context and post-skill reminders. Use the existing onboarding settings and save flow for default-off Creative Tim policy. Installation and registry configuration remain independent.

**Tech stack:** OpenCode V2, JavaScript ES modules, Python standard-library workspace checker.

**Spec:** [Proactive frontend skills](../specs/2026-12-08-proactive-frontend-skills-design.md)

## Global constraints

- Preserve existing skill text, permissions, activation flags, user files, and settings. No extra inference, polling, dependencies, or registry access in the plugin.
- Write the failing behavior checks first. Run the pre-authorized injection check after changes to the notes; stop on failure unless an explicit release exception applies.
- Release exception approved for this change: observed OpenAI delivery is sufficient. Claude Agent and OpenCode Go remain unverified. Keep the usual all-provider probe and verification record intact.
- Update `README.md` through Impeccable. Append one onboarding question.
- Affected: `node --test tests/plugin/plugin.test.js tests/skills/workspace-skill.test.js` and `python3 -B -m unittest tests.tooling.test_workspace_check`.
- Full gate: local, once on the final tree, under `scripts/run_queued.py` with a 60-minute deadline. Run validation, Python discovery, the Node suite, a fresh package export, and validation of that export as listed in `docs/development.md`. Full runtime is unmeasured; the queue supplies the total deadline, and the suites have no uniform per-test timeout.

## Review focus

- A missing or hidden partner must not be registered or re-enabled.
- Existing or unrelated skill text must survive each registry replay.
- The default partner must resolve to one Vercel skill, with missing skills still subject to the existing approval.
- Creative Tim requires an explicit project choice and never installs skills, configures a registry, or requests PRO credentials.
- A skill load must precede UI work in the implementing session. The agent's readiness review checks native evidence plus a named pattern; do not claim plugin enforcement.

### Task 1: Native frontend guidance and workspace setup

**Files:**
- Modify: `index.js`, `src/skill-advice.js`, `src/advice.js`
- Modify: `src/project.js`, `src/onboarding.js`, `skills/vibe-onboard-project/references/procedure.md`
- Modify: `skills/vibe-prepare-my-workspace/partners.json`, `README.md`
- Verify delivery: `scripts/live_check.py`, `docs/development.md`
- Test: `tests/plugin/plugin.test.js`, `tests/plugin/skill-advice.test.js`, `tests/plugin/onboarding.test.js`, `tests/tooling/test_workspace_check.py`, `tests/tooling/test_live_check.py`

**Interfaces:** Export `registerFrontendSkillGuidance(ctx)` from `src/skill-advice.js`. Call it once from plugin setup. Use `ctx.skill.transform`, `editor.get(id)`, and `editor.update(id, callback)` for the two exact skill IDs.

- [ ] Add host-level tests that supply installed definitions and assert relevant discovery text, preserved original content, and default guidance. Test absent entries, hidden flags, and unrelated skills. Extend the workspace inventory test to require the exact Vercel skill ID and its official single-skill install page. Run the affected tests and confirm red.
- [ ] Register guidance for installed Impeccable and Vercel React Best Practices. Impeccable notes cover rendered verification, narrow React handoff, and the Creative Tim behavior in the spec. Vercel notes defer design to Impeccable and scope the rules to relevant implementation work. If the editor does not support updates, preserve existing setup.
- [ ] Add Vercel React Best Practices as a `presence`-checked workspace partner. Use the existing approval procedure. Add a short frontend paragraph and Vercel partner entry in the README. Explain the separate Creative Tim onboarding choice.
- [ ] Add failing tests for default-off Creative Tim onboarding, explicit save and separate skill readiness, the context reminder without `subagent`, and implementing-session evidence reminders. Wire the canonical policy to the existing hooks and add the seventh question. Extend the existing injection prompt to verify both tool parameters without additional model calls.
- [ ] Run affected tests (also onboarding and skill-advice Node tests and the live-check Python tests), `git diff --check`, and `python3 -B scripts/validate.py`. Obtain independent behavior/security review.
- [ ] Run `python3 -B scripts/live_check.py --injection`; apply the release exception above when reporting its results. Commit the validated tree and run the affected tests and queued full gate. Report injection coverage separately from actual skill choice in a frontend task.
