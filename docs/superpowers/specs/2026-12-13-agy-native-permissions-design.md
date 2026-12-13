# OpenCode decisions for AGY subagents

## Intent and approaches

The two failed implementation turns in Automatic posting were edits of one
file with two or three replacements. The plugin refused the `Edits` array
before OpenCode saw it. The user chose native OpenCode decisions for supported
forwarded actions. A batch-only patch leaves other local vetoes in place.
Unrestricted CLI approval loses explicit OpenCode denials.

## Contract

- On each launch or resume check the caller's `subagent` permission for the
  native role (`general`, or `explore` for read-only). Remove the redundant
  runner requirement for ordinary role allowlists. Honor explicit runner
  restrictions. Use the role, original session and source for each action.
  Let OpenCode manage saved approvals with its native scopes. Only
  reply `allow_once` to ACP, never after cancellation or a changed target.
- Translate known tool identities and structured inputs, including single
  and batch text edits, writes, moves, deletes, reads, grep/glob, web
  queries and fetches, and shell. Validate the resource, not the contents
  of edits. Never ignore additional targets or infer authority from a title.
  Keep malformed, ambiguous and unknown requests closed. Report the reason
  and operation without including raw arguments or private text.
- Resolve paths relative to the AGY working directory, including legitimate
  parent paths and links. Cover both named and resolved resources, both
  ends of moves and all locations. Check `external_directory` before access
  outside the session and its non-root worktree. Recheck after approval.
  Keep the AGY session root bound to the caller: changing it would grant
  automatic workspace reads that the bridge cannot intercept.
- Forward the actual command and check explicit external working directories.
  OpenCode 2.3.2 exposes permission assertions but not its shell scanner.
  Do not invent a shell parser or claim scanner parity. CLI actions without
  an ACP request remain outside the bridge.
- Preserve ownership, sandboxed read-only reviews, cancellation, timeout,
  quota handling and lifecycle notices. Remove fallback auto-approval when
  the host is missing. No config, routing or release changes.

## Review decisions

Use the caller's effective agent and session rules to identify explicit
runner restrictions, leaving the decision to `permission.assert`. If rules
are unavailable, keep both launch targets. Match OpenCode 2.3.2 `save` scopes:
role for launch, `*` per file, search or web action, and the enclosing project
or directory for external access, including `/*` at root. Do not propose
shell prefixes without the scanner. Check grep/glob patterns and web URLs/queries as native
resources. Use `location.project.directory` only for the matching session
location. Compare the entire path decision again after approval, including
targets not yet created. This cannot lock a file across process boundaries.
Keep review mode offline and restricted. Return sanitized permission details
on failed turns without changing successful replies.

## Proof

Exercise both reported batch sizes and host allow, ask, deny, saved approval,
path changes, incomplete requests, cancellation and read-only restrictions
through synthetic ACP. Check the package and plugin callers. Require independent
behavior and security review. No live model or installation needed for tests.
