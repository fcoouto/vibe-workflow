# Prepare or verify the workspace

Two modes: **verify** only reports; **prepare** also installs or updates what the
user approves. A request to inspect or plan is verify, plus a proposal of what
preparation would do. Project setup is `vibe-onboard-project`, not this skill.

Scope: OpenCode, the global `~/.config/opencode/opencode.json` or `.jsonc`, user
scope only. The partner list is `partners.json` beside this skill. A tool that is
not on it is out of scope: report it, never install it.

0. **Python first.** Run `python3 --version`. 3.11 or newer: continue.
   - Done when: the version is known.
   - On failure (missing or older): verify mode reports the gap and stops. Prepare
     mode proposes a Python-only install from the `python` entry's `docs`, asks for
     approval as in step 3, then continues.
1. **Check.** Run `python3 -I -B <this skill's directory>/scripts/check.py` (add
   `--json` for structured output). It reads only; exit 0 ready, 1 something needs
   action, 2 something unknown. Optional partners are shown but do not change the
   exit code. Show the table. Verify mode stops here for general workspace checks.
   For a targeted check of optional project skills, follow the project check
   below before stopping.
   - Done when: the table is shown.
   - On failure: report each `unknown` with its reason. Never treat it as ready.
2. **Tell.** List what is missing or outdated and why each matters (the row's
   `why`), and the user actions to expect.
   Project-managed skills never enter the user-scope install list.
   - Done when: the message is shown.
3. **Approve.** Ask the user to approve the specific install and update list. No
   answer is not consent. Honor a narrower list.
   - Done when: the user approved a list, or declined.
   - On failure: change nothing.
4. **Back up.** Before editing the OpenCode configuration file, copy it to
   `${XDG_STATE_HOME:-~/.local/state}/vibe-workflow/workspace-backups/<timestamp>/`,
   created with mode `0700`. Report the path and how to restore it.
   - Done when: the copy exists.
   - On failure: skip configuration edits and say so.
5. **Install.** For each approved user-scope item, read the partner's official instructions
   now from its `docs` page. Follow them at user scope. Keep the user's settings,
   permissions, models and other plugins, and add no duplicate of what OpenCode
   already loads.
   - Done when: each item is installed or has a reason.
   - On failure: leave the item `missing` with the error. An unreadable source is
     a gap, never a stale copy, memory or another client's steps. A tool with no
     official OpenCode support is `not-supported`: no copied configuration, no
     unofficial wrapper.
6. **User actions.** Give one consolidated list: sign-ins, trust approvals, system
   passwords, accounts, costs, licensing and restarts. Never do them for the user.
   - Done when: each is confirmed or left `needs-user`.
   - On failure: leave it `needs-user` and continue independent work.
7. **Verify and report.** Run `check.py` again. Show each item's version and state
   before and after, backup paths and open user actions. OpenCode reloads
   configuration changes; a plugin a running session already loaded stays
   `needs-user` until a new session shows it.
   - Done when: every row is `ready`, `not-supported`, or `needs-user`, `missing` or
     `unknown` with its reason.
   - On failure: report the row with its reason and next action. Do not claim
      success without the observation, and do not retry the same way.

## Optional: opencode-agy-client

This optional plugin lets Vibe Workflow reach Antigravity CLI (AGY) models through
OpenCode. Its row prints the plugin line to add. The prepare flow offers it only
after the user confirms, then adds it at user scope with the step 4 backup. The check
never edits config.

When `opencode-agy-client` is present (or being added), no permission rule is needed
for Smart Router's launcher. OpenCode's default policy already allows shell commands,
so a top-level AGY session runs `vibe-select` without a prompt. With a restrictive shell
policy, each `vibe-select` call asks. A `<launcher path> *` allow rule is not
recommended: AGY passes its whole command as one shell resource, so `*` also allows
commands chained after it (`;`, `&&`, `$(...)`), and as a later rule it can override an
earlier shell deny. Do not offer one.

The launcher lives at
`${XDG_STATE_HOME:-~/.local/state}/vibe-workflow/smart-router/orchestrator/vibe-select`.

Sign-in is separate. In OpenCode, the user runs `/connect` and chooses Google login.
This check runs outside OpenCode, so it cannot see the sign-in; vibe-workflow's
notices inside OpenCode report it.

## Project skills

The frontend pair (Impeccable and Vercel React Best Practices) is managed in the
project. For a targeted check, use a read-only `vibe_workflow_onboard` preview
with `feature: "frontend_skills"`. Match its `root` to the resolved checkout the
user named, or the current checkout if none was named. Report each member's
readiness. For a targeted setup request, use **Frontend skills** and the shared
project setup procedure in step 10 of
`../../vibe-onboard-project/references/procedure.md`. If `project_onboarded`
is false, use project onboarding.

When `vibe_workflow_onboard` is not in your tool list, run `<command from your vibe-workflow notes> onboard '<json>'` with the same JSON object.

Creative Tim UI and Trail of Bits are managed in the project. For a targeted
check, use a read-only `vibe_workflow_onboard` preview with `enabled: true` for
`creative_tim_ui` or `security_review`, without applying it. The preview's `root`
must match the resolved checkout the user named, or the current checkout if
none was named. If it differs, do not report or install from the wrong checkout.
Report
`previous_enabled` separately from `readiness`, which describes the selected
checkout. For a request to install missing skills, use the project setup procedure
in step 10 of `../../vibe-onboard-project/references/procedure.md`. It confirms
the project's effective opt-in and fetches missing skills from the official
origins. If the feature is off or has no saved choice, use project onboarding.
