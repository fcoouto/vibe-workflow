# AGY as a native OpenCode model: design

Date: 2026-12-18. Base: `main` at `5c134ee5` (release 0.27.0). OpenCode 2.6.3 (Desktop), AGY 1.6.0.

## Intent

The user wants Antigravity CLI (AGY) subagents to have the closest possible parity with native OpenCode
subagents. Before OpenCode 2.6.0 the plugin imitated a subagent (a Desktop bundle imported a finished
transcript as a child session). OpenCode 2.6 stopped loading that bundle, so AGY runs lost their clickable
transcript, and launch rows stay "Started Vibe" because no child is linked.

The new direction: AGY stops imitating a subagent and becomes an OpenCode **model**. Any native path that
runs a model (the `subagent` tool, a top-level session) can then run AGY, and everything around it (launch
row, clickable child, live transcript, result row, parent wake, follow-ups, cancel, labels) is OpenCode's own.
OpenCode 2.6 already does this for Claude Code with its built-in `claude-agent` provider, which wraps an
external agent CLI; that is the blueprint.

## Goals

- AGY models are selectable OpenCode models under one provider, launched by the native `subagent` tool.
- An AGY subagent looks and behaves like a native subagent in Desktop: clickable child, live transcript with
  thinking, tool rows and text, native result row and wake, native labels (the child's agent), token counts.
- Restart recovery and plugin-update behavior at least as good as 0.27.0.
- Build 2: AGY models also work as a top-level session's model and can use OpenCode's tools (native
  subagents, model discovery, Smart Router, other plugin tools) through a tool bridge.
- Smart Router keeps working as today; its AGY picks become plain model refs.

## Non-goals

- Changing Smart Router's selection logic, levels, quota cooldowns or AGY usage readings.
- Porting the old Desktop bundle to the new Psychoscript GUI API.
- Keeping `agy_subagent` or the direct `task (agent: Vibe)` tool as aliases.

## Anti-goals (a failure even if it works)

- A second, imitation result row next to OpenCode's own report.
- An AGY ID placed where Desktop treats it as an OpenCode session ID.
- Prompts, replies or credentials written to disk by the plugin.
- Any change that starts paid model turns the user did not ask for.
- Restarting or killing the user's running OpenCode service during development or checks.

## Constraints

- Plugin API (OpenCode 2.6.3): `ctx.provider.transform` (`editor.add` of a provider and models),
  `ctx.aisdk.hook("sdk", …)` to supply the language model, `ctx.session.*`, `ctx.permission.assert`.
- The language model implements AI SDK `specificationVersion: "v3"` `doStream`.
- OpenCode sets `x-opencode-session-id` and, for a child, `x-opencode-parent-session-id` on each request.
- OpenCode 2.6.3 has no hidden-model flag; registered models appear in the model picker.
- Project rules in `AGENTS.md`: tests first for behavior changes, `live_check.py --injection` when the
  injected notes change, README only through the impeccable skill, new shipped files in both `package.json`
  `files` and `scripts/manifest.py`, independent behavior and security review.

## Evidence (probes on private `opencode serve`, isolated config, data, state and cache)

All on OpenCode 2.6.3 (the CLI Desktop bundles). Probe scripts were throwaway, outside the repository.

1. **Native launch.** A local fixture coordinator called the native `subagent` with
   `model: "vibe-agy-probe/agy"`. OpenCode created the child (agent `general`, the plugin model), the launch
   row carried `metadata.sessionID`, and on finish OpenCode posted
   `<background-result kind="subagent" sessionID=… state="completed">` with `metadata.childID` and woke the
   parent once.
2. **Stream mapping.** `reasoning-*` parts became a thinking block; a `tool-call` plus `tool-result` with
   `providerExecuted: true` became a native tool row (`executed: true`, status completed); `text-*` parts
   became the reply. Reads during the run showed the transcript growing live.
3. **Cancel.** `ctx.session.interrupt` on the child stopped the stream and kept the partial text
   (`finish: "error"`, `Step interrupted`).
4. **Plugin reload mid-run** (same process, file change): the disposed instance's stream kept running and
   finished; one result row, one wake.
5. **SIGTERM and SIGKILL mid-run.** OpenCode marked the child turn `Step interrupted` (SIGKILL lost the
   partial text) and posted no result. A restarted plugin that called `ctx.session.prompt` on the same child
   with the continue prompt got a new turn on the plugin model, then one native result row and one wake.
6. **Real AGY into a child** in the user's Desktop service (throwaway project): a real `gemini-4-neon` turn
   streamed thinking, file steps and the reply into a plugin-created child.
7. **AGY ACP capabilities.** `initialize` reports `mcpCapabilities.http: true`, `sessionCapabilities`
   load/resume/close/fork, and `_meta.antigravity` `systemPrompt.append` and `turnUsage`.
   `usage_update` carries per-turn `inputTokens`, `outputTokens`, `cachedReadTokens`, `thoughtTokens`.
8. **Tool bridge, top level.** A top-level session on the plugin AGY model, with OpenCode's tools offered to
   AGY through a local HTTP MCP server: real AGY called `execute` (Code Mode `search`, OpenCode returned the
   tool paths) and `subagent` (OpenCode created a real child on another model). Each bridged call was
   emitted as a `tool-call` that OpenCode ran; the result was returned to AGY's pending MCP call and AGY's
   turn continued in the next step. The child's background result woke the session and the same AGY
   conversation answered from it. AGY asked its own permission for every MCP call (kind `execute`, title
   `MCP Tool <name>`). AGY wrote the bridged tool schemas under `~/.gemini/antigravity-cli/mcp/<server>/`.
   AGY's thinking once called the request an attempt to manipulate execution workflows, then complied.

Not yet observed: `smart_router_select` through the bridge (vibe-workflow was not loaded in the probe), a
real `plugin update` from npm, real AGY across an OpenCode restart in the new design (0.27.0's live check
covered AGY `session/load` and continue).

## Approaches

- **A. AGY as an OpenCode model provider (chosen).** Register `agy-acp` as a provider; the native `subagent`
  tool and top-level sessions run it. Everything around the run is native. Costs: the stream mapping, a
  provider that is always visible in the model picker, recovery re-plumbed into child sessions.
- **B. Keep `agy_subagent`, create a child session and drive it from the tool.** A probe proved a plugin can
  create a child and fill it, but OpenCode then posts its own report next to ours (two result rows), labels
  come from our tool, and follow-ups, cancel and the job list stay custom. Closer to pre-2.6 than to native.
- **C. Port the Desktop bundle to the Psychoscript GUI API.** The new API has no session import; not possible
  without upstream work, and it would still only imitate a subagent.

The user picked A, retiring `agy_subagent`, the direct `task (agent: Vibe)` tool and Smart Router's
`runner` tag in the same release. The user chose one design delivered in two builds.

## Design

### Provider and models (build 1)

- Provider ID `agy-acp` (unchanged, so Smart Router refs keep their form), display name
  "Google Antigravity CLI". Models come from the existing `agy models` reader (`createAgyModels`,
  `parseAgyModelsOutput`): one model per base ID with its display name; effort levels become variants
  (`agy-acp/gemini-4-neon#high`).
- The provider is added only when `agy` is found and AGY is enabled. *(builder's call how to refresh when
  either changes; the model list is already cached by the reader)*
- `ctx.aisdk.hook("sdk")` returns a language model whose `doStream` drives one AGY ACP turn.

### One AGY turn (build 1)

- **Which AGY session.** A per-session map from the OpenCode session ID to the AGY session ID, mode and
  directory decides between `session/new` and `session/load`. It is kept on disk (no prompts, no replies)
  so follow-ups survive restarts and plugin updates. *(design call)*
- **Prompt.** The newest user message of the OpenCode request is sent to AGY; AGY keeps the conversation.
  OpenCode's "You are a subagent spawned by another session." line is removed. Today's notes are added as
  now: the read-only prefix, or the primary-checkout and Creative Tim notes on the first turn.
- **Directory.** The child's location directory.
- **Read-only.** Follows the child's agent: an agent without edit permission (such as `explore`) runs AGY in
  plan mode on the sandboxed worker; others use default mode. *(design call)*
- **Model and effort.** From the requested model and variant, through `session/set_config_option`.
- **Stream mapping.** `agent_thought_chunk` → reasoning parts; `tool_call`/`tool_call_update` → a
  provider-executed `tool-call` and `tool-result` (native tool row) with AGY's kind, title and input;
  `agent_message_chunk` → text parts; turn usage → the `finish` usage. Stop reasons map to finish reasons.
- **Permissions.** AGY permission requests keep today's checks (`hostChecks`, `ctx.permission.assert`)
  against the child session and its agent.
- **Cancel.** The request's abort signal sends `session/cancel` to AGY.
- **Errors.** Quota, expired access, AGY missing or disabled, lost history and incomplete replies fail the
  turn with a clear message, so Desktop shows a native error row. Quota still reports to Smart Router's
  cooldown (`onQuotaError`).
- **Top-level use in build 1.** A request without a parent session fails with a clear error that top-level
  AGY arrives in a later release. *(design call, removed in build 2)*

### Restarts and plugin updates (build 1)

- **Plugin update, same process.** A running turn keeps its stream and worker on the old instance until it
  ends (proven). The new instance takes new turns. The old instance closes its workers after their turns,
  as 0.27.0 does.
- **OpenCode restart.** Run records stay in `<state>/agy-runs/`, now with the child session ID; still no
  prompts or replies. On start the plugin claims records whose owner process is gone (existing rules), stops
  the old AGY worker when PID and start time match, checks that parent and child exist and match the
  record's scope, then calls `ctx.session.prompt` on the child with `CONTINUE_PROMPT`. OpenCode runs the
  turn on the AGY model, which loads the AGY session with `requireHistory` and continues. OpenCode then posts
  the result and wakes the parent.
- **Recovery failure.** Lost history, AGY disabled or permissions unavailable fail the recovered turn with a
  clear error, so the child does not stay busy.
- **No delivering state.** OpenCode owns the result once the child finishes; `REPEAT_PROMPT` and the
  `delivering` state go away for new records.
- **Pending bridged call at restart (build 2).** Lost; the continue prompt covers it.

### Moving from 0.27.0 (build 1)

- Version-1 records (no child) are recovered the old way: `session/load`, continue or repeat, and a plain
  synthetic `<background-result>` without a child link. That path is removed in a later release.
- `agy_subagent` and `task (agent: Vibe)` are removed; calls to them fail as unknown tools. Notes and Smart
  Router answers change in the same release.

### Smart Router, Council, permissions, notes (build 1)

- Picks and Council seats on `agy-acp` drop `runner`; `model_ref` goes to the native `subagent`
  (`index.js` pick shaping, `src/council.js`). Council still skips AGY seats when AGY is off.
- The "runner `agy_subagent`" rules leave the tool description and injected notes; the Council procedure
  (`skills/vibe-council/references/procedure.md`) launches seats with `subagent`.
- AGY launches use OpenCode's native `subagent` permission. Rules written for the old tool name
  `agy_subagent` stop applying; the release notes say so.
- Injected notes change, so `scripts/live_check.py --injection` runs.

### Top-level AGY and the tool bridge (build 2)

- AGY models work as the main model of any session.
- **Tool bridge.** The plugin runs one local HTTP MCP server on `127.0.0.1`, with a random per-process path
  token and one path per OpenCode session. The AGY session gets it in `mcpServers` at `session/new` and
  `session/load`. `tools/list` returns the tools OpenCode offered in that request (`options.tools`);
  `tools/call` is emitted as a `tool-call` and ends the step with finish reason `tool-calls`; OpenCode runs
  the tool with its own permissions; the next `doStream` carries the tool result, which answers AGY's
  pending MCP call, and AGY's turn keeps streaming into that step.
- AGY's own permission requests for bridged tools (`MCP Tool <name>`) are allowed; OpenCode checks the real
  tool.
- A session woken by a background result continues the same AGY conversation. A session switched to AGY
  mid-way hands its earlier turns to AGY once.
- The bridge also serves AGY subagents, so they can use OpenCode's tools and nested subagents; OpenCode's
  depth limit applies.
- The system notes describe the bridged tools as the session's own tools, to avoid refusals; AGY's
  `systemPrompt.append` is the channel. *(builder's call on wording)*
- To check in build 2: whether AGY's own file and shell tools can be disabled so its work goes through
  OpenCode's tools and appears in the Changes view.
- A top-level turn interrupted by a restart is not auto-continued, as with any model; the next message
  continues the same AGY conversation. *(design call)*

### Removed

`src/agent-desktop.cjs`, the snapshot handoff in `src/agent-sessions.js`, the `agy_subagent` and `task`
tools and their descriptions, the Desktop bundle notes in `docs/development.md`.

## Known limits

- Build 1: AGY's own edits do not show in OpenCode's Changes view.
- A message sent to a running child arrives after AGY's current turn.
- AGY models are visible in the model picker (in build 1 they refuse top-level use).
- AGY writes bridged tool schemas under `~/.gemini/antigravity-cli/mcp/` (build 2; no secrets).
- The first AGY turn can take about 30 s before AGY acts.

## Checks

- Failing tests first for: provider registration and model list, stream mapping, prompt shaping, read-only
  by agent, permission routing, cancel, error mapping, the on-disk session map, recovery into a child, the
  version-1 record path, pick and seat shape. Build 2 adds the bridge (list, call, result, ordering).
- Live check per build on a private server with real AGY; never the user's running service.
  Build 1: native launch, follow-up, cancel, plugin update mid-run, restart mid-run.
  Build 2: top-level session using `execute` (model discovery, `smart_router_select`) and `subagent`.
- `scripts/live_check.py --injection` when notes change.
- Independent behavior and security review per build.

## Left to the builder

Module layout inside `src/` (following `AGENTS.md`), the on-disk map's file format and location under the
plugin state folder, how the provider refreshes when AGY is installed or toggled, exact error texts, and
note wording.
