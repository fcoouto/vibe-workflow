# AGY top-level session parity: design

Date: 2026-12-19. Base: `main` at `a7398518` (release 0.28.0). OpenCode 2.6.3 (Desktop), AGY 1.6.0,
opencode-agy-client 0.9.1.

## Intent and why

Build 0.28.0 (`docs/superpowers/specs/2026-12-18-agy-native-subagent-design.md`) adopted
`opencode-agy-client` (provider `agy-client`) so Antigravity CLI (AGY) models run as native OpenCode
subagents and lead work as a top-level orchestrator with Smart Router (`vibe-select`).

In practice, top-level AGY sessions still lose most of Vibe Workflow's project guidance and automation
because `opencode-agy-client` keeps AGY's own ACP loop (`agy acp`), clears OpenCode's native tool list and
`input.system` in its `context` hook, bridges OpenCode skills, worktrees and subagents over its own MCP
servers (`opencode-skill`, `opencode-worktree`, `opencode-subagent`), and queues `session_move` until the
active turn ends:

1. **Per-skill notes never fire and long skills middle-truncate.** Loading a skill through `opencode-skill`
   (`load`) bypasses OpenCode's `ctx.tool.hook("execute.after")` on `skill`, so `src/skill-advice.js` never
   delivers onboarding notes (`finishing-a-development-branch`, `using-git-worktrees`, `brainstorming`,
   `writing-plans`, `executing-plans`, `subagent-driven-development`, `requesting-code-review`,
   `test-driven-development`, `vibe-pull-requests`). Antigravity also middle-truncates large tool outputs.
2. **Tool-schema notes never reach AGY.** Because `opencode-agy-client` clears OpenCode's native tool
   schemas, `MODEL_NOTE` on `subagent`, `FRONTEND_CONTEXT` and `CREATIVE_TIM_CONTEXT` on `skill`, and edit
   tool annotations never reach AGY unless carried in `<context key="vibe-workflow.notes">`.
3. **Plugin tools are unreachable.** `vibe_workflow_onboard` and `vibe_council_roster` are OpenCode plugin
   tools that `opencode-agy-client` does not expose over MCP, blocking `vibe-onboard-project`,
   `vibe-council`, `vibe-pull-requests` (`inspect`), `vibe-security-review` (`inspect`), and
   `vibe-prepare-my-workspace` project-skill checks in top-level AGY sessions.
4. **Post-command git/PR reminders never fire.** AGY executes `git` and `gh` through its built-in
   `run_command`, so `src/pr-advice.js` and `src/merged-worktrees.js` never see shell `execute.after` hooks.
5. **Title Sync misses AGY work and deliveries.** `src/session-titles.js` listens to `execute.after` for
   `write`, `patch`, `edit`, `shell` and `bash`, so an AGY session's spec/plan writes, code edits, pushes
   and PR commands never advance or retire the session title meter.
6. **`session_move` stalls for a manual `continue`.** Moving into a task worktree (or out before cleanup)
   via `opencode-worktree`'s `session_move` applies after the turn ends and leaves the session idle until
   the user types `continue`.

The user wants top-level AGY sessions (and AGY subagents for the notes that apply to workers) to work as
close to a native OpenCode model as possible—seeing and following saved onboarding decisions such as
`agent_merge` and `worktree_cleanup` without asking again, calling onboarding and council operations,
updating Title Sync, and continuing automatically across `session_move`—without forking
`opencode-agy-client`.

## Goals, non-goals and anti-goals

### Goals

- Deliver active Vibe Workflow project and skill policy notes to `agy-client` sessions through the existing
  `<context key="vibe-workflow.notes">` per-session instruction entry, immune to middle-truncation and
  byte-stable across turns when settings and git state have not changed.
- Expose `onboard` (`vibe_workflow_onboard`) and `council` (`vibe_council_roster`) on the existing loopback
  orchestrator endpoint and `vibe-select` launcher for any top-level `agy-client` session whenever
  `opencode-agy-client` is installed, even when Smart Router is off or the project is not onboarded yet.
- Feed `opencode-agy-client`'s `executed: true` tool parts (`write`, `edit`, `shell`) into Title Sync on
  `session.step.ended`, with zero `session.context` calls on non-AGY sessions.
- Resume a top-level `agy-client` session automatically once after an agent-initiated `session_move`
  completes, without waking manual UI moves or risking infinite move loops.

### Non-goals

- Forking or patching `opencode-agy-client` (an optional upstream PR for `session_move` may be submitted
  separately later; `vibe-workflow` works against unmodified `opencode-agy-client >= 0.9.0`).
- Opening the loopback endpoint (`select`, `rate`, `onboard`, `council`) to subagent sessions. Subagents
  remain refused (`parentID` check unchanged).
- Replicating stateful post-push or post-retitle nags by firing synthetic turns after shell commands.
- Editing `README.md` (existing AGY orchestrator copy remains accurate).

### Anti-goals

- Disabling AGY's built-in file or command tools to force execution through an external OpenCode tool loop,
  sending title/summary/`session.generate` requests to `agy`, or running supervisory linter synthetic turns
  (prohibited by Google Antigravity Additional Terms Section 6(b)).
- Reading AGY OAuth tokens, credentials, or `opencode-agy-client`'s quota bridge (Section 6(a) and 6(c)).
- Changing any injected tool-schema note constant or `execute.after` behavior for non-AGY OpenCode
  providers.

## Constraints

- **Terms guardrails (Antigravity Additional Terms, Section 6).** Only unmodified `agy` over ACP; AGY keeps
  its own tool loop; no background inference hijacking; one local user (`0700` folders, `0600` endpoint
  files, UID check, random 32-byte bearer token, exact `127.0.0.1:<port>` `Host` check). A 1-shot
  `ctx.session.synthetic(..., { resume: true })` after an agent-initiated `session_move` hands control back
  to AGY's own loop after `opencode-agy-client` resets `agy` into the new working directory, matching
  `opencode-agy-client`'s own single-shot reload and permission recovery.
- **Instruction budget and churn.** `opencode-agy-client` caps combined session instructions at 32,000
  characters and re-sends `<context key="vibe-workflow.notes">` only when its text hash changes. The full
  AGY notes block must stay compact (under 3,500 characters even with every project feature enabled) and
  deterministic (no per-step timestamps, counters, or one-shot text toggles that flip between turns).
- **Prompt hook deadline.** `src/agy-notes.js` bounds `onPrompt` at `DEADLINE_MS = 1500`. All settings and
  checkout reads run concurrently, and optional dynamic git probes (off-`main` primary checkout and merged
  worktree sweep) carry their own 500 ms inner timeout resolving to `null` so a slow git call never drops
  the core workflow notes.
- **Native injection compatibility.** `MODEL_NOTE`, `ROUTER_NOTE`, `FRONTEND_CONTEXT`,
  `CREATIVE_TIM_CONTEXT` and `primaryCheckoutNote` keep their exact strings in `index.js`,
  `src/skill-advice.js` and `src/primary-checkout-note.js`, preserving native provider behavior and
  `scripts/live_check.py --injection`.
- **Runtime footprint.** Node 22+ ES modules and Python 3.11+ standard library only; no new dependencies.

## Evidence

Isolated spikes on a temporary OpenCode `2.6.3` server (private config, data and state; user service
untouched) plus read-only inspection of `opencode-agy-client` `0.9.1` established:

1. **`ctx.skill.transform` and `ctx.tool` limits.** `ctx.skill.transform` runs before external plugin
   (`superpowers`) and user (`impeccable`) skills load, and `ctx.tool` (`reload`, `list`, `transform`,
   `hook`) provides no API to invoke other plugins' `execute.after` hooks. `<context key="vibe-workflow.notes">`
   reaches AGY from Turn 1 in any plugin load order, is never middle-truncated, and updates across
   `session_move`.
2. **`ctx.permission.assert` without tool `source`.** Calling
   `ctx.permission.assert({ sessionID, agent, action: "edit", resources: [path], save: [path] })` without
   `source: { type: "tool", ... }` succeeds on OpenCode `2.6.3`, enabling permission-gated `onboard`
   `apply` over the loopback endpoint.
3. **Normalized `executed: true` tool records in `ctx.session.context`.** `opencode-agy-client`
   (`src/session-tools.ts`, `src/session-bridge.ts`) emits every completed AGY built-in and MCP tool call
   with `providerExecuted: true`, stored on the assistant message in `ctx.session.context({ sessionID })` at
   `session.step.ended` as `{ type: "tool", executed: true, name, state: { status, input, content } }`:
   - `write_file` / `write_to_file` -> `name: "write"`, `state.input.path`
   - `edit_file` / `replace_file_content` / `multi_replace_file_content` -> `name: "edit"`,
     `state.input.path`
   - `run_command` -> `name: "shell"`, `state.input.command`, optional `state.input.workdir` and
     `state.input.background`; non-zero JSON `exitCode` / `exit_code` marks `isError: true`
     (`state.status: "error"`), while text-formatted runs prefix `"Command exited with code N."` (or
     `"Tool is running as a background task..."` when backgrounded)
   - `mcp_opencode-worktree_session_move` -> `name: "session move"`, `state.input.directory`
4. **`session_move` lifecycle.** `WorktreeBridgeHost.callSessionMove` queues
   `ctx.session.move({ sessionID, directory, delivery: "queue" })`. OpenCode `2.6.3` emits
   `session.step.ended` -> `session.moved` (at which `opencode-agy-client` resets its `agy` process for the
   session) -> `session.execution.succeeded`. Firing one queued `ctx.session.synthetic(..., { resume: true })`
   after a short settle delay automatically ran Turn 2 in the worktree with updated `vibe-workflow.notes`.

## Approaches considered

1. **Approach A (Chosen — Pure `vibe-workflow`, no fork).** Deliver a compact live project/workflow policy
   in `<context key="vibe-workflow.notes">`; add `onboard` and `council` subcommands to the existing
   `vibe-select` loopback endpoint (started for any top-level AGY session when `opencode-agy-client` is
   installed); read `executed: true` tool parts in `src/session-titles.js` on `session.step.ended`; and run
   a guarded 1-shot `session_move` auto-continue in `vibe-workflow`. Zero fork maintenance.
2. **Approach B (`vibe-workflow` + fork/PR of `opencode-agy-client` for `session_move`).** Same as Approach
   A except moving `session_move` auto-continue and `SESSION_MOVE_NOTE` wording into `opencode-agy-client`.
   Cleaner ownership of `SESSION_MOVE_NOTE`, but requires maintaining a fork until upstream merges. Left as
   an optional upstream PR later.
3. **Approach C (CLI pull `<launcher> skill <id>` after each skill load).** Saves ~1,200 characters in
   `<context key="vibe-workflow.notes">`, but fails silently whenever a model forgets to run the extra shell
   command after loading a skill. Rejected.

## Design

### 1. Live project and workflow policy in `vibe-workflow.notes`

`createAgyNotes` continues to write or remove the single `vibe-workflow.notes` instruction entry on each
`prompt` hook call within `DEADLINE_MS` (1,500 ms), removing it immediately when a session runs on a
non-`agy-client` model or when no note applies.

Notes are scoped by session role (`topLevel` and `canEdit`) and live project settings:

- **All `agy-client` sessions (top-level and subagents):**
  1. *Primary-checkout edit guard (`canEdit === true`):* `editNote.note(sessionID)` when `git_workflow` is
     on and the session directory is in the primary checkout (unchanged top-level vs subagent wording).
  2. *Frontend skill context:* `FRONTEND_CONTEXT` always (load `impeccable` if advertised before UI/UX work
     and verify the rendered result; load `vercel-react-best-practices` if advertised for substantive
     React/Next.js engineering, not copy or styling alone). When `creativeTimOn()` is true, include both
     `CREATIVE_TIM_CONTEXT` (load `creative-tim-ui` before designing or editing UI/UX, or pause and ask if
     unavailable) and `CREATIVE_TIM_FOUNDATION`, so AGY UI implementer subagents satisfy
     `CREATIVE_TIM_REVIEW`'s per-implementer load check.
  3. *Sized TDD rule (`onboarded() === true`):* Before calling a change done, run the task's named test
     command (or affected tests of changed modules plus callers), running the full suite only when the task
     names it.

- **Top-level `agy-client` sessions only (`topLevel === true`):**
  1. *Subagent and command bridge (whenever `ensureEndpoint()` returns `{ launcher }` — i.e.,
     `opencode-agy-client` is installed):*
     - When Smart Router is `"on"`: `routerNote(launcher)` plus the tool-bridge instruction: when a skill
       calls `vibe_workflow_onboard` or `vibe_council_roster`, run `<launcher> onboard '<json>'` or
       `<launcher> council '<json>'`.
     - When Smart Router is not `"on"`: instruct the session to launch subagents only with OpenCode's
       `subagent` tool, never AGY's built-in subagent; when `onboarded()` is true, include `MODEL_NOTE`'s
       rule (set `subagent` `model` and `#variant`: checked Council roster for Council seats, otherwise the
       user's model, active skill's model, or requested tier on this session's provider); and include the
       same `<launcher> onboard` / `<launcher> council` bridge line so onboarding a new project or running
       Council always has the launcher path.
  2. *Onboarded project workflow policy (`onboarded() === true`):* One compact, deterministic block covering
     the active rules from `src/skill-advice.js` and `src/pr-advice.js`:
     - *Questions:* Use the client's native question tool (`ask_question`, corresponding to OpenCode's
       `question`) whenever a skill or workflow step asks for user choices or approval.
     - *Design and plan reviews:* Run `brainstorming`'s builder check for projects and critical small
       changes (adding: list up to five costliest flaws in the approach, no rewrites; pass the document
       path only; planning level 3, or top tier without Smart Router). In `writing-plans`, follow
       `vibe-project-layout` for every `Files` block (propose moves as their own task), treat your
       recommended execution method as pre-approved without asking which method (still wait for plan
       review), add `## Execution Strategy` after Global Constraints (for parallel plans, copy the exact
       streams-and-cap approval question and require explicit user approval in a session message before
       concurrent dispatch in `executing-plans` or `subagent-driven-development`), and unless risk is
       reversible get one fresh planning-level review (spec and plan paths only) before asking the user.
     - *Sized test gate:* Record affected-tier and full-gate (`ci <jobs>` or `local`) commands in the plan
       header; write the exact affected-test rule into every implementer brief; run the full gate once on
       the final clean tree (`ci <jobs>` on the pushed draft PR head when publishing is on or approved, or
       locally via `python3 -B '<run_queued.py>' --deadline-minutes <twice expected, or 60> -- sh -c '<full command>'`,
       using merge-base and `git bisect` if it fails).
     - *UI polish:* Before `finishing-a-development-branch` Step 1, if user-facing surfaces changed,
       dispatch one fresh agent loading `impeccable` (and any required UI foundation skill) to run `polish`
       (`harden` first for input, data display or network calls) without touching secrets, commit fixes
       with affected tests, and add a non-blocking `UI polish` PR section.
     - *Git workflow (`gitWorkflow.state === "on"`):*
       - Work in a worktree, never in the primary checkout, without asking for consent. If
         `worktree_create` leaves a detached HEAD, create a task branch (`git switch -c <branch>`) before
         committing or pushing. After calling `session_move`, end the turn without running
         destination-dependent commands and without asking the user to reply `continue` (the session
         resumes automatically in the destination folder).
       - On `finishing-a-development-branch`, skip the options menu and do not ask how to integrate: push
         and open a `[BLOCKED]` draft PR following `vibe-pull-requests`, mark `[READY]` only when checks
         and reviews cover the current head, return to `[BLOCKED]` draft (`gh pr ready --undo` plus retitle)
         on any push or base change, and run `git push`, `gh pr create`, `gh pr ready` and `gh pr merge`
         plainly (alone or joined only by `&&`).
       - Live merge preference: when `agent_merge === true`, merge `[READY]` PRs whose evidence is current
         yourself without asking, and once landed on `main` fast-forward a clean primary checkout on `main`
         (ignoring `.vibe-workflow/settings.json`); when `agent_merge !== true`, stop at `[READY]` and tell
         the user it awaits their merge.
       - Live cleanup preference: when `worktree_cleanup === true`, check worktree leftovers per
         `vibe-pull-requests` before `[READY]` (deleting nothing pre-merge) and run its worktree cleanup
         after a confirmed merge (moving out first with `session_move` if working inside the worktree);
         when `worktree_cleanup !== true`, keep the worktree after merge.
     - *Security ship check (`shipCheck() === true`):* Follow `vibe-security-review`'s sized ship check
       once for the branch (tier-2 section in the code reviewer's brief, or tier-3 security reviewer) and
       confirm the PR's `Security` section covers the current head before `[READY]` or merge.
     - *Creative Tim review gate (`creativeTimOn() === true`):* `CREATIVE_TIM_REVIEW` (require each UI
       implementer to load `creative-tim-ui` before design or edits, and verify each implementing session's
       load evidence plus one structural element applied before `[READY]`).
     - *User override:* Explicit instructions from the human partner in this session override these defaults.
  3. *Dynamic passive git warnings (top-level only, when `gitWorkflow.state === "on"`, each bounded by an
     independent 500 ms timeout resolving to `null`):*
     - *Primary checkout off `main`:* When `primary` is resolved and `defaultCheckout(primary)` reports
       `branch !== "main"`, include `pr-advice.js`'s off-`main` primary-checkout warning.
     - *Merged worktrees on disk:* When `worktree_cleanup === true`, call `sweep.note` with an option
       (`explain: false`) that omits `merged-worktrees.js`'s one-shot `EXPLAIN` suffix so the note stays
       byte-identical across turns while the merged-worktree list is unchanged. Exclude both the plugin
       location directory and the session's own directory.

### 2. `onboard` and `council` on the loopback endpoint and `vibe-select`

- **Endpoint startup.** In `index.js`, any top-level `agy-client` prompt calls `ensureEndpoint()`, which
  starts the loopback listener when `agy.installed()` is true (no longer gated on Smart Router being `"on"`).
  Child sessions neither start the endpoint nor pass `endpointSession(sessionID)`.
- **Routes and CLI.**
  - `src/orchestrator-endpoint.js` adds `/v1/onboard` -> `onboard` and `/v1/council` -> `council` to
    `ROUTES`. Existing security checks (`127.0.0.1:<port>` `Host`, constant-time bearer token, `POST` only,
    65,536-byte streaming body cap, `SESSION_ID` pattern, schema check, same-directory top-level
    `agy-client` session check) apply unchanged to every route.
  - `scripts/vibe-select.py` accepts `vibe-select onboard '<json>'` and `vibe-select council '<json>'`
    alongside `vibe-select '<json>'` and `vibe-select rate '<json>'`, forwarding to `/v1/onboard` and
    `/v1/council` with `OPENCODE_SESSION_ID`.
- **Schema checking (`src/request-check.js`).** Extend `TYPES` with `boolean` (`typeof value === "boolean"`)
  and `null` (`value === null`), and `KEYWORDS` with `pattern` (tested against string values) and `anyOf`
  (non-empty array of sub-schemas where at least one matches). `endpointSchemas` validates `onboard` and
  `council` against the exact input schemas of `vibe_workflow_onboard` and `vibe_council_roster` (with
  `expected_snapshot` and seat string bounds enforced).
- **Shared handlers.**
  - `src/onboarding.js` extracts the shared execution logic used by both the `vibe_workflow_onboard` tool
    and `handlers.onboard`. On `apply` when `proposed.change !== "none"`:
    - Native tool calls keep `source: { type: "tool", messageID, id }`.
    - Endpoint calls resolve the session's `agent` from `ctx.session.get({ sessionID })` and call
      `ctx.permission.assert({ sessionID, ...(agent !== undefined ? { agent } : {}), action: "edit", resources: [path], save: [path] })`
      without `source`. Missing `ctx.permission?.assert` returns `blocked("project_permission_unavailable")`;
      a rejected `ctx.permission.assert` (denied permission) returns `blocked("project_permission_denied")`
      as a normal HTTP 200 JSON blocked response rather than an HTTP 500 transport failure.
  - `src/council.js` shares `roster(request, signal)` + `onRoster(sessionID, okRefs)` between
    `vibe_council_roster` and `handlers.council`, returning the identical JSON string.
- **Skill fallbacks.** Add a concise, provider-neutral fallback sentence where skills invoke
  `vibe_workflow_onboard` or `vibe_council_roster` (`skills/vibe-onboard-project/SKILL.md`,
  `skills/vibe-council/references/procedure.md`, `skills/vibe-pull-requests/references/procedure.md`,
  `skills/vibe-pull-requests/references/worktree-cleanup.md`, `skills/vibe-security-review/SKILL.md`,
  `skills/vibe-security-review/references/ship-check.md`, and
  `skills/vibe-prepare-my-workspace/references/procedure.md`): when the tool is not in the session's tool
  list, run `<command from your vibe-workflow notes> onboard '<json>'` (or `council '<json>'`). Keep
  `skills/vibe-onboard-project/references/procedure.md` free of `Antigravity` and `agy_cli` references.

### 3. Title Sync ingestion of AGY `executed: true` tool parts

- **Zero overhead on native sessions.** In `src/session-titles.js`:
  - `ctx.tool.hook("execute.after")` records each native `event.messageID` it processes in a bounded set
    (`nativeMessages`, max 256).
  - On `session.step.ended` (`STEP`), before touching `ctx.session.context`:
    1. Require `typeof ctx.session?.context === "function"`, `typeof assistantMessageID === "string"`, not
       already in `nativeMessages` or `seenAgyMessages` (bounded set, max 256), and `event.location?.directory`
       owned by this plugin copy (`owns({ location: event.location }) === true`), so other location copies do
       nothing.
    2. Check the session's cached `providerID` (recorded whenever `read(sessionID)` calls `ctx.session.get`,
       cleared on `forget(sessionID)`, or populated by one `read(sessionID)` when unknown): if
       `providerID !== "agy-client"`, skip immediately without calling `ctx.session.context`.
- **Ordered queue execution.** When the session runs on `agy-client` and `await on()` is true, enqueue the
  step inspection onto `enqueue(sessionID, ...)` **at `STEP` time** (ahead of the subsequent
  `session.execution.succeeded` `evaluate` job on the same event stream). In `wakeRoot(sessionID)`, await any
  in-flight `chains.get(sessionID)` before enqueuing the root's `evaluate`, so an AGY subagent's spec/plan
  write or delivery proof forwards to the root before the root evaluates turn-end cells.
- **Part mapping.** Read `ctx.session.context({ sessionID })` bounded by `deadline` (3,000 ms), locate the
  assistant message matching `assistantMessageID` with `model?.providerID === "agy-client"`, and iterate its
  `content` entries where `part?.type === "tool" && part.executed === true && part.state?.status === "completed"`:
  - `part.name === "write"` or `part.name === "edit"` with `typeof part.state.input?.path === "string"`:
    - If `!sessions.has(sessionID) && !retired.has(sessionID)`, pass `{ sessionID, messageID: assistantMessageID, status: "completed", tool: part.name, input: part.state.input, result: part.state }`
      to `evidence.after(...)`; after scanning parts, call `evidence.take(event, ...)` to forward matched
      non-doc work paths.
    - If `part.name === "write"` and `ARTIFACT.test(part.state.input.path)`, call
      `route(sessionID, part.state.input.path, admitted)` to bind the spec or plan.
  - `part.name === "shell"` with `typeof part.state.input?.command === "string"`:
    - Require foreground zero-exit completion: `!part.state.input.background`; extracted text from
      `part.state.content` does not start with `"Tool is running as a background task"`; any numeric
      `part.state.metadata?.exit` or `exitCode` equals `0`; and any `"Command exited with code <N>."`
      header or `"[exit code: <N>]"` trailer parses `<N> === 0`.
    - Run `classify(command)` (`RECORDING`) and `titleActions(command)` (resolving `workdir ?? cwd ?? where`
      and `createdPull(part.state)`), calling `record(sessionID, admitted, action, legacy)` in order.

### 4. Guessed-free 1-shot `session_move` auto-continue

- **Turn-scoped move correlation.** Watch `session.execution.started`, `session.step.ended`, `session.moved`,
  `session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted` and
  `session.deleted`:
  - On `session.step.ended`, record `{ assistantMessageID, sourceDir: event.location?.directory }` for
    `sessionID` (bounded map, max 128).
  - On `session.moved`, if `sessionID` has a recorded step from the active turn and a string destination
    `event.data?.location?.directory`, arm `pendingMove = { assistantMessageID, sourceDir, destination }`.
    Clear step and `pendingMove` state on `started`, `failed`, `interrupted` or `deleted`. A manual UI move
    on an idle session has no active turn step or subsequent `session.execution.succeeded`, so it never arms.
- **Single-location ownership and realm deduplication.**
  - Only the plugin copy whose resolved `directory` equals resolved `pendingMove.sourceDir` (and differs
    from resolved `pendingMove.destination`) acts on `session.execution.succeeded`.
  - A bounded claim set on `globalThis[Symbol.for("vibe-workflow.agy-move.v1")]` (max 256) claims
    `${sessionID}:${assistantMessageID}` before scheduling, so multiple loaded locations in the same server
    process can never double-fire.
- **Context proof, cap and settle delay.**
  1. Require `typeof ctx.session?.synthetic === "function"` and `typeof ctx.session?.context === "function"`.
  2. Read `ctx.session.get({ sessionID })` and `ctx.session.context({ sessionID })` under a 2,000 ms
     deadline.
  3. Verify: `info` is top-level (`typeof info?.parentID !== "string"`), `info?.model?.providerID === "agy-client"`,
     `info?.location?.directory` resolves to `pendingMove.destination`, and `!isRunning(info?.time, started)`.
  4. Verify: the last message in `context` is the assistant message `id === pendingMove.assistantMessageID`
     on `providerID === "agy-client"`, containing a completed `executed: true` tool part with
     `name === "session move"` (`state?.status === "completed"`).
  5. Count trailing `"vibe-workflow session move continue"` synthetic turns since the last non-synthetic
     `user` message in `context`: abort if already `>= 2` (permits moving into a worktree at task start and
     moving back out during merge cleanup in one uninterrupted run, while preventing an infinite move loop).
  6. Wait 250 ms (`unref`ed timer, cancelled on plugin close, `session.deleted`, or
     `session.execution.started` for `sessionID`) so `opencode-agy-client` finishes `handleSessionMoved`
     (`resetSession`), re-verify `!closed` and that `sessionID` is still idle at `pendingMove.destination`
     with `pendingMove.assistantMessageID` as its final message, then send:
     `ctx.session.synthetic({ sessionID, text: "[Session moved to <destination>. Continue from where you left off.]", description: "vibe-workflow session move continue", delivery: "queue", resume: true })`.

## Checks

- **Failing unit and integration tests first:**
  - `agy-notes` / policy assembly: role scoping (top-level vs subagent), `canEdit` gate, Smart Router on vs
    off launcher bridge note, live reflection of `git_workflow` (`agent_merge`, `worktree_cleanup`),
    `security_review` (`shipCheck`), `creative_tim_ui`, inner 500 ms timeout degradation on slow git probes,
    and byte-identical stability across repeated prompts (including `sweep.note` with `explain: false`).
  - `request-check`, `orchestrator-endpoint`, `onboarding`, `council` and `test_vibe_select_cli.py`:
    `boolean`, `null`, `pattern` and `anyOf` validation; `/v1/onboard` (`inspect`, `preview`, permission-checked
    `apply`, permission denial -> `project_permission_denied`) and `/v1/council` (pick, check, `onRoster`);
    endpoint startup on top-level AGY prompt when Smart Router is off or unonboarded; subagent and non-AGY
    session refusal; `vibe-select onboard` and `vibe-select council` CLI forwarding.
  - `session-titles`: AGY `executed: true` `write` (spec/plan bind and planless work bind), `edit`
    (planless work bind), and `shell` (`git push`, `gh pr create` with PR URL parsing from `"Command exited
    with code 0..."`, `gh pr merge`), failed or backgrounded `shell` rejection, child-to-root forwarding
    before root turn-end `evaluate`, multi-location deduplication, and zero `ctx.session.context` calls on
    non-AGY sessions.
  - `session_move` auto-continue: fires once after an agent-initiated `session move` + `session.moved` +
    `session.execution.succeeded`, stays silent on manual idle moves, failed/interrupted turns, non-AGY
    sessions, subagents, user messages arriving during the 250 ms settle window, multi-location broadcasts
    (`Symbol.for` claim), and past the 2-move cap per user message; cleans up timers on unload.
  - Skill tests (`tests/skills/*` and `tests/plugin/onboarding.test.js`): provider-neutral command fallback
    documented; `vibe-onboard-project/references/procedure.md` stays free of `Antigravity` / `agy_cli`.
- **Packaging and validation:** If any new `src/*.js` module is added, list it in `package.json` (`files`),
  `scripts/manifest.py`, `tests/tooling/test_package.py`, and `tests/plugin/plugin.test.js` (`fixture()`).
  Run `python3 -B scripts/validate.py`, Python unittest discovery, Node tests, and `scripts/package.py`.
- **Live check:** Isolated OpenCode `2.6.3` check verifying endpoint `onboard`/`council`, Title Sync on
  `executed: true` AGY tool records, `vibe-workflow.notes` policy updates, and `session_move` auto-continue.
  Run `scripts/live_check.py --injection` only if `test_opencode_version.py` fails or a native injected note
  changes (none planned).
- **Reviews:** Independent behavior and tier-3 security review (`vibe-security-review` ship check, since new
  loopback endpoint routes and permission checks are touched).

## What is left to the builder

- Whether the AGY policy builder and `session_move` auto-continue live in `src/agy-notes.js` / `index.js` or
  in small dedicated `src/agy-*.js` modules (updating the manifest and test file lists if adding files).
- Exact wording of the compact AGY policy lines, provided every decision above (`agent_merge`,
  `worktree_cleanup`, detached-HEAD branch creation, `session_move` no-`continue`, sized test gate, design
  and plan reviews, parallel schedule approval, UI polish, `shipCheck`, `CREATIVE_TIM_REVIEW`,
  `ask_question`, `MODEL_NOTE`, and user override) is stated unambiguously and stays under the character
  budget.
- Exact `ctx.session.context` response envelope normalization (`Array.isArray(raw) ? raw : raw?.messages ?? raw?.data`,
  matching `src/claude-limit-events.js` and `src/agy-limit-events.js`).
