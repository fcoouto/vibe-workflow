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
  byte-stable across turns when settings and checkout location have not changed.
- Expose `onboard` (`vibe_workflow_onboard`) and `council` (`vibe_council_roster`) on the existing loopback
  orchestrator endpoint and `vibe-select` launcher for any top-level `agy-client` session whenever
  `opencode-agy-client` is installed, even when Smart Router is off or the project is not onboarded yet.
- Feed `opencode-agy-client`'s `executed: true` tool parts (`write`, `edit`, `shell`) into Title Sync at
  turn completion before turn-end evaluation, with zero `session.context` calls on non-AGY sessions.
- Resume a top-level `agy-client` session automatically once after an agent-initiated `session_move`
  completes, refreshing the destination's `vibe-workflow.notes` first and never waking manual UI moves or
  risking infinite move loops.

### Non-goals

- Forking or patching `opencode-agy-client` (an optional upstream PR for `session_move` may be submitted
  separately later; `vibe-workflow` works against unmodified `opencode-agy-client >= 0.9.0`).
- Opening the loopback endpoint (`select`, `rate`, `onboard`, `council`) to subagent sessions. Subagents
  remain refused (`parentID` check unchanged).
- Replicating stateful post-push or post-retitle nags, or per-prompt git/session sweeps, inside `onPrompt`.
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
- **Instruction budget and churn (designer call).** `opencode-agy-client` caps combined session instructions
  at 32,000 characters and re-sends `<context key="vibe-workflow.notes">` only when its text hash changes.
  The full `vibe-workflow.notes` entry is capped at **4,500 characters** worst-case with every feature
  enabled (~14% of the 32,000-character limit; ~2,400 characters without Creative Tim) and contains no
  per-prompt git subprocess sweeps, session-list polls, timestamps or one-shot toggles, so its hash never
  flips unless project settings or the session's checkout changes.
- **Prompt hook deadline.** `src/agy-notes.js` bounds `onPrompt` at `DEADLINE_MS = 1500`. Passing the
  already-read session record into `notesFor` avoids duplicate `ctx.session.get` calls, and
  `createPrimaryCheckoutNote` caches `directory -> git top` in memory, so `onPrompt` spawns zero git
  subprocesses after the first prompt in a directory.
- **Native injection compatibility.** `MODEL_NOTE`, `ROUTER_NOTE`, `FRONTEND_CONTEXT`,
  `CREATIVE_TIM_CONTEXT` and `primaryCheckoutNote` keep their exact strings in `index.js`,
  `src/skill-advice.js` and `src/primary-checkout-note.js`, preserving native provider behavior and
  `scripts/live_check.py --injection`.
- **Runtime footprint.** Node 22+ ES modules and Python 3.11+ standard library only; no new dependencies.

## Evidence

Isolated probes on a temporary OpenCode `2.6.3` server (private config, data and state; user service
untouched) plus read-only inspection of `opencode-agy-client` `0.9.1` established:

1. **`ctx.skill.transform` and `ctx.tool` limits.** `ctx.skill.transform` runs before external plugin
   (`superpowers`) and user (`impeccable`) skills load, and `ctx.tool` (`reload`, `list`, `transform`,
   `hook`) provides no API to invoke other plugins' `execute.after` hooks. `<context key="vibe-workflow.notes">`
   reaches AGY from Turn 1 in any plugin load order and is never middle-truncated.
2. **`prompt` hook scoping and synthetic turns.** On OpenCode `2.6.3`, when multiple project locations are
   loaded simultaneously, `ctx.session.hook("prompt")` fires **only** on the plugin copy owning the
   session's current `location.directory` (never on sibling copies). However, `ctx.session.synthetic(..., { resume: true })`
   bypasses `ctx.session.hook("prompt")` and goes straight to `ctx.session.hook("context")`—so updating
   `ctx.session.instructions.entry` after `session.moved` must happen explicitly before calling
   `ctx.session.synthetic`.
3. **`ctx.permission.assert` without tool `source`.** Calling
   `ctx.permission.assert({ sessionID, agent, action: "edit", resources: [path], save: [path] })` without
   `source: { type: "tool", ... }` succeeds on OpenCode `2.6.3`, enabling permission-gated `onboard`
   `apply` over the loopback endpoint.
4. **Normalized `executed: true` tool records in `ctx.session.context`.** `opencode-agy-client`
   (`src/session-tools.ts`, `src/session-bridge.ts`) emits every completed AGY built-in and MCP tool call
   with `providerExecuted: true`, stored on the assistant message in `ctx.session.context({ sessionID })` as
   `{ type: "tool", executed: true, name, state: { status, input, content } }`:
   - `write_file` / `write_to_file` -> `name: "write"`, `state.input.path`
   - `edit_file` / `replace_file_content` / `multi_replace_file_content` -> `name: "edit"`,
     `state.input.path`
   - `run_command` -> `name: "shell"`, `state.input.command`, optional `state.input.workdir` and
     `state.input.background`; non-zero JSON `exitCode` / `exit_code` marks `isError: true`
     (`state.status: "error"`), unwrapped zero-exit JSON `stdout`/`output` omits an exit trailer, and
     text-formatted runs prefix `"Command exited with code N."` (or `"Tool is running as a background task..."`
     when backgrounded)
   - `mcp_opencode-worktree_session_move` -> `name: "session move"`, `state.input.directory`
5. **`session_move` event order and `context` entries.** `WorktreeBridgeHost.callSessionMove` queues
   `ctx.session.move({ sessionID, directory, delivery: "queue" })`. OpenCode `2.6.3` appends a
   `{ type: "location-switched", location: { directory }, previous: { location: { directory } } }` entry to
   `ctx.session.context`, initializes `setup` on the destination location copy if not yet loaded, emits
   `session.moved` (at which `opencode-agy-client` resets its `agy` process for the session) to both source
   and destination copies, and then emits `session.execution.succeeded` to both copies. Synthetic resume
   messages appear in `ctx.session.context` as `{ type: "synthetic", description, ... }`, distinct from
   human `{ type: "user", ... }` messages (`opencode-agy-client/src/session-bridge.ts:803`).

## Approaches considered

1. **Approach A (Chosen — Pure `vibe-workflow`, no fork).** Deliver a compact static-per-settings project
   and workflow policy in `<context key="vibe-workflow.notes">`; add `onboard` and `council` subcommands to
   the existing `vibe-select` loopback endpoint (started for any top-level AGY session when
   `opencode-agy-client` is installed); ingest `executed: true` tool parts in `src/session-titles.js` inside
   the session queue before turn-end evaluation; and run a destination-owned 1-shot `session_move`
   auto-continue in `vibe-workflow`. Zero fork maintenance.
2. **Approach B (`vibe-workflow` + fork/PR of `opencode-agy-client` for `session_move`).** Same as Approach
   A except moving `session_move` auto-continue and `SESSION_MOVE_NOTE` wording into `opencode-agy-client`.
   Cleaner ownership of `SESSION_MOVE_NOTE`, but requires maintaining a fork until upstream merges. Left as
   an optional upstream PR later.
3. **Approach C (CLI pull `<launcher> skill <id>` after each skill load).** Saves ~1,200 characters in
   `<context key="vibe-workflow.notes">`, but fails silently whenever a model forgets to run the extra shell
   command after loading a skill. Rejected.

## Design

### 1. Live project and workflow policy in `vibe-workflow.notes`

`createAgyNotes` writes or removes the single `vibe-workflow.notes` instruction entry on each `prompt` hook
call within `DEADLINE_MS` (1,500 ms), removing it immediately when a session runs on a non-`agy-client`
model or when no note applies.

- **Location ownership and move cache invalidation.**
  - *Location guard (designer call):* When both `ctx.location?.directory` and `session?.location?.directory`
    are strings, `createAgyNotes` resolves both paths and returns without writing or removing if they differ
    (defense-in-depth alongside OpenCode `2.6.3`'s single-location `prompt` hook).
  - *Round-trip cache clear:* `index.js` subscribes to `session.moved` and calls `agyNotes.forget(sessionID)`
    on every copy, so a session that moves from the primary checkout to a worktree and later back to the
    primary checkout never hits a stale `remembered` cache on the primary copy.
  - *Direct refresh API:* `createAgyNotes` exposes `refresh(sessionID)` (re-running `apply({ sessionID })`
    under `DEADLINE_MS`) so the destination copy can update `vibe-workflow.notes` right before firing a
    post-`session_move` synthetic resume turn.
  - *No duplicate session lookup:* `createAgyNotes` passes `session` (`{ directory, parentID }`) into
    `notesFor`, and `editNote` accepts pre-read session location facts so `onPrompt` makes one
    `ctx.session.get` call per prompt.

- **All `agy-client` sessions (top-level and subagents):**
  1. *Primary-checkout edit guard (`canEdit === true`):* `editNote.note(sessionID)` when `git_workflow` is
     on and the session directory is in the primary checkout (unchanged top-level vs subagent wording).
  2. *Frontend skill context (designer call — deduplicated):* `FRONTEND_CONTEXT` always (load `impeccable`
     if advertised before UI/UX work and verify the rendered result; load `vercel-react-best-practices` if
     advertised for substantive React/Next.js engineering, not copy or styling alone). When `creativeTimOn()`
     is true, append one load-requirement sentence (`Load creative-tim-ui before designing or editing any
     UI/UX, or pause and ask if unavailable; install nothing and configure no registry.`) plus
     `CREATIVE_TIM_FOUNDATION` (avoiding `CREATIVE_TIM_CONTEXT`'s 569-character overlap while ensuring AGY
     UI implementer subagents satisfy `CREATIVE_TIM_REVIEW`).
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
  2. *Onboarded project workflow policy (`onboarded() === true`):* One compact, purely settings-derived
     block (no per-prompt git subprocesses or `session.list` scans, keeping total `vibe-workflow.notes`
     under **4,500 characters** worst-case) covering the active rules from `src/skill-advice.js` and
     `src/pr-advice.js`:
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
       - Work in a worktree, never in the primary checkout, without asking for consent; if the primary
         checkout has ever left `main`, report it and change nothing there. If `worktree_create` leaves a
         detached HEAD, create a task branch (`git switch -c <branch>`) before committing or pushing. After
         calling `session_move`, end the turn without running destination-dependent commands and without
         asking the user to reply `continue` (the session resumes automatically in the destination folder).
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
         `vibe-pull-requests` before `[READY]` (deleting nothing pre-merge), and after a confirmed merge
         follow its worktree cleanup steps including sweeping older idle merged worktrees (moving out first
         with `session_move` if working inside the worktree); when `worktree_cleanup !== true`, keep the
         worktree after merge.
     - *Security ship check (`shipCheck() === true`):* Follow `vibe-security-review`'s sized ship check
       once for the branch (tier-2 section in the code reviewer's brief, or tier-3 security reviewer) and
       confirm the PR's `Security` section covers the current head before `[READY]` or merge.
     - *Creative Tim review gate (`creativeTimOn() === true`):* `CREATIVE_TIM_REVIEW` (require each UI
       implementer to load `creative-tim-ui` before design or edits, and verify each implementing session's
       load evidence plus one structural element applied before `[READY]`).
     - *User override:* Explicit instructions from the human partner in this session override these defaults.

### 2. `onboard` and `council` on the loopback endpoint and `vibe-select`

- **Endpoint startup.** In `index.js`, any top-level `agy-client` prompt calls `ensureEndpoint()`, which
  starts the loopback listener when `agy.installed()` is true (no longer gated on Smart Router being `"on"`).
  Child sessions neither start the endpoint nor pass `endpointSession(sessionID)`.
- **Routes and CLI (designer call on timeouts).**
  - `src/orchestrator-endpoint.js` adds `/v1/onboard` -> `onboard` and `/v1/council` -> `council` to
    `ROUTES`. Existing security checks (`127.0.0.1:<port>` `Host`, constant-time bearer token, `POST` only,
    65,536-byte streaming body cap, `SESSION_ID` pattern, schema check, same-directory top-level
    `agy-client` session check) apply unchanged to every route.
  - `scripts/vibe-select.py` accepts `vibe-select onboard '<json>'` and `vibe-select council '<json>'`
    alongside `vibe-select '<json>'` and `vibe-select rate '<json>'`.
  - In `scripts/vibe-select.py`, catch `TimeoutError` (`socket.timeout`) before `OSError`: a timed-out HTTP
    call on a live candidate returns `{"state": "failed", "reason": "timeout"}` (exit code `1`) immediately
    instead of advancing to other endpoints and misreporting `no_endpoint`. Use a 300-second timeout for
    `onboard` (allowing interactive `edit: ask` approval prompts) and keep 90 seconds for `select`, `rate`
    and `council`.
- **Schema checking (`src/request-check.js`).** Extend `TYPES` with `boolean` (`typeof value === "boolean"`)
  and `null` (`value === null`), and `KEYWORDS` with `pattern` (tested against string values) and `anyOf`
  (non-empty array of sub-schemas where at least one matches). `endpointSchemas` validates `onboard` and
  `council` against the exact input schemas of `vibe_workflow_onboard` and `vibe_council_roster`.
- **Shared handlers and permission boundary (designer call).**
  - `src/onboarding.js` extracts the shared execution logic used by both the `vibe_workflow_onboard` tool
    and `handlers.onboard`. On `apply` when `proposed.change !== "none"`:
    - *Native tool calls* keep `source: { type: "tool", messageID, id }` and rethrow `ctx.permission.assert`
      rejections unchanged (preserving native OpenCode tool denial semantics).
    - *Endpoint calls* read `session` and `agent` (`ctx.session.get` + `ctx.agent.get`), check
      `canEdit([...rulesOf(agent), ...rulesOf(session)])` first (returning
      `blocked("project_permission_denied")` immediately on a full-scope edit deny), and then call
      `ctx.permission.assert({ sessionID, ...(agentID !== undefined ? { agent: agentID } : {}), action: "edit", resources: [path], save: [path] })`
      without `source`. Missing `ctx.permission?.assert` returns `blocked("project_permission_unavailable")`;
      if `signal.aborted` is true, return `blocked("project_settings_cancelled")`; otherwise any
      `ctx.permission.assert` rejection maps to HTTP 200 `{ "client": "opencode", "state": "blocked", "reason": "project_permission_denied" }`.
  - *Trust model:* Same-UID local subprocesses (`npm test`, `pytest`) already hold direct POSIX write access
    to `.vibe-workflow/settings.json` on disk; the loopback endpoint prevents cross-UID and browser/DNS-rebinding
    access, `vibe-prepare-my-workspace` forbids `*vibe-select*` shell allow rules, and operational
    `git_workflow` (`agent_merge`, `worktree_cleanup`) and `security_review` (`ship_check`) always read the
    **primary checkout** (`atProject: true`), so a worktree `apply` cannot elevate `agent_merge` or disable
    `ship_check` before a reviewed merge to `main`.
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

- **Turn-end queue ingestion (designer call — eliminates async races and `event.data.files` dependency).**
  In `opencode-agy-client`, AGY runs its entire multi-tool turn inside one `doStream` call and finishes with
  `session.execution.succeeded`. Instead of racing `session.step.ended` against `session.execution.succeeded`
  or `session.moved`:
  1. Inside `src/session-titles.js`'s `TURNS` handler (`enqueue(sessionID, async admitted => { ... })`),
     when `ended` is true (`succeeded`, `failed`, or `interrupted`), run `await ingestAgyTurn(sessionID, admitted)`
     **first on the session's own FIFO queue**, strictly before `acceptWork(..., true)` and
     `evaluate(sessionID, ended, null, admitted)`.
  2. When a turn included `session_move`, `session.moved` already fired before `session.execution.succeeded`:
     the source copy forgot `sessionID`, and the **destination** copy (which now satisfies
     `owns(info) === true`) runs `ingestAgyTurn(sessionID, admitted)` without any `generation` cancellation!
  3. **Zero overhead on native sessions:** `read(sessionID)` caches `info?.model?.providerID` per
     `sessionID` (cleared on `forget`). `ingestAgyTurn` returns immediately without calling
     `ctx.session.context` unless `await on()` is true, `owns(info) === true`,
     `info?.model?.providerID === "agy-client"`, and `typeof ctx.session?.context === "function"`.
  4. **Cross-directory child-to-root ordering:** Each location's receiver in `globalThis[OWNERS]` exposes
     `settled: (id) => chains.get(id) ?? Promise.resolve()`. In `wakeRoot(childID)`, if the child lives in
     another directory of the same project, `wakeRoot` awaits that owner's `settled(childID)` (bounded by
     `deadline`) before enqueuing `evaluate(root, true, ...)` on the root's queue, so an AGY subagent's
     forwarded spec, plan, work paths or delivery proof always settle on the root first.
- **Context walk and part mapping.**
  - Read `ctx.session.context({ sessionID })` bounded by `deadline` (3,000 ms). Walk entries after the last
    `type === "user"` or `type === "synthetic"` entry. If a `{ type: "location-switched", previous }` entry
    appears, tool calls on assistant messages *before* that entry resolve relative paths and default
    `workdir` against `previous.location.directory` (falling back to `here`); messages after it resolve
    against `here`.
  - Skip any assistant message lacking `id`, already in `seenAgyMessages` (bounded set, max 256) or
    `nativeMessages` (recorded by `execute.after`, max 256), or with `model?.providerID !== "agy-client"`.
    Mark `seenAgyMessages.add(msg.id)` before processing its `content` parts where
    `part?.type === "tool" && part.executed === true`:
    - `part.name === "write"` or `part.name === "edit"` with `part.state?.status === "completed"` and
      `typeof part.state.input?.path === "string"`:
      - Collect candidate file paths for planless work binding; after scanning the message, if
        `!sessions.has(sessionID) && !retired.has(sessionID)` and paths were collected, await
        `forward(sessionID, stepCwd, { paths }, admitted)` directly (which runs `workPaths` -> `acceptWork`
        -> `matchesWork` against actual git status/diff, needing no `event.data.files`).
      - If `part.name === "write"` and `ARTIFACT.test(part.state.input.path)`, await
        `route(sessionID, resolve(stepCwd, part.state.input.path), admitted)` directly to bind the spec or
        plan before `evaluate`.
    - `part.name === "shell"` with `part.state?.status === "completed"` and
      `typeof part.state.input?.command === "string"`:
      - Unwrap output text from `part.state.content` (plain string, array of `{ type: "text", text }`, or a
        JSON object/string carrying `stdout`, `stderr`, `output`, `exitCode` or `exit_code`).
      - Require foreground zero-exit completion (designer call): `!part.state.input.background`; unwrapped
        text does not start with `"Tool is running as a background task"`; any numeric JSON `exitCode` /
        `exit_code` or `part.state.metadata?.exit` / `exitCode` equals `0`; and any
        `"Command exited with code <N>."` header or `"[exit code: <N>]"` trailer parses `<N> === 0`.
      - Run `classify(command)` (`RECORDING`) and `titleActions(command)` (resolving
        `part.state.input.workdir ?? part.state.input.cwd ?? stepCwd` and `createdPull({ content: unwrappedText })`),
        awaiting `record(sessionID, admitted, action, legacy)` in order before `evaluate`.

### 4. Destination-owned 1-shot `session_move` auto-continue

- **Destination ownership and shared move record (designer call — immune to `sourceDir` shutdown and event
  reordering).**
  - A process-wide state object on `globalThis[Symbol.for("vibe-workflow.agy-move.v1")]` holds `recentMoves`
    (`sessionID -> { destination, at }`, max 128, 10 s TTL) and `claimed` (Set of `${sessionID}:${key}`, max
    256).
  - On `session.moved` in any loaded copy, record `{ destination: resolvedDest, at: Date.now() }` in
    `recentMoves` (and clear `agyNotes.forget(sessionID)`). If the session is already idle at `resolvedDest`
    (handling `session.moved` arriving *after* `session.execution.succeeded`), trigger `maybeResume(sessionID)`
    on the copy whose `here === resolvedDest`.
  - On `session.execution.succeeded` in the copy whose `here` matches `recentMoves.get(sessionID)?.destination`
    (within the 10 s TTL), trigger `maybeResume(sessionID)`. Clear `recentMoves.delete(sessionID)` on
    `session.execution.failed`, `session.execution.interrupted` or `session.deleted`.
  - Because the **destination** copy owns the timer and resume call, shutting down `sourceDir` (for example
    after moving out of a worktree to remove it) never cancels the continuation.
- **Context proof, loop cap, notes refresh and settle delay.**
  1. Require `typeof ctx.session?.synthetic === "function"` and `typeof ctx.session?.context === "function"`.
  2. Read `ctx.session.get({ sessionID })` and `ctx.session.context({ sessionID })` under a 2,000 ms
     deadline.
  3. Verify: `info` is top-level (`typeof info?.parentID !== "string"`), `info?.model?.providerID === "agy-client"`,
     `info?.location?.directory` resolves to `here`, and `!isRunning(info?.time, started)`.
  4. Walk backward from the end of `context`: skip trailing `{ type: "location-switched" }` entries, and
     collect the assistant messages of the just-completed turn (stopping at the most recent `type === "user"`
     or `type === "synthetic"` entry). Require at least one assistant message, all on
     `providerID === "agy-client"`, containing a completed `executed: true` tool part with
     `name === "session move"` (`state?.status === "completed"`), even if a closing assistant step followed
     it in the same turn.
  5. Claim `${sessionID}:${movePart.id || lastTurnAssistant.id}` in `claimed`; return immediately if already
     claimed.
  6. Count entries with `type === "synthetic" && description === "vibe-workflow session move continue"` after
     the most recent `type === "user"` entry in `context`: abort if already `>= 2` (permits moving into a
     worktree at task start and moving back out during merge cleanup within one user request, while making an
     infinite move loop impossible).
  7. Wait 250 ms (`unref`ed timer on the destination copy, cancelled on destination close, `session.deleted`,
     or `session.execution.started` for `sessionID`) so `opencode-agy-client` finishes `handleSessionMoved`
     (`resetSession`).
  8. Re-verify `!closed` and that `sessionID` is still idle at `here` with no newer `user`, `synthetic` or
     `assistant` entry appended since step 4. Call `await agyNotes.refresh(sessionID)` so the destination's
     `vibe-workflow.notes` entry is written (since `ctx.session.synthetic` skips OpenCode's `prompt` hook),
     then call:
     `ctx.session.synthetic({ sessionID, text: "[Session moved to <here>. Continue from where you left off.]", description: "vibe-workflow session move continue", delivery: "queue", resume: true })`
     (retrying once after 500 ms only if `synthetic` rejects while `agy` teardown is still settling).

## Checks

- **Failing unit and integration tests first:**
  - `agy-notes` / policy assembly: role scoping (top-level vs subagent), `canEdit` gate, location-mismatch
    skip, `session.moved` cache clear across primary -> worktree -> primary round-trips, `refresh(sessionID)`
    updating notes before synthetic turns, single `session.get` per prompt, Smart Router on vs off launcher
    bridge note, live reflection of `git_workflow` (`agent_merge`, `worktree_cleanup`), `security_review`
    (`shipCheck`), deduplicated `creative_tim_ui`, worst-case `< 4,500`-character budget assertion with all
    features enabled, and byte-identical stability across repeated prompts.
  - `request-check`, `orchestrator-endpoint`, `onboarding`, `council` and `test_vibe_select_cli.py`:
    `boolean`, `null`, `pattern` and `anyOf` validation; `/v1/onboard` (`inspect`, `preview`, permission-checked
    `apply`, `canEdit` deny and `ctx.permission.assert` rejection -> `project_permission_denied`, abort ->
    `project_settings_cancelled`, while native `vibe_workflow_onboard` still rethrows permission errors) and
    `/v1/council` (pick, check, `onRoster`); endpoint startup on top-level AGY prompt when Smart Router is
    off or unonboarded; subagent and non-AGY session refusal; `vibe-select onboard` (300 s timeout) and
    `vibe-select council` (90 s timeout), and `TimeoutError` reporting `timeout` without falling through to
    `no_endpoint`.
  - `session-titles`: turn-end queue ingestion of AGY `executed: true` `write` (spec/plan bind and planless
    work bind without `event.data.files`), `edit` (planless work bind), and `shell` (`git push`,
    `gh pr create` with PR URL parsed from both JSON `{ stdout }` and `"Command exited with code 0..."`,
    `gh pr merge`), same-turn `gh pr merge` + `session_move` resolved via `location-switched.previous`,
    failed or backgrounded `shell` rejection, cross-directory child-to-root `settled` ordering before root
    `evaluate`, and zero `ctx.session.context` calls on non-AGY sessions.
  - `session_move` auto-continue: destination-copy ownership (survives `sourceDir` close), refreshes
    destination `vibe-workflow.notes` before `ctx.session.synthetic`, handles trailing `location-switched`
    entries, multi-step turns and either `moved`/`succeeded` order, stays silent on manual idle moves,
    failed/interrupted turns, non-AGY sessions, subagents, user messages during the 250 ms settle window,
    multi-location broadcasts (`Symbol.for` claim), and past 2 synthetic move continuations since the last
    `type: "user"` message.
  - Skill tests (`tests/skills/*` and `tests/plugin/onboarding.test.js`): provider-neutral command fallback
    documented; `vibe-onboard-project/references/procedure.md` stays free of `Antigravity` / `agy_cli`.
- **Packaging and validation:** If any new `src/*.js` module is added, list it in `package.json` (`files`),
  `scripts/manifest.py`, `tests/tooling/test_package.py`, and `tests/plugin/plugin.test.js` (`fixture()`).
  Run `python3 -B scripts/validate.py`, Python unittest discovery, Node tests, and `scripts/package.py`.
- **Live check:** Isolated OpenCode `2.6.3` check verifying endpoint `onboard`/`council`, Title Sync on
  `executed: true` AGY tool records (including across `session_move`), `vibe-workflow.notes` updates across
  synthetic resume turns, and `session_move` auto-continue. Run `scripts/live_check.py --injection` only if
  `test_opencode_version.py` fails or a native injected note changes (none planned).
- **Reviews:** Independent behavior and tier-3 security review (`vibe-security-review` ship check, since new
  loopback endpoint routes and permission checks are touched).

## What is left to the builder

- Whether the AGY policy builder and `session_move` auto-continue live in `src/agy-notes.js` / `index.js` or
  in small dedicated `src/agy-*.js` modules (updating the manifest and test file lists if adding files).
- Exact wording of the compact AGY policy lines, provided every decision above (`agent_merge`,
  `worktree_cleanup`, detached-HEAD branch creation, `session_move` no-`continue`, sized test gate, design
  and plan reviews, parallel schedule approval, UI polish, `shipCheck`, `CREATIVE_TIM_REVIEW`,
  `ask_question`, `MODEL_NOTE`, and user override) is stated unambiguously and fits within the 4,500-character
  ceiling.
- Exact `ctx.session.context` response envelope normalization (`Array.isArray(raw) ? raw : raw?.messages ?? raw?.data`,
  matching `src/claude-limit-events.js` and `src/agy-limit-events.js`).
