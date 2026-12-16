# Antigravity CLI: explain invalid read paths

In a linked worktree, AGY requested `.git/HEAD` but `.git` was a file.
Vibe returned `agy_permission_invalid` before OpenCode could decide.

## One change

When the initial read path walk fails with `ENOTDIR`, add one field to
the existing failure result:

```json
{
  "error": "agy_permission_invalid",
  "operation": "read",
  "reason": "path_component_not_directory"
}
```

Keep the reason attached to the refusal already reported. Never include
the path or raw exception. Preserve permission decisions and all other
results. The filesystem error explains the failure without Git-specific
rules, extra probes or prompt changes.

## Proof

Use the existing synthetic ACP tests. Reading beneath a regular file must
return the reason without calling OpenCode. A malformed request, a real
permission denial and a successful read must retain their current results.
