# Native question tool for coordinator decisions

When a Vibe Workflow coordinator needs a user decision, clarification, or approval and the client provides a native question tool, it must ask with that tool and wait for the user’s answer. Chat remains available for context and status. This requirement does not add approval steps or override choices the user already made.

## Approaches

- **Workflow-wide (approved):** Reuse the skill registration and guidance paths to teach the rule. Make it explicit in worktree cleanup, where decisions apply to exact files or folders.
- **Cleanup only:** This fixes the reported example but leaves the same chat prompt possible in planning or another workflow.

## Cleanup

Show the affected worktree and the exact paths or manifest entries covered by each question. Offer only the choices the existing cleanup rules permit, including keeping the worktree. Explain that Discard permanently deletes the selected path after the merge. A missing, cancelled, or unclear answer is not approval. If the native question tool cannot collect a cleanup decision, report the blocker in chat and leave the worktree in place.

Keep the existing readiness gate, post-merge checks, archive and discard commands, and no-question rule for sweeping older worktrees. This change is model guidance only.
