# OpenCode permissions for forwarded AGY requests

## Goal

Bind the native child role before AGY starts, including on resume. When OpenCode
allows a supported action without prompting, AGY must receive approval on
the first request, without a second prompt, a failed attempt or a relaunch.
A valid in-workspace edit
must reach OpenCode even when AGY calls its text fields `Target` and
`Replacement`. Today the bridge treats those fields as unknown and refuses
the edit before OpenCode can decide.

## Approaches

The user chose to match forwarded requests. Requiring all CLI activity to pass
through OpenCode would disable delegation where ACP does not forward actions.
Using `accept-edits` instead would skip decisions that OpenCode should make.

## Decisions

- Derive the role from the existing mode: `general` for implementation,
  `explore` for `read_only: true`. No caller-supplied role. Check the parent's
  `subagent` permission before every launch or resume. Use one assertion with
  both the role and the existing `agy_subagent` target. Either denial blocks
  launch; otherwise at most one prompt is needed. A project that denies all
  delegations except named roles must also allow the AGY runner.
- For supported forwarded actions, ask OpenCode with the child role and the
  originating session and tool source. Use `ctx.permission.assert` directly.
  OpenCode applies the role's rules, then session rules. Existing project
  approvals can settle an `ask`. Do not request new saved grants.
- While AGY is waiting on `session/request_permission`, let OpenCode allow,
  deny, or show its usual prompt in the caller's session. Desktop handles
  Auto-accept and project overrides for eligible prompts. Return only a
  one-time approval to AGY. Never convert a completed denial into a prompt.
  Do not infer unrestricted access from Auto-accept, permission to delegate
  or a single allowed action. None is a grant for every resource.
- Keep the existing working-directory, target, symlink, session ownership and
  read-only safeguards. Accept `Target` and `Replacement` as string content
  only as a pair alongside a valid `Path` on an edit. Check every declared
  target including locations. Send paths, not edit text. Keep existing
  mappings: read/search to `read`, edit/delete/move to `edit` (both
  endpoints for moves), execute to `shell`. Reject ambiguous or unsupported
  requests. Do not enable unrestricted mode.
- If an otherwise empty turn ends after a rejected permission, explain that
  outcome without exposing raw input or blaming the user. Distinguish an
  unmappable or locally blocked request (`agy_permission_blocked`) from an
  OpenCode refusal (`agy_permission_denied`). Preserve the normal error
  envelope and session ID. Use the first refusal in this turn only, in place
  of `agy_no_final_reply` on a blank `end_turn`. Do not retry or discard
  partial work. Preserve cancellation, timeout and quota handling. Waiting
  for approval counts toward the ten-minute prompt deadline. A late approval
  cannot authorize a cancelled turn or a subsequent turn.

## Boundaries and checks

AGY still controls actions it handles without prompting. The bridge validates
file targets and forwards shell command text; it cannot invoke OpenCode's
native shell scanner. Read-only mode still blocks commands and edits even
where `explore` allows shell. No configuration or routing changes.

Test an allowed first edit without prompting or retrying, the observed edit
shape, correct caller and child roles from launch and resume, differing rules,
pending approval, denial, unsupported inputs, workspace and review protections,
and a rejected edit followed by `end_turn`. Verify with a disposable fixture.
Implementation details and test placement follow existing plugin conventions.
