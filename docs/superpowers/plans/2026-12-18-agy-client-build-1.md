# AGY through opencode-agy-client, build 1: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Route Smart Router and Council AGY picks to the third-party `agy-client` provider and launch them with the native `subagent` tool, retiring vibe-workflow's own AGY runner.

**Architecture:** opencode-agy-client (installed by the user) runs AGY as an OpenCode model. vibe-workflow only decides availability (installed, version, Google sign-in), shapes picks as plain `agy-client/<model>#<effort>` refs, feeds quota errors to the existing cooldown, and gives AGY sessions their notes through one per-session instruction entry. The old worker, run records, consent and Desktop bundle are removed.

**Tech Stack:** Node 24 ESM plugin (`@opencode/plugin` 2.6 API), Python 3.11+ standard library runtime, `node:test`, `unittest`.

**Spec:** `docs/superpowers/specs/2026-12-18-agy-native-subagent-design.md` (sections "Decisions (user)" and "Design: build 1"). Build 2 (orchestrator, `vibe-select`) is a separate plan.

**Tests:**
- Affected tier: `python3 -B -m unittest <modules>` and `node --test <files>`, as named per task.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`.
- Full gate runs in `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` (`.github/workflows/check.yml`), once on the final tree. Expected duration: unknown; assume under 15 minutes.
- No per-test timeout stops hung tests in either runner.

## Global Constraints

- Provider ID `agy-client`. Tested agy-client floor `0.9.0`. Not pinned.
- Subscription only: AGY is offered only for sign-in methods `oauth-personal` or `oauth-business`. A key, `agent-platform`, an env connection or anything unknown counts as metered.
- Never resolve a key-type connection's credential. Never read AGY tokens.
- Orchestrator models (`/orchestrator/i`) are never routed or seated.
- Plan-internal labels stay: route path `agy-acp-subscription`, account source and digest label `agy-acp`. No stored-data migration.
- No aliases for `agy_subagent`, `task (agent: Vibe)`, `runner`, `/vibe-agy-cli`.
- Every added or removed shipped file changes both `package.json` `files` and `scripts/manifest.py` in the same commit.
- Write the failing test first; commit per task; README only through the impeccable skill.
- `scripts/live_check.py --injection` runs once the notes and descriptions change (Task 8).
- Never use or restart the user's running OpenCode service in checks.

## Execution Strategy

Skill: `subagent-driven-development`. Most tasks edit `index.js`, so they run serially in one stream. Task 1 (Python runtime) shares no files with Task 2 and runs beside it.

- **Stream R (runtime):** Task 1. Exclusive writes: `runtime/`, `config/routes.json`, `scripts/select.py`, `tests/runtime/`.
- **Stream P (plugin):** Tasks 2 → 3 → 4 → 5 → 6 → 7 → 8. Exclusive writes: `index.js`, `src/`, `tests/plugin/`, `package.json`, `scripts/manifest.py`, `scripts/validate.py`, `scripts/live_check.py`, `tests/tooling/`, `skills/`, `docs/`, `README.md`.
- Peak overlap: Tasks 1 and 2 together. Task 3 starts once both are merged.
- Integration order: 1, 2, 3, 4, 5, 6, 7, 8, then Task 9 (live check, orchestrator only).
- Each task gets a review before the next task in its stream starts.

Approve the plan with one orchestrator and up to 2 concurrent implementation subagents across streams R and P, one per stream with review before the next task?

## Review Focus

1. **Sign-in after start.** The user runs `/connect` mid-session; the next pick must see AGY without a restart. Pinned in Task 2 (`status()` is computed per call) and Task 3.
2. **API-key connection.** A key-type connection must never be resolved, and AGY is skipped with the metered notice. Pinned in Task 2.
3. **Cold start without agy-client.** Picks never wait when agy-client is absent or signed out; the wait stops on abort. Pinned in Task 3.
4. **Model switch away from AGY.** The notes entry is removed on the next non-AGY prompt. Pinned in Task 6.
5. **0.27.0 record with a deleted parent.** No crash, record removed, nothing posted. Pinned in Task 7.

---

### Task 1: Runtime routes AGY on provider `agy-client`

**Files:**
- Modify: `runtime/plans/antigravity/route.py`, `runtime/plans/antigravity/agy.py`, `runtime/selection/routing_paths.py`, `runtime/selection/routing.py`, `runtime/accounts/opencode_account.py`, `runtime/accounts/routing_observations.py`, `config/routes.json`, `scripts/select.py`
- Test: `tests/runtime/test_antigravity.py`, `tests/runtime/test_agy.py`, `tests/runtime/test_routing.py`, `tests/runtime/test_select_cli.py`, `tests/runtime/test_selector.py`, `tests/runtime/test_council.py`, `tests/runtime/test_readers.py`

**Interfaces:**
- Produces: `route.PROVIDER = 'agy-client'`, `route.SOURCE = 'agy-acp'` (account source and digest label), `route.PATH = 'agy-acp-subscription'` (unchanged), `route.excluded(model_id: str) -> bool` (true for `/orchestrator/i`). `route.fold` and `route.target` are removed. Picks on this path carry `provider: 'agy-client'`, `model` = the host model ID, `effort` from the host's variants. `scripts/select.py` no longer accepts `--agy-sign-in`.

- [ ] **Step 1: Write the failing tests**
  - `test_antigravity.py`: `test_provider_is_agy_client` (`route.PROVIDER == 'agy-client'`, `route.SOURCE == 'agy-acp'`); `test_excluded_orchestrator` (`excluded('gemini-pro-orchestrator-neon')` is True, `excluded('gemini-4-neon')` is False).
  - `test_routing.py`: `test_agy_client_models_route_without_folding`: a host list with `{provider: 'agy-client', id: 'gemini-4-hydrogen', variants: ['low','medium','high','xhigh']}` and `{provider: 'agy-client', id: 'gemini-4-neon-high', variants: []}` yields routes with `model` `gemini-4-hydrogen` (variants as given) and `gemini-4-neon-high` (not folded into `gemini-4-neon#high`). `test_agy_orchestrator_never_routed`: `gemini-pro-orchestrator` produces no route. `test_agy_route_is_not_subagent_only`.
  - `test_agy.py`: `test_usage_needs_no_consent_file`: `read_usage` runs the given command with no `agy-cli/enabled.json` present. Delete tests of `enabled()` and `sign_in_status`.
  - `test_readers.py`/`test_selector.py`: `test_antigravity_account_source_label`: a stored record with `source: 'agy-acp'` stays valid (no re-proof).
  - `test_select_cli.py`: `test_agy_sign_in_flag_rejected` (exit code non-zero for `--agy-sign-in`).
- [ ] **Step 2: Run them to see them fail**
  Run: `python3 -B -m unittest tests.runtime.test_antigravity tests.runtime.test_agy tests.runtime.test_routing tests.runtime.test_select_cli tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_readers`
  Expected: the new tests FAIL.
- [ ] **Step 3: Implement**
  - `config/routes.json`: the `agy-acp-subscription` rule gets `"provider": "agy-client"`; drop `subagent_only`.
  - `route.py`: add `SOURCE`, `excluded`; delete `fold`, `target`, `split`-based folding and the `targets`/`members` fields; `base_of`, `creator_of`, `group_of` work on the plain host ID (strip a trailing known effort only inside `group_of`/`creator_of` lookups if needed).
  - `routing_paths.py`: the AGY path takes host entries like any other provider, dropping `excluded` IDs. Every caller of `targets`, `members` or `target()` (grep `runtime/` and `scripts/`) uses the route's `model`.
  - `opencode_account.py` L57, L301 and `agy.py` L351: use `antigravity.SOURCE` where the stored label is meant. `routing.py` L21 unchanged.
  - Remove `agy.enabled()`, `sign_in_status()` and every call (`opencode_account.py` L864, `agy.py` L183/191/205/214/382, `routing_observations.py` L25-27); the plugin is now the only gate (it passes `agy-client` models and the `antigravity` usage plan only when AGY is available).
  - `scripts/select.py`: drop `--agy-sign-in`, `agy_sign_in` from `OTHER_MODES` and its branches.
- [ ] **Step 4: Run the same command; expect PASS.**
- [ ] **Step 5: Commit** `git commit -m "feat(runtime): route AGY on the agy-client provider"`

### Task 2: AGY availability (`src/agy-client.js`)

**Files:**
- Create: `src/agy-client.js`
- Modify: `package.json` (`files`), `scripts/manifest.py` (`FILES`)
- Test: `tests/plugin/agy-client.test.js`

**Interfaces:**
- Produces:
  - `export const PROVIDER = "agy-client"`, `export const MIN_VERSION = "0.9.0"`.
  - `export const isOrchestrator = (id: string) => boolean` (`/orchestrator/i`).
  - `export function createAgyClient(ctx, { env = process.env } = {}): { status(): Promise<{ state: "available" | "missing" | "signed_out" | "metered" | "too_old", version: string | null }> }`.
  - `export const NOTICES: Record<"missing" | "signed_out" | "metered" | "too_old", string>`: one sentence each, telling the user what to do (install opencode-agy-client; sign in with `/connect` and Google login; AGY skipped because the sign-in bills per use; update opencode-agy-client to 0.9.0 or later).

- [ ] **Step 1: Write the failing tests** with a fake `ctx` (`plugin.list`, `integration.connection.active`, `integration.connection.resolve` spy):
  - `missing when plugin list has no opencode-agy-client` → `{ state: "missing", version: null }`.
  - `too_old below 0.9.0` (version `0.8.0`) → `too_old`.
  - `available with an external oauth-personal connection`: `active` returns `{ type: "credential", method: "external" }`, `resolve` returns `{ type: "external", methodID: "oauth-personal" }` → `available`, version `0.9.0`. Same for `oauth-business`.
  - `metered for agent-platform` (external, `methodID: "agent-platform"`).
  - `metered for a key connection and never resolves it`: `method: "key"` → `metered`, `resolve` not called.
  - `metered for an env connection` (`type: "env"`).
  - `no connection uses ANTIGRAVITY_ACP_AUTH_METHOD`: `oauth-personal` → `available`; `gemini-api-key` → `metered`; unset → `signed_out`.
  - `status reflects a sign-in made after creation`: first call `signed_out`, then `active` returns a connection, second call `available`.
  - `failures read as signed_out`: `active` throws → `signed_out`.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-client.test.js`; expect FAIL (module missing).
- [ ] **Step 3: Implement `createAgyClient`** in `src/agy-client.js`. Version from `ctx.plugin.list()` (entry ID `opencode-agy-client`, compare dotted numbers). Sign-in order: `ctx.integration.connection.active("agy-client")` → `credential`+`external` → `resolve` → `methodID`; `credential`+`key` or `oauth`, or `env` → `metered`; no connection → `env.ANTIGRAVITY_ACP_AUTH_METHOD`. No caching. Add the file to `package.json` `files` and `scripts/manifest.py` `FILES`.
- [ ] **Step 4: Run** `node --test tests/plugin/agy-client.test.js && python3 -B -m unittest tests.tooling.test_package`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: detect opencode-agy-client availability"`

### Task 3: Smart Router picks on `agy-client`

**Files:**
- Modify: `index.js`
- Test: `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: Task 1 pick shape; Task 2 `createAgyClient`, `PROVIDER`, `isOrchestrator`, `NOTICES`.
- Produces: in `index.js` setup, `const agy = createAgyClient(ctx)` and `async function agyAvailable(): Promise<boolean>` (`(await agy.status()).state === "available"`), used by Tasks 4–7.

- [ ] **Step 1: Write the failing tests** in `plugin.test.js`:
  - `agy-client models are offered when available`: host list with `agy-client/gemini-4-hydrogen` reaches the selector request's `models`.
  - `agy-client models are dropped when not available` (each of `missing`, `signed_out`, `metered`, `too_old`).
  - `orchestrator models never reach the selector`.
  - `pick on agy-client has a plain ref and no runner`: route `{provider: "agy-client", model: "gemini-4-hydrogen", effort: "high"}` → `model_ref: "agy-client/gemini-4-hydrogen#high"`, no `runner` key.
  - `named AGY model while unavailable`: `included_models: ["agy-client/gemini-4-neon"]` with state `metered` → `state: "no_selection"`, `reason: "agy_metered"`, `notice: NOTICES.metered`. Same pattern for the other states (`agy_<state>`).
  - `cold start waits for agy-client models`: available, first `model.list` without `agy-client` models, a later one with them → the request includes them; the wait gives up after 20 s (fake timers) and honors the tool's abort signal.
  - `no wait when agy-client is absent`: state `missing` → `model.list` called once.
  - `usage refresh includes antigravity only when available`.
  - `ROUTER_NOTE and the tool description mention neither runner, agy_subagent nor task`.
- [ ] **Step 2: Run** `node --test tests/plugin/plugin.test.js`; expect the new tests FAIL.
- [ ] **Step 3: Implement** in `index.js`:
  - `models()`: drop the local `agyModels` reader and the `AGY_PROVIDER` exclusion; keep `agy-client` entries only when `agyAvailable()`; drop `isOrchestrator` IDs; when available and no `agy-client` entry is listed, re-list every 2 s up to 20 s, stopping on the passed signal.
  - `modelRef`: no `runner`. Lines 756-758: replace `agyEnabled()` with `agyAvailable()`; add the `included_models` unavailable answer.
  - `usageLater` (L517): `agyAvailable()`.
  - `ROUTER_NOTE` (L63-73): the launch sentence becomes "Pass route.model_ref to `subagent`." and the `read_only` sentence goes. `description` (L310-315): drop the runner sentence.
- [ ] **Step 4: Run** `node --test tests/plugin/plugin.test.js tests/plugin/rating-reminder.test.js`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: route Smart Router AGY picks to agy-client"`

### Task 4: Council seats on `agy-client`

**Files:**
- Modify: `src/council.js`, `index.js` (roster wiring), `skills/vibe-council/references/procedure.md`
- Test: `tests/plugin/council.test.js`

**Interfaces:**
- Consumes: Task 2 `PROVIDER`, `isOrchestrator`; Task 3 `agyAvailable`.
- Produces: `createRoster({ models, check, pick, providers, agyAvailable, routable })` where `agyAvailable: () => Promise<boolean>`. The `agy_disabled` status becomes `agy_unavailable`.

- [ ] **Step 1: Write the failing tests**: `AGY seats use agy-client refs without runner`; `AGY seats are skipped when unavailable` (rows filtered; named seats get `status: "agy_unavailable"`); `orchestrator models are never seated`; `council does not import agy-acp or agy-consent` (read `src/council.js` text).
- [ ] **Step 2: Run** `node --test tests/plugin/council.test.js`; expect FAIL.
- [ ] **Step 3: Implement**: `src/council.js` imports from `./agy-client.js`, drops `RUNNER` and `userEnabled`, awaits `agyAvailable()`. `index.js` passes `agyAvailable`. `procedure.md`: AGY seats launch with `subagent` using the seat's `model_ref`; remove every `agy_subagent`, `task (agent: Vibe)` and `runner` instruction.
- [ ] **Step 4: Run** `node --test tests/plugin/council.test.js && python3 -B -m unittest tests.runtime.test_council`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(council): seat AGY through agy-client"`

### Task 5: Quota errors from agy-client turns

**Files:**
- Create: `src/agy-limit-events.js`
- Modify: `index.js` (subscribe and wire), `package.json`, `scripts/manifest.py`
- Test: `tests/plugin/agy-limit-events.test.js`

**Interfaces:**
- Consumes: Task 3 `agyAvailable`; the existing `runRouter(…, { operation: "agy_limit" })`.
- Produces: `export function groupOf(modelID: string): "claude" | "gemini-pro" | null` (same tokens as `route.GROUPS`: `claude`→claude, `gpt`→claude, `gemini`→gemini-pro); `export function createAgyLimitHandler(ctx, { location, signal, enabled, mark, now = Date.now }): (event) => void`, where `mark({ observed_at_ms, event_id, group, retry_after_seconds? }) => Promise<void>`.

- [ ] **Step 1: Write the failing tests** with `session.step.failed` events shaped `{ id, location, data: { sessionID, assistantMessageID, error: { type, message, status, response: { body }, retryAfterMs } } }` and a fake `ctx.session.context` returning the assistant row's `model`:
  - `marks a 429 insufficient_quota on agy-client`: model `{providerID: "agy-client", id: "gemini-4-neon"}`, `status: 429`, body `{"error":{"message":"quota exceeded","code":"insufficient_quota"}}`, `retryAfterMs: 90000` → `mark` called once with `group: "gemini-pro"`, `retry_after_seconds: 90`.
  - `marks rate_limit_exceeded for claude models` → `group: "claude"`.
  - `ignores other providers`, `ignores non-429`, `ignores other locations`, `dedupes by event id`, `skips when enabled() is false`.
  - `omits retry_after_seconds when retryAfterMs is missing or above the runtime cap` (cap: the value `agy.MAX_PAUSE` uses; read it from `runtime/plans/antigravity/agy.py` and copy it as a constant).
- [ ] **Step 2: Run** `node --test tests/plugin/agy-limit-events.test.js`; expect FAIL.
- [ ] **Step 3: Implement** following `src/claude-limit-events.js` (bounded seen set, lookup timeout, same-location check). Wire it in `index.js` on the existing `session.step.failed` subscription (L676-682) with `enabled: async () => (await inspectRouter()).state === "on" && await agyAvailable()` and `mark` calling `runRouter(payload, { directory, stateDir: state, operation: "agy_limit" })`. Register the file in both lists.
- [ ] **Step 4: Run** `node --test tests/plugin/agy-limit-events.test.js tests/plugin/plugin.test.js && python3 -B -m unittest tests.runtime.test_select_cli`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: feed agy-client quota errors to the AGY cooldown"`

### Task 6: Notes reach AGY sessions

**Files:**
- Create: `src/agy-notes.js`
- Modify: `index.js` (prompt hook), `package.json`, `scripts/manifest.py`
- Test: `tests/plugin/agy-notes.test.js`

**Interfaces:**
- Consumes: Task 2 `PROVIDER`; existing `createPrimaryCheckoutNote` decision and `CREATIVE_TIM_FOUNDATION`.
- Produces: `export const ENTRY_KEY = "vibe-workflow.notes"`; `export function createAgyNotes(ctx, { notesFor }): { onPrompt(input: { sessionID, prompt }): Promise<void> }`, where `notesFor({ sessionID, agentID, canEdit }) => Promise<string[]>`.

- [ ] **Step 1: Write the failing tests** with fake `ctx.session.get`, `ctx.agent.get` and `ctx.session.instructions.entry.{put,remove}`:
  - `puts one entry for an agy-client session`: session model `agy-client/gemini-4-neon`, `notesFor` returns two notes → `put({ sessionID, key: ENTRY_KEY, value: "<note1>\n\n<note2>" })`.
  - `uses the prompt's model when the prompt sets one` (`prompt.model.providerID`).
  - `removes the entry on a non-AGY prompt` (model switch).
  - `removes the entry when no note applies`.
  - `canEdit is false for an agent whose permissions deny edit` (`explore`-like rules) and true otherwise.
  - `does not put again when the text is unchanged` (one `put` for two identical prompts).
  - `never throws` when `instructions` is missing or `put` rejects.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-notes.test.js`; expect FAIL.
- [ ] **Step 3: Implement** `createAgyNotes`. Wire in `index.js` with `ctx.session.hook("prompt", notes.onPrompt)`; `notesFor` returns the primary-checkout note only when `canEdit`, and `CREATIVE_TIM_FOUNDATION` when Creative Tim is on. No per-step rating lines. Non-AGY sessions keep the existing `context` hook behavior unchanged. Register the file in both lists.
- [ ] **Step 4: Run** `node --test tests/plugin/agy-notes.test.js tests/plugin/plugin.test.js tests/plugin/primary-checkout-note.test.js tests/plugin/skill-advice.test.js`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: give agy-client sessions vibe-workflow notes"`

### Task 7: Retire the old AGY runner and notify open 0.27.0 runs

**Files:**
- Create: `src/agy-upgrade.js`; Test: `tests/plugin/agy-upgrade.test.js`
- Delete: `src/agy-acp.js`, `src/agy-runs.js`, `src/agy-consent.js`, `src/agent-sessions.js`, `src/agent-desktop.cjs`, and `tests/plugin/{agy-acp,agy-runs,agy-consent,agent-sessions}.test.js`
- Modify: `index.js`, `src/onboarding.js`, `package.json` (`files`, `exports`), `scripts/manifest.py`, `scripts/validate.py`, `scripts/live_check.py`, `tests/plugin/{plugin,onboarding}.test.js`, `tests/tooling/{test_package,test_live_check}.py`

**Interfaces:**
- Produces: `export async function noticeOldRuns(ctx, { dir: string, directory: string }): Promise<number>` (records noticed).

- [ ] **Step 1: Write the failing tests**:
  - `agy-upgrade.test.js`: a `dir` with one version-1 record for this location (fields as `createAgyRuns` writes: `parent`, `sessionId`, `location`, `label`) → one `ctx.session.synthetic({ sessionID: parent, resume: false, ... })` whose text is a `<background-result kind="subagent" state="error">` that names the AGY session ID and says the run stopped at the upgrade and its AGY worker may still be running; the record file is removed; returns 1. `record of another location is left alone`. `deleted parent: no throw, record removed, nothing posted`. `unreadable or foreign files are skipped`.
  - `plugin.test.js`: `no agy_subagent or task tool is registered`; `no /vibe-agy-cli command`; `one-time notice when agy-client is missing` (posted once per process through the existing notice path, not again on the next session).
  - `onboarding.test.js`: `agy_cli is not a feature`.
  - `test_package.py`: exports equal `{".": "./index.js"}`; the removed files are absent from the pack list.
- [ ] **Step 2: Run** `node --test tests/plugin/agy-upgrade.test.js tests/plugin/plugin.test.js tests/plugin/onboarding.test.js && python3 -B -m unittest tests.tooling.test_package tests.tooling.test_live_check`; expect FAIL.
- [ ] **Step 3: Implement**:
  - `src/agy-upgrade.js`: read `dir` without the old module (JSON files, version 1, same field checks), post, remove. Call it once after setup in `index.js` with `dir: join(state, "agy-runs")`.
  - `index.js`: delete the imports from the removed modules, `agySubagentInput`/`agySubagentDescription`/`agyTaskInput`, `launchTargets`'s AGY branch (return `[role]`), the `agy_subagent` and `task` tools, `executeAgy`, `settleRun`, `recoverRuns`/`recoverRun`, `agyCalls`/`retireAgy`, `agy_quota_interrupted`, `registerAgyCommand`, the `agy_sign_in` operation and the `checkAgySignIn` argument to `registerOnboarding`.
  - `src/onboarding.js`: drop the `agy_cli` feature, `previewAgy` and the AGY imports.
  - Delete the listed files; update `package.json` `files` and `exports` (`{".": "./index.js"}`), `scripts/manifest.py` `FILES`, `scripts/validate.py` L55, and `scripts/live_check.py` AGY worker checks with their tests.
- [ ] **Step 4: Run the full command through the queue** (shared package and tooling checks): `python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1797582260156/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 60 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"'`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat!: retire the built-in AGY runner for agy-client"`

### Task 8: Setup, docs and injected-notes check

**Files:**
- Modify: `skills/vibe-prepare-my-workspace/scripts/check.py`, `skills/vibe-prepare-my-workspace/references/procedure.md`, `skills/vibe-prepare-my-workspace/partners.json` (if partners are listed there), `skills/vibe-onboard-project/references/procedure.md`, `docs/development.md`, `README.md` (impeccable skill), release notes for the next version
- Test: `tests/tooling/test_workspace_check.py`

**Interfaces:**
- Consumes: Task 2 states and `MIN_VERSION`.

- [ ] **Step 1: Write the failing tests** in `test_workspace_check.py`: `reports agy-client missing` (no `opencode-agy-client` in the OpenCode config's plugins), `reports agy-client present` and `never edits config without confirmation` (check is read-only; it prints the config line to add).
- [ ] **Step 2: Run** `python3 -B -m unittest tests.tooling.test_workspace_check`; expect FAIL.
- [ ] **Step 3: Implement** the check, then the docs: the prepare procedure offers to add `opencode-agy-client` to the user's config only after confirmation, and explains `/connect` with Google login; the onboard procedure drops `agy_cli`; `docs/development.md` replaces the AGY worker, permission bridge, run record and Desktop bundle sections (around L999–1277) with a short agy-client section (availability states, notes entry, quota events, upgrade notice); the README AGY paragraph changes through the impeccable skill; release notes state the breaking change, the new `subagent` permission and the unused `agy-cli/enabled.json`.
- [ ] **Step 4: Run** `python3 -B -m unittest tests.tooling.test_workspace_check && python3 -B scripts/validate.py`, then `python3 -B scripts/live_check.py --injection` (notes changed); expect PASS. If the injection check fails, stop and report.
- [ ] **Step 5: Commit** `git commit -m "docs: set up and document AGY through agy-client"`

### Task 9: Live check on a private server (orchestrator only)

Not a code task. Run with the published opencode-agy-client and real AGY on a private `opencode serve` (isolated config, data, state, cache; `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal`), never the user's service. Base it on the eval scripts in `$TMPDIR/opencode/eval/` (outside the repository).

- [ ] Smart Router picks an `agy-client` model and the coordinator launches it with `subagent`: native child, result row, wake.
- [ ] A Council AGY seat launches the same way.
- [ ] Notes reach a top-level AGY session and an AGY subagent child (canary word in the entry).
- [ ] A forced agy-client failure produces a `session.step.failed` event matching Task 5's shape (record the real shape; fix Task 5 if it differs).
- [ ] vibe-workflow reloaded mid-run: the AGY child still finishes with one result.
- [ ] agy-client removed from config: AGY picks disappear, the missing notice shows once.
- [ ] Report results with evidence; then run the full gate as the plan header says.
