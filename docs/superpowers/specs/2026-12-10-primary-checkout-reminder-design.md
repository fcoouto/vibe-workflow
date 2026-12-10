# Primary checkout note on the first edit

## Intent

With the git workflow on, the rule is "never touch the primary checkout; do all task
work in a worktree". Today the agent hears it only at three moments: when
`using-git-worktrees` loads, when it reads `vibe-pull-requests`, or after a
`git checkout`/`git switch` moves the primary checkout off `main`.

On 2026-12-10 a `same-voice` session started in the primary checkout with a bug
report, loaded only `systematic-debugging`, and edited ten files on `main`. None of
the three moments happened, so no reminder reached it. Its first change was an `edit`
call; a note there would have stopped the other edits.

Some work in the primary checkout is legitimate: the user asking for it, the
fast-forward after an agent merge, worktree cleanup, and reports and archives written
by the plugin's scripts. The reminder must not fight those, and must not nag.

## Goals

- The first completed file edit a session makes inside a project's primary checkout,
  with that project's git workflow on, gets one `vibe-workflow:` note appended to its
  tool result.
- That session gets no second note from this trigger.

## Non-goals

- No blocking and no permission prompt.
- No standing system-prompt line (considered first, then replaced: it needed wording
  exceptions for the plugin's own primary-checkout steps and repeats every request).
- No `AGENTS.md` writes, no new setting or onboarding question, no upstream change.
- File writes made through the shell (`cat >>`, `sed -i`, scripts) are not detected.
- No change to `scripts/live_check.py`: its shell probe already proves the
  `execute.after` path this note uses.

## Anti-goals

- A note on read-only work, on the plugin's own shell-run primary-checkout steps, or
  in a worktree.
- More than one note per session from this trigger, apart from a plugin restart.
- A slow or failing read that breaks or noticeably delays the tool result.

## Approaches

1. **Note on the first file edit, once per session (chosen by the user).** Reuses the
   existing `execute.after` hook and `appendNote`. Legitimate primary-checkout steps
   run through the shell or the worktree tool, so they never trigger it; an explicit
   user request is honored by the note's override sentence without repeated nagging.
   Costs nothing until an edit happens. Fires one edit late, so the note says how to
   recover.
2. Standing line in the `context` hook. Arrives before the first edit, but repeats on
   every request and needed exceptions for cleanup, fast-forward and scripts.
   Replaced.
3. Permission `evaluate` hook asking before edits. Declined: changes the advisory
   stance, and shell writes bypass it.
4. `session.instructions.entry`, a first-message note, or an `AGENTS.md` line:
   experimental API, lost at compaction, or touches user files.

## Behavior

- Trigger: `execute.after` with `status === "completed"` and tool `edit`, `write` or
  `patch`. Failed calls changed nothing and get no note.
- Edited paths: `input.path` for `edit` and `write`; for `patch`, every
  `*** Add File:`, `*** Update File:`, `*** Delete File:` and `*** Move to:` path in
  `input.patchText`. Relative paths resolve against the session's directory (the
  plugin location when the session cannot be read).
- Condition, all of:
  - the session has not had this note yet;
  - the project's `git_workflow` state is `on`;
  - at least one edited path lies in a checkout whose top folder is the project's
    primary checkout (for a new or deleted file, its nearest existing parent folder
    decides). A linked worktree, another repository or a path outside Git does not
    count.
- The note, exactly, with `<path>` the primary checkout's absolute path:

  > vibe-workflow: you just changed a file in the primary checkout (`<path>`). Your human
  > partner's declared preference, set during onboarding: do task work in a worktree,
  > never in the primary checkout. Create a worktree, move this session into it, redo
  > this change there, and undo only your own edit here. Never discard changes you did
  > not make; if the checkout had other changes, tell your human partner. An explicit
  > request from your human partner in this session overrides this.

- Once per session: the session is remembered only when the note is actually
  appended. Memory is in-process and bounded, so a plugin restart may warn once more.
  Subagent sessions are separate sessions and get their own single note.
- Fail-silent: any error or a read slower than a short deadline gives no note, and
  the session stays un-warned so a later edit can still get it. The hook never throws.

## Constraints

- Advisory only; never blocks.
- Smallest change: reuse `registerAdvice`'s `execute.after` hook, `appendNote`, the
  git-workflow settings read and `defaultCheckout`.
- Skill files never mention superpowers.
- The injected notes change, so `scripts/live_check.py --injection` runs as
  `AGENTS.md` requires.

## Left to the builder

- The module's name and shape under `src/`, the deadline value, cache bounds and test
  fixtures; `docs/development.md` and `PRODUCT.md` wording.

## Unverified until checked live

- That an agent receiving the note moves to a worktree and carries its change over.
- The exact tool names and input fields on every OpenCode V2 client; `edit`/`write`
  with `path` and `patch` with `patchText` are taken from this machine's session
  records.
