# AGY subagents with native parity: design

Date: 2026-12-18. Base: `main` at `5c134ee5` (release 0.27.0). OpenCode 2.6.3 (Desktop), AGY 1.6.0,
opencode-agy-client 0.9.0.

## Intent

The user wants Antigravity CLI (AGY) subagents to have the closest possible parity with native OpenCode
subagents, and AGY to work as a top-level session model that can launch native subagents, discover models
and use Smart Router as today. OpenCode 2.6 stopped loading the Desktop bundle that imitated a subagent, so
0.27.0's AGY runs lost their clickable transcript and their launch rows stay "Started Vibe".

The direction: AGY stops imitating a subagent and becomes an OpenCode **model**, so every native path that
runs a model (the `subagent` tool, a top-level session) runs AGY, and the launch row, clickable child, live
transcript, result row, wake, follow-ups, cancel and labels are OpenCode's own.

## Decisions

- **Adopt opencode-agy-client** (bukanpeneliti, MIT, npm `opencode-agy-client`) as the AGY provider, rather
  than build our own. The user chose it after a code review of the three strongest existing plugins and a
  live test. It is a separate product: the user installs it; vibe-workflow treats its provider `agy-client`
  as an external provider, like Google AI plan.
- **Not pinned.** The user installs the published version (user decision).
- **Retire** `agy_subagent`, the direct `task (agent: Vibe)` tool and Smart Router's `runner` tag, with no
  aliases. AGY launches go through the native `subagent` tool.
- **Two builds.** Build 1: AGY subagents through agy-client, Smart Router and Council on `agy-client`
  models, restart recovery, removal of the old AGY runner. Build 2: Smart Router reachable from a top-level
  AGY session.
- **Terms guardrails** (Antigravity Additional Terms, section 6): only the unmodified `agy` over ACP; never
  its login or tokens; AGY keeps its own loop and tools; OpenCode's internal calls (titles, compaction,
  `session.generate`) never reach AGY; one user, no pooling; sensible parallel load. agy-client meets these:
  titles stay local, `generate` is refused, AGY keeps its loop.

## Evidence

### Candidate review (code only)

| | opencode-agy-client 0.9.0 | opencode-agy-auth 1.6.0 | JoseGalRe antigravity-acp 0.16.1 |
|---|---|---|---|
| Native `subagent` on its models | Supported | Should work | Blocked on purpose |
| Internal calls to AGY | Titles local, `generate` refused | Sent to AGY (terms risk) | Titles local, `generate` refused |
| Who runs tools | AGY's loop; permission requests go to `permission.assert` | OpenCode; AGY's tools removed | AGY's loop |
| Outside OpenCode | Nothing | Installs a plugin into global AGY config | Nothing |

OpenCode 2.6.3 request kinds are `primary | compaction | title | generate`
(`packages/plugin/src/effect/session.ts:70`); a native subagent's turns are `primary`.

### Live test of opencode-agy-client (private 2.6.3 server, isolated config, data and state, real AGY)

- Needs a sign-in method before it lists models (`/connect`, or `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal`,
  which reuses the `agy` login through AGY's own ACP sign-in). Models arrive about 20 s after start: Gemini 4
  neon, carbon and hydrogen, three orchestrator models, Claude Opus and Sonnet 5.5.
- Native `explore` subagent on `agy-client/gemini-4-hydrogen`: native child, AGY's `read` as a live tool
  row, native result row and wake (about 8 s).
- Follow-up through `sessionID`: same AGY conversation, second result row.
- AGY wrote a file in the project without asking, although `edit` was `ask`: AGY's own settings approve
  in-project writes and send no permission request. 0.27.0 has the same limit (`docs/development.md`).
- Top-level session on an AGY model: Code Mode listed 18 models, AGY launched a native `general` subagent,
  its result woke the session, and the same AGY conversation answered.
- SIGTERM and SIGKILL mid-run (child inside `sleep 45`): no resume and no result within 7 minutes. SIGTERM
  left `Step interrupted` and a busy child; SIGKILL left the tool row running. OpenCode does not resume an
  interrupted child for any model (earlier probes); re-prompting the child with the continue prompt gives
  one native result and one wake (earlier probe 5).

### What agy-client passes to AGY

Its `context` hook clears `input.tools` and `input.system` and forwards, as instructions, every non-core
system entry and plain text part (`extractOpenCodeInstructions`). AGY gets agy-client's own bridges (Code
Mode with `tools.opencode.*`, subagent, skills, worktrees) and allow-listed MCP servers. So vibe-workflow's
tool-description notes do not reach AGY, and plugin tools such as `smart_router_select` are not offered.

## Design: build 1

### Smart Router

- The Antigravity plan route maps to provider `agy-client`. Picks become plain refs
  (`agy-client/<model>` with agy-client's variant, if any) without `runner`. *(builder reads the published
  variant IDs from OpenCode's model list)*
- AGY is offered only when OpenCode lists the `agy-client` provider for the session's location. Otherwise
  AGY is unavailable, like any missing provider.
- `subagent_only` goes; AGY can be a top-level pick.
- The `agy usage` reader, quota cooldowns, levels and ranking stay as they are. Quota errors from agy-client
  turns still feed the cooldown. *(builder's call on the signal: agy-client's error text or `agy usage`)*
- Stored feedback and scores keyed by `agy-acp/<model>` carry over to `agy-client/<model>`. *(builder's call:
  map on read, or migrate once)*

### Council

AGY seats use `agy-client/...` refs and launch with the native `subagent` tool. Seats are skipped when the
provider is missing. `skills/vibe-council/references/procedure.md` changes accordingly.

### Notes reach AGY

For requests on `agy-client` models, vibe-workflow adds its notes (primary-checkout warning, Creative Tim,
Smart Router rules) as a system instruction entry, which agy-client forwards to AGY. *(design call; the
builder verifies hook order live, since agy-client clears the system list in the same hook)*

### Restart recovery for native subagents

- On each native `subagent` launch, vibe-workflow records parent, child, agent, model and its owner process
  (PID and start time) under its state folder. No prompts or replies. The record clears when OpenCode posts
  the child's result.
- On start, records whose owner process is gone are checked: parent and child exist and match; the child's
  last turn was interrupted; the parent has no result for it; the child is not already running a newer turn
  (agy-client resumes some turns itself). Then vibe-workflow prompts the child once with the continue
  prompt. OpenCode runs the turn on the child's model, posts the result and wakes the parent.
- One continue per interruption. A failed continue leaves an error row, so nothing stays busy.
- **Scope: every provider, not only AGY** *(open question for the user)*: the gap is OpenCode's, and a
  re-prompt restarts a task the user already asked for.
- A vibe-workflow update mid-run no longer matters: OpenCode owns the run. Records survive the update.
- A top-level turn interrupted by a restart is not continued, as with any model.

### Moving from 0.27.0

- 0.27.0 run records still open at upgrade get one `<background-result state="error">` in their parent,
  saying the run stopped at the upgrade and naming the AGY session. No old-style recovery. *(open question
  for the user)*
- `agy_subagent` and `task (agent: Vibe)` fail as unknown tools. Notes and Smart Router answers change in the
  same release, so `scripts/live_check.py --injection` runs.
- AGY launches use OpenCode's `subagent` permission; rules written for `agy_subagent` stop applying. Release
  notes say so.

### Setup

`vibe-prepare-my-workspace` checks for opencode-agy-client and its sign-in method and offers to add the
plugin to the user's OpenCode config, only with the user's confirmation. The README line changes through the
impeccable skill.

### Removed

`src/agy-acp.js` (worker, permission bridge), `src/agy-runs.js`, the snapshot handoff in
`src/agent-sessions.js`, `src/agent-desktop.cjs`, the `agy_subagent` and `task` tools and their
descriptions, `executeAgy`, `settleRun`, `recoverRun`, `launchTargets` runner shaping, and the AGY and
Desktop bundle sections of `docs/development.md`. `runtime/plans/antigravity/agy.py` stays.

## Design: build 2 (top-level AGY with Smart Router)

agy-client already gives top-level AGY sessions, Code Mode model discovery and native subagents. Missing:
`smart_router_select` and vibe-workflow's other tools. A short spike picks one way:

- **A. Upstream contribution:** agy-client offers allow-listed OpenCode plugin tools to AGY over its MCP
  bridge, with OpenCode's permission check. Helps every plugin; depends on the maintainer.
- **B. vibe-workflow MCP server:** vibe-workflow serves its selector over a local MCP server that agy-client
  forwards through its `mcpForward` allow-list.

Recommended: try A, fall back to B. Smart Router's notes reach AGY through build 1's system entry.

## Known limits

- AGY approves in-project writes on its own; OpenCode's `edit: ask` does not apply to them (as in 0.27.0).
- agy-client is a large, fast-moving third-party dependency (about 21k lines), unpinned by the user's choice.
  A breaking release can stop AGY until fixed; the live check catches it.
- agy-client's macOS support is officially untested; it worked in the live test. Fixes go upstream.
- The user signs in once through agy-client.
- AGY's first turn can take about 30 s.
- Not yet tested: an agy-client update while an AGY turn runs.

## Checks

- Failing tests first for: Smart Router route and pick shape on `agy-client`, availability when the provider
  is missing, score carry-over, Council seat shape, the notes entry for `agy-client` requests, recovery
  records (write, clear, claim, every skip rule, one continue), and the 0.27.0 record notice.
- Live check on a private server with agy-client installed and real AGY; never the user's running service:
  Smart Router pick launched with `subagent`, Council seat, notes reaching AGY, SIGTERM and SIGKILL mid-run
  (one result, one wake), vibe-workflow reload mid-run, provider missing.
- `scripts/live_check.py --injection` when notes change.
- Independent behavior and security review per build.

## Left to the builder

Module layout in `src/`, the record file format and location, how runs are observed (tool hook or event),
exact error and notice texts, note wording.
