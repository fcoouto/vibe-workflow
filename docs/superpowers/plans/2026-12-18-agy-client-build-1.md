# AGY through opencode-agy-client, build 1: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Route Smart Router and Council AGY picks to the third-party `agy-client` provider and launch them with the native `subagent` tool, retiring vibe-workflow's own AGY runner.

**Architecture:** opencode-agy-client (installed by the user) runs AGY as an OpenCode model. vibe-workflow only decides availability (installed, version, Google sign-in), shapes picks as plain `agy-client/<model>#<effort>` refs, feeds quota errors to the existing cooldown, and gives AGY sessions their notes through one per-session instruction entry. The old worker, run records, consent and Desktop bundle are removed.

**Tech Stack:** Node 24 ESM plugin (`@opencode/plugin` 2.6 API), Python 3.11+ standard library runtime, `node:test`, `unittest`.

**Spec:** `docs/superpowers/specs/2026-12-18-agy-native-subagent-design.md` ("Decisions (user)" and "Design: build 1"). Build 2 (orchestrator, `vibe-select`) is a separate plan.

**Tests:**
- Affected tier: `python3 -B -m unittest <modules>` and `node --test <files>`, as named per task.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`.
- Queued full run (for tasks that touch package or tooling checks): `python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1797582260156/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 60 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"'`.
- Full gate runs in `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` (`.github/workflows/check.yml`), once on the final tree. Expected duration: unknown; assume under 15 minutes.
- No per-test timeout stops hung tests in either runner.

## Global Constraints

- Provider ID `agy-client`. Tested agy-client floor `0.9.0`, read from OpenCode's plugin list. Not pinned.
- Subscription only: AGY is offered only for sign-in methods `oauth-personal` or `oauth-business`. A key, `agent-platform`, an env connection, a method stored only in agy-client's own settings (unreadable to other plugins) or anything unknown counts as not subscription.
- Never resolve a key-type connection's credential. Never read AGY tokens.
- Orchestrator models (`/orchestrator/i`) are never routed or seated.
- Plan-internal labels stay: route path `agy-acp-subscription`, account source and digest label `agy-acp`. Ratings are keyed by creator, not provider. So no stored-data migration (spec "Rename" updated to match).
- No aliases for `agy_subagent`, `task (agent: Vibe)`, `runner`, `/vibe-agy-cli`.
- Every added or removed shipped file changes `package.json` `files`, `scripts/manifest.py` `FILES` and the expected list in `tests/tooling/test_package.py` in the same commit.
- Write the failing test first; commit per task; README only through the impeccable skill.
- `scripts/live_check.py --injection` runs once the notes and descriptions change (Task 8).
- Never use or restart the user's running OpenCode service in checks.

## Execution Strategy

Skill: `subagent-driven-development`, **serial**, one implementer at a time, each task reviewed before the next. Reason: Tasks 2–7 all edit `index.js`, and Task 3 (runtime) changes the pick shape that Task 4 consumes, so there is no useful overlap.

Order: 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8, then Task 9 (live check, orchestrator only).

## Review Focus

1. **Sign-in after start.** The user runs `/connect` mid-session; the next pick sees AGY without a restart. Pinned in Task 1 (`status()` per call) and Task 4.
2. **API-key connection.** Never resolved; AGY skipped with the metered notice. Pinned in Task 1.
3. **Cold start without agy-client.** Picks and rating never wait when agy-client is absent or signed out; the wait stops on abort. Pinned in Task 4.
4. **Model switch away from AGY.** The notes entry is removed on the next non-AGY prompt. Pinned in Task 7.
5. **0.27.0 record with a deleted parent or unsafe folder.** No crash, nothing posted for unsafe input, record removed. Pinned in Task 2.

---

### Task 1: AGY availability (`src/agy-client.js`)

**Files:**
- Create: `src/agy-client.js`; Test: `tests/plugin/agy-client.test.js`
- Modify: `package.json` (`files`), `scripts/manifest.py` (`FILES`), `tests/tooling/test_package.py` (expected list)

**Interfaces:**
- Produces:
  - `export const PROVIDER = "agy-client"`, `export const MIN_VERSION = "0.9.0"`.
  - `export const isOrchestrator = (id: string) => boolean` (`/orchestrator/i`).
  - `export function createAgyClient(ctx, { env = process.env } = {}): { status(): Promise<{ state: "available" | "missing" | "signed_out" | "metered" | "too_old", version: string | null }> }`.
  - `export const NOTICES: Record<"missing" | "signed_out" | "metered" | "too_old", string>`: one sentence each: install opencode-agy-client to use AGY; sign in to it with `/connect` and Google login; AGY skipped because its sign-in bills per use; update opencode-agy-client to 0.9.0 or later.

- [ ] **Step 1: Write the failing tests** with a fake `ctx` (`plugin.list` returning `[{ id, version }]`, `integration.connection.active`, `integration.connection.resolve` spy):
  - `missing when plugin list has no opencode-agy-client` → `{ state: "missing", version: null }`.
  - `too_old below 0.9.0` (`0.8.0`); `0.10.0` counts as newer than `0.9.0`.
  - `available with an external oauth-personal connection`: `active` → `{ type: "credential", method: "external" }`, `resolve` → `{ type: "external", methodID: "oauth-personal" }` → `available`, version `0.9.0`. Same for `oauth-business`.
  - `metered for agent-platform` (external, `methodID: "agent-platform"`).
  - `metered for a key connection and never resolves it` (`method: "key"`; `resolve` not called). `metered for an oauth connection` and `for an env connection` (`type: "env"`).
  - `no connection uses ANTIGRAVITY_ACP_AUTH_METHOD`: `oauth-personal` → `available`; `gemini-api-key` → `metered`; unset → `signed_out`.
  - `status reflects a sign-in made after creation`.
  - `failures read as signed_out` (`active` throws); `plugin.list` throws → `missing`.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-client.test.js`; expect FAIL (module missing).
- [ ] **Step 3: Implement `createAgyClient`.** Version from `ctx.plugin.list()` entry `opencode-agy-client` (numeric dotted compare). Sign-in order: `ctx.integration.connection.active("agy-client")`; credential+external → `resolve` → `methodID`; credential+key, credential+oauth or env → metered; no connection → `env.ANTIGRAVITY_ACP_AUTH_METHOD`. No caching. Register the file in the three lists.
- [ ] **Step 4: Run** `node --test tests/plugin/agy-client.test.js && python3 -B -m unittest tests.tooling.test_package && python3 -B scripts/validate.py`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: detect opencode-agy-client availability"`

### Task 2: Retire the old AGY runner and notify open 0.27.0 runs

**Files:**
- Create: `src/agy-upgrade.js`; Test: `tests/plugin/agy-upgrade.test.js`
- Delete: `src/agy-acp.js`, `src/agy-runs.js`, `src/agy-consent.js`, `src/agent-sessions.js`, `src/agent-desktop.cjs`, `tests/plugin/{agy-acp,agy-runs,agy-consent,agent-sessions}.test.js`
- Modify: `index.js`, `src/council.js`, `src/onboarding.js`, `scripts/select.py`, `package.json` (`files`, `exports`), `scripts/manifest.py`, `scripts/validate.py` (L55), `skills/vibe-council/references/procedure.md`, `tests/plugin/{plugin,onboarding,council}.test.js`, `tests/runtime/test_select_cli.py`, `tests/tooling/test_package.py` (expected list, exports, L165/174/230 references)

**Interfaces:**
- Consumes: Task 1 `createAgyClient`, `PROVIDER`, `isOrchestrator`, `NOTICES`.
- Produces:
  - `index.js` setup: `const agy = createAgyClient(ctx)`; `async function agyAvailable(): Promise<boolean>`; `async function agyState()` (the full status). Used by Tasks 4–7.
  - `createRoster({ models, check, pick, providers, agyAvailable = async () => false, routable })`; status `agy_disabled` becomes `agy_unavailable`; seats on `agy-client/...` refs, no `runner`.
  - `export async function noticeOldRuns(ctx, { dir: string, directory: string }): Promise<number>` in `src/agy-upgrade.js`.
  - `export function missingNoticeOnce(): boolean` in `src/agy-upgrade.js`: true the first time it is called in a process, false after.

- [ ] **Step 1: Write the failing tests**:
  - `agy-upgrade.test.js`, using a `0700` temp `dir` with version-1 records shaped as 0.27.0 wrote them (`v: 1`, `parent`, `sessionId`, `location`, `label`, `ownerScope`, `owner`):
    - `notices a record of this location`: one `ctx.session.synthetic({ sessionID: parent, resume: false, ... })` whose text is `<background-result kind="subagent" state="error" ...>` naming the AGY session ID and saying the run stopped at the upgrade and its AGY worker may still be running; record removed; returns 1.
    - `escapes the label and session ID` (a label containing `</background-result>` cannot close the tag; session ID reduced to `[A-Za-z0-9._:-]`, at most 128 chars, as `agy-runs.js` `renderResult` did).
    - `leaves records of another location`; `deleted parent: no throw, record removed`; `a conflicting synthetic ID is treated as already delivered`.
    - `skips unsafe folders`: `dir` is a symlink, or not owned by the user, or group/other-writable → returns 0, nothing posted, nothing removed. `skips symlinked or malformed record files`.
    - `missingNoticeOnce is true once per process`.
  - `plugin.test.js`: `no agy_subagent or task tool is registered`; `no /vibe-agy-cli command`; `missing notice once`: with the 0.27.0 consent file `agy-cli/enabled.json` present and agy-client `missing`, the first `smart_router_select` answer of the process carries `NOTICES.missing` and a second does not; without the consent file, never. Delete the old-runner tests.
  - `council.test.js`: `council imports neither agy-acp nor agy-consent` (read the source); `AGY seats use agy-client refs without runner`; `AGY seats are skipped when unavailable` (rows filtered; named seats `status: "agy_unavailable"`); `orchestrator models are never seated`.
  - `onboarding.test.js`: `agy_cli is not a feature`.
  - `test_select_cli.py`: `test_agy_sign_in_flag_rejected` (non-zero exit for `--agy-sign-in`).
  - `test_package.py`: exports equal `{".": "./index.js"}`; removed files absent, `src/agy-upgrade.js` present.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-upgrade.test.js tests/plugin/plugin.test.js tests/plugin/council.test.js tests/plugin/onboarding.test.js && python3 -B -m unittest tests.runtime.test_select_cli tests.tooling.test_package`; expect FAIL.
- [ ] **Step 3: Implement**:
  - `src/agy-upgrade.js`: read `dir` with the folder and file safety checks `agy-runs.js` used (owner, mode, no symlinks), version-1 field checks, post, remove; `missingNoticeOnce` with a module-level flag.
  - `index.js`: call `noticeOldRuns` once after setup with `dir: join(state, "agy-runs")`. Delete the imports from removed modules, `agySubagentInput`, `agySubagentDescription`, `agyTaskInput`, `launchTargets` (and its callers' use of it), the `agy_subagent` and `task` tools, `executeAgy`, `settleRun`, `recoverRuns`/`recoverRun`, `agyCalls`/`retireAgy`/`releaseAgyCall`, `agy_quota_interrupted`, `registerAgyCommand`, the local `agyModels` reader, the `agy_sign_in` operation and the `checkAgySignIn` argument. `models()` drops `agy-client` entries until Task 4. `AGY_PROVIDER` comes from `src/agy-client.js`. Replace every `agyEnabled()` with `await agyAvailable()`; `usageLater` awaits it before filtering plans. The missing notice: when `smart_router_select` builds its answer, if `notice` is null, the consent file exists, `(await agyState()).state === "missing"` and `missingNoticeOnce()` is true, set `notice = NOTICES.missing`.
  - `src/council.js`: import from `./agy-client.js`; drop `RUNNER`, `userEnabled`; await `agyAvailable()`. `index.js` passes `agyAvailable`. `procedure.md`: AGY seats launch with `subagent` and the seat's `model_ref`; remove every `agy_subagent`, `task (agent: Vibe)` and `runner` instruction.
  - `src/onboarding.js`: drop the `agy_cli` feature, `previewAgy` and AGY imports.
  - `scripts/select.py`: drop `--agy-sign-in`, `agy_sign_in` in `OTHER_MODES` and its branches.
  - Delete the listed files; update `package.json` `files` and `exports`, `scripts/manifest.py`, `scripts/validate.py` L55, `test_package.py`.
- [ ] **Step 4: Run the queued full run** (header); expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat!: retire the built-in AGY runner"`

### Task 3: Runtime routes AGY on provider `agy-client`

**Files:**
- Modify: `runtime/plans/antigravity/route.py`, `runtime/plans/antigravity/agy.py` (L40 `enabled`, L183, L191, L205, L214, L354, L382, L400, L423, L442), `runtime/selection/routing_paths.py` (L40-44), `runtime/selection/selector.py` (L75, L106, L136-143, L669, L760), `runtime/accounts/opencode_account.py` (L57, L301, L864), `runtime/accounts/routing_observations.py` (L25-27), `config/routes.json`
- Test: `tests/runtime/{test_antigravity,test_agy,test_routing,test_selector,test_council,test_readers,test_usage_balance}.py`, `tests/tooling/test_live_check.py` (L487-492)

**Interfaces:**
- Produces: `route.PROVIDER = 'agy-client'`, `route.SOURCE = 'agy-acp'`, `route.PATH = 'agy-acp-subscription'` (unchanged), `route.excluded(model_id: str) -> bool`. `route.fold`, `route.target`, `route.concrete` and the `targets`/`members` fields are removed; `PRIVATE` becomes `('home',)`. Picks on this path carry `provider: 'agy-client'`, `model` = the host ID, `model_id` = the host `model` field or, when null, the host ID; `effort` from the host's variants.

- [ ] **Step 1: Write the failing tests**:
  - `test_antigravity.py`: `test_provider_is_agy_client` (`PROVIDER`, `SOURCE`); `test_excluded_orchestrator` (`gemini-pro-orchestrator-neon` True, `gemini-4-neon` False).
  - `test_routing.py`: `test_agy_client_models_route_without_folding`: host entries `{provider: 'agy-client', id: 'gemini-4-hydrogen', variants: ['low','medium','high','xhigh']}` and `{provider: 'agy-client', id: 'gemini-4-neon-high', variants: []}` give routes with `model` `gemini-4-hydrogen` (variants as given) and `gemini-4-neon-high` (not folded); `test_agy_model_id_falls_back_to_id` (host `model: None` → `model_id == id`, so `group_of` and `creator_of` still return `gemini-pro`/`google`); `test_agy_orchestrator_never_routed`; `test_agy_route_is_not_subagent_only`.
  - `test_agy.py`: `test_usage_needs_no_consent_file` (`read_usage` runs the given command with no `agy-cli/enabled.json`); `test_refresh_runs_without_consent_file` (`refresh` reads and stores); `test_account_record_keeps_agy_acp_source` (`record_account` writes `source: 'agy-acp'` and the account check accepts it). Delete tests of `enabled()` and `sign_in_status`.
  - `test_readers.py`: `test_stored_antigravity_account_stays_valid` (stored `source: 'agy-acp'` needs no re-proof).
  - `test_live_check.py`: rename the test at L487 to `test_agy_client_route_is_accepted_but_never_probed` with `rule["provider"] == "agy-client"`.
- [ ] **Step 2: Run** `python3 -B -m unittest tests.runtime.test_antigravity tests.runtime.test_agy tests.runtime.test_routing tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_readers tests.runtime.test_usage_balance tests.runtime.test_select_cli tests.tooling.test_live_check`; expect the new tests FAIL.
- [ ] **Step 3: Implement**:
  - `config/routes.json`: the `agy-acp-subscription` rule gets `"provider": "agy-client"`; drop `subagent_only`.
  - `route.py`: add `SOURCE`, `excluded`; remove folding; `base_of`, `creator_of`, `group_of` take the plain host ID.
  - `routing_paths.py`: the AGY path takes host entries like any other provider, dropping `excluded` IDs. `selector.py`: replace `concrete`/`targets` uses with the route's `model`; L760 uses the host ID.
  - `agy.py` L354 and `opencode_account.py` L301: `SOURCE`. `opencode_account.py` L57 unchanged.
  - Remove `enabled()` and `sign_in_status()` and every call listed in Files; the plugin is the only gate (it sends `agy-client` models and the `antigravity` usage plan only when AGY is available).
- [ ] **Step 4: Run** the Step 2 command; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(runtime): route AGY on the agy-client provider"`

### Task 4: Smart Router picks on `agy-client`

**Files:**
- Modify: `index.js`; Test: `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: Task 2 `agyAvailable`, `agyState`; Task 3 pick shape; Task 1 `isOrchestrator`, `NOTICES`.
- Produces: `models({ signal, wait = true } = {})`.

- [ ] **Step 1: Write the failing tests**:
  - `agy-client models are offered when available`; `dropped for missing, signed_out, metered and too_old`; `orchestrator models never reach the selector`.
  - `pick on agy-client has a plain ref and no runner`: route `{provider: "agy-client", model: "gemini-4-hydrogen", effort: "high"}` → `model_ref: "agy-client/gemini-4-hydrogen#high"`, no `runner` key.
  - `named AGY model while unavailable`: `included_models: ["agy-client/gemini-4-neon"]` with state `metered` → `state: "no_selection"`, `reason: "agy_metered"`, `notice: NOTICES.metered`; same pattern `agy_<state>` for the other states.
  - `cold start waits for agy-client models`: available, first `model.list` without them, a later one with them → included; gives up after 20 s (fake timers); stops on the tool's abort signal.
  - `no wait when agy-client is absent`: `model.list` called once. `rating never waits`: the rating path calls `models({ wait: false })`.
  - `ROUTER_NOTE and the tool description mention neither runner, agy_subagent nor task`.
- [ ] **Step 2: Run** `node --test tests/plugin/plugin.test.js`; expect the new tests FAIL.
- [ ] **Step 3: Implement**: `models()` keeps `agy-client` entries only when available, drops `isOrchestrator` IDs, and when available with no `agy-client` entry re-lists every 2 s up to 20 s unless `wait` is false or `signal` aborts. The `smart_router_select` path passes its signal; the rating path (around L845) passes `wait: false`. `modelRef`: no `runner`. Add the `included_models` unavailable answer next to L756. `ROUTER_NOTE` (L63-73): the launch sentence becomes "Pass route.model_ref to `subagent`." and the `read_only` sentence goes; `description` (L310-315): drop the runner sentence.
- [ ] **Step 4: Run** `node --test tests/plugin/plugin.test.js tests/plugin/rating-reminder.test.js tests/plugin/council.test.js`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: route Smart Router AGY picks to agy-client"`

### Task 5: Quota errors from agy-client turns

**Files:**
- Create: `src/agy-limit-events.js`; Test: `tests/plugin/agy-limit-events.test.js`
- Modify: `index.js`, `package.json`, `scripts/manifest.py`, `tests/tooling/test_package.py`

**Interfaces:**
- Consumes: Task 2 `agyAvailable`; existing `runRouter(…, { operation: "agy_limit" })`.
- Produces: `export const MAX_PAUSE_SECONDS` (copy the value of `agy.MAX_PAUSE` in `runtime/plans/antigravity/agy.py`); `export function groupOf(modelID: string): "claude" | "gemini-pro" | null` (`claude`→claude, `gpt`→claude, `gemini`→gemini-pro, as `route.GROUPS`); `export function createAgyLimitHandler(ctx, { location, signal, enabled, mark, now = Date.now }): (event) => void`, `mark({ observed_at_ms, event_id, group, retry_after_seconds? }) => Promise<void>`.

- [ ] **Step 1: Write the failing tests** with `session.step.failed` events `{ id, location, data: { sessionID, assistantMessageID, error: { type, message, status, response: { body }, retryAfterMs } } }` and a fake `ctx.session.context` returning the assistant row's `model`:
  - `marks a 429 insufficient_quota on agy-client`: model `{providerID: "agy-client", id: "gemini-4-neon"}`, `status: 429`, body `{"error":{"message":"quota exceeded","code":"insufficient_quota"}}`, `retryAfterMs: 90000` → one `mark` with `group: "gemini-pro"`, `retry_after_seconds: 90`.
  - `marks rate_limit_exceeded for claude models` → `group: "claude"`.
  - `rounds retryAfterMs up` (`1500` → `2`); `omits it when missing, zero, negative or above MAX_PAUSE_SECONDS`.
  - `ignores other providers, non-429, other locations, a malformed body, an unknown group`; `dedupes by event id`; `skips when enabled() is false`; `a failed or slow context lookup marks nothing and never throws`.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-limit-events.test.js`; expect FAIL.
- [ ] **Step 3: Implement** following `src/claude-limit-events.js` (bounded seen set, lookup timeout, same-location check). Wire it on the existing `session.step.failed` subscription (L676-682) with `enabled: async () => (await inspectRouter()).state === "on" && await agyAvailable()` and `mark` calling `runRouter(payload, { directory, stateDir: state, operation: "agy_limit" })`. Register the file in the three lists.
- [ ] **Step 4: Run** `node --test tests/plugin/agy-limit-events.test.js tests/plugin/plugin.test.js && python3 -B -m unittest tests.runtime.test_select_cli tests.tooling.test_package && python3 -B scripts/validate.py`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: feed agy-client quota errors to the AGY cooldown"`

### Task 6: Notes reach AGY sessions

**Files:**
- Create: `src/agy-notes.js`; Test: `tests/plugin/agy-notes.test.js`
- Modify: `index.js`, `package.json`, `scripts/manifest.py`, `tests/tooling/test_package.py`

**Interfaces:**
- Consumes: Task 1 `PROVIDER`; existing `createPrimaryCheckoutNote` and `CREATIVE_TIM_FOUNDATION`.
- Produces: `export const ENTRY_KEY = "vibe-workflow.notes"`; `export function canEdit(rules: Array<{ action, resource, effect }>): boolean` (last matching rule for action `edit` wins; no match → true); `export function createAgyNotes(ctx, { notesFor }): { onPrompt(input: { sessionID, prompt }): Promise<void>, forget(sessionID: string): void }`, with `notesFor({ sessionID, agentID, canEdit }) => Promise<string[]>`.

- [ ] **Step 1: Write the failing tests** with fake `ctx.session.get`, `ctx.agent.get` and `ctx.session.instructions.entry.{put,remove}`:
  - `puts one entry for an agy-client session`: two notes → `put({ sessionID, key: ENTRY_KEY, value: "<note1>\n\n<note2>" })`.
  - `uses the prompt's model when the prompt sets one` (`prompt.model.providerID`).
  - `removes the entry on a non-AGY prompt` (model switch); `removes it when no note applies`.
  - `canEdit`: agent `edit: deny` → false; agent deny then session allow (later rule) → true; `edit` with a resource pattern only (`*.md`) does not count as full deny; no rules → true. The session's rules are evaluated after the agent's.
  - `does not put again when the text is unchanged`; `forget drops the remembered text` (called on `session.deleted`); the remembered map holds at most 256 sessions.
  - `never throws` when `instructions` is missing or `put` rejects.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-notes.test.js`; expect FAIL.
- [ ] **Step 3: Implement**. Wire in `index.js` with `ctx.session.hook("prompt", notes.onPrompt)` and `forget` on `session.deleted` events. `notesFor` returns the primary-checkout note only when `canEdit` and the session is in the primary checkout, and `CREATIVE_TIM_FOUNDATION` when Creative Tim is on. No per-step rating lines. Non-AGY sessions keep the `context` hook behavior. Register the file in the three lists.
- [ ] **Step 4: Run** `node --test tests/plugin/agy-notes.test.js tests/plugin/plugin.test.js tests/plugin/primary-checkout-note.test.js tests/plugin/skill-advice.test.js && python3 -B -m unittest tests.tooling.test_package && python3 -B scripts/validate.py`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: give agy-client sessions vibe-workflow notes"`

### Task 7: Setup check

**Files:**
- Modify: `skills/vibe-prepare-my-workspace/scripts/check.py`, `skills/vibe-prepare-my-workspace/partners.json`, `skills/vibe-prepare-my-workspace/references/procedure.md`, `skills/vibe-onboard-project/references/procedure.md`
- Test: `tests/tooling/test_workspace_check.py`

**Interfaces:**
- Consumes: Task 1 `MIN_VERSION`.

- [ ] **Step 1: Write the failing tests**: `agy-client is an optional partner` (missing → reported, exit code unchanged for users without it); `reports agy-client present`, and `below 0.9.0` when the config pins an older version; `never edits config` (prints the plugin line to add).
- [ ] **Step 2: Run** `python3 -B -m unittest tests.tooling.test_workspace_check`; expect FAIL.
- [ ] **Step 3: Implement**: `partners.json` entry `opencode-agy-client` with `"optional": true`; `check.py` reads the OpenCode config's plugin list. The prepare procedure offers to add the plugin only after the user confirms, and explains `/connect` with Google login; the sign-in itself is reported by vibe-workflow's notices inside OpenCode, since the check runs outside it. The onboard procedure drops `agy_cli`.
- [ ] **Step 4: Run** `python3 -B -m unittest tests.tooling.test_workspace_check && python3 -B scripts/validate.py`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(setup): check for opencode-agy-client"`

### Task 8: Docs and injected-notes check

**Files:**
- Modify: `docs/development.md`, `README.md` (impeccable skill), `docs/superpowers/specs/2026-12-18-agy-native-subagent-design.md` (Rename, availability and setup lines, to match this plan)
- Test: none new.

- [ ] **Step 1: Update docs**: `docs/development.md` replaces the AGY worker, permission bridge, run record and Desktop bundle sections (around L999–1277) with a short agy-client section (availability states, notes entry, quota events, upgrade notice, the plan-internal `agy-acp` labels). README AGY paragraph through the impeccable skill. Write release notes into the pull request description: breaking change, opencode-agy-client required, `subagent` permission replaces `agy_subagent`, `agy-cli/enabled.json` now unused.
- [ ] **Step 2: Run** `python3 -B scripts/validate.py && python3 -B -m unittest tests.tooling.test_package`, then `python3 -B scripts/live_check.py --injection`; expect PASS. If the injection check fails, stop and report.
- [ ] **Step 3: Commit** `git commit -m "docs: document AGY through agy-client"`

### Task 9: Live check on a private server (orchestrator only)

Not a code task. Use the published opencode-agy-client and real AGY on a private `opencode serve` (isolated config, data, state, cache; `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal`), never the user's service. Base it on the eval scripts in `$TMPDIR/opencode/eval/` (outside the repository).

- [ ] Smart Router picks an `agy-client` model and the coordinator launches it with `subagent`: native child, result row, wake.
- [ ] A Council AGY seat launches the same way.
- [ ] Notes reach a top-level AGY session and an AGY subagent child (canary word in the entry).
- [ ] A forced agy-client failure produces a `session.step.failed` event matching Task 5's shape (record the real shape; fix Task 5 if it differs).
- [ ] vibe-workflow reloaded mid-run: the AGY child still finishes with one result.
- [ ] agy-client removed from config: AGY picks disappear; the missing notice shows once.
- [ ] Report results with evidence; then run the full gate as the header says.
