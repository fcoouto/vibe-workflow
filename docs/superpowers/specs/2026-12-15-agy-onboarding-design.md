# Antigravity CLI in project onboarding

## Goal

Help people discover the optional Antigravity CLI integration during project
onboarding. Keep install detection, sign-in, and Vibe Workflow permission
separate. Permission applies to this user on this machine, across projects.

## Approaches

- **Chosen: ask during onboarding, enable with the existing slash command.**
  Onboarding can explain the choice at the right moment. The user runs
  `/vibe-agy-cli on` to grant access.
- **Rejected: apply the grant from onboarding.** This saves a command but
  adds another path for an agent to write a machine-wide permission.

## Behavior

- With permission off, check whether `agy` is executable on the same
  absolute `PATH` that the integration uses. This onboarding-only check
  does not start the CLI or read its sign-in. If the executable is missing,
  skip the question and explain that the CLI was not found on `PATH`.
- When `agy` is found and permission is off, ask whether to use Antigravity
  CLI across all projects on this machine. Default to leaving it off. A
  yes shows `/vibe-agy-cli on` once onboarding finishes. Neither answer
  writes or revokes the grant. A cancelled onboarding makes no change.
- On repeat onboarding for an already onboarded project with permission on,
  say “Antigravity CLI will stay enabled for all projects on this machine.”
  Skip its question and sign-in probe. The other project questions still apply.
- On first onboarding with permission already on, or when the user explicitly
  asks Vibe Workflow to verify sign-in after enabling it, use the existing
  bounded, zero-token `agy usage --json` check. Report signed in only on
  confirmed evidence, signed out only when the CLI reports it, and unknown
  on an inconclusive result. Report a missing executable separately.
  Return only readiness status to the onboarding flow.
- The slash command still owns all grant writes. No installer, sign-in flow,
  inference, or project settings for Antigravity CLI are added. Normal routing
  and delegation still skip AGY while permission is off.

## Verification

Test with isolated homes and a recording fake CLI. Cover the missing
executable, permission off with the executable present, repeated onboarding
with permission on, the three sign-in outcomes, and no CLI process before
permission. Verify onboarding cannot write or revoke the grant.
