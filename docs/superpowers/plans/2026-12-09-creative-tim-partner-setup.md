# Creative Tim Partner Setup Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` to implement the
> task inline, then get independent behavior and security review.

**Goal:** Install the official Creative Tim UI skill as part of opting in and
make it discoverable as an optional workspace partner.

**Architecture:** Keep `vibe_workflow_onboard` focused on saving choices and
reporting native readiness. The onboarding procedure uses that result to decide
whether to invoke the existing user-scope installer. The workspace checker
reports optional inventory without changing the general readiness gate.

**Tech stack:** OpenCode V2, shipped Markdown skills, partner JSON, Python
standard library, and the existing Skills CLI.

**Spec:** [Creative Tim partner setup](../specs/2026-12-09-creative-tim-partner-setup-design.md).

## Global constraints

- Preserve the exact default choice label **Leave it out (Default)** and the
  existing setting, snapshot checks, and native permissions.
- Reuse Skills CLI `1.9.1`, OpenCode-only targeting, `DISABLE_TELEMETRY=1`, and
  the Node 22.20 floor. Verify in a user home confirmed outside all checkouts.
- Use only `https://github.com/creativetimofficial/ui` with
  `--skill creative-tim-ui`. No registry configuration, block imports, or
  credentials. Do not execute a real install in development without explicit
  authorization.
- Affected: `node --test tests/plugin/onboarding.test.js tests/skills/workspace-skill.test.js`;
  `python3 -B -m unittest tests.tooling.test_workspace_check`;
  `python3 -B scripts/validate.py`.
- Full gate: CI `Check` on Ubuntu and macOS with Python `3.11` and `3.x` (all
  four jobs). Each job runs validation, Python discovery with `-t .`, the full
  Node suite, a fresh package export, and validation of that export. The prior
  run's successful jobs took about 3–11 minutes, excluding queue delays. The
  suites have no uniform per-test timeout.

## Review focus

- A proposed ON value cannot authorize install after a denied apply or stale
  snapshot; pin the saved-answer and fresh-preview gates in the procedure test.
- A saved ON rerun can repair a missing skill without another settings write;
  assert step 7 falls through to the install checks.
- Hidden skills and catalog errors must not cause duplicates; pin
  `skill_missing` as the only accepted readiness reason.
- An optional missing entry must not fail the general workspace check; test the
  JSON row and CLI exit status with a synthetic home.
- A successful subprocess exit does not prove availability; assert the
  procedure requires a follow-up native preview and reports unconfirmed setup.

### Task 1: Own the complete setup flow

**Files:**

- `skills/vibe-onboard-project/references/procedure.md`: opt-in copy, shared
  install safeguards, and Creative Tim verification and reporting.
- `skills/vibe-prepare-my-workspace/partners.json`,
  `skills/vibe-prepare-my-workspace/scripts/check.py`, and
  `skills/vibe-prepare-my-workspace/references/procedure.md`: optional partner
  inventory, reporting, and repair approval.
- `tests/plugin/onboarding.test.js`, `tests/skills/workspace-skill.test.js`, and
  `tests/tooling/test_workspace_check.py`: procedure and checker regressions.
- `README.md`: describe onboarding setup and optional workspace repair through
  Impeccable. Keep the existing GIF as an example of a workspace check.

**Interfaces:** Reuse `vibe_workflow_onboard` preview/apply and its
`previous_enabled`, `readiness.state`, and `readiness.reason`. Add only
`"optional": true` to the Creative Tim partner record and its JSON result.
Show the optional marker in the text table. Keep the row's real status and
exclude optional rows from the overall exit-code calculation.

- [ ] **Write the regression checks.** Extend the Creative Tim question
  assertions for the install disclosure in both ON choices. Test step 10's
  fixed command, same-run ON and saved-answer requirements, fresh preview with
  no proposed `enabled`, missing-only reason, shared home check, no-changes
  repair, and post-install preview. Keep the existing Trail of Bits command
  and safeguards asserted. Test explicit Creative Tim approval in the workspace
  procedure. Check that the exact partner is reported missing and then ready in
  a synthetic home, makes no network call, and cannot fail the general exit
  status by being absent.
- [ ] **Run the affected tests and observe the new assertions fail.**
- [ ] **Implement onboarding setup.** Extend step 10 for independently eligible
  security and Creative Tim installs. Run
  `DISABLE_TELEMETRY=1 npx --yes skills@1.9.1 add https://github.com/creativetimofficial/ui --skill creative-tim-ui -g -a opencode -y`
  once from the verified home. Replace the separate-setup instruction with
  readiness from a fresh preview and the actual failure reason if any. Keep
  the existing project-policy activation timing and report user installation
  separately from it.
- [ ] **Implement optional workspace setup.** Add a presence-only partner right
  after Vercel React Best Practices, using
  `https://skills.sh/creativetimofficial/ui/creative-tim-ui` as its docs.
  Update the checker and procedure to display it as optional and keep it out of
  blanket installs. Require the exact partner's approval before installing.
  Confirm native discovery before and after the install. Update the README.
- [ ] **Run the affected checks, inspect `git diff --check`, and get independent
  behavior and security review.** Commit, rerun affected tests, then verify the
  four CI jobs on the final head. No injected note changes are planned.
