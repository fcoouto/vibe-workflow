# AGY subagents that survive an OpenCode restart

Date: 2026-12-17. Status: draft for the user's approval.

## Intent

An OpenCode update (2.6.0 → 2.6.1 on 17 December) restarted the server while two AGY review
tasks were running. Desktop showed both as "Stopped". OpenCode then continued the parent's turn,
the parent saw the interrupted calls, and it launched the same review again from scratch.

The user wants AGY subagents to behave like native OpenCode subagents here: a restart must not
lose or repeat the work, and the chat should look the same as with a native subagent.

### Why it happens

- An AGY run is one synchronous plugin tool call (`task` or `agy_subagent` in `index.js`
  `executeAgy`). The `agy acp` worker is a child process of the server. A restart kills both.
- The earlier "Package updates" support (`docs/development.md`) covers only a plugin update
  inside the same process. It says a full process restart is not covered. Nothing regressed.
- Native OpenCode 2.6 `subagent` returns at once and runs as a durable background job
  (`packages/core/src/session/subagent-job.ts`). After a restart, OpenCode rehydrates the job,
  continues the child's interrupted turn, and later wakes the parent with
  `<background-result kind="subagent" …>` (`subagent-completion.ts`).
- Plugins cannot register OpenCode jobs. They can call `ctx.session.synthetic`. With
  `resume` left on, OpenCode marks the message `wake_on_restart` and wakes the parent, replaying
  the wake after a crash (`session/synthetic.ts`). AGY reloads a session by ID in a new process
  (`session/load`, seen live on 14 December).

## Goals

- `task` and `agy_subagent` start AGY and return at once, like native `subagent`.
- The finished result reaches the parent as the same `<background-result kind="subagent">`
  message native subagents send, and it wakes the parent.
- After an OpenCode restart or crash, the new process continues each interrupted AGY turn in
  the same AGY session, then delivers its result. The parent does not repeat the work.
- Resuming an AGY session with the returned ID keeps working after a restart.

## Non-goals

- Linking the Desktop row to a transcript. That needs the GUI bridge ported to a Psychoscript
  `plugin.toml`, which is tracked separately.
- OpenCode's own `cancel` tool and job list. Plugins cannot add entries to them.
- Recovering when the whole machine or the AGY CLI loses the session history.

## Anti-goals

- Running the same AGY turn twice: in two processes at once, or again after its result was
  delivered.
- Taking over AGY work that another live OpenCode process on the same machine owns.
- Granting a recovered run any permission the original run did not have. Every tool request
  still goes through `ctx.permission.assert`, as today.
- Writing prompts, replies or credentials to disk.

## Approaches

1. **Recovery notice only.** Keep synchronous calls. After a restart, tell the parent the AGY
   session ID so it can resume. Simplest, but not seamless: the chat shows "Stopped", a notice
   and a new call.
2. **Synchronous calls plus automatic recovery.** After a restart, continue the turn and send
   the result as a background-result. But OpenCode also continues the parent, which sees a
   stopped call and may launch the work again. Duplicate runs.
3. **Background like native (chosen).** Calls return at once, and results arrive as
   background-results. A restart then never interrupts a call the parent waits on, so there is
   nothing to repeat. The new process continues the AGY turn. The user picked the most
   effective option over the simplest one.

## Design

### Launch (both tools)

`executeAgy` keeps every check it makes today, in the same order: enabled, input shape, session
lookup, depth limit, launch permission (`subagent` action, role resources). Then:

1. Open or load the AGY session and send `session/prompt`, exactly as `createAgySubagent.run`
   does today. Setup errors that happen before the prompt is sent are returned from the tool
   call, as today.
2. Once the prompt is sent (the existing `onSent` point), write the run record (below) and
   return the tool result at once:
   `{ status: "started", session_id, model_ref }`. For `task`, also return the metadata
   `{ runner: "agy_subagent" }`. The text tells the model the same thing native says: the
   subagent works in the background, and a `<background-result kind="subagent">` message
   arrives when it finishes.
3. The turn keeps running in the plugin. Its end goes through Delivery.

The tool descriptions say that calls return at once and results arrive later, as the native
`subagent` description does. `skills/vibe-council/references/procedure.md` and any other text
that expects a reply in the tool result change to match.

### Delivery

When the turn ends, the plugin calls `ctx.session.synthetic` on the parent with:

- `text`: `<background-result kind="subagent" state="<state>" description="<label>">`, then
  `AGY session_id: <id>` on its own line, then the reply (or the error code, hint, `model_ref`
  and `work_started`, as the tool result carries today), then `</background-result>`. Escape
  attributes and the body the way `BackgroundResult.render` does (builder: read it in the
  upstream source). There is **no `sessionID` attribute**: Desktop promotes that attribute, and
  `metadata.childID`, to a clickable OpenCode child session (`opencode-kit/src/model/notice.rs`
  `child`, `session-view/src/activity/events.rs`), and an AGY ID is not one. *(reviewer finding;
  my call)*
- `description`: the label;
- `metadata`: `{ source: "subagent", agent: "Vibe", state }`, as the current completion notice;
- `resume` left on, so the parent wakes and OpenCode replays the wake after a crash;
- `id`: a message ID fixed in the run record, in the format `SessionMessage.ID` accepts
  (builder: check the schema), so a replay admits the same message once. OpenCode rejects a
  duplicate ID with `SyntheticConflictError`; treat that as delivered.

States: `completed`, `error`, `cancelled`, as today. Before calling `synthetic`, the record is
marked `delivering`; it is removed once the message is admitted. Quota and access errors call
`onQuotaError` before delivery, as today, so Smart Router learns of them before the parent
wakes. `ROUTER_NOTE` stays unchanged if the error fields keep their names (a changed note needs
`live_check.py --injection`). The existing "Started/Updated Vibe Agent" notice for `agy_subagent` stays.
The final notice becomes this background-result.

Smart Router bookkeeping (`reminder.dispatched` / `reminder.finished`, `index.js` ~642) moves
from `execute.after` to launch and delivery, because `execute.after` now sees only `started`.

### Run record

One small JSON file per running turn, in the plugin's private state folder
(`agy-runs/<AGY session ID hash>.json`, mode 0600, written atomically). Fields:

- `v`, `pid` and process start identity of the owner, `created`, `state` (`running` or
  `delivering`)
- the `agy acp` worker's PID and process group (workers are spawned `detached`, so one can
  outlive the server)
- the original tool call's permission `source` (`messageID`, `id`), reused by a recovered run
  so its permission requests carry the same requester as the original *(reviewer finding)*
- parent session ID, owner scope (project, directory, workspace), `cwd`, `read_only`, `role`
- AGY session ID, model ref and effort, label, `nativeLaunch`
- the fixed delivery message ID

No prompt or reply text. The file is removed after delivery.

### Restart recovery

At plugin setup, after the AGY runner is ready, the plugin reads `agy-runs/`. Each plugin
instance recovers only records whose scope matches its own location (`ctx.location`), because
OpenCode evaluates and saves permissions per location. A record waits until OpenCode loads that
location; after a restart that usually happens at once, because OpenCode continues interrupted
turns and Desktop reopens the session. *(reviewer finding; my call)* A record is
recovered only when its owner process is gone (no live process with that PID and start
identity). Records owned by a live process are left alone: that is another OpenCode, or the old
generation of a same-process plugin update, which keeps finishing its own turns. A record is
claimed atomically (rename to a claim name with the new PID) so two new processes cannot both
recover it.

For each claimed record:

1. Check the parent session still exists and has the same scope. If not, drop the record.
   If AGY is now disabled (consent off), deliver `state="error"` with the disabled answer and
   run nothing.
2. If the old `agy acp` worker is still alive, stop its process group first, so the same AGY
   session never runs in two workers. *(reviewer finding)*
3. Restore resume ownership for that AGY session in the shared session map.
4. A `delivering` record already finished its work, and only the delivery is in doubt. Load the
   session in plan mode and ask: "Repeat your final answer exactly. Do no other work." Deliver
   that with the record's message ID; a conflict means it was already delivered. This never
   repeats side effects. *(reviewer finding)*
5. Otherwise `session/load` the AGY session with the same `cwd` and mode, set the same model and effort,
   and send a continuation prompt, the counterpart of native `continued`: "OpenCode restarted
   and interrupted your previous turn. Continue the task from where you stopped and give your
   final answer." It runs under the same permission bridge, with the record's role and
   permission source.
6. Deliver the result as above, with the record's message ID.

ACP `session/load` replays the history as `session/update` notifications. If the replay holds
no user message, AGY did not keep the interrupted turn: send no continuation prompt. If the load
fails or the history is empty (AGY lost the session), deliver `state="error"` with `agy_restart_lost` and
the label, so the parent knows to start again. Each record gets at most one recovery attempt
per process start.

### Cancellation

Today a tool abort cancels the turn. After launch returns there is no tool signal. The turn is
cancelled when:

- the model calls `agy_subagent` with `{ session_id, cancel: true }`, the counterpart of native
  `cancel` (the user chose this on 2026-12-17). Only the parent that launched the run may cancel
  it. The plugin sends `session/cancel`, deletes the run record, and sends no background-result:
  the cancel call's own answer (`{ status: "cancelled", session_id }`) is the last word, as with
  native `cancel`. A record cancelled while it waits for recovery is deleted without running;
- the parent session is deleted (`session.deleted`, already watched);
- the plugin unloads in a full shutdown: the record stays, so the next process continues it;
- the 120-minute prompt deadline passes, as today.

On a same-process plugin update, running turns keep their worker until they end, as today.

### Resuming later

The returned AGY session ID resumes with `agy_subagent session_id`, as today. `task sessionID`
keeps meaning a linked OpenCode child only: Desktop treats a `task` call's `sessionID` input as a
real child session, so passing an AGY ID there would create a broken row.
Resume ownership survives a restart because of step 2 above, and because records of finished
runs are not needed (ownership of idle sessions stays in memory only, as today, bounded to 64).

## Constraints

- Plugin API of OpenCode 2.6.x only: `ctx.session.synthetic`, `ctx.session.get`,
  `ctx.permission.assert`, `ctx.event.subscribe`. No private routes.
- Keep `src/agy-acp.js` under 1000 lines. Split a new domain into its own `src/` file
  (`src/agy-runs.js`) per the project layout rules, listed in `package.json` `files` and
  `scripts/manifest.py`.
- Tests first; independent behaviour and security review before merge.
- One live check on 2.6.x: start a long AGY task, restart the server, and confirm the result
  arrives once and the parent does not relaunch. Needs the user's authorization, because it
  restarts OpenCode.

## First step: live checks the design depends on

Before building, check on OpenCode 2.6.x (with the user's authorization for any restart):

1. A plugin's `ctx.permission.assert` on a parent session that is idle (its turn has ended)
   shows a prompt in Desktop and returns the reply. Background runs depend on this; native
   background subagents ask in their own child session instead.
2. After the `agy acp` worker is killed mid-turn, `session/load` in a new worker replays the
   interrupted turn's user message.

If check 1 fails, stop and bring it back to the user: the background approach would need a
different permission path.

## Left to the builder

- Exact wording of the tool descriptions and the continuation prompt.
- How to read a process's start identity on macOS and Linux (for PID reuse).
- Whether `agy_subagent` callers that need the reply inline get an opt-in `wait: true`. The
  default follows native: no wait.

## Open questions for the user

None. The user chose the cancel option on 2026-12-17.
