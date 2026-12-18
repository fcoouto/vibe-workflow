# AGY subagents and orchestrator with native parity: design

Date: 2026-12-18. Base: `main` at `5c134ee5` (release 0.27.0). OpenCode 2.6.3 (Desktop), AGY 1.6.0,
opencode-agy-client 0.9.0.

## Intent

The user wants Antigravity CLI (AGY) subagents to have the closest possible parity with native OpenCode
subagents, and AGY to work as a top-level orchestrator that launches native subagents, discovers models and
uses Smart Router as today. OpenCode 2.6 stopped loading the Desktop bundle that imitated a subagent, so
0.27.0's AGY runs lost their clickable transcript and their launch rows stay "Started Vibe".

AGY stops imitating a subagent and becomes an OpenCode **model** through a third-party provider plugin, so
the launch row, clickable child, live transcript, result row, wake, follow-ups, cancel and labels are
OpenCode's own.

## Decisions (user)

- **Adopt opencode-agy-client** (MIT, npm `opencode-agy-client`, provider `agy-client`) as the AGY provider.
  The user installs it; vibe-workflow treats it as an external provider, like Google AI plan. **Not pinned**:
  the published version.
- **Retire** `agy_subagent`, the direct `task (agent: Vibe)` tool, Smart Router's `runner` tag and the
  `/vibe-agy-cli` consent, with no aliases. Installing and signing in to agy-client is the consent.
- **Subscription only.** Smart Router offers AGY only when agy-client signs in with Google login
  (`oauth-personal` or `oauth-business`). A Gemini API key or Vertex sign-in bills per use, so AGY is skipped.
- **Compaction accepted.** agy-client answers OpenCode's compaction by running AGY's own `/compact` on AGY's
  own conversation.
- **No restart recovery.** An interrupted AGY subagent is handled like any native one: the coordinator
  decides whether to follow up.
- **0.27.0 runs open at upgrade** get one error notice.
- **Notes:** delivered as an OpenCode per-session instruction entry (proven below). If a later OpenCode or
  agy-client release breaks delivery, AGY runs without them rather than blocking the release.
- **Orchestrator:** a top-level AGY session reaches Smart Router through a note, a skill and a `vibe-select`
  command, not an MCP server. The user asked for a spike first and would otherwise build our own adapter;
  the spike passed.

## Terms guardrails (Antigravity Additional Terms, section 6)

Only the unmodified `agy` over ACP; never its login or tokens; AGY keeps its own loop and tools; titles and
`session.generate` never reach AGY (agy-client keeps titles local and refuses `generate`); compaction only as
AGY's own `/compact`; one user, no pooling; sensible parallel load. agy-client also runs a local quota bridge
that handles the user's auth; vibe-workflow does not use it.

## Evidence

All live checks ran on private OpenCode 2.6.3 servers with isolated config, data and state, real AGY and the
user's existing `agy` login; never the user's running service.

### Candidate review (code only)

| | opencode-agy-client 0.9.0 | opencode-agy-auth 1.6.0 | JoseGalRe antigravity-acp 0.16.1 |
|---|---|---|---|
| Native `subagent` on its models | Supported | Should work | Blocked on purpose |
| Internal calls to AGY | Titles local, `generate` refused, `/compact` | All sent to AGY | Titles local, `generate` refused |
| Who runs tools | AGY's loop; permission requests go to `permission.assert` | OpenCode; AGY's tools removed | AGY's loop |
| Outside OpenCode | Nothing | Installs a plugin into global AGY config | Nothing |

OpenCode 2.6.3 request kinds are `primary | compaction | title | generate`; a native subagent's turns are
`primary`.

### agy-client live test

- Lists no models until a sign-in method is set (`/connect`, or `ANTIGRAVITY_ACP_AUTH_METHOD`); models arrive
  about 20 s after start: Gemini 4 neon, carbon, hydrogen (variants `low` to `xhigh`), three orchestrator
  models, Claude Opus and Sonnet 5.5.
- Native `explore` subagent: native child, live tool rows, native result and wake. Follow-up through
  `sessionID` continues the same AGY conversation.
- AGY wrote a file without asking although `edit` was `ask`: AGY's own settings approve in-project writes
  (same as 0.27.0).
- SIGTERM and SIGKILL mid-run: no resume, no result (OpenCode behavior for any model).

### Orchestrator spike

A throwaway plugin, a `smart-router` skill and a `vibe-select` command; the real `scripts/select.py` on a
copy of the user's Smart Router state.

1. **Note delivery.** A system part pushed in a `context` hook reached AGY only when our plugin loaded first:
   OpenCode runs hooks in registration order, and agy-client clears `input.system` after reading it. A
   per-session instruction entry (`ctx.session.instructions.entry.put` in the `prompt` hook) reached AGY in
   both load orders, from the first turn. OpenCode builds entries into the instructions before any hook;
   agy-client forwards non-core entries to AGY.
2. **Skill alone fails.** Without the note, AGY ignored the skill 2 of 2 times and used its own built-in
   "invoke subagent", which bypasses OpenCode and Smart Router.
3. **Note + skill + command.** 9 of 9 sessions (Gemini 4 hydrogen and neon) loaded the skill and ran
   `vibe-select` before delegating, with sensible `work_kind` values. `OPENCODE_SESSION_ID` (agy-client sets
   it on AGY's environment) matched the calling session every time. The selector answered `selected`.
4. **Pick to launch.** 3 of 3 launched an OpenCode subagent on exactly the pick
   (`agy-client/gemini-4-hydrogen#high`, including from a neon session); the result woke the session and AGY
   answered from it (30–38 s).
5. **Child tracking.** `session.created` events carried each child's parent and model.
6. **Permissions.** One shell allow rule (`*vibe-select*`) covered every call; no prompts.

## Design: build 1 (AGY subagents and routing)

### Smart Router routing

- The Antigravity route maps to provider `agy-client`. Picks are plain refs (`agy-client/<model>#<effort>`,
  matching agy-client's variant IDs) without `runner`. `subagent_only` goes.
- **Availability.** AGY is offered only when OpenCode's model list for the location has `agy-client` models
  and agy-client's sign-in is Google login (`oauth-personal` or `oauth-business`). The method is read from
  OpenCode's `agy-client` connection (external `oauth-personal` or `oauth-business`), or
  `ANTIGRAVITY_ACP_AUTH_METHOD` when no connection is active. A Gemini API key, `agent-platform` (Vertex),
  or any other non-subscription connection or env method counts as metered; a sign-in stored only in
  agy-client's own settings (unreadable to other plugins) counts as not subscription (reported as
  `signed_out`). With no method, AGY is unavailable. "Installed but not signed in" and "metered sign-in"
  are distinct unavailable reasons with a notice.
- **Cold start.** Only when agy-client is installed with Google login and its models are not listed yet, the
  model list waits for them, bounded (20 s, once per plugin instance) and cancelled by the request's abort
  signal. Picks never wait when agy-client is absent or signed out. `models()` stops excluding the AGY
  provider and drops the local `agy models` reader.
- **Orchestrator models** (`/orchestrator/i`) are excluded from routes and Council; agy-client refuses them as
  subagent models.
- **Rename.** `agy-acp-subscription` maps to provider `agy-client` in `config/routes.json` and
  `runtime/plans/antigravity/route.py`. Plan-internal labels stay: route path `agy-acp-subscription`, and
  account source and digest label `agy-acp`. Ratings are keyed by creator, not provider, so there is no
  stored-data migration.
- **No suffix folding.** agy-client lists base models with native variants; when it falls back to suffixed IDs
  (`src/acp-client.ts:115`), folding them into `base#effort` gives refs its subagent broker rejects. The
  `fold` step does not apply to `agy-client`; refs use the listed ID and variant as they are.
- **Usage.** The `agy usage` reader stays and runs only when agy-client is available with Google login.
  Every consent check (`agy.enabled()` in `runtime/plans/antigravity/agy.py`, `index.js` `agyEnabled()`,
  `runtime/accounts/routing_observations.py`) is replaced by that availability check, so removing the consent
  file never switches off usage or billing.
- **Quota.** agy-client turns have no HTTP response, so the `http.response` hooks never see them. vibe-workflow
  watches `session.step.failed` events on `agy-client` models for agy-client's quota errors (HTTP 429,
  `insufficient_quota` or `rate_limit_exceeded`) and feeds the existing AGY cooldown (`--agy-limit`). The
  failing session's model is resolved (as `src/claude-limit-events.js` does) to pick the AGY quota group, and a
  `retry-after` value is passed along, so a short burst does not start the long fallback cooldown.
  *(builder proves the event shape with a forced error; real quota cannot be triggered on demand)*

### Council

AGY seats use `agy-client/...` refs, launch with the native `subagent` tool, and are skipped when AGY is
unavailable. `src/council.js` drops the consent check. `skills/vibe-council/references/procedure.md` changes.

### Notes reach AGY

- For sessions on `agy-client` models, the `prompt` hook puts one instruction entry
  (`vibe-workflow.notes`) with a 1.5 s deadline, reading the model from `prompt.model` or the session
  (`ctx.session.get`, since OpenCode 2.6.3 prompts carry no model), and including the notes that apply:
  primary-checkout warning (only when the session's agent can edit, read through agent and session
  permissions, since the `prompt` hook has no tool list), Creative Tim, and in build 2 the Smart Router
  note. Notes that do not apply are removed from the entry; no entry when none apply. A turn on any other
  model removes the entry, so a model switch leaves nothing stale.
- The entry holds stable text only. Per-step lines (the "ready to rate" reminders) stay out: agy-client
  re-sends instructions when they change, and caps them at 32,000 characters.
- Non-AGY sessions are unchanged: their notes keep riding on tool descriptions.

### Restarts and upgrade

- No plugin recovery. A vibe-workflow update mid-run no longer affects AGY runs.
- 0.27.0 records still open at upgrade get one `<background-result state="error">` in their parent: the run
  stopped at the upgrade, the AGY session ID, and that its worker may still be running. The records are then
  removed.
- Users without agy-client get a one-time notice that AGY now needs opencode-agy-client.
- AGY launches use OpenCode's `subagent` permission; rules for `agy_subagent` and the consent file
  (`agy-cli/enabled.json`) become unused. Release notes name the change. The consent file is left in place.
- vibe-workflow checks agy-client's version at start, read from OpenCode's plugin list (`ctx.plugin.list()`),
  and treats AGY as unavailable below a tested minimum (0.9.0), with a notice. The live check runs against
  the published version.

### Setup

`vibe-prepare-my-workspace` checks OpenCode's config plugin list for `opencode-agy-client` (version
>= 0.9.0) and offers to add it to the user's OpenCode config, only with the user's confirmation; sign-in
itself is reported by vibe-workflow's notices inside OpenCode. The `agy_cli` feature leaves
`src/onboarding.js` and `skills/vibe-onboard-project/references/procedure.md`. The README AGY paragraph
changes through the impeccable skill.

### Removed

`src/agy-acp.js`, `src/agy-runs.js`, `src/agy-consent.js` and `/vibe-agy-cli`, the snapshot handoff in
`src/agent-sessions.js`, `src/agent-desktop.cjs`, the `agy_subagent` and `task` tools and their descriptions,
`executeAgy`, `settleRun`, `recoverRun`, the runner shaping in `launchTargets`, `agy_quota_interrupted`, the
consent checks (replaced as above), the `./gui-experimental` export in `package.json` with the matching
checks in `scripts/validate.py` and `tests/tooling/test_package.py`, the AGY and Desktop bundle
sections of `docs/development.md`, and their tests. `ROUTER_NOTE` and the `smart_router_select` description
drop `runner`, `agy_subagent` and `task`. `runtime/plans/antigravity/agy.py` stays.

## Design: build 2 (AGY as orchestrator with Smart Router)

- **Note.** For top-level `agy-client` sessions with Smart Router on, the notes entry adds: Smart Router is
  on; before delegating, load the `smart-router` skill and follow it; launch subagents only with OpenCode's
  subagent tool, never AGY's built-in one; the `vibe-select` command's path.
- **Skill.** vibe-workflow ships `skills/smart-router/SKILL.md` (bridged to AGY by agy-client): when to ask,
  the request fields, using `route.model_ref` exactly, showing the notice when there is no pick, rating after
  a child finishes, and quota retries as `ROUTER_NOTE` describes.
- **Command.** `vibe-select '<json>'` and `vibe-select rate '<json>'` are thin clients. They read the running
  plugin's endpoint file and call it with `OPENCODE_SESSION_ID`. The plugin runs the same code path as the
  `smart_router_select` and `smart_router_feedback` tools (preference check, model list, notices, `pick_id`,
  pick records) and returns the same JSON. The plugin writes the launcher at a stable path under its state
  folder.
- **Endpoint.** One loopback HTTP listener per plugin instance on `127.0.0.1`, random port, 32-byte random
  token compared in constant time, `Host` must be the loopback address and port. Endpoint files live in a
  `0700` folder under the state folder, one per instance keyed by PID and location, written atomically with
  mode `0600`, removed on unload; files of dead processes are pruned. The command picks the instance for its
  session's location.
- **Request checks in the plugin.** Body read with a byte limit while streaming; JSON parsed and validated
  against the tools' own input schemas and bounds in JavaScript (the tool runner's checks do not apply here,
  and `select.py` is skipped when there are no models). The session ID must exist, belong to this location and
  run on an `agy-client` model (`ctx.session.get`); otherwise the call is refused. Model-supplied arguments
  are data only: never passed to a shell, only to the selector's stdin as JSON.
- **Rating.** The "ready to rate" reminder cannot reach AGY (agy-client clears the tool list), and children
  AGY launches bypass the `subagent` tool hook. So each `vibe-select` answer includes the session's pending
  unrated picks, and the skill tells AGY to rate a pick with `vibe-select rate` after its child finishes.
- **Launcher.** A standalone standard-library script with no checkout path inside; it only reads the endpoint
  file and forwards its argument.
- **Permission.** `vibe-prepare-my-workspace` offers one shell allow rule, `<launcher path> *`.
- A top-level AGY turn interrupted by a restart is not continued, as with any model.

## Known limits

- AGY approves in-project writes on its own; OpenCode's `edit: ask` does not apply to them (as in 0.27.0).
- agy-client drops the parent's `deny edit` and `deny subagent` rules for children that are not read-only
  (`src/subagent-broker.ts:1055`). The security review assesses it; a fix goes upstream.
- agy-client is a large, fast-moving dependency (about 21k lines), unpinned. A breaking release can stop AGY
  until fixed; the version floor and live check limit the damage. macOS is officially untested upstream; it
  worked in every live test here.
- Without the notes entry, AGY prefers its own built-in subagent, which bypasses OpenCode.
- AGY's first turn can take about 30 s. Not yet tested: an agy-client update during a turn; a stronger model
  as orchestrator.

## Checks

- Failing tests first: route and pick shape on `agy-client`; availability reasons (missing, not signed in,
  metered, below the version floor); orchestrator exclusion; rename migration; quota event mapping; Council
  seat shape; the notes entry (which sessions, edit-only warning, removal on model switch); consent checks
  replaced; the 0.27.0 notice; build 2's endpoint (token, `Host`, size, schema, foreign or non-AGY session,
  file lifecycle), command, launcher and pending-pick rating.
- Package: every new or removed shipped file in both `package.json` `files` and `scripts/manifest.py`.
  Affected tests include `tests/plugin/{agy-acp,agy-runs,agy-consent,agent-sessions,onboarding,council,plugin}`
  and `tests/runtime/{test_agy,test_antigravity,test_council,test_routing,test_select_cli}`.
- Live check on a private server with the published agy-client and real AGY: Smart Router pick launched with
  `subagent`, Council seat, notes reaching AGY, quota event mapping, vibe-workflow reload mid-run, provider
  missing; build 2 adds orchestrator delegation through the skill and `vibe-select`, on two models.
- `scripts/live_check.py --injection` when notes change. `scripts/live_check.py` drops the AGY worker checks.
- Docs: `docs/development.md`, the skills above, release notes.
- Independent behavior and security review per build.

## Reviews

Two independent reviews (Claude Sonnet 5.5, Gemini 4 hydrogen, both over AGY, read-only): 16 and 11
findings, all folded in. The user approved the design after the second.

## Left to the builder

Module layout in `src/`, the endpoint file format, exact error, notice and note texts, and the skill's
wording.
