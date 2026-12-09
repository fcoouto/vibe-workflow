# Project-Scoped Optional Skills Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` to implement the
> tasks inline, then get independent whole-change behavior and security review.

**Goal:** Install Creative Tim and Trail of Bits only in projects that opt in,
and establish the same scope for future optional project skills.

**Architecture:** Pass the saved checkout root into the existing readiness
checks. Reuse the pinned Skills CLI in one project setup procedure, staging
outside the target checkout. Separate project setup from user-scope workspace
maintenance and from the trust decision made for a code review.

**Tech stack:** OpenCode V2, JavaScript ES modules, Python standard library,
shipped Markdown skills, the existing Skills CLI, and Git.

**Spec:** [Project-scoped optional skills](../specs/2026-12-09-project-scoped-optional-skills-design.md).

## Global constraints

- Keep static source URLs, exact skill IDs, Skills CLI `1.9.1`,
  `DISABLE_TELEMETRY=1`, and the current Node 22.20 floor. Use
  `--copy -a opencode -y` in a clean, private staging directory, without
  `-g` or `--global`. Fetch the latest skill from the upstream default branch.
- Preserve same-run opt-in, save, permission, and snapshot gates. Preserve
  **Leave it out (Default)** and the Security Review choice labels. Don't
  update or remove existing skill copies, enable registries, import blocks, or
  change existing settings or policy timing. Leave all fetched files and
  installer lockfiles out of version control.
- The affected-tier commands are named per task. The full gate is CI `Check`
  on Ubuntu and macOS with Python `3.11` and `3.x` (all four jobs). Each runs
  `python3 -B scripts/validate.py`, `python3 -B -m unittest discover -s tests -t .`,
  `node --test "tests/**/*.test.js"`, a fresh package export, and validation of
  that export. The last passing jobs took about 4–8 minutes before queue
  delays. There is no uniform per-test timeout.
- Don't install partners on this machine or run inference outside the agreed
  review and any mandatory verification. Keep existing deployment reminders
  unless changes are needed to direct agents to the project setup procedure.
  If a change touches injected notes, run the pre-authorized injection check
  and stop if it fails.

## Review focus

- A global copy, sibling checkout, or project skill directory linked outside
  the checkout never proves project installation.
- An advertised global copy must not satisfy Creative Tim readiness or prevent
  setup when the approved checkout has no copy. A hidden local copy must never
  authorize a reinstall.
- A saved ON or fresh checkout setup preserves existing copies, keeps the
  staged lockfile outside the project, and refuses symlinked parents, tracked destinations,
  user-home overlap, and an unconfirmed saved opt-in.
- The user-scope workspace flow must not install a project-only partner.
- A PR must not control the security instructions used to review it. A native
  skill ID, even in an ignored directory, does not substitute for a verified
  official source outside the reviewed checkout.

### Task 1: Check installation in the saved checkout

**Files:** `src/security-partners.js`, `src/skill-advice.js`,
`src/onboarding.js`, `index.js`, `tests/plugin/security-partners.test.js`,
`tests/plugin/onboarding.test.js`.

**Interfaces:** Change `checkSecurityPartners(root)` to accept the absolute
checkout root instead of home options. Change `creativeTimReadiness(ctx, root)`
to accept the same root. Keep existing readiness envelopes and reasons;
`skill_missing` means no eligible project copy is advertised. Checkout file
presence, checked again by the installer procedure, decides whether a missing
advertisement permits setup. Extend existing `op: "inspect"` to accept
`feature: "creative_tim_ui"` and return the effective canonical
`{state, reason, enabled}` so a fresh worktree can distinguish consent from a
local or proposed ON. Security Review uses its existing inspect response.

- [ ] Add failing tests for security readiness with only global and sibling
  copies, a root symlink outside the checkout, competing distinct local copies,
  and a valid current-worktree copy. A matching alias to the same physical
  file is not a competing copy. Add an onboarding test where `ctx.skill.list()`
  returns only the global Creative Tim path and the preview reports
  `skill_missing`; the local path advertised and then hidden yields `ready`
  and `skill_not_advertised`. Test Creative Tim inspect against different main
  and worktree preferences.
- [ ] Run `node --test tests/plugin/security-partners.test.js tests/plugin/onboarding.test.js`
  and confirm the new cases fail on the old scope.
- [ ] Resolve the checkout and `.agents/skills` and `.opencode/skills`. Reuse
  the bounded frontmatter reader and resolved path containment checks; a
  resolved skill root must remain inside the checkout. For Creative Tim,
  compare the resolved native `SKILL.md` path against these checkout roots
  before using description and `autoinvoke`. Missing or mismatched native
  paths never count as ready.
- [ ] Pass `proposed.root` or `applied.root` into readiness from the existing
  preview/apply results; retain the Creative Tim canonical-settings check.
  Add read-only Creative Tim inspect alongside Security Review without
  changing the save or permission logic.
- [ ] Rerun the affected tests plus `node --test tests/plugin/plugin.test.js`
  and `python3 -B scripts/validate.py`. Commit the verified change.

### Task 2: Install and verify optional skills in the project

**Files:** `skills/vibe-onboard-project/references/procedure.md`,
`skills/vibe-prepare-my-workspace/partners.json`,
`skills/vibe-prepare-my-workspace/scripts/check.py`,
`skills/vibe-prepare-my-workspace/references/procedure.md`,
`tests/plugin/onboarding.test.js`, `tests/skills/workspace-skill.test.js`,
`tests/tooling/test_workspace_check.py`, `README.md`, `PRODUCT.md`,
`docs/development.md`.

**Interfaces:** Step 10 and targeted setup reuse one procedure taking `root`,
the fixed feature-to-origin mapping, and current readiness. Add
`"scope": "project"` to the Creative Tim optional inventory record. The
user-scope checker reports such a record as `project_setup`,
`reason: "check_in_project"` and keeps it outside the overall readiness code.

- [ ] Update regression checks first: both approved commands run in private
  staging outside the project, without global flags; save gates, no-change
  reruns, no-overwrite checks, local exclusion, and fresh verification remain.
  Assert that only the exact skill folder is placed and the lockfile remains
  in staging. Test that user-scope inventory never treats a global Creative
  Tim copy as a ready project copy.
- [ ] Run `node --test tests/plugin/onboarding.test.js tests/skills/workspace-skill.test.js`
  and `python3 -B -m unittest tests.tooling.test_workspace_check`; observe RED.
- [ ] In the shared procedure, verify the absolute checkout and refuse
  user-home overlap, external links, tracked destinations, or existing
  entries. Resolve the installer outside the repository so the checkout
  cannot choose its executable or registry. Use `--skill <name>` for
  individual missing Trail of Bits skills from
  `https://github.com/trailofbits/skills`, or `--skill creative-tim-ui` from
  `https://github.com/creativetimofficial/ui`. Stage outside the project,
  reject unsafe staged files, and place only the exact absent directory under
  `.agents/skills/` without replacement. Ensure Git excludes those paths
  locally before writing; don't touch tracked ignore files, the target
  lockfile, or existing user-scope skills. Recheck readiness afterwards.
- [ ] Keep project-managed partners out of user-scope install flows. For a
  targeted verification, use a read-only onboarding preview at the selected
  checkout, distinguishing proposed readiness from saved state. Explicit
  setup for a new checkout with the feature already on uses the same fixed
  source and setup procedure without resaving policy; require an explicit
  effective saved ON, not a legacy default or an unmerged change in another
  checkout.
- [ ] Update README via Impeccable, the product scope, and current development
  behavior; leave historical plans and observations intact. Run the affected
  commands and validate, then commit.

### Task 3: Keep reviewed code separate from reviewer guidance

**Files:** `skills/vibe-security-review/references/reviewer-brief.md`,
`skills/vibe-security-review/references/full-review.md`,
`tests/skills/security-review-skill.test.js`, `docs/development.md`.

**Interfaces:** Trusted Trail of Bits guidance comes from a separately
verified official source outside the checkout being reviewed. No candidate
path, arbitrary ref, or native skill ID grants trust. Other independently
installed reviewers are outside this installation change.

- [ ] Add failing checks for using only independently verified upstream
  guidance outside the reviewed checkout, refusing local or branch copies,
  and built-in fallback, including full review.
- [ ] Run `node --test tests/skills/security-review-skill.test.js`; observe RED.
- [ ] Update the reviewer brief: when already available, read the skill and
  its references from one separately verified copy of the official upstream
  source outside the reviewed checkout. The review does not install or fetch
  skills. If provenance is uncertain, use the built-in review. Do not
  native-load the project copy or execute scripts from the checkout being
  reviewed. Preserve explicit authorization for external commands and existing
  trust rules for tools outside these four skills.
- [ ] Run the affected checks and source validation, commit, rerun affected
  tests, obtain independent behavior/security review, and verify all four CI
  jobs on the reviewed final head.
