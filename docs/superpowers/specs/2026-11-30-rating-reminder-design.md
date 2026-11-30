# Rating reminder when a picked subagent finishes

Date: 30 November 2026. Status: short design for the user's approval.

## Intent

Smart Router learns from feedback cards, and a card exists only when the coordinator rates a
finished subagent. Today the only prompt is `feedback_hint` in the pick answer ("After the
subagent reports, you may rate its work..."), which arrives before the work starts and is easy
to lose in a long session. The user wants one reminder, at the moment a picked subagent
finishes, so the workflow improves with use. It replaces the pick-time hint. Qualify it with a
real live call before merging; no release (it ships with the README Smart Router GIF).

## Goals, non-goals

- Goal: once a rateable pick's subagent finishes, the coordinator sees, on every later step until
  it rates or the pick expires, a line naming that pick.
- Goal: remove `feedback_hint` from pick answers (one reminder, not two).
- Non-goals: no new message or turn in the session, no extra model call, no rating by the plugin,
  no change to how cards are scored, no release.
- Anti-goal: a reminder for a pick that is not rateable, already rated, expired, or from another
  session.

## Approaches

1. **A line on the rating tool's `pick_id` parameter description, through the `context` hook
   (chosen by the user).** Seen on every step, including steps with no tool call; same channel and
   reasons as the subagent model note (`docs/superpowers/specs/2026-11-22-subagent-model-note-design.md`:
   the `claude-agent` bridge passes input schemas whole).
2. A note on the coordinator's next tool result (rejected): never shown when the coordinator answers
   a background result without calling a tool.

## Design

- **Dispatch link.** The existing `execute.after` path sees each `subagent` tool call. When its input
  `model` (without `#variant`) is in the `refs` of a rateable, unrated pick in the same session's book,
  and the result names the child session (`sessionID: ses_...`), record child → pick for the newest such
  pick. One child per pick; a later dispatch of the same model links the next unlinked pick.
- **Finish.** Subscribe to `session.execution.succeeded` and `session.execution.failed`, the events Title
  Sync uses (`src/session-titles.js`). When a linked child's run ends, mark its pick ready.
- **Reminder.** In the `context` hook, when the event's `sessionID` has ready, unrated, unexpired picks,
  append to the `subagent` tool's `model` parameter description, after the subagent model note, one line, newest first, at most 3:
  `vibe-workflow: ready to rate: <pick_id> (<model_ref>, <work_kind>)[; ...]. Rate each finished subagent's
  work once with smart_router_feedback.` Strip the previous line before deciding, as `noteModel` does, so it
  never duplicates and disappears when nothing is pending.
- **Clearing.** A successful card, an `ignored`/`refused` answer for that pick, expiry (`PICK_TTL_MS`),
  Smart Router turning off (`forgetOff`) or the parent session being deleted removes it.
- **Bounds.** Links and ready marks live in memory with the existing caps (`MAX_PICKS`,
  `MAX_NOTICE_SESSIONS`); a restart forgets them (the pick itself stays rateable through storage; only the
  reminder is lost). Every hook stays fail-silent.
- **Removal.** `FEEDBACK_HINT` and the `feedback_hint` field go; `pick_id` stays in the answer.
- **Docs.** `docs/development.md` records the reminder and the live result; README waits for the GIF work.

## Qualification (before merge, authorized by the user)

- Unit tests: link, finish, reminder text, clearing paths, other-session isolation, unrateable picks, the
  hint's removal, fail-silent hooks.
- `python3 -B scripts/live_check.py --injection` (pre-authorized: injected notes change).
- One live run with Smart Router on: the agent picks, dispatches a subagent with the pick's `model_ref`,
  waits for it to finish, then quotes the `pick_id` parameter description; pass when the line names that
  pick, and when a rating then removes it.

## Left to the builder

- Where the code lives (`index.js` beside the picks, or a small `src/` module if it grows).
- Test fixture shapes for the host events.

## Amendment (30 November 2026, user decision)

The first live run failed: the coordinator reached `smart_router_feedback` through Code Mode, whose
catalog signature does not carry the per-step edit to its `pick_id` description. The user moved the line
to the `subagent` tool's `model` parameter description (a direct tool), after the subagent model note:
the channel `scripts/live_check.py --injection` proves on every run.
