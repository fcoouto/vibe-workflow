# Vibe Agent: let OpenCode decide each request

Keep **Vibe Agent** as the shared display name for external CLIs. The model
footer identifies the adapter. There is no new permission role. A change to
OpenCode's effective General or Explore rules should apply on the next
supported request, without a Vibe release.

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
  Require a supported host path for those checks before expanding Explore
  shell access. If unavailable, keep that operation blocked and report the
  gap. Do not implement a local scanner or change General's shell behavior.
- AGY can read workspace files without asking ([observed example](../../development.md#L996)).
  Keep sandbox and plan mode. A CLI-side block is a reported limitation,
  not a reason to block other mapped actions or relax the CLI. This scope
  covers forwarded requests only, not full CLI enforcement.

## First plan step: prove inheritance

Use isolated OpenCode rules and synthetic CLI requests, without inference.
Send the same mapped request under `allow`, `ask` and `deny`, changing only
OpenCode rules and letting OpenCode load them. Exercise both roles, a resumed
turn, a session override, a saved approval and a subsequent explicit denial.
Check the native decision, prompt count and actual reply to the CLI. Cover
web, external paths, a synthetic `.env.example` and a harmless shell command.
Verify that an unavailable role or host never grants execution.

Pass when changing the host rule alone changes the forwarded outcome on
the first request after OpenCode loads the rule. Include a compound command
and an inferred external directory to expose missing shell checks. Verify
that a denied second target prevents execution of the whole operation. Use
that invariant in regression tests, not today's default permission values.
Record any differences in resource extraction, session scope or autonomous CLI
behavior separately. Synthetic requests prove only the forwarded path. Do not
relax protections to make a test pass. No new settings, extra model calls,
custom permission engine or Desktop transcript changes.
