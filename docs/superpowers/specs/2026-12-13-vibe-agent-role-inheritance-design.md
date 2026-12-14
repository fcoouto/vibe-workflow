# Vibe Agent: let OpenCode decide each request

Keep **Vibe Agent** as the shared display name for external CLIs. The model
footer identifies the adapter. There is no new permission role. A change to
OpenCode's effective General or Explore rules should apply on the next
request, without a Vibe release. **Exact parity is a release condition.**
Stop after the spike if OpenCode or AGY cannot provide it, or if coverage
cannot be established. Do not ship a subset or remove current safeguards
while the gate is open.

## What differs today

Baseline: [OpenCode 2.5.1 built-ins](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/plugin/agent.ts#L63-L94),
before user, project or session overrides. This inventory is evidence, not
a table to implement.

| Area | OpenCode | Vibe's AGY adapter |
| --- | --- | --- |
| Explore tools | Allows shell, web search, fetch, local reads and searches, and external directories. | Only accepts local `read`, `grep` and `glob`. Rejects multiple checks. Adds a tool name/kind filter, a restrictive prompt, `--sandbox` and AGY plan mode. |
| Explore paths | Asks about `.env` and `.env.*` reads, allows `.env.example`. | Rejects even `.env.example`, plus SSH, AWS, key, certificate and Git config paths. Scans request text as well as paths. |
| Launch | Checks the caller against the selected role. | Also checks `agy_subagent` for targeted runner rules or unavailable rule data. |
| Both roles | Native tools determine resources and approval scopes. | Translates CLI arguments, rejects unknown or ambiguous operations, checks resolved targets again after approval and grants only one use to AGY. Checks the full command and explicit directories, without native shell scanning or new saved shell prefixes. |

`index.js` already calls `ctx.permission.assert`. The extra Explore vetoes
run **before** that call (`index.js` and `src/agy-acp.js`). The imported
child is a transcript created after execution, not the authorization context.

## Approach

Use the existing host assertion for each request. Copying defaults or
evaluating downloaded rules would drift. Moving tool execution into OpenCode
would change the CLI integration. The user wants one simple path and no
comparison project.

- Keep `read_only: true` as the existing selector for `explore`; otherwise
  use `general`. Describe this as role selection to callers, reviewers and
  Council seats. Explore may allow commands that write files. Keep review
  intent in the task, without instructing the model to use a fixed tool list.
- On launch and resume, keep `launchTargets` and one caller `subagent`
  assertion for the role plus the runner when indicated above. Either denial
  blocks launch. Preserve CLI opt-in. Reject unavailable or
  non-subagent roles. Bind the role to the turn and retain session ownership,
  directory and mode checks on resume.
- Each adapter identifies the action and all resources. The shared path
  asks OpenCode under the selected role, originating session and tool source.
  [OpenCode resolves the explicit role and originating session rules](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/permission.ts#L229-L234).
  That session can have overrides a fresh native child would not have.
  A different decision or approval scope from the equivalent native child
  blocks rollout; do not compensate with a local rules engine.
  Keep the [existing save scopes](../../development.md#L975-L983). OpenCode
  owns prompts and saved decisions, including an earlier saved approval
  when a later check denies the operation. Do not isolate or replay grants.
  Never cache a decision, parse role rules to grant an action, or poll for
  updates. A new CLI tool or changed resource format still needs translation.
- Only AGY's existing translations are in scope. Remove local Explore tool,
  path and request-text vetoes for faithfully translated requests.
  Keep missing-host, malformed-input, unknown-action, changed-target and
  cancellation checks. Do not ignore a second target. Only return `allow_once`
  after all assertions succeed. No blanket CLI approval.
- A raw command alone does not reproduce [OpenCode's shell checks](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/shell.ts#L397-L411).
  Require a supported host path for those checks for both roles. If missing,
  stop after the spike. Neither leaving Explore shell blocked nor authorizing
  a raw command in place of native checks meets the requirement.
- AGY can read workspace files without asking ([observed example](../../development.md#L996)).
  Any autonomous action that can bypass a native decision blocks rollout,
  as does a CLI restriction on an action OpenCode permits. Require evidence
  that AGY can mediate all relevant actions without silently broadening access.
  Keep the current sandbox and plan mode during the spike.

## First plan step: prove inheritance

Use isolated OpenCode rules and synthetic CLI requests, without inference.
Send the same mapped request under `allow`, `ask` and `deny`, changing only
OpenCode rules and letting OpenCode load them. Exercise both roles, a resumed
turn, a session override, a saved approval and a subsequent explicit denial.
Check the native decision, prompt count and actual reply to the CLI. Cover
web, external paths, a synthetic `.env.example` and a harmless shell command.
Verify that an unavailable role or host never grants execution.

Require that changing the host rule alone changes the forwarded outcome on
the first request after OpenCode loads the rule. Include a compound command
and an inferred external directory to expose missing shell checks. Verify
that a denied second target prevents execution of the whole operation. Use
that invariant in regression tests, not today's default permission values.

Check for definitive blockers first. Synthetic requests prove only the
forwarded path. Verify that the supported APIs cover native resource
extraction, role and session scope, approvals, and CLI mediation before
declaring parity. Compare equivalent actions under the same effective
configuration, excluding CLI opt-in and explicit runner restrictions that
govern whether delegation starts. A single counterexample or unverified
requirement stops the work. Report the evidence and the missing capability
needed to resume. No model calls, new settings, custom permission engine
or Desktop transcript changes.

## Spike result (2026-12-14): blocked on OpenCode 2.5.1

The running server and the isolated Desktop binary were 2.5.1. The
[plugin shell interface](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/plugin/src/promise/shell.ts#L11-L17)
offers a creation hook, not a permission-only check. The server's
`/openapi.json` exposes shell execution and permission evaluation for
caller-supplied resources. Neither runs the native scanner without execution.
The [core helper](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/shell/permissions.ts#L17-L45)
requires the host's file access service, resolved target and effective
policy. Importing another copy of Core would not provide that host context.

On an isolated server, set session rules to allow shell then deny exactly
the second command in [OpenCode's compound-command fixture](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/test/shell-parse.test.ts#L8-L19).
For each agent, submit `shell` resources to
`POST /api/session/{sessionID}/permission`:

| Resources | General | Explore |
| --- | --- | --- |
| `hostChecks` result: `["git status && npm run test -- --watch"]` | allow | allow |
| Native test fixture: `["git status", "npm run test -- --watch"]` | deny | deny |

These are real permission decisions, not executions. The second input came
from the upstream test, not a live scanner invocation. Today's Explore veto
prevents the first request from reaching OpenCode. General can miss a denial.

Stop here. Resume when the host can check a shell invocation in its actual
session, role, shell and working directory without spawning it, including
external directory checks, saved scopes and fallback for unscannable input.
Then verify CLI mediation separately. No partial rollout.
