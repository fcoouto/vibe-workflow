# Security review as an onboarding choice, with Trail of Bits included

Date: 28 November 2026. Status: draft for the user's review.
Builds on `docs/superpowers/specs/2026-11-27-security-review-design.md` (the feature) and
changes its decision D2.

## Intent

The user does not want the Trail of Bits skills to be optional extras. The security review as
a whole is the choice: onboarding asks whether to use it in the project, default and
recommended ON. Choosing ON includes the four Trail of Bits skills automatically; choosing OFF
means no ship-check reminders and no install. This replaces the "optional partner" idea
(Prepare Workspace listing them as declinable rows), which kept reporting them as missing.

## Goals

- A sixth onboarding feature, `security_review`, saved like the others in
  `.vibe-workflow/settings.json` (`{"security_review": {"enabled": true}}`).
- ON (default, recommended): the ship-check notes are on, and the agent installs
  `differential-review`, `sharp-edges`, `agentic-actions-auditor` and
  `supply-chain-risk-auditor` once, at user scope, during onboarding. The question's text
  discloses the install; the user's answer is the consent (user decision, option 1).
- OFF: no ship-check notes (skill-load notes and `SHIP_PR`) and no install.
- A readiness line, like Smart Router's: "On · Ready" only when all four are present;
  "On · Setup needed" otherwise, with the reason.

## Non-goals

- No install by plugin code. The agent runs the install in the chat through the client's own
  shell permission (the plugin never installs on its own).
- No uninstall when a project turns the feature OFF (the skills are user-scope and may serve
  other projects).
- No change to the security review's own behavior, storage or reviewer rules.
- No multi-client install (OpenCode only, as before).

## Anti-goals

- An install that runs without the user having seen, in the question, what will be installed.
- A feature reported as ready when a skill is missing.
- Silent loss of the reminders for projects onboarded before this change.

## Constraints

- Onboarding today: `src/onboarding.js` (`features` list, `vibe_workflow_onboard` tool with
  `preview` / `apply` / `inspect`, readiness per feature), `src/project.js:79` (`FEATURES`
  map), `index.js:559-614` (feature settings, `onboarded()` = any of the three features
  saved), `skills/vibe-onboard-project/references/procedure.md` (questions 1-5, steps 1-10,
  readiness lines).
- Ship-check notes today: `src/skill-advice.js` (`SHIP_NOTES`, gate `onboarded()`) and
  `src/pr-advice.js` (`SHIP_PR`, gate `onboarded()`).
- Partners today: `skills/vibe-prepare-my-workspace/partners.json` holds four `tob-*` rows;
  `scripts/check.py` finds a skill in `~/.config/opencode/skills/<name>` or
  `~/.agents/skills/<name>` with a regular `SKILL.md`.
- Install command (official OpenCode path, recorded in `docs/development.md`):
  `DISABLE_TELEMETRY=1 npx skills add https://github.com/trailofbits/skills --skill <name> -g -a opencode -y`;
  it writes one shared copy to `~/.agents/skills/<name>/`, which OpenCode reads directly. The
  skills CLI needs Node 22.20 or later.
- Onboarding questions keep their style rules (header, context, two or three choices,
  markers, plain text).

## Approaches

1. **Fourth onboarding feature, installed by the agent in the chat (chosen).** Onboarding
   asks, saves `security_review`, and on ON the agent runs the install command per missing
   skill with the client's shell permission; a readiness check reports the result.
2. **The plugin installs in the background (rejected).** Runs third-party code outside the
   chat and the client's permissions.
3. **Keep the skills in Prepare Workspace as required partners (rejected).** Puts the install
   behind a separate flow and approval, which is the optional-extra experience the user
   rejected.

## Design

### Setting

- `security_review` joins `features` in `src/onboarding.js` and `FEATURES` in
  `src/project.js` with the key `enabled`, like `session_titles`.
- `index.js` creates its project settings the same way as `session_titles` and adds it to
  `onboarded()`.
- Effective state for the ship-check gate, all read from the main checkout: saved `true` → on;
  saved `false` → off; not saved while the main checkout has another feature saved → on
  (keeps today's behavior for projects onboarded before this change, call 3); otherwise, or
  when the settings cannot be read → off. Choices made in a task worktree apply once merged,
  like the git workflow's. (Plan review; my call.)
- The onboarding tool's `inspect` op accepts `security_review` and returns that effective state
  as `ship_check`, so the pull request procedure and the hooks decide the same way.
- The gate reads the main checkout's settings, the way `git_workflow`'s `inspect` does, not
  the current worktree's, so an older task worktree never overrides an OFF saved on main.
  (Builder check; my call.)

### Notes

- `src/skill-advice.js` and `src/pr-advice.js` gate the ship-check notes on that effective
  state instead of `onboarded()`. Other notes keep their gates.
- The pull request procedure and template require the `Security` section only when the
  security review is on; with it off, readiness does not depend on that section. (Builder
  check; my call.)

### Readiness

- A new readiness check for `security_review`: `ready` when all four skills are found in
  `~/.config/opencode/skills/<name>` or `~/.agents/skills/<name>` with a regular `SKILL.md`,
  and each folder, after resolving links, lies inside one of those two roots (the same trust
  rule the reviewer brief applies); otherwise `setup_needed` with reason
  `partner_skills_missing` and the missing or untrusted names. A same-name skill supplied by a
  reviewed repository is a per-review question and stays with the reviewer brief. (Builder
  check; my call.)
- The tool's `preview` returns it like the other features' readiness.

### Onboarding question 6

- Header: Security review
- Question: Check security before work ships in this project?
- Context: Before a pull request is ready, agents run a security check sized to the change,
  from a quick look for small edits to an independent review for risky ones. On also installs
  four Trail of Bits security skills for your user (differential-review, sharp-edges,
  agentic-actions-auditor, supply-chain-risk-auditor) with the skills CLI, once for every
  project; they stay installed if you turn this off later. When it is saved on and the
  preview's readiness is `setup_needed`, add: It is on, but some skills are not installed yet.
- Choices:
  - Turn it on (Recommended) — Check every change before it ships, and install the skills.
  - Leave it off — No security reminders and no install.
- Choices when it is saved on:
  - Keep it on (Current, Recommended) — Checks continue; missing skills are installed.
  - Turn it off — No security reminders. The skills stay installed.

### Onboarding steps

- The opening line says "Up to six short questions."
- A step after session titles previews `security_review`, asks question 6 (also when git
  guidance is off or skipped), and joins step 7's change detection and Saving line.
- Apply order: `security_review` is applied first, before Smart Router, git workflow and
  session titles, so an OFF answer is saved before anything that would make the project count
  as onboarded with the legacy fallback. (Builder check and plan review; my call.)
- Install: when the effective answer is ON (saved now, or already saved and kept) and
  readiness is `setup_needed`, the agent installs each missing or untrusted skill, one command
  per skill. This runs even when step 7 found "Nothing to change", so "Keep it on" repairs a
  second machine or a partial install. It never installs when the answer was OFF, an apply
  failed, or the user cancelled. (Builder check; my call.)
- The command runs from a neutral folder outside the project (the user's home directory),
  with a pinned skills CLI version: `DISABLE_TELEMETRY=1 npx --yes skills@<pinned> add https://github.com/trailofbits/skills --skill <name> -g -a opencode -y`,
  so no project-local executable can stand in for the CLI. The builder pins the version that
  the 27 November probe used (1.9.1) unless a newer one is verified the same way. The Trail of
  Bits revision is not pinned: the user chose Trail of Bits as the trusted source, and updates
  come from them. (Builder check; my call.)
- If Node is missing or older than 22.20, or a command fails, it reports the failure and moves
  on; nothing is retried another way.
- After the install, the agent previews `security_review` again and reports step 11's line
  from that fresh readiness, never from the one apply returned. (Builder check; my call.)
- Step 11 gains readiness lines:
  - off: Security review: Off — no security reminders.
  - ready: Security review: On · Ready — four Trail of Bits skills installed.
  - setup_needed: Security review: On · Setup needed — missing: <names>.

### Prepare Workspace

- The four `tob-*` rows leave `partners.json`; the procedure's skills.sh install sentence goes
  with them. `check.py`'s two-folder discovery stays for other skill partners.

### Docs

- README (through the `impeccable` skill) and PRODUCT.md describe the onboarding choice.
- The 2026-11-27 design gains a note that this design supersedes D2 and the Prepare Workspace
  listing.

## Decided

- Security review is an onboarding choice, default and recommended ON (user).
- ON includes the Trail of Bits skills automatically; they are not optional (user).
- The install happens during onboarding; the answer is the consent (user, option 1).
- Approach 1 (user approved).
- Calls 1-5 from the conversation (user approved): ON = notes plus a one-time user-scope install
  that skips installed skills; OFF = no notes, no install, the skill and command stay available
  for a manual full review; projects onboarded before this change keep the notes until asked;
  the `tob-*` rows leave Prepare Workspace; full design with a builder check.

## Review record

A builder check (independent reviewer, another lab) read this design once on 28 November 2026.
Its two questions (PR readiness with the feature off; OFF lost to an interrupted onboarding)
and five flaws (install run from the project with an unpinned CLI; "Keep it on" skipping the
repair; stale readiness after the install; "Ready" counting an untrusted partner; a worktree
missing an OFF saved on main) are settled above as my calls.

## Left to the builder

- Whether the readiness check reuses `check.py` (Python) or a small JavaScript mirror.
- Exact test names and fixtures.
- Exact wording of the `onboarded()` change, keeping current callers' behavior.
