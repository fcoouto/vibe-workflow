# AGY Top-Level Session Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Antigravity (`agy-client`) top-level sessions and subagents native Vibe Workflow parity—delivering live project/skill policy in `vibe-workflow.notes`, exposing `onboard` and `council` over `vibe-select`, ingesting `executed: true` AGY tool calls into Title Sync, and auto-continuing across agent-initiated `session_move`—without forking `opencode-agy-client`.

**Architecture:** `src/agy-notes.js` assembles a deterministic, `< 4,500`-character settings-derived workflow policy for `agy-client` sessions, clears cached session text on `session.moved`, and exposes `refresh(sessionID)` for synthetic resume turns. `src/orchestrator-endpoint.js` and `scripts/vibe-select.py` start on any top-level AGY prompt when `opencode-agy-client` is installed and add `/v1/onboard` and `/v1/council` routes sharing the exact schemas and core handlers of `src/onboarding.js` and `src/council.js`. `src/agy-session-move.js` owns a destination-side 1-shot `ctx.session.synthetic` continuation after `session_move`, and `src/session-titles.js` ingests AGY `executed: true` `write`, `edit` and `shell` tool parts inside each session's FIFO queue before turn-end evaluation.

**Tech Stack:** Node 24 ES modules (OpenCode 2.6 plugin contract, `node:http`, `node:crypto`, `node:test`), Python 3.11+ standard library (`urllib.request`, `unittest`).

**Spec:** `docs/superpowers/specs/2026-12-19-agy-top-session-parity-design.md`

**Tests:**
- Affected tier: `node --test --test-timeout=120000 <files>` and `python3 -B -m unittest <modules>`, as named in each task (each task's implementer runs only its task's test command before committing, never the full suite unless that task names it).
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js" && rm -rf /private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/vibe-dist-check && python3 -B scripts/package.py --output /private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/vibe-dist-check && python3 -B scripts/validate.py --root /private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/vibe-dist-check`
- Local queued full run: `python3 -B '/Users/fcouto/.local/share/opencode/worktree/13464e/agy-top-session-parity/scripts/run_queued.py' --deadline-minutes 15 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js" && rm -rf /private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/vibe-dist-check && python3 -B scripts/package.py --output /private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/vibe-dist-check && python3 -B scripts/validate.py --root /private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/vibe-dist-check'`
- Full gate location: `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` (`.github/workflows/check.yml`), run once on the final tree on the pushed draft pull request head (plus the queued local full run before `[READY]`). Expected full-run duration: ~3 minutes locally, ~5 minutes in CI.
- Per-test timeouts: Node tests enforce `--test-timeout=120000` (120 s per test); Python `unittest` has no built-in per-test timeout (bounded at suite level by `run_queued.py`).

## Global Constraints

- Google Antigravity Additional Terms Section 6: only unmodified `agy` over ACP; AGY keeps its own tool loop; never send title/summary/`session.generate` calls or supervisory linter synthetic turns to `agy`; never read AGY tokens or `opencode-agy-client`'s quota bridge; keep loopback folders `0700` and endpoint files `0600` with UID checks, constant-time 32-byte bearer token comparison, and exact `Host: 127.0.0.1:<port>` check.
- `vibe-workflow.notes` entry must stay strictly `< 4,500` characters worst-case with all features enabled (including Creative Tim), spawn zero git subprocesses after `editNote`'s cached directory lookup and zero `ctx.session.list` calls on `onPrompt`, and produce byte-identical text across turns when settings and checkout directory have not changed.
- Native OpenCode injected-note constants (`MODEL_NOTE`, `ROUTER_NOTE`, `FRONTEND_CONTEXT`, `CREATIVE_TIM_CONTEXT`, `primaryCheckoutNote`) keep their exact wording and `const <NAME> =` literal declarations so native providers and `scripts/live_check.py --injection` do not change.
- Notes, rules and skill text speak in levels and facts, never model family names (`gemini`, `claude`, `gpt`, `opus`, `sonnet`), and `skills/vibe-onboard-project/references/procedure.md` must not contain `Antigravity`, `agy_cli`, `vibe-agy-cli` or `agy was not found`.
- Subagents (`typeof info?.parentID === "string"`) remain refused (`403 foreign_session`) on every loopback endpoint route (`select`, `rate`, `onboard`, `council`) and never start the endpoint.
- Any new shipped file (`src/agy-session-move.js`) must be registered in `package.json` (`files`), `scripts/manifest.py` (`FILES`), `tests/tooling/test_package.py` (`expected`), `tests/plugin/plugin.test.js` (`fixture()`), and `tests/plugin/onboarding.test.js` (`vibe-setup-argv`) in the same commit.
- Standard library only (Node 24 ESM, Python 3.11+); write failing tests first; commit per task; never touch or restart the user's running OpenCode service.

## Execution Strategy

Skill: `subagent-driven-development`, **serial**, one implementer at a time, each task reviewed before the next. Reason: Tasks 1–3 define the schemas, handlers and policy builders that Task 5 wires in `index.js`, and Tasks 4–5 touch the shared `src/*` manifest and test fixture lists, so serial execution avoids merge conflicts while giving each boundary an independent review gate.

Order: Task 1 → Task 2 → Task 3 → Task 4 → Task 5 → Task 6 → Task 7. After Task 7, run one independent whole-branch behavior review plus the `vibe-security-review` tier-3 ship check (`src/orchestrator-endpoint.js`, `src/request-check.js` and `src/onboarding.js` touch loopback authentication, schema validation and permission enforcement), resolve any findings with affected tests, and then run `finishing-a-development-branch` Step 1's full gate once before marking the pull request `[READY]`.

## Review Focus

1. **Primary → worktree → primary round-trip leaving stale `vibe-workflow.notes` without the primary-checkout guard.** Moving back to a previously visited directory hits `agy-notes.js`'s per-session `remembered` map unless `session.moved` clears it across all copies, and `ctx.session.synthetic` skips OpenCode's `prompt` hook unless `refresh(sessionID)` runs before `synthetic`. Pinned in Tasks 3, 4 and 5.
2. **Interactive `edit: ask` approval during `vibe-select onboard` timing out or misreporting `no_endpoint`.** A `socket.timeout` (`TimeoutError`) is an `OSError` subclass in Python; unless caught before `OSError`, `vibe-select.py` silently advances to unrelated endpoints and reports `no_endpoint`, and 90 s is short for human review. Pinned in Task 1 (300 s timeout for `onboard`, immediate `{"state":"failed","reason":"timeout"}` exit 1).
3. **`gh pr merge` and `session_move` executed in the same AGY turn.** `session.moved` fires before `session.execution.succeeded`, appending `{ type: "location-switched", previous }` to `context` and causing the source copy to `forget(sessionID)` and potentially shut down. Destination-owned auto-continue and turn-end Title Sync ingestion resolving pre-switch tool calls against `previous.location.directory` ensure neither the PR merge record nor the Turn 2 resume is lost. Pinned in Tasks 4 and 6.
4. **Malformed regex or prototype-key smuggling in `checkRequest` when `pattern` and `anyOf` are added.** Non-string `pattern` schemas, non-string values against `pattern`, empty `anyOf`, and `__proto__`/`constructor` own properties inside `anyOf` branches must fail closed (`false`) without throwing. Pinned in Task 1.
5. **Infinite `session_move` ping-pong or manual UI move waking an idle session.** Manual UI moves on idle sessions have no active turn completion with an `executed: true` `"session move"` tool part, and trailing `{ type: "synthetic", description: "vibe-workflow session move continue" }` entries in `context` stop auto-continue once `>= 2` consecutive resumes have fired since the last `{ type: "user" }` message. Pinned in Task 4.

---

### Task 1: Schema checker keywords, `/v1/onboard` & `/v1/council` routes, and `vibe-select` subcommands

**Files:**
- Modify: `src/request-check.js`, `src/orchestrator-endpoint.js`, `scripts/vibe-select.py`
- Test: `tests/plugin/request-check.test.js`, `tests/plugin/orchestrator-endpoint.test.js`, `tests/runtime/test_vibe_select_cli.py`

**Interfaces:**
- Produces:
  - `checkRequest(schema, value)` in `src/request-check.js` additionally supports `type: "boolean"` (`typeof value === "boolean"`), `type: "null"` (`value === null`), `pattern` (validated unconditionally whenever `Object.hasOwn(schema, "pattern")`: requires `typeof schema.pattern === "string"` and a valid `new RegExp(schema.pattern)` inside `try/catch`, returning `false` on any schema error even for non-string `value`, and testing `regex.test(value)` when `typeof value === "string"`), and `anyOf` (`Array.isArray(schema.anyOf) && schema.anyOf.length > 0 && schema.anyOf.some((sub) => checkRequest(sub, value))`). Unknown keywords still return `false`.
  - `ROUTES` in `src/orchestrator-endpoint.js`: `new Map([["/v1/select", "select"], ["/v1/rate", "rate"], ["/v1/onboard", "onboard"], ["/v1/council", "council"]])`.
  - `scripts/vibe-select.py`:
    - CLI forms: `vibe-select '<json>'` → `select` (`90` s timeout); `vibe-select rate '<json>'` → `rate` (`90` s timeout); `vibe-select council '<json>'` → `council` (`90` s timeout); `vibe-select onboard '<json>'` → `onboard` (`300` s timeout, `ONBOARD_TIMEOUT_SECONDS = 300`).
    - `forward(path, body, port, token, timeout=TIMEOUT_SECONDS)` catches `(TimeoutError, socket.timeout)` and `urllib.error.URLError` whose `error.reason` is `(TimeoutError, socket.timeout)` before generic `OSError`, returning `"timeout"` (a distinct sentinel) so `main()` immediately emits `{"state": "failed", "reason": "timeout"}` with exit code `1` without trying further candidate endpoints.

- [ ] **Step 1: Write the failing tests**
  - In `tests/plugin/request-check.test.js`:
    - Update `"fails closed on an unknown keyword"` to use `{ type: "string", format: "uri" }` (since `pattern` is now supported).
    - Add tests for `boolean` (`true`/`false` pass, `1`/`"true"`/`null` fail), `null` (`null` passes, `undefined`/`false`/`""` fail), `pattern` (`"^[a-f0-9]{64}$"` accepts 64 lowercase hex and rejects 63 hex or uppercase; non-string `pattern: 123` or invalid regex `"["` returns `false` without throwing even when `value` is `42`), `anyOf` (`[{ type: "null" }, { type: "string", pattern: "^[a-z0-9_-]{1,32}$" }]` accepts `null` and `"high"`, rejects `""`, `"BAD"`, `42`, and `anyOf: []`), and own `__proto__` key inside an `anyOf` object branch.
  - In `tests/plugin/orchestrator-endpoint.test.js`:
    - Extend `SCHEMAS` and `echo` with `onboard` and `council`, and add tests proving `/v1/onboard` and `/v1/council` validate schemas, enforce `Host`/token/session checks, reach `handlers.onboard` and `handlers.council`, and work end-to-end through the installed `vibe-select` launcher (`["onboard", ...]` and `["council", ...]`).
  - In `tests/runtime/test_vibe_select_cli.py`:
    - Add `test_onboard_and_council_use_their_paths_and_timeouts` (`/v1/onboard` and `/v1/council` forwarded with compact JSON; unit-check `ONBOARD_TIMEOUT_SECONDS == 300` and `TIMEOUT_SECONDS == 90`), extend `test_bad_argv_is_refused_without_a_request` with `("onboard",)`, `("council",)`, `("unknown", "{}")`, and add `test_timeout_stops_search_and_reports_timeout` (covering both direct socket read timeout on a stalled server and `URLError(TimeoutError())` while a second live server waits: launcher exits `1` with `{"state": "failed", "reason": "timeout"}` and `second.requests == []`).

- [ ] **Step 2: Run affected tests to verify both Node and Python suites fail**
  Run: `node --test --test-timeout=120000 tests/plugin/request-check.test.js tests/plugin/orchestrator-endpoint.test.js; python3 -B -m unittest tests.runtime.test_vibe_select_cli`
  Expected: FAIL in both runners (`boolean`/`pattern`/`anyOf` rejected, `/v1/onboard` 404, `onboard` argv refused).

- [ ] **Step 3: Implement `src/request-check.js`, `src/orchestrator-endpoint.js`, and `scripts/vibe-select.py`**
  - Add `boolean` and `null` to `TYPES`, and `pattern` and `anyOf` to `KEYWORDS` and `checkRequest` in `src/request-check.js`.
  - Add `["/v1/onboard", "onboard"]` and `["/v1/council", "council"]` to `ROUTES` in `src/orchestrator-endpoint.js`.
  - Add `ONBOARD_TIMEOUT_SECONDS = 300`, `"onboard"` and `"council"` subcommands, and `TimeoutError` handling in `scripts/vibe-select.py`.

- [ ] **Step 4: Run affected tests (including callers) to verify they pass**
  Run: `node --test --test-timeout=120000 tests/plugin/request-check.test.js tests/plugin/orchestrator-endpoint.test.js tests/plugin/plugin.test.js && python3 -B -m unittest tests.runtime.test_vibe_select_cli && python3 -B scripts/validate.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/request-check.js src/orchestrator-endpoint.js scripts/vibe-select.py tests/plugin/request-check.test.js tests/plugin/orchestrator-endpoint.test.js tests/runtime/test_vibe_select_cli.py
  git commit -m "feat: add onboard and council routes to vibe-select and endpoint"
  ```

---

### Task 2: Shared `onboarding` and `council` answers with endpoint permission boundary

**Files:**
- Modify: `src/onboarding.js`, `src/council.js`
- Test: `tests/plugin/onboarding.test.js`, `tests/plugin/council.test.js`, `tests/plugin/request-check.test.js`

**Interfaces:**
- Consumes: `canEdit` from `src/agy-notes.js`; `checkRequest` from Task 1.
- Produces:
  - `registerOnboarding(ctx, ...)` in `src/onboarding.js` returns `{ input, answer }`:
    - `input`: the `vibe_workflow_onboard` JSON Schema object.
    - `answer(request, invocation = {})`: `Promise<string>` returning `JSON.stringify({ client: "opencode", ...value })`. The native tool wraps `execute: async (request, invocation) => ({ content: await answer(request, invocation) })`.
    - When `op === "apply"` and `proposed.change !== "none"`:
      - Native tool path (`invocation.fromEndpoint !== true`): unchanged (`sessionID`, `messageID`, `id` required or `project_permission_unavailable`; `ctx.permission.assert` called with `source: { type: "tool", messageID, id }` and rejections rethrown).
      - Endpoint path (`invocation.fromEndpoint === true`): requires `typeof ctx.permission?.assert === "function"` and non-empty `invocation.sessionID` (else `blocked("project_permission_unavailable")`); reads `session = await ctx.session?.get?.({ sessionID: invocation.sessionID })` (if null or throws → `blocked("project_permission_unavailable")`) and `agent = typeof session?.agent === "string" ? await ctx.agent?.get?.({ agentID: session.agent }).catch(() => null) : null`; checks `canEdit([...(Array.isArray(agent?.permissions) ? agent.permissions : []), ...(Array.isArray(session?.permissions) ? session.permissions : [])])` (if `false` → `blocked("project_permission_denied")`); calls `await ctx.permission.assert({ sessionID: invocation.sessionID, ...(typeof session.agent === "string" && { agent: session.agent }), action: "edit", resources: [path], save: [path] })` without `source`. If `ctx.permission.assert` rejects, returns `blocked(signal?.aborted ? "project_settings_cancelled" : "project_permission_denied")`; if `signal?.aborted` after it resolves, returns `blocked("project_settings_cancelled")`.
  - `registerCouncil(ctx, { roster, onRoster })` in `src/council.js` returns `{ input, answer }`:
    - `input`: the `vibe_council_roster` JSON Schema object.
    - `answer(request, { signal, sessionID } = {})`: `Promise<string>` running `roster(request, signal)`, notifying `onRoster?.(sessionID, okRefs)` (swallowing `onRoster` errors), and returning `JSON.stringify(result)`. The native tool wraps `execute: async (request, context) => ({ content: await answer(request, context) })`.

- [ ] **Step 1: Write the failing tests**
  - In `tests/plugin/onboarding.test.js`:
    - Add tests calling the returned `onboarding.answer(request, { sessionID: "ses_1", signal, fromEndpoint: true })`:
      - `preview` and `inspect` (`git_workflow`, `security_review`, `creative_tim_ui`, `frontend_skills`) match the native tool byte-for-byte.
      - `apply` calls `ctx.permission.assert` with `{ sessionID: "ses_1", agent: "build", action: "edit", resources: [".vibe-workflow/settings.json"], save: [".vibe-workflow/settings.json"] }` and **no** `source` key, then writes settings.
      - `apply` with full-scope `edit: deny` in agent or session permissions returns `state: "blocked", reason: "project_permission_denied"` without calling `ctx.permission.assert` or writing.
      - `apply` when `ctx.permission.assert` rejects returns `state: "blocked", reason: "project_permission_denied"` (while the native tool still rethrows), and returns `reason: "project_settings_cancelled"` when `signal` aborted during the prompt.
      - `apply` when `ctx.session.get` fails or returns null returns `reason: "project_permission_unavailable"`.
  - In `tests/plugin/council.test.js`:
    - Add a test proving `registerCouncil` returns `{ input, answer }` and `await answer({ v: 1 }, { sessionID: "ses_1", signal })` returns the exact JSON string as the registered tool and triggers `onRoster("ses_1", okModels)`.
  - In `tests/plugin/request-check.test.js`:
    - Extend `"fixtures match the live schemas"` to also validate valid and invalid requests against the live `vibe_workflow_onboard` and `vibe_council_roster` `input` schemas registered by `index.js`.

- [ ] **Step 2: Run affected tests to verify they fail**
  Run: `node --test --test-timeout=120000 tests/plugin/onboarding.test.js tests/plugin/council.test.js tests/plugin/request-check.test.js`
  Expected: FAIL (`registerOnboarding` and `registerCouncil` return `undefined`).

- [ ] **Step 3: Implement shared `{ input, answer }` in `src/onboarding.js` and `src/council.js`**
  - Import `canEdit` from `./agy-notes.js` in `src/onboarding.js`, implement the `fromEndpoint` permission branch, and return `{ input, answer }`.
  - Extract `input` and `answer` in `src/council.js` and return `{ input, answer }`.

- [ ] **Step 4: Run affected tests (including callers) to verify they pass**
  Run: `node --test --test-timeout=120000 tests/plugin/onboarding.test.js tests/plugin/council.test.js tests/plugin/request-check.test.js tests/plugin/plugin.test.js && python3 -B scripts/validate.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/onboarding.js src/council.js tests/plugin/onboarding.test.js tests/plugin/council.test.js tests/plugin/request-check.test.js
  git commit -m "feat: share onboarding and council handlers for endpoint calls"
  ```

---

### Task 3: AGY location guard, `refresh()`, single session read, and compact workflow policy (`src/agy-notes.js`, `src/primary-checkout-note.js`, `src/skill-advice.js`)

**Files:**
- Modify: `src/agy-notes.js`, `src/primary-checkout-note.js`, `src/skill-advice.js`
- Test: `tests/plugin/agy-notes.test.js`, `tests/plugin/primary-checkout-note.test.js`, `tests/plugin/skill-advice.test.js`

**Interfaces:**
- Produces:
  - `src/skill-advice.js` exports `FRONTEND_CONTEXT` (`export const FRONTEND_CONTEXT = ...`, keeping the `const FRONTEND_CONTEXT =` token sequence for `scripts/live_check.py`) and `CREATIVE_TIM_REVIEW` (`export const CREATIVE_TIM_REVIEW = ...`).
  - `createPrimaryCheckoutNote` in `src/primary-checkout-note.js`: `note(sessionID, known)` uses `known` (`{ directory, parentID }`) when `known !== undefined`, skipping `await session(sessionID)`.
  - `createAgyNotes(ctx, { notesFor, deadlineMs = DEADLINE_MS })` in `src/agy-notes.js`:
    - Immediately after `const session = await sessionInfo(sessionID)` and **before** `if (providerID !== PROVIDER) return removeEntry(...)`: when `typeof ctx.location?.directory === "string"` and `typeof session?.location?.directory === "string"`, resolves both with `realpath` (caching `ctx.location.directory`'s resolved path once, falling back to the raw string if `realpath` fails) and returns without calling `removeEntry`, `putEntry` or `notesFor` when they differ (so a sibling location copy never removes or overwrites another directory's session entry).
    - Passes `{ sessionID, agentID, canEdit: editable, topLevel, directory: typeof session?.location?.directory === "string" ? session.location.directory : null, parentID: typeof session?.parentID === "string" ? session.parentID : null }` to `notesFor`.
    - Returns `{ onPrompt, refresh: (sessionID) => onPrompt({ sessionID }), forget, close }`.
  - New policy helpers exported from `src/agy-notes.js` (`routerNote(launcher)` stays exported with its exact existing string):
    - `export function bridgeNote(launcher, { routerOn = false, onboarded = false } = {}): string`:
      - Let `hasLauncher = typeof launcher === "string" && launcher.length > 0` and `commands = hasLauncher ? \` When a skill calls vibe_workflow_onboard or vibe_council_roster, run: \${launcher} onboard '<json>' or \${launcher} council '<json>'.\` : ""`.
      - When `routerOn === true && hasLauncher`: returns `routerNote(launcher) + commands`.
      - Otherwise (whenever `!routerOn || !hasLauncher`, including `routerOn === true` when `startEndpoint` returned `null` so `"Smart Router command"` never appears without a real launcher): starts with `"vibe-workflow: Launch subagents only with OpenCode's subagent tool, never your built-in subagent."`, appends `MODEL_NOTE`'s rule when `onboarded === true` (explicit request to set `subagent` `model` and `#variant`: checked Council roster for Council seats, otherwise user's model, active skill's model, or requested tier on this session's provider; otherwise unset), and appends `commands`.
    - `export function agyWorkflowNotes({ topLevel = false, onboarded = false, gitWorkflow = null, shipCheck = false, creativeTim = false, queuePath = QUEUE } = {}): string[]` (where `const QUEUE = fileURLToPath(new URL("../scripts/run_queued.py", import.meta.url))`):
      - Returns the ordered array of non-empty note strings for the session:
        1. All AGY sessions: `FRONTEND_CONTEXT`; when `creativeTim === true`, `"vibe-workflow: Load creative-tim-ui before designing or editing any UI/UX, or pause and ask if unavailable; install nothing and configure no registry.\n" + CREATIVE_TIM_FOUNDATION`; when `onboarded === true`, the sized TDD rule (run the task's named test command, or affected tests of changed modules plus callers, before calling a change done; run the full suite only when the task names it).
        2. Top-level AGY sessions (`topLevel === true`) when `onboarded === true`: one deterministic project-policy note covering `ask_question`, `brainstorming` stakes-sized builder check (plus up to 5 costliest flaws, no rewrites, path only, level 3 / top tier), `writing-plans` (`vibe-project-layout`, pre-approved recommended execution method without asking which method, `## Execution Strategy` with exact parallel streams-and-cap approval question required before concurrent dispatch in `executing-plans` or `subagent-driven-development`, and fresh level-3 plan review unless reversible), sized test gate (affected-tier vs full gate `ci <jobs>` or local `python3 -B '<queuePath>' --deadline-minutes <twice expected, or 60> -- sh -c '<full command>'`, implementer brief rule, merge-base / `git bisect` failure triage), UI polish (`impeccable`, no secrets, `UI polish` PR section, non-blocking), `gitWorkflow?.state === "on"` rules (worktree without asking, report if primary left `main`, `git switch -c <branch>` if `worktree_create` left detached HEAD, end turn after `session_move` without asking user to reply `continue`, skip `finishing-a-development-branch` menu and open `[BLOCKED]` draft → `[READY]` PR via `vibe-pull-requests`, return to `[BLOCKED]` draft on push/base change, plain `&&`-only delivery commands, live `agent_merge` merge + clean primary fast-forward vs stop at `[READY]`, live `worktree_cleanup` pre-`[READY]` leftover check + post-merge cleanup & older merged-worktree sweep moving out with `session_move` first vs keep worktree), `shipCheck === true` (`vibe-security-review` sized ship check once per branch and current `Security` PR section before `[READY]`/merge), `creativeTim === true` (`CREATIVE_TIM_REVIEW`), and explicit user override in this session.
      - Contains zero model family names (`gemini`, `claude`, `gpt`, `opus`, `sonnet`).

- [ ] **Step 1: Write the failing tests**
  - In `tests/plugin/primary-checkout-note.test.js`: add a test proving `note("ses_1", { directory: primary, parentID: null })` returns the primary-checkout note without calling the `session` callback.
  - In `tests/plugin/agy-notes.test.js`:
    - Update `seen` assertions to include `directory: null, parentID: null` (or session's directory/parentID).
    - Add tests for: location mismatch (`ctx.location.directory = "/repo"` while `session.location.directory = "/wt"` on both AGY and non-AGY models → neither `put`, `remove` nor `notesFor` runs); `refresh("ses_1")` updating the entry without a `prompt` object; `bridgeNote` for Smart Router on vs off (onboarded and unonboarded, with and without `launcher`, including `bridgeNote(null, { routerOn: true, onboarded: true })` omitting `"Smart Router command"` while keeping the `subagent` + `MODEL_NOTE` rules); `agyWorkflowNotes` role scoping (child gets `FRONTEND_CONTEXT`, deduplicated Creative Tim and TDD rule only, never coordinator rules), live reflection of `agent_merge` (`true` vs `false`), `worktree_cleanup` (`true` vs `false`), `shipCheck` (`true` vs `false`), `creativeTim` (`true` vs `false`), byte-identical determinism across repeated calls, absence of model family names, and worst-case combined character budget (`primaryCheckoutNote("/Users/example/very/long/project/checkout/path")`, `bridgeNote("/Users/example/.local/state/vibe-workflow/smart-router/orchestrator/vibe-select", { routerOn: true, onboarded: true })`, and `agyWorkflowNotes` with every flag `true`) strictly `< 4500` characters.

- [ ] **Step 2: Run affected tests to verify they fail**
  Run: `node --test --test-timeout=120000 tests/plugin/agy-notes.test.js tests/plugin/primary-checkout-note.test.js tests/plugin/skill-advice.test.js`
  Expected: FAIL (`bridgeNote`/`agyWorkflowNotes`/`refresh` missing, `known` ignored).

- [ ] **Step 3: Implement `src/skill-advice.js`, `src/primary-checkout-note.js`, and `src/agy-notes.js`**
  - Export `FRONTEND_CONTEXT` and `CREATIVE_TIM_REVIEW` in `src/skill-advice.js`.
  - Support optional `known` in `src/primary-checkout-note.js`.
  - Add location check (before `providerID !== PROVIDER`), `refresh`, `bridgeNote` and `agyWorkflowNotes` in `src/agy-notes.js`.

- [ ] **Step 4: Run affected tests (including callers and `test_live_check`) to verify they pass**
  Run: `node --test --test-timeout=120000 tests/plugin/agy-notes.test.js tests/plugin/primary-checkout-note.test.js tests/plugin/skill-advice.test.js tests/plugin/pr-hook.test.js tests/plugin/plugin.test.js && python3 -B -m unittest tests.tooling.test_live_check && python3 -B scripts/validate.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/skill-advice.js src/primary-checkout-note.js src/agy-notes.js tests/plugin/agy-notes.test.js tests/plugin/primary-checkout-note.test.js
  git commit -m "feat: build compact live workflow policy and location guard for AGY notes"
  ```

---

### Task 4: Destination-owned 1-shot `session_move` auto-continue (`src/agy-session-move.js`)

**Files:**
- Create: `src/agy-session-move.js`
- Test: `tests/plugin/agy-session-move.test.js`
- Modify: `package.json`, `scripts/manifest.py`, `tests/tooling/test_package.py`, `tests/plugin/plugin.test.js`, `tests/plugin/onboarding.test.js`

**Interfaces:**
- Consumes: `PROVIDER` from `src/agy-client.js`; `isRunning`, `serverStart` from `src/session-titles.js`.
- Produces (`src/agy-session-move.js`):
  - `export const DESCRIPTION = "vibe-workflow session move continue"`
  - `export const SETTLE_MS = 250`, `export const RETRY_MS = 500`, `export const MAX_MOVES_PER_USER = 2`
  - `export function createAgySessionMove(ctx, { refreshNotes = async () => {}, started = serverStart(), settleMs = SETTLE_MS, retryMs = RETRY_MS, lookupMs = 2000, ttlMs = 10000, now = Date.now } = {}): { onEvent(event: object): void, close(): void }`:
    - Canonicalizes paths synchronously via `canonical(dir)`: returns `null` unless `typeof dir === "string" && isAbsolute(dir)`, returning `realpathSync(dir)` inside `try/catch` and falling back to `dir` on `ENOENT`/error. Computes `here = canonical(ctx.location?.directory)` once at factory creation.
    - Uses `globalThis[Symbol.for("vibe-workflow.agy-move.v1")] ??= { recentMoves: new Map(), claimed: new Set() }` (evicting oldest entries past `128` moves and `256` claims) plus an instance-local `generations = new Map()` (evicting oldest past `256`) bumped on `started`, `failed`, `interrupted`, `deleted` and `close()` so any in-flight async lookup, timer or `refreshNotes` call aborts cleanly.
    - `onEvent(event)`:
      - `session.moved`: resolves `realDest = canonical(event?.data?.location?.directory)`; if `realDest`, stores `recentMoves.set(sessionID, { destination: realDest, at: now() })`; if `realDest === here`, schedules `maybeResume(sessionID)` (covers `moved` arriving after `succeeded`).
      - `session.execution.succeeded`: if `recentMoves.get(sessionID)` has `destination === here` and `now() - move.at <= ttlMs`, schedules `maybeResume(sessionID)`.
      - `session.execution.started`: bumps `generations` and cancels any pending settle/retry timer for `sessionID`.
      - `session.execution.failed`, `session.execution.interrupted`, `session.deleted`: bumps `generations`, deletes `recentMoves` entry, and cancels any pending timer for `sessionID`.
    - `maybeResume(sessionID)` (only when `!closed`, `here !== null`, `typeof ctx.session?.synthetic === "function"`, and `typeof ctx.session?.context === "function"`):
      1. Captures `gen = generations.get(sessionID) ?? 0` and `live = () => !closed && (generations.get(sessionID) ?? 0) === gen`. Reads `ctx.session.get({ sessionID })` and `ctx.session.context({ sessionID })` bounded by `lookupMs`; returns if `!live()`.
      2. Requires: `info` top-level (`typeof info?.parentID !== "string"`), `info?.model?.providerID === PROVIDER`, `canonical(info?.location?.directory) === here`, and `!isRunning(info?.time, started)`.
      3. Normalizes context list (`Array.isArray(raw) ? raw : raw?.messages ?? raw?.data`), walks backward skipping trailing `row?.type === "location-switched"` entries, and collects assistant rows until the most recent `row?.type === "user"` or `row?.type === "synthetic"` entry. Requires at least one assistant row, a non-empty string `lastAssistant.id`, every collected row to be `type === "assistant"` on `model?.providerID === PROVIDER`, and at least one completed `executed: true` tool part with `name === "session move"` (`part?.state?.status === "completed"`).
      4. Counts `row?.type === "synthetic" && row?.description === DESCRIPTION` entries after the last `row?.type === "user"` entry in `list`; aborts if `>= MAX_MOVES_PER_USER`.
      5. Builds `token = (typeof movePart.id === "string" && movePart.id) || lastAssistant.id` and claims `claimKey = `${sessionID}:${token}`` in `claimed` (returning immediately if already present).
      6. Waits `settleMs` (`unref`ed timer tracked per `sessionID`), returns if `!live()`, awaits `refreshNotes(sessionID)` (swallowing errors), returns if `!live()`, and then re-reads `session.get` and `session.context` (bounded by `lookupMs`, returning if `!live()`) to confirm `!isRunning(freshInfo?.time, started)`, `canonical(freshInfo?.location?.directory) === here`, and no new `user`, `synthetic` or `assistant` entry was appended after `lastAssistant.id`.
      7. Calls `ctx.session.synthetic({ sessionID, text: \`[Session moved to ${here}. Continue from where you left off.]\`, description: DESCRIPTION, delivery: "queue", resume: true })`. If `synthetic` rejects and `live()`, waits `retryMs` (`unref`ed), re-runs the post-refresh check of step 6, and if `live()` tries `synthetic` once more.
    - `close()`: marks closed, clears all active timers, and clears `generations`.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/agy-session-move.test.js`:
  - Fires once on destination copy after `session.moved` → `session.execution.succeeded`, refreshing notes before `ctx.session.synthetic` and passing `delivery: "queue", resume: true, description: DESCRIPTION`.
  - Fires once when `session.execution.succeeded` arrives before `session.moved`, when a closing assistant message follows the `"session move"` step in the same turn, and when trailing `{ type: "location-switched" }` entries sit at the end of `context`.
  - Survives `sourceDir` copy `close()` before the 250 ms timer elapses because the destination copy owns the timer.
  - Multi-location broadcast with two copies at `here` (or duplicate events) fires `synthetic` at most once (`Symbol.for` claim).
  - Stays silent on: manual idle UI moves (last turn had no `"session move"` tool part, or was already claimed), missing `id` on both `movePart` and `lastAssistant` (refused without poisoning `claimed`), failed/interrupted/deleted sessions, subagents (`parentID`), non-`agy-client` models, failed `"session move"` tool part (`status: "error"`), `session.execution.started` or `session.deleted` arriving during initial lookup, during the 250 ms settle window, **or while `refreshNotes(sessionID)` is awaiting**, and when 2 `DESCRIPTION` synthetic entries already exist after the last `type: "user"` entry (resets once a new `type: "user"` entry appears).
  - Retries `ctx.session.synthetic` once after `retryMs` on transient rejection, and cancels cleanly on `close()`.

- [ ] **Step 2: Run affected tests to verify they fail**
  Run: `node --test --test-timeout=120000 tests/plugin/agy-session-move.test.js`
  Expected: FAIL (`src/agy-session-move.js` missing).

- [ ] **Step 3: Implement `src/agy-session-move.js` and register it in all five file lists**
  - Create `src/agy-session-move.js`.
  - Add `"src/agy-session-move.js"` to `package.json` (`files`), `scripts/manifest.py` (`FILES`), `tests/tooling/test_package.py` (`expected`), `tests/plugin/plugin.test.js` (`fixture()` copy list), and `tests/plugin/onboarding.test.js` (`vibe-setup-argv` copy list).

- [ ] **Step 4: Run queued full suite (touches `package.json`, manifest, and shared test fixtures)**
  Run: `python3 -B '/Users/fcouto/.local/share/opencode/worktree/13464e/agy-top-session-parity/scripts/run_queued.py' --deadline-minutes 15 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js" && rm -rf /private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/vibe-dist-check && python3 -B scripts/package.py --output /private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/vibe-dist-check && python3 -B scripts/validate.py --root /private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/vibe-dist-check'`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/agy-session-move.js tests/plugin/agy-session-move.test.js package.json scripts/manifest.py tests/tooling/test_package.py tests/plugin/plugin.test.js tests/plugin/onboarding.test.js
  git commit -m "feat: add destination-owned session_move auto-continue for AGY"
  ```

---

### Task 5: Wire unconditional AGY endpoint startup, live policy notes, move cache reset and auto-continue (`index.js`)

**Files:**
- Modify: `index.js`
- Test: `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: Task 1 `/v1/onboard` & `/v1/council` routes; Task 2 `onboarding.{input, answer}` & `council.{input, answer}`; Task 3 `bridgeNote`, `agyWorkflowNotes`, `agyNotes.refresh`, `editNote.note(sessionID, known)`; Task 4 `createAgySessionMove`.
- Produces in `index.js`:
  - `ensureEndpoint()` runs on any `topLevel` `agy-client` prompt (regardless of whether Smart Router is `"on"`, `"off"` or `"not_onboarded"`), still starting only when `await agy.installed()` is true.
  - `endpointSchemas` includes `select`, `rate`, `onboard: structuredClone(onboarding.input)` and `council: structuredClone(council.input)`.
  - `startEndpoint` `handlers` includes `select`, `rate: feedbackAnswer`, `onboard: (request, context) => onboarding.answer(request, { ...context, fromEndpoint: true })`, and `council: council.answer`.
  - `agyNotes` `notesFor({ sessionID, canEdit, topLevel, directory: sessionDir, parentID })` runs all reads concurrently via `Promise.all` with **per-read `.catch(...)` guards** so one failing reader never wipes the remaining notes (`canEdit ? editNote.note(sessionID, sessionDir ? { directory: sessionDir, parentID } : undefined).catch(() => null) : null`, `inspectRouter().catch(() => ({ state: "blocked" }))`, `gitWorkflow.inspect().catch(() => null)`, `onboarded().catch(() => false)`, `shipCheck().catch(() => false)`, `creativeTimOn().catch(() => false)`, `topLevel ? ensureEndpoint().catch(() => null) : null`—never calling `ensureEndpoint()` on child prompts). Keeps `editNote` first in `notes`, appends `...agyWorkflowNotes({ topLevel, onboarded: isOnboarded, gitWorkflow: gitState, shipCheck: hasShipCheck, creativeTim: hasCreativeTim })`, and for `topLevel` appends `bridgeNote(started?.launcher ?? null, { routerOn: routerState === "on" && !closed, onboarded: isOnboarded })`.
  - Declares `const agyMove = createAgySessionMove(ctx, { refreshNotes: (id) => agyNotes.refresh(id), started: serverStart() })` **before** the lifecycle `ctx.event.subscribe` loop (avoiding TDZ on early events).
  - Lifecycle event subscription (`ctx.event.subscribe`) listens to `["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.moved", "session.deleted"]`:
    - On `"session.moved"`: calls `agyNotes.forget(sessionID)`.
    - Forwards every event to `agyMove.onEvent(event)`.
  - Plugin cleanup calls `agyMove.close()`.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/plugin.test.js`:
  - Update the subscribed event types assertion at `tests/plugin/plugin.test.js` lines 1206–1207 to match the six lifecycle event types above, and update `"Smart Router off removes the router note on the next prompt"` (lines 3890–3902) so turning Smart Router off replaces `"Smart Router command"` with the non-router `bridgeNote` (`<launcher> onboard` / `<launcher> council`) instead of removing the whole entry.
  - Add tests verifying:
    - Top-level AGY prompt with `opencode-agy-client` installed and Smart Router `"off"` (or unonboarded) **still starts the endpoint** and puts `bridgeNote(launcher, { routerOn: false, ... })` plus `FRONTEND_CONTEXT`, while an AGY child prompt never starts the endpoint.
    - `onPrompt` invokes `ctx.session.get` **exactly once** per prompt (reused by `editNote`).
    - Without `opencode-agy-client` installed, no endpoint starts, while top-level AGY sessions still receive `bridgeNote(null, ...)` and workflow notes.
    - Endpoint `/v1/onboard` (`preview`, `inspect`, and permission-checked `apply`) and `/v1/council` work end-to-end through `index.js`, while child AGY sessions (`parentID`) and non-AGY sessions are refused (403).
    - Changing `.vibe-workflow/settings.json` (`agent_merge`, `worktree_cleanup`, `security_review`, `creative_tim_ui`) updates `vibe-workflow.notes` on the very next AGY prompt.
    - Emitting `session.moved` clears `agyNotes`'s remembered cache so moving primary → worktree → primary re-puts the primary-checkout note, and triggers `agyMove` auto-continue after a `"session move"` turn.

- [ ] **Step 2: Run affected tests to verify they fail**
  Run: `node --test --test-timeout=120000 tests/plugin/plugin.test.js`
  Expected: FAIL (`/v1/onboard` schema/handler not wired in `index.js`, endpoint not started when Smart Router off, `session.moved` not forgetting `agyNotes`).

- [ ] **Step 3: Implement wiring in `index.js`**
  - Capture `const onboarding = await registerOnboarding(...)` and `const council = await registerCouncil(...)`.
  - Wire `endpointSchemas`, `handlers`, `notesFor`, `agyMove` (declared before `ctx.event.subscribe`), `session.moved` `agyNotes.forget(sessionID)`, and `agyMove.close()`.

- [ ] **Step 4: Run affected tests (including every `index.js` caller and `test_live_check`) to verify they pass**
  Run: `node --test --test-timeout=120000 tests/plugin/plugin.test.js tests/plugin/agy-notes.test.js tests/plugin/agy-session-move.test.js tests/plugin/onboarding.test.js tests/plugin/council.test.js tests/plugin/request-check.test.js tests/plugin/pr-hook.test.js tests/skills/pull-request-skill.test.js tests/skills/workspace-skill.test.js && python3 -B -m unittest tests.tooling.test_live_check && python3 -B scripts/validate.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add index.js tests/plugin/plugin.test.js
  git commit -m "feat: wire AGY policy notes, onboard/council routes, and move resume"
  ```

---

### Task 6: Title Sync turn-end ingestion of AGY `executed: true` tool parts (`src/session-titles.js`)

**Files:**
- Modify: `src/session-titles.js`
- Test: `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: `PROVIDER as AGY_PROVIDER` from `src/agy-client.js`.
- Produces in `src/session-titles.js`:
  - `read(sessionID)` caches `providers.set(sessionID, typeof info?.model?.providerID === "string" ? info.model.providerID : null)` (bounded to `MAX_PARENTS`, cleared in `forget(sessionID)` **and** on `session.execution.started` (`TURNS[0]`) so mid-session model switches between native and `agy-client` are observed on the next turn).
  - `execute.after` records `event.messageID` (when a non-empty string) in `nativeMessages` (bounded Set, max `256`, cleared on `close()`).
  - `receiver` in `globalThis[OWNERS]` adds `settled: async (id) => { await Promise.resolve(); return chains.get(id) ?? Promise.resolve() }`. In `TURNS`, capture `const turnJob = enqueue(sessionID, async admitted => { ... })` and chain `if (event.type !== TURNS[0]) turnJob.then(() => { if (!sessions.has(sessionID)) return wakeRoot(sessionID, event.created) }).catch(() => {})` so same-directory AGY child ingestion always finishes before `wakeRoot` runs. In `wakeRoot(sessionID, created)`, when `project` is set, read `childInfo = await read(sessionID)` and if `childInfo?.location?.directory` resolves to another loaded `otherOwner` (`otherOwner !== receiver`) in `owners`, await `Promise.race([otherOwner.settled(sessionID), new Promise((done) => setTimeout(done, deadline))])` before enqueuing `evaluate(root, true, ...)` on the root.
  - Inside `TURNS`'s `enqueue(sessionID, async admitted => { ... })`, compute `const ended = event.type !== TURNS[0]`, run `if (!ended) retired.delete(sessionID)`, then `if (ended) await ingestAgyTurn(sessionID, admitted)`, and **only after `ingestAgyTurn` completes** read `const batch = attempts.get(sessionID)` before `acceptWork(..., true)` and `evaluate(sessionID, ended, null, admitted)`:
    - Fast-path skip (zero `ctx.session.context` calls on non-AGY sessions, at most one `read(sessionID)`): returns immediately if `typeof ctx.session?.context !== "function"`, `!await on()`, `!current(sessionID, admitted)`, or `providers.get(sessionID) === null` / a cached non-`AGY_PROVIDER` string. Otherwise calls `const info = await read(sessionID)` once and returns unless `info?.model?.providerID === AGY_PROVIDER && await owns(info) === true && current(sessionID, admitted)`.
    - Reads `ctx.session.context({ sessionID })` bounded by `deadline`, normalizes `list = Array.isArray(raw) ? raw : raw?.messages ?? raw?.data`, slices entries after the last `row?.type === "user"` or `row?.type === "synthetic"` entry, and locates the first `row?.type === "location-switched"` entry (if any) whose `previous?.location?.directory` is a string (`preSwitchCwd`).
    - For each assistant row (`row?.type === "assistant"`, `typeof row.id === "string"`, `row.model?.providerID === AGY_PROVIDER`, not in `nativeMessages` or `seenAgyMessages`):
      - Adds `row.id` to `seenAgyMessages` (bounded Set, max `256`, cleared on `close()`).
      - Uses `stepCwd = (rowBeforeSwitch && preSwitchCwd) ? preSwitchCwd : here`.
      - First, for each completed `executed: true` `write` part (`part?.type === "tool" && part.executed === true && part.state?.status === "completed"`) whose `part.state.input?.path` matches `ARTIFACT`, awaits `route(sessionID, resolve(stepCwd, part.state.input.path), admitted)` (before planless `editPaths`, matching native `execute.after` → `step.ended` order so a turn writing a spec and editing code binds a normal spec task).
      - Second, collects `editPaths = []` from completed `executed: true` `write`/`edit` parts with `typeof part.state.input?.path === "string"`; if `!sessions.has(sessionID) && !retired.has(sessionID) && editPaths.length`, awaits `forward(sessionID, stepCwd, { paths: editPaths }, admitted)`.
      - Third, for each completed `executed: true` `shell` part with `typeof part.state.input?.command === "string"`:
        - Two-stage output unwrap: first extract `rawText` from `part.state.content` (plain string, joined `[{ type: "text", text }]` blocks, or `part.state.content` object), then if `rawText` (or `part.state.content`) parses as a JSON object carrying `stdout`, `stderr`, `output`, `exitCode` or `exit_code`, extract `jsonExit` and unwrap `output` / joined `[stdout, stderr]` (so JSON wrapped inside `[{ type: "text", text: '{"stdout":"...","exit_code":1}' }]` is unwrapped too).
        - Verifies foreground zero-exit completion: `!part.state.input.background`, unwrapped text does not start with `"Tool is running as a background task"`, any numeric `jsonExit` or `part.state.metadata?.exit`/`exitCode` is `0`, and any `/^Command exited with code (-?\d+)\./` header or `/\[exit code:\s*(-?\d+)\]\s*$/` trailer parses `0`.
        - Runs `classify(command)` (`RECORDING`) and `titleActions(command)` (with `dir = part.state.input.workdir ?? part.state.input.cwd ?? stepCwd`, setting `action.cwd = resolve(stepCwd, dir, action.dir ?? ".")` and `action.created = createdPull({ content: unwrappedText })` on `pr_create`), awaiting `record(sessionID, admitted, action, legacy)` in order (or `record(sessionID, admitted, null, true)` when `!actions.length && legacy`).

- [ ] **Step 1: Write the failing tests** in `tests/plugin/session-titles.test.js`:
  - Non-AGY sessions (`providerID: "claude-agent"` or missing `model`) make **zero** `ctx.session.context` calls on turn end, and switching a session's model mid-session from `"claude-agent"` to `"agy-client"` (on `session.execution.started`) ingests that turn's AGY tool parts.
  - Top-level AGY session: `executed: true` `write` of `docs/superpowers/specs/2026-12-19-x-design.md` binds at 1 cell (`WAITING · X`) on turn end (including when `edit` of `src/a.js` appears in the same assistant message, binding a spec task rather than a `kind: "work"` task); `write` of `docs/superpowers/plans/2026-12-19-x.md` attaches the plan; planless `edit`/`write` of `src/a.js` binds a 2-cell work meter via `matchesWork` even with empty `event.data.files`.
  - Top-level AGY session `executed: true` `shell`: `git push -u origin feat/x && gh pr create --draft --title "[BLOCKED] X"` records `pushedOid` and `createdNumber` (both when `state.content` is `[{ type: "text", text: "Command exited with code 0.\n\nCommand output:\nhttps://github.com/org/repo/pull/42\n" }]` and when it is `[{ type: "text", text: '{"stdout":"https://github.com/org/repo/pull/42\\n","exit_code":0}' }]` or plain JSON string); `gh pr merge 42 --squash` advances and retires at 5 cells.
  - Rejects failed or backgrounded AGY `shell` parts (`"Command exited with code 1."`, `"[exit code: 2]"`, `{"exit_code":1}`, `[{ type: "text", text: '{"stdout":"ok","exit_code":1}' }]`, `"Tool is running as a background task..."`, `input.background: true`, or `state.status: "error"`).
  - Same-turn `gh pr merge 42 --squash` + `session move` (where `session.moved` fires before `session.execution.succeeded` and `context` ends with `{ type: "location-switched", previous: { location: { directory: worktreeDir } } }`): destination copy resolves `action.cwd` against `worktreeDir` and retires the title at 5 cells.
  - Both same-directory AGY subagent and cross-directory AGY subagent (root in primary copy A, AGY child in worktree copy B writing the plan or pushing): root's `wakeRoot` waits for the child's `ingestAgyTurn` (`turnJob` / `otherOwner.settled`) before evaluating root's cells.

- [ ] **Step 2: Run affected tests to verify they fail**
  Run: `node --test --test-timeout=120000 tests/plugin/session-titles.test.js`
  Expected: FAIL (AGY `executed: true` parts ignored without `execute.after`).

- [ ] **Step 3: Implement `ingestAgyTurn`, provider cache, and same/cross-directory `wakeRoot` ordering in `src/session-titles.js`**

- [ ] **Step 4: Run affected tests (including callers) to verify they pass**
  Run: `node --test --test-timeout=120000 tests/plugin/session-titles.test.js tests/plugin/agy-session-move.test.js tests/plugin/plugin.test.js && python3 -B scripts/validate.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/session-titles.js tests/plugin/session-titles.test.js
  git commit -m "feat: ingest AGY executed tool parts into Title Sync"
  ```

---

### Task 7: Provider-neutral skill command fallbacks, development docs, and isolated OpenCode verification

**Files:**
- Modify: `skills/vibe-onboard-project/SKILL.md`, `skills/vibe-council/references/procedure.md`, `skills/vibe-pull-requests/references/procedure.md`, `skills/vibe-pull-requests/references/worktree-cleanup.md`, `skills/vibe-security-review/SKILL.md`, `skills/vibe-security-review/references/ship-check.md`, `skills/vibe-prepare-my-workspace/references/procedure.md`, `docs/development.md`
- Test: `tests/skills/council-skill.test.js`, `tests/skills/pull-request-skill.test.js`, `tests/skills/security-review-skill.test.js`, `tests/skills/workspace-skill.test.js`, `tests/plugin/onboarding.test.js`

**Interfaces:**
- Consumes: Task 1 `vibe-select onboard '<json>'` and `vibe-select council '<json>'`; Tasks 3–6 runtime behavior.
- Produces:
  - One provider-neutral fallback sentence in each of the seven skill files above (never using the words `Antigravity` or `agy_cli`, and leaving `skills/vibe-onboard-project/references/procedure.md` untouched):
    - For `vibe_workflow_onboard`: `When \`vibe_workflow_onboard\` is not in your tool list, run \`<command from your vibe-workflow notes> onboard '<json>'\` with the same JSON object.`
    - For `vibe_council_roster` (`skills/vibe-council/references/procedure.md` Step 3): `When \`vibe_council_roster\` is not in your tool list, run \`<command from your vibe-workflow notes> council '<json>'\` with the same JSON object.`
  - Updated AGY bullets in `docs/development.md` (`Notes`, `Orchestrator`, plus `Session move auto-continue` and `Title Sync on AGY turns`) reflecting unconditional top-level endpoint startup when `opencode-agy-client` is installed, `/v1/onboard` (300 s timeout) and `/v1/council` (90 s timeout), `TimeoutError` → `timeout`, `< 4,500`-character static-per-settings policy, `session.moved` cache clear + `refresh(sessionID)`, `src/agy-session-move.js`, and `src/session-titles.js` turn-end `executed: true` ingestion.

- [ ] **Step 1: Write the failing tests**
  - Add assertions in `tests/skills/council-skill.test.js` (`council '<json>'`), `tests/skills/pull-request-skill.test.js` (`onboard '<json>'` in both `procedure.md` and `worktree-cleanup.md`), `tests/skills/security-review-skill.test.js` (`onboard '<json>'` in `SKILL.md` and `ship-check.md`), `tests/skills/workspace-skill.test.js` (`onboard '<json>'` under `## Project skills`), and `tests/plugin/onboarding.test.js` (`onboard '<json>'` in `vibe-onboard-project/SKILL.md`, while `"the onboarding procedure carries no AGY question, sign-in check or command handoff"` still passes).

- [ ] **Step 2: Run affected tests to verify they fail**
  Run: `node --test --test-timeout=120000 tests/skills/council-skill.test.js tests/skills/pull-request-skill.test.js tests/skills/security-review-skill.test.js tests/skills/workspace-skill.test.js tests/plugin/onboarding.test.js`
  Expected: FAIL (fallback command lines missing).

- [ ] **Step 3: Update the seven skill files and `docs/development.md`**

- [ ] **Step 4: Run affected tests and isolated OpenCode `2.6.3` end-to-end probe**
  - Run: `node --test --test-timeout=120000 tests/skills/council-skill.test.js tests/skills/pull-request-skill.test.js tests/skills/security-review-skill.test.js tests/skills/workspace-skill.test.js tests/plugin/onboarding.test.js && python3 -B -m unittest tests.tooling.test_opencode_version && python3 -B scripts/validate.py`
    Expected: PASS. (If `test_opencode_version` fails, run `python3 -B scripts/live_check.py --injection` per `AGENTS.md`.)
  - Run a disposable offline OpenCode `2.6.3` server probe in `/private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode` (isolated `HOME` and `XDG_*`, mock `agy-client` language model + stub `opencode-agy-client` plugin entry, zero live inference and zero contact with the user's running service) verifying in one run:
    1. Top-level session with Smart Router off receives `vibe-workflow.notes` naming `vibe-select`, `vibe-select onboard` (`preview`, `apply`, `inspect`) saves `.vibe-workflow/settings.json`, and `vibe-select council` (`{"v":1}`) answers over `/v1/council`.
    2. Turn 1 `session move` into a linked worktree auto-continues Turn 2 in the worktree with primary-checkout note removed and `agent_merge` / `worktree_cleanup` policy present.
    3. Turn 2 `executed: true` `write` (spec + plan) and code `edit` advance Title Sync on the real OpenCode `2.6.3` server, and a final turn combining `executed: true` delivery + `session move` back to the primary checkout preserves the delivery record across `location-switched.previous`, re-applies the primary-checkout note, and removes all temporary folders.

- [ ] **Step 5: Commit**
  ```bash
  git add skills/vibe-onboard-project/SKILL.md skills/vibe-council/references/procedure.md skills/vibe-pull-requests/references/procedure.md skills/vibe-pull-requests/references/worktree-cleanup.md skills/vibe-security-review/SKILL.md skills/vibe-security-review/references/ship-check.md skills/vibe-prepare-my-workspace/references/procedure.md docs/development.md tests/skills/council-skill.test.js tests/skills/pull-request-skill.test.js tests/skills/security-review-skill.test.js tests/skills/workspace-skill.test.js tests/plugin/onboarding.test.js
  git commit -m "docs: add CLI tool fallbacks to skills and document AGY parity"
  ```
