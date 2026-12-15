# Vibe Agent launches in Quiet

The approved direct `task` adapter gives OpenCode Desktop 2.5.1 a native
Started or Updated row under Subagents, with Notices and Other tools hidden.
OpenCode shows the call while approval is pending. Rejection becomes a failed
row. A dispatched turn gets one separate outcome, linked on successful import.

## Approaches

Ordinary launch notices require changing Quiet. Synthetic subagent notices
render as outcomes. Code Mode can also turn a launch into another completion.
Use a direct `task` tool only when the name is free. Keep `agy_subagent` for
compatibility. Never replace native `subagent` or modify Desktop.

## Implementation choices

Keep the AGY runner identity, consent, permissions, session ownership, read-only
mode and ratings. Use `agent: "Vibe"` and a public description. The direct
adapter can wait for the existing bounded snapshot handoff to return a verified
OpenCode `sessionID` for a follow-up. Resolve that ID only within AGY's existing
session records. Never run the snapshot. Without an imported child, use the
original `session_id` with the fallback tool. Keep its nonblocking behavior.
