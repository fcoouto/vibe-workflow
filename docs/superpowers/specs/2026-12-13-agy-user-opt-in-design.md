# Explicit permission for Antigravity CLI

Vibe Workflow must not treat an installed or signed-in `agy` as consent.
Start off on new installs and upgrades, even with cached models, usage or
previous sessions. Add no onboarding question.

## Approaches

The user chose one private preference per user on this machine. It applies
across projects and survives restarts. A per-project choice would narrow
access but require repeating setup for each repository. A per-chat choice
would expire automatically but require opting in every session.

## Command

Handle the slash command directly in the plugin, without a model call,
an agent-facing settings tool or an AGY probe.

- `/vibe-agy-cli` reports **on** or **off**, the all-projects scope, what
  enabling permits and how to change it. This reports permission, not login.
- `/vibe-agy-cli on` permits model discovery, sign-in and quota checks, and
  delegation of tasks to Antigravity. Do work only when needed.
- `/vibe-agy-cli off` blocks new calls, including resumes. Already dispatched
  turns can finish. It does not sign out, delete history or reset quota limits.

Only exact `on` and `off` arguments change the choice. Repeating either is
safe. Show usage for other input. Confirm the saved state and all-projects
scope or report a write failure without claiming a change.

## Enforcement

The plugin owns the command and dispatch; selection remains advisory.
Use one private user-owned preference under the user's Vibe Workflow state
directory, resolved independently of checkout options. Neither
project preferences nor a project-supplied `state_dir` can grant access.
Use atomic updates. Refuse links, foreign owners and paths writable by
others. Missing, invalid, unsafe or unreadable consent means off. Check on
demand across open projects without polling or requiring a restart.

While off, skip CLI lookup, `agy models`, and `agy usage --json`, including
account proof, refreshes and queued retries. Exclude AGY from Smart Router
and automatic Council picks even with warm caches. Keep normal no-candidate
outcomes. For an explicitly named AGY seat, mark the roster not ready and
identify the disabled seat. Never substitute another model.

Check again before dispatch after permission waits. Refuse `agy_subagent`
starts and resumes with a structured `agy_disabled` error and the opt-in
command. Discard work blocked while off. Do not retry it on another provider
or replay it on re-enabling.

Enabling never grants spend or action permissions. Keep existing session,
workspace, quota and OpenCode permission checks. Native `google-ai-plan`
remains independent. This controls Vibe Workflow's AGY integration only;
it cannot restrict unrelated processes running as the same OS user.

## Verification

Use isolated homes and recording fake CLIs. Prove zero invocations by
default, after upgrade, on status, and after disabling from another project
with cached picks and queued work. Test invalid input, storage failures,
project overrides, enabled discovery and delegation, and native routing
while off. Document the command and upgrade default in the README and
release notes.
