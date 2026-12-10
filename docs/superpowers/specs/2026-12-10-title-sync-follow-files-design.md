# Title Sync: a task follows its design and plan into a worktree

## Problem

In one chat the agent wrote a design and a plan with the write tool in the primary checkout (on `main`), created a
linked worktree, copied both files into it with `cp` in a shell command, and did all the work there with `cd <worktree>;`
in every command: commits, push, pull request, merge, cleanup. The chat itself never moved. The meter stayed at
`▰▰▱▱▱` (work started) to the end. The stored record: `top` is the primary checkout, `branch: "main"`,
`remembered: null`, `seen: null`, plan read `ENOENT`.

Cause: a task is bound to the checkout where its spec was written. The only rule that moves it is a **write-tool**
plan write in another checkout of the same repository (`adopt` in `bind`). Here nothing triggered it:

- The files reached the worktree through the shell, which the plugin does not watch.
- At push, PR create and PR merge, `record()` asks `branchOf(task.top)`, which is the primary's default branch, so it
  returns `null` and no branch is remembered. Turn-end facts read the primary too (`branch: main`, no PR lookup).
- The task can therefore never reach 3–5 cells, whatever happens in the worktree.

## Goal

When a task's checkout is on the default branch, find the one linked worktree that carries the task's design or plan
on its own branch, and move the task there, so the branch is remembered at push time and the turn end reads the right
facts: plan progress, the pull request, and cleanup.

## Design

- **When:** in `record()` (push, PR create, PR merge commands of the root session) when `branchOf(task.top)` is `null`;
  and at a turn-end `evaluate` when the facts read for `task.top` show it exists on the default branch
  (`branch === base` without `origin/`) and the task has no `remembered` branch. Nothing runs for a task on a feature
  branch, so ordinary tasks pay nothing.
- **Find:** `git worktree list --porcelain` in `task.top` (same repository by construction). A candidate is a listed
  worktree other than `task.top`, on a branch (not detached, not the default branch), where the task's spec or plan,
  at the same path relative to the top, exists **and** belongs to that branch: `readFacts({ localOnly: true })` for the
  candidate lists the path in `changed` (changed since the merge base, or untracked). A file merely inherited from the
  default branch does not count, so unrelated worktrees never match.
- **Adopt only one:** exactly one candidate moves the task; none or several leave it as today.
- **Move:** `top` becomes the candidate, `spec` and `plan` are re-based to it (the same relative paths), and
  `remembered`/`seen` reset as the existing adopt does. Cells, slug, topic, `fresh`, `silenced` and `bound` are kept,
  so the meter never goes down. In `record()` the candidate's branch is then remembered as today; in `evaluate` the
  facts are read again for the new top before cells are computed.
- **Fencing:** the same `current`/entry/task identity checks as the surrounding code, before the move and the save.
- **Cost:** one local `git worktree list` per stuck evaluation or recording command, plus one local facts read per
  worktree that holds the file. No `gh` call is added (the existing PR lookup then runs for the found branch). No
  timers, no polling.

## Approaches

- **Chosen: the task follows its files.** Works however the files reached the worktree (shell copy, commit, checkout)
  and whether or not the chat moves. Uses only local git reads, and only for a stuck task.
- Parse `cd <dir>` or `git -C <dir>` out of shell commands: fragile (quoting, subshells, variables like `$W`) and
  misses commands that use a different form.
- Adopt on `session.moved` only: does not help here (the chat never moved), and the stored task still points at the old
  checkout after a move.
- Only tell agents to create the worktree before writing the design: helps future chats but leaves the meter wrong
  whenever an agent does not follow it.

## Non-goals

- Mid-turn cell progress from step events whose files lie in another checkout than the session's folder.
- Pushes made by subagent sessions (`record()` handles the root's own commands, as today).
- Changing skills or injected notes.

## Changes

- `src/session-titles.js`: the search and move, used by `record()` and the turn-end `evaluate`.
- `src/session-facts.js`: a small `worktreesOf({ top, run })` reader for `git worktree list --porcelain`, if no
  existing helper fits.
- `tests/plugin/session-titles.test.js`: a task bound in the primary, with the files copied to one worktree, reaches
  4 then 5 cells through push, PR and cleanup; an inherited copy of the spec in another worktree does not match; two
  matching worktrees adopt nothing; a task on a feature branch runs no worktree listing.

## Validation

Unit tests, full gates, then a live lab: a throwaway clone with a linked worktree; one chat writes a design and plan in
the primary, copies them into the worktree on a feature branch with a shell `cp`, commits there, and ends the turn. The
title must then show the plan's progress (not stay at `▰▰▱▱▱`), and the stored task must point at the worktree.
