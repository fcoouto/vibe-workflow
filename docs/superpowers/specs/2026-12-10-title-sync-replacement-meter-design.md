# Title Sync: show a replacement task's meter as soon as it binds

## Problem

In one chat, the user delivered "home foundation", then started "flow foundation" in the same turn: cleanup, a
design, a plan and three approval questions, all answered through the question tool, so no turn ever ended. The
plugin bound the new task correctly (stored record: new spec and plan, `cells: 1`, `fresh: true`, `last: null`,
`resetFrom: "￻▰▰▰▰▱ home foundation"`). But while the user was asked to approve the plan, the chat list still showed
`￻▰▰▰▰▱ home foundation`: the old topic, four bars, and no `WAITING`.

Cause: a task stays `fresh` until a turn ends, and nothing writes a title for a fresh task. `relabel` skips it
(`src/session-titles.js`, the `task.fresh` checks), and so does `evaluate` at a turn start. The earlier gaps design
made this explicit ("which also covers a replacement task bound in the current turn"), and the test
"no request label before the first meter or for a task bound this turn" checks it. With the question tool, one turn
can carry a whole task, so the stale title can last until the task is done.

The rule exists for one reason (gaps design, anti-goals): during a new session's first turn OpenCode writes its own
title, and a plugin write that lands first would later read as the user removing the prefix. That race cannot happen
when the current title is already a meter this plugin wrote.

## Goal

When a spec or plan write starts a new task and the session's current title is still a meter this plugin wrote, show
the new task's first meter right away: `compose(slug, 1, waiting)`, with `WAITING` when a request is open. From then
on the task is no longer fresh, so approval questions add and remove `WAITING` as they do for any task.

## Design

- Trigger: `bind` replaces or starts a task (today's triggers, unchanged), the title it read starts with the mark
  and matches `PREFIX`, and either a previous task was known (memory or storage) or that title is a finished
  five-cell meter. A live 1–4 cell meter with no known task may be a task whose record was evicted or lost; resetting
  it to one cell mid-turn would make cells go down, so it keeps today's turn-end timing.
- A child's spec write reads the root's title again on the root's queue before binding, so a title another queued
  job changed is not stored as the stale `resetFrom` (which would skip the early write and silence the task).
- After the bind is saved, queue one job on the session's own queue (not awaited by the tool hook). It reads the
  session again and writes only when all hold: Title Sync is on, this copy owns the session, the admission is
  current, the entry and task are unchanged, the task is still fresh, and the title still equals `task.resetFrom`
  (no rename since the bind; a rename keeps today's handling at turn end).
- The write is `compose(task.slug, 1, open requests > 0)`. On success, the same bookkeeping as a turn-end first meter:
  `fresh = false`, drop `resetFrom`, set `last`, clear the sent-title receipt, save.
- If the write lands but its bookkeeping is lost (a move or restart before the save), the stored task is still fresh
  with the old `resetFrom`. At the turn end, a title that is exactly this task's first meter (`compose(slug, 1, ±)`)
  counts as the plugin's own write, not a rename, so the task is not silenced.
- An open request makes the first meter show `WAITING`, whichever task raised it: it is open, and `relabel` uses the
  same rule. A missed reply keeps `WAITING` until the next turn boundary, as the gaps design already accepts.
- A rename racing the write behaves like every other plugin write: one landing before the re-read wins; one landing
  between the read and the write is overwritten (the window of one session read).
- No git or `gh` reads, no timers, no polling. One session read and at most one title write per new task.
- Everything else keeps today's timing: a brand-new session's first task, and a replacement whose old title is not a
  plugin meter (user renamed or removed the bar), still get their first meter at turn end.

## Approaches

- **Chosen: write the first meter at bind when the title is already ours.** Fixes the topic, the bar count and
  `WAITING` from the moment the new task exists. Cheap; keeps the anti-goal intact.
- Evaluate fully on every answered request (git and `gh` reads): also shows a delivered task's five bars mid-turn,
  but adds reads to every answer and breaks the rule that request labels never read git or `gh`.
- Lift the fresh rule for request labels only: shows `WAITING` with the old topic and four bars, which is still wrong.

## Non-goals

- Cell progress during a single long turn (steps advance a task only after its first turn end builds its progress
  state). Same family of issue; separate change if wanted.
- Showing five bars for a task delivered mid-turn and immediately replaced.
- Early writes for titles the plugin does not own.

## Changes

- `src/session-titles.js`: the bind-time first meter described above.
- `tests/plugin/session-titles.test.js`: replace the second half of "no request label before the first meter or for
  a task bound this turn" with tests: a replacement shows its first meter at bind; an open request at that point shows
  `WAITING`; a later request labels it; a rename after the bind is honored; a non-meter old title waits for turn end;
  a brand-new session's first task still writes nothing during its first turn.
- Spec sentences that state the old rule: `2026-11-25-title-sync-gaps-design.md` (relabel bullet) and
  `2026-11-25-title-sync-follow-up-design.md` ("Keep the existing first-meter timing").

## Review

One independent design review (another lab, planning level). Accepted and folded in above: lost bookkeeping after a
move or restart, a child bind's stale root title, an evicted record's live meter, and the amended spec lines.
Rejected: clearing open requests at bind (an open request is still open). The reviewer expected two existing tests
(rename before the new meter; sent replacement after off-on) to break; both still pass unchanged.

## Validation

Unit tests as above, the full gates, then a live check in a throwaway clone: one session gets a meter for task A,
then in a single turn writes task B's spec and asks a question; while the question is open, the title must read
`￻▰▱▱▱▱ WAITING · <task B>`.
