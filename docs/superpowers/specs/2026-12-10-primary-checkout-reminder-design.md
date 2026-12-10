# Primary checkout reminder

## Intent

With the git workflow on, the rule is "never touch the primary checkout; do all task
work in a worktree". Today the agent hears it only at three moments: when
`using-git-worktrees` loads, when it reads `vibe-pull-requests`, or after a
`git checkout`/`git switch` moves the primary checkout off `main`.

On 2026-12-10 a `same-voice` session started in the primary checkout with a bug
report, loaded only `systematic-debugging`, and edited ten files on `main`. None of
the three moments happened, so no reminder reached it. The reminder must be in place
before the first edit, whatever path the session takes.

## Goals

- While a session's directory is inside a project's primary checkout and that
  project's git workflow is on, every agent-loop model request carries one standing
  `vibe-workflow:` line in its system instructions.
- The line disappears once the session moves to a worktree, or when the setting is
  off, skipped, not onboarded or invalid.

## Non-goals

- No blocking and no permission prompt (the `evaluate` hook was offered and declined).
- No `AGENTS.md` writes, no new setting or onboarding question, no upstream change.
- No change to the existing skill-load and shell-command notes.

## Anti-goals

- A line in sessions that are already in a worktree, or in projects without the git
  workflow on.
- A failing or slow settings or Git read that delays or breaks the model request.

## Approaches

1. **Standing line in the `context` hook (chosen).** The hook already exists
   (`index.js`). It is in place before the first edit, survives compaction, clears
   itself after the session moves, and needs no stored state. It costs one sentence
   per request, only in primary-checkout sessions.
2. Permission `evaluate` hook asking before edits in the primary checkout. Real
   backstop, but shell writes bypass it and it changes the plugin's advisory stance.
   Declined by the user.
3. `session.instructions.entry`: fits, but the API is experimental and needs put and
   remove lifecycle code.
4. Note on the session's first user message: lost at compaction, fires in read-only
   sessions too.
5. `AGENTS.md` line written during onboarding: touches user files; rejected on
   2026-11-20 and again now.

This reverses the 2026-11-20 worktree-consent spec's non-goal "No standing
system-prompt line": that spec covered only sessions that load `using-git-worktrees`,
and the cost is now limited to primary-checkout sessions.

## Behavior

- Trigger: the existing `context` hook (agent loop, including tool continuations).
  Compaction, title and generate requests get nothing.
- Condition, all of:
  - the session's own directory (from the session, not the plugin location) resolves
    to a Git checkout whose top folder is the project's primary checkout, not a
    linked worktree; a subfolder of the primary checkout counts;
  - the project's `git_workflow` state is `on`.
- The line, exactly, with `<path>` the primary checkout's absolute path:

  > vibe-workflow: this session is in the primary checkout (`<path>`). Your human
  > partner's declared preference, set during onboarding: do task work in a worktree,
  > never in the primary checkout. Before you create, edit or delete any file, create
  > a worktree and move this session into it, without asking for consent. Reading
  > files and answering questions here is fine. If the primary checkout already has
  > changes you did not make, tell your human partner and change nothing. An explicit
  > request from your human partner in this session overrides this.

- Pushed at most once per request: if the host hands back a system list that already
  holds the line, it is not added again.
- Fail-silent: any error or timeout gives no line; the hook never throws and never
  delays the request beyond a short bound.
- Child sessions in the primary checkout get the line too.

## Constraints

- Advisory only; never blocks.
- Smallest change: reuse the existing `context` hook, the git-workflow settings read
  and the existing checkout helper.
- Skill files never mention superpowers.
- The injected notes change, so `scripts/live_check.py --injection` runs as
  `AGENTS.md` requires.

## Left to the builder

- Where the condition and line live (a small `src/` module or an existing one).
- Caching of the session directory and checkout facts, as long as the line clears
  within one request after a session move or a settings change.
- Test fixtures; `docs/development.md` and `PRODUCT.md` wording.

## Unverified until checked live

- That the session's directory read returns the new directory right after a move.
- That an agent receiving the line creates a worktree before its first edit.
