# Title Sync: a task follows its design and plan into a worktree

**Status: reverted (2026-12-10).** Shipped in #451, then removed in favour of prevention: the primary checkout
reminder (`feat/primary-checkout-reminder`) puts a note on the edit tools while a chat sits in the primary checkout,
telling the agent to create a worktree and move the chat there before it edits. When the agent follows it, the design
is written in the worktree and the task binds there, so nothing needs to follow it. The follow logic (about 90 lines
that inferred which worktree owned the task's files, with five review-found edge cases) only helped when the agent
ignored that rule, and the approaches below never weighed that cost against prevention. Accepted consequence: if an
agent still writes the design in the primary checkout and works elsewhere, the meter stays at "work started" for that
task. Revisit only if that happens in practice despite the reminder.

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
- **Find:** `git worktree list --porcelain -z` in `task.top`. The task's own checkout must be listed on the default
  branch (a detached or missing checkout never moves). A candidate is another listed worktree on its own branch (not
  detached, not the default branch; at most 32 entries are looked at). A candidate **owns** a task file (spec or plan,
  at the same path relative to the top) when it holds that file and the **local** default branch either lacks the path
  (`git rev-parse --verify <main>:<path>`) or has different content (`git hash-object` in the candidate). An inherited
  copy therefore never counts, even when local `main` is ahead of `origin/main`. A failed hash read adopts nothing.
- **Adopt only one:** exactly one owning candidate moves the task; none or several leave it as today.
- **Move:** `top` becomes the candidate; only the files it owns are re-based (the same relative paths); a file it does
  not own keeps its path, as the existing plan adoption already allows. `remembered`/`seen` reset as the existing
  adopt does. Cells, slug, topic, `fresh`, `silenced` and `bound` are kept, so the meter never goes down. In `record()`
  the candidate's branch is then remembered; in `evaluate` the facts are read again for the new top before cells are
  computed. Step progress picks up the new plan path at the next turn start (`resetProgress`).
- **Same document:** a later spec write at the same relative path in another checkout of the same repository
  (`commonDir` equal) is the same spec, not a new task, so writing the spec again in the old checkout keeps the moved
  task.
- **Fencing:** the same `current`/entry/task identity checks as the surrounding code, before the move and the save.
- **Cost:** one local `git worktree list` and at most two `rev-parse` reads per stuck evaluation or recording
  command, plus one `hash-object` per worktree that holds a file also on the default branch. No `gh` call is added (the existing PR lookup then runs for the found branch). No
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

## Review

One independent design review (another lab, planning level). Accepted: inherited files matched through `origin/main`
(now compared with the local default branch by content), the recording gate (the task's checkout must be listed on the
default branch), half-copied tasks (only owned files move), unreadable candidates (fail closed), and a later spec write
in the old checkout resetting the task (same-document rule). Recorded as limits: a worktree created, merged and
removed before any trigger (a push from the root session is the reliable trigger; subagent pushes stay a non-goal), and
a task that legitimately lives on the default branch pays the worktree listing at each turn end until it has a
remembered branch.

## Changes

- `src/session-titles.js`: the search and move, used by `record()` and the turn-end `evaluate`.
- `src/session-facts.js`: a small `worktreesOf({ top, run })` reader for `git worktree list --porcelain -z`.
- `tests/plugin/session-titles.test.js`: a task bound in the primary, with the files copied to one worktree, reaches
  3, 4 and 5 cells through turn ends, push, PR and cleanup; an inherited copy, two owners, a default-branch worktree
  or a detached task checkout adopt nothing; an owned file moves while an inherited one stays, and a later spec write
  in the old checkout keeps the task; a task on a feature branch or with a remembered branch lists no worktrees.

## Validation

Unit tests, full gates, then a live lab: a throwaway clone with a linked worktree; one chat writes a design and plan in
the primary, copies them into the worktree on a feature branch with a shell `cp`, commits there, and ends the turn. The
title must then show the plan's progress (not stay at `▰▰▱▱▱`), and the stored task must point at the worktree.
