# Primary checkout note on the edit tools

## Intent

With the git workflow on, the rule is "never touch the primary checkout; do all task
work in a worktree". Today the agent hears it only at three moments: when
`using-git-worktrees` loads, when it reads `vibe-pull-requests`, or after a
`git checkout`/`git switch` moves the primary checkout off `main`.

On 2026-12-10 a `same-voice` session started in the primary checkout with a bug
report, loaded only `systematic-debugging`, and edited ten files on `main`. None of
the three moments happened, so no reminder reached it.

The reminder must reach the agent before its first edit, and must not fight
legitimate primary-checkout work: the user asking for it, the fast-forward after an
agent merge, worktree cleanup, and reports and archives written by the plugin's
scripts.

## Goals

- While a session's directory is inside a project's primary checkout and that
  project's git workflow is on, the `edit`, `write` and `patch` tool descriptions
  sent with each agent-loop request carry one `vibe-workflow:` note.
- The note is gone from the next request once the session moves to a worktree, or
  when the setting is off, skipped, not onboarded or invalid.
- Subagent sessions get a variant that tells them to report to their parent instead
  of creating worktrees.
- `scripts/live_check.py --injection` proves the note reaches the model.

## Non-goals

- No blocking and no permission prompt.
- No note on shell, read or any other tool: the plugin's own primary-checkout steps
  run through the shell or the worktree tool, so they never see it.
- No detection of file writes made through the shell; this is a reminder, not a
  guard.
- No new setting or onboarding question. A separate opt-out from the worktree rule
  (keeping pull request guidance) is a possible follow-up, not part of this change.
- No `AGENTS.md` writes, no upstream change.

## Anti-goals

- The note in sessions already in a worktree, or in projects without the git
  workflow on.
- A note that tells the agent to undo or discard anything.
- A failing or slow read that breaks or noticeably delays the model request.
- A stale note left on a tool description after the condition stops holding.

## Approaches

1. **Note on the edit tools' descriptions, before the edit (chosen).** The `context`
   hook already rewrites tool descriptions per request (`noteModel`,
   `noteFrontendSkills`). The agent reads the note exactly when it is about to edit,
   nothing has changed yet, and no exception wording is needed for shell-run steps.
   Stateless: no per-session memory, so plugin copies per folder and restarts do not
   matter. Cost: one note per request while the session sits in the primary checkout.
2. Note appended to the first edit's result, once per session. Chosen first, then
   dropped after an independent review (2026-12-10) found: the file has already
   changed, and a `write` overwrite or `patch` delete cannot be undone by an edit;
   "undo your own edit" invites `git checkout --` over the user's own changes; the
   per-folder plugin copies each keep their own memory, so the instructed undo in
   the primary checkout would re-trigger the note from the worktree's copy; several
   edits in one turn all land before the note; subagents fan out into separate
   worktrees.
3. A standing system-prompt line. Reaches the agent first, but needs exception
   wording for cleanup, fast-forward and scripts, because it applies to every
   action.
4. Permission `evaluate` hook asking before edits: changes the advisory stance,
   declined. `session.instructions.entry`, a first-message note, or an `AGENTS.md`
   line: experimental API, lost at compaction, or touches user files.

## Behavior

- Trigger: the existing `context` hook, agent loop only. Compaction, title and
  generate requests are untouched.
- Tools: the entries `edit`, `write` and `patch` in `event.tools`, when present with a
  string (or missing) `description`. Others are left alone.
- Condition, in this order, stopping at the first that fails:
  1. the project's `git_workflow` state is `on`, with a `project` path;
  2. the session's directory (from the session record) resolves to a checkout whose
     top folder is that `project` path; a subfolder counts; a linked worktree,
     another repository or a path outside Git does not.
- Note for a top-level session, exactly, with `<path>` the primary checkout's
  absolute path:

  > vibe-workflow: this session is in the primary checkout (`<path>`). Your human
  > partner's declared preference, set during onboarding: do task work in a worktree,
  > never in the primary checkout. Before you use this tool for task work, create a
  > worktree with `worktree_create`, then move this session there with `session.move`
  > in a call of its own; the move applies after that call returns. Untracked files
  > such as `.env` and installed dependencies are not copied. If those tools are
  > unavailable, ask your human partner. An explicit request from your human partner
  > in this session overrides this.

- Note for a session with a parent (a subagent), exactly:

  > vibe-workflow: this session is in the primary checkout (`<path>`) and is a
  > subagent. Do not create a worktree or move this session. Before you use this tool
  > for task work, stop and report to your parent session that it is in the primary
  > checkout, unless your instructions say to work here.

- Every request rebuilds each description the way `noteFrontendSkills` does: drop
  any paragraph that starts with `vibe-workflow: this session is in the primary
  checkout (`, then append the current note when the condition holds. A failed or
  timed-out decision still strips, so no stale note survives.
- Fail-silent with a short deadline; the hook never throws. The note is decided
  before any description is touched, then applied in one synchronous step.

## Constraints

- Advisory only; never blocks.
- Smallest change: reuse the `context` hook, the git-workflow settings read,
  `defaultCheckout` and the session read that `src/session-titles.js` uses.
- The note text never names superpowers.
- The injected notes change, so `scripts/live_check.py --injection` runs as
  `AGENTS.md` requires, and its description probe gains this note.

## Left to the builder

- The module's name under `src/`, the deadline value, caching of checkout tops, test
  fixtures, and `docs/development.md` and `PRODUCT.md` wording.

## Unverified until checked live

- That the `opencode run` session used by `--injection` exposes `edit`, `write` or
  `patch` to the model.
- That an agent reading the note creates a worktree before editing, and that a
  subagent reports instead of moving.
