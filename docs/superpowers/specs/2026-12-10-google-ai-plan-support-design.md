# Google AI Plan Support in Smart Router

## Intent and Why

OpenCode 2.5.1 ships a dedicated built-in subscription provider, `google-ai-plan` ("Google AI Ultra plan"), backed by Google's official per-user-quota OAuth flow (`interactions:createPerUserQuota`). Unlike a pay-per-use Gemini API key (`google`), `google-ai-plan` represents a personal included subscription with its own OAuth identity and no per-token billing.

Adding full `google-ai-plan` support to Smart Router and Vibe Council lets users who have connected their Google AI Ultra plan receive automatic model recommendations, feedback-tuned picks, cross-lab independent reviews (adding `google` as a third lab alongside `anthropic` and `openai`), and three-lab Council rosters without manually pinning models.

### Policy Exception (User-Approved)

An earlier parked thread required a usage-meter read for every routed plan. Google's 30-day third-party coding pilot (through January 9, 2027) has no usage meter API yet ("coming soon"). The user explicitly approved routing `google-ai-plan` with limit-error pausing — honoring Google's full reset countdown and clearing early on any live HTTP `200` — as a documented exception until Google exposes a usage meter.

Google's pilot documentation and OpenCode PR #69031 confirm that all five listed `google-ai-plan` models and all seven eligible third-party apps draw from **one shared monthly account-wide allowance** (replacing the earlier per-model daily pools). An account-wide pause key and an account-wide HTTP `200` recovery rule therefore match the real quota boundary.

## Goals

- Route eligible `google-ai-plan` models through `smart_router_select`, `smart_router_feedback`, cross-lab review preference (`reviewing`), and `vibe_council_roster` (both automatic seat picks and named seat checks).
- Prove account identity and continuity through OpenCode's existing `/api/credential` read without confusing `google-ai-plan` with pay-per-use `google` API keys.
- Pause `google-ai-plan` immediately when OpenCode receives a monthly/daily quota exhaustion response, so the very next `smart_router_select` call routes to another valid subscription plan.
- Honor Google's full reset countdown (up to 31 days, with a 1-hour fallback when Google omits a countdown), while clearing an active pause immediately on any live HTTP `200` response from `google-ai-plan`.
- Report `quota_retry_at` in selection and council answers when `google-ai-plan` is paused.
- Keep `runtime/opencode_account.py` under `scripts/validate.py`'s 1000-line Python module limit and keep the unpaused hot path free of extra process spawns or network calls.
- Preserve `scripts/live_check.py`'s existing live-inference authorization boundary.

## Non-Goals

- Routing pay-per-use `google` (Gemini API key) models.
- Integrating with the Google Antigravity CLI (`agy`). Observed on 2026-12-10 (`agy usage --json`) and confirmed by Google's pilot documentation (`https://aistudio.google.com/docs/google-ai-plan-in-other-apps`): `agy` reports Antigravity's separate 5-hour and weekly buckets, whereas `google-ai-plan` draws from a separate monthly third-party allowance with zero impact on Antigravity. Reading `agy` for `google-ai-plan` would produce false blocks and false clearances.
- Expiry-priority usage balancing (`runtime/usage_balance.py`) for `google-ai-plan`. Google has no usage meter API yet ("coming soon"), and `usage_balance` only boosts 5-hour and 7-day discrete windows.
- Active on-demand quota rechecks (`recheck_quota`) or probe inference calls for `google-ai-plan`. Smart Router stays strictly zero-token.
- Auto-retrying failed calls or automatically re-dispatching subagents. Smart Router remains advisory only.
- Adding `google-ai-plan` to `scripts/live_check.py --injection` right now. On this machine, `opencode` on `PATH` is `2.3.2` (which does not register `google-ai-plan` models in `--standalone`), while OpenCode Desktop runs `2.5.1`. Extending live injection probes to `google-ai-plan` is a separate step once CLI `2.5.1+` is installed and authorized.

## Anti-Goals

- Never confuse a pay-per-use `google` API key with `google-ai-plan`.
- Never pause `google-ai-plan` on transient 1-minute burst `429` responses (which OpenCode retries automatically) or unsupported-feature errors (`400` or zero-quota `429`).
- Never report an ineligible-account error as `quota_exhausted` or publish a bogus `quota_retry_at` for it (ineligible-account `402`s pause briefly as `billing_unverified`, cleared on `200` or expiry).
- Never allow a pause from one Google account to block a different Google account after reconnecting.
- Never allow a stale multi-week pause to keep blocking `google-ai-plan` after a live HTTP `200` proves quota is available again.
- Never spawn Python or invoke `opencode api` on HTTP `200` responses when no active pause exists.
- Never let a stalled `402`/`429` response body hold open the `http.response` hook past its inline deadline.
- Never persist raw OAuth access tokens, refresh tokens, DPoP keys, nonces, or user email addresses.
- Never grant launch, admission, reservation, or spend-permit authority.

## Constraints

- Python 3.11+ standard library and JavaScript ES modules only; no external dependencies.
- Every shipped Python module must stay at or under 1000 lines (`runtime/opencode_account.py` is currently 972 lines).
- `scripts/validate.py` permits only single-level `runtime.<module>` imports.
- Every new shipped file must be added to both `scripts/manifest.py` and `package.json` `files` in the same change.
- Deterministic tests only: synthetic hosts, credentials, HTTP responses, clocks, and isolated private state directories. No live inference or network calls in tests.
- No model names in routing rules, injected notes, or policy copy (names belong only in evidence, examples, and test fixtures).
- Any `README.md` update must be performed through the `impeccable` skill.

## Approaches Considered

All approaches share the same core route definition, OpenRouter `google` creator mapping, `/api/credential` OAuth `sub` account proof, dedicated `runtime/google_limit.py` pause store, and `scripts/live_check.py` subset guard. They differ in how the plugin observes quota exhaustion and HTTP `200` recovery:

1. **Approach A — Scoped `http.response` hook only (chosen):**
   Register a `ctx.session.hook("http.response", ..., { providerID: "google-ai-plan" })` hook in `index.js` backed by a small `src/google-limit-events.js` helper. Pause on OpenCode's rewritten `402` monthly-allowance response (and also recognize raw Google `429` monthly/daily quota failures if hook order ever runs before OpenCode's built-in hook). Clear any active pause on HTTP `200`, skipping Python completely when no active pause exists.
   - *Why chosen:* Verified in OpenCode 2.5.1's binary that `opencode.provider.google-ai-plan` itself runs through the `http.request` / `http.response` hook pipeline for every root session and subagent call, and `http.response` executes inline **before** the error returns to the session. Recording the pause in `http.response` ensures `google-limit.json` is written before the coordinator reacts to the failure, so the very next `smart_router_select` call immediately re-routes to a valid plan. Zero `ctx.session.context` lookups, smallest diff, and zero overhead when unpaused.

2. **Approach B — `session.step.failed` + `session.step.ended` events only:**
   Listen on the event stream and query `ctx.session.context` to verify `providerID === "google-ai-plan"`.
   - *Why rejected:* Fires asynchronously after the turn fails and requires an extra `session.context` round-trip, creating a race where an immediate follow-up `smart_router_select` could still pick `google-ai-plan`. Also cannot inspect raw `Retry-After` / `RetryInfo` payloads.

3. **Approach C — Hybrid (`http.response` primary + `session.step.failed` fallback):**
   Approach A plus a `session.step.failed` fallback pause trigger.
   - *Why rejected:* Adds extra wiring and cross-channel deduplication for a non-HTTP transport that Google's Interactions SSE API (`interactions:createPerUserQuota`) does not use.

## Design

### 1. Route Path and Creator Mapping

Add one entry to `config/routes.json` `paths`:

```json
{
  "path": "opencode-google-subscription",
  "provider": "google-ai-plan",
  "harness": "opencode provider google-ai-plan",
  "billing_class": "included_subscription",
  "account": "google-ai-plan",
  "pool": "google-ai-subscription",
  "windows": ["monthly"],
  "window_unit": "utilization_thousandths"
}
```

Add `'opencode-google-subscription': 'google'` to `CREATOR` in `runtime/scores.py`.

Evidence (observed on OpenCode 2.5.1 and local OpenRouter cache on 2026-12-10):
- OpenCode lists five active tool-capable models under `google-ai-plan`: `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon`, `gemini-3.5-flash-lite`, and `gemini-flash-lite-latest`, all with `cost: []`, `limit.context: 1048576`, and effort variants (`low`/`medium`/`high`/`xhigh` or `minimal`/`low`/`medium`/`high`).
- Four match scored `google/*` entries in OpenRouter (`google/gemini-4-neon`, `google/gemini-4-hydrogen`, `google/gemini-4-carbon`, `google/gemini-3-5-flash-lite`), yielding `creator: "google"` and lab `"google"`. `gemini-flash-lite-latest` stays unscored rather than borrowing incorrectly.

### 2. Account Proof and Continuity (`runtime/opencode_account.py`)

Extend `runtime/opencode_account.py` with the `google` family (keeping additions minimal so the module stays well under 1000 lines):

- `PATHS['google'] = 'opencode-google-subscription'`
- `POOLS['google'] = 'google-ai-subscription'`
- Add `'opencode_google_unsupported'` to `REFUSED` (so an observed disconnect or non-matching credential ends continuity).
- `_google(rows)`:
  - Locate the single active credential row for `integrationID == 'google-ai-plan'` via `_selected(rows, 'google-ai-plan')`.
  - Require `value.get('type') == 'oauth'`, `value.get('methodID') == 'google'`, `type(value.get('metadata')) is dict`, and `sub = value['metadata'].get('sub')` where `routing._text(sub)` and `sub.strip()`.
  - Otherwise raise `ReadError('opencode_google_unsupported')`.
  - Return `_digest('google', sub, row['id'])`.
  - Token refreshes preserve `sub` and `row['id']`, keeping `(key, generation)`. Reconnecting a different Google account changes `sub` and rotates the generation.
  - Because `google-ai-plan` needs only `/api/credential` (and not `/api/provider`), this works identically whether `opencode` on `PATH` is `2.3.2` or `2.5.1` (verified live on 2026-12-10).
- `billing_fact`:
  - Sets `paid_crossover = 'unknown'` (our call: matches ChatGPT and Go conservatively rather than making an unattested billing guarantee if Google later introduces AI-credit overflow on the same OAuth credential shape).
- `ranking_meters`:
  - Returns `{}` for `google`. `runtime/usage_balance.py` `SIBLINGS` omits `google`, so `expiry_score` returns `None` and Google routes never trigger or corrupt expiry-priority balancing.
- `_quota_gate`:
  - For `name == 'google'`: verify `route.get('pool') == POOLS['google']` and current `_account(settings_path, 'google', now)`.
  - If `producer is not None` and (`found is None` or `_producer('google', found) != producer`), return `(BILLING_UNVERIFIED, None)`.
  - Otherwise query `google_limit.status(Path(settings_path).parent, now, binding=(found['key'], found['generation']) if found else None)`:
    - Returns `(EXHAUSTED, left)` for an active `kind == "quota"` pause.
    - Returns `(BILLING_UNVERIFIED, None)` for an active `kind == "ineligible"` pause (so `quota_retry_at` is omitted and the route is excluded as unverified billing rather than quota exhaustion).
    - Returns `(None, None)` otherwise.
- `routing_observations.LocalSource`:
  - `quota_recheck_key` remains `('chatgpt', 'claude', 'go')` (`None` for `google`).
  - `quota_retry_at` includes `'google'` alongside `('claude', 'go')` so `quota_retry_details` reports `quota_retry_at` when `google-ai-plan` has an active quota pause (never for an ineligible-account pause).

### 3. Pause Store and Early Recovery (`runtime/google_limit.py`)

Create `runtime/google_limit.py` (added to `scripts/manifest.py` `RUNTIME` and `package.json` `files`).

Constants:
- `FILE = 'google-limit.json'`
- `LOCK = '.google-limit.lock'`
- `MIN_RESET = 300` (5 minutes; matches OpenCode's threshold separating burst retries from monthly/daily pauses)
- `FALLBACK = 3600` (1 hour when Google omits a reset countdown, or when an account is rejected as ineligible)
- `MAX_PAUSE = 31 * 86400 + storage.CLOCK_MARGIN` (31 days + 60s)
- `KINDS = ('quota', 'ineligible')`

Stored JSON schema (0600 private file under `state_dir`):
- Active pause record:
  ```json
  {
    "version": 1,
    "cleared": false,
    "kind": "quota",
    "marked_at": 1796900000,
    "until": 1798109600,
    "observed_at_ms": 1796900000123,
    "event_id": "<32-char lowercase hex>",
    "source": "google",
    "binding": ["<key-hex>", "<generation-hex>"]
  }
  ```
- Cleared tombstone record (written when HTTP `200` proves quota/entitlement works):
  ```json
  {
    "version": 1,
    "cleared": true,
    "observed_at_ms": 1796950000456,
    "event_id": "<32-char lowercase hex>",
    "binding": ["<key-hex>", "<generation-hex>"]
  }
  ```

Rules:
- **Account binding resolution:**
  - Both `record` and `clear` bind strictly to the current proved `(key, generation)` of `google` in `opencode-account.json`.
  - Accepted residual (our call, matching ChatGPT's limit-mark model): OpenCode's `http.response` hook does not expose the Google `sub` of the credential that initiated the request, so binding uses the active `google-ai-plan` credential observed when recording/clearing. A mid-flight account switch while one HTTP turn is returning self-heals on the new account's first HTTP `200`.
  - When `_account(settings_path, 'google', now)` is `None` (absent or stale > 900s), run one bounded `opencode_account.refresh(settings_path, families=('google',))` and re-read `_account`. If still `None`, return `{state: "skipped"}` and write nothing.
  - For `clear`: before calling `refresh`, check whether `google-limit.json` even exists and has an active unexpired pause (`cleared is False` and `marked_at <= now < until`). If not, return `{state: "skipped"}` immediately without touching `opencode api`.
- **Monotonicity and out-of-order safety:**
  - Every `record` and `clear` carries `observed_at_ms` (positive int `<= now_ms`) and `event_id` (32-hex).
  - Under `.google-limit.lock`, if an existing valid record has the same `binding` and (`observed_at_ms <= old['observed_at_ms']` or `event_id == old.get('event_id')`), ignore the stale/duplicate update and return the existing state.
  - Because `clear` writes a tombstone with its `observed_at_ms`, a delayed `402` worker from before the `200` cannot resurrect a cleared pause, and a delayed `200` from before a `402` cannot erase a newer pause.
- **Pause duration and extension:**
  - For `kind == 'ineligible'`: ignore `retry_after_seconds`, set `until = marked_at + FALLBACK` and `source = 'fallback'`.
  - For `kind == 'quota'`: if `retry_after_seconds` is an `int` with `MIN_RESET <= retry_after_seconds <= MAX_PAUSE`, set `until = marked_at + retry_after_seconds` and `source = 'google'`; otherwise set `until = marked_at + FALLBACK` and `source = 'fallback'`.
  - For an already-active pause on the same `binding` (where `old['cleared'] is False` and `now < old['until']`):
    - Same `kind`: never shorten `until` (`until = max(until, old['until'])`, preserving `source` when `old['until']` wins).
    - Different `kind` (`quota` vs `ineligible`): the newer observed `kind` replaces the older one with its own `until`.
  - If the existing record belongs to a different `binding`, overwrite it cleanly.
- **Pure read (`status(state_dir, now, *, binding)`):**
  - Returns `(None, None)` if the file is missing, unreadable, malformed, `cleared is True`, `binding is None`, `record['binding'] != list(binding)`, or not `marked_at <= now < until`.
  - Returns `('ineligible', None)` when `record['kind'] == 'ineligible'`, or `('quota', record['until'] - now)` when `record['kind'] == 'quota'`.

### 4. Plugin `http.response` Hook (`src/google-limit-events.js` + `index.js`)

Create `src/google-limit-events.js` (added to `scripts/manifest.py` `FILES` and `package.json` `files`) and wire it in `index.js` via:

```js
await ctx.session.hook("http.response", googleLimit.handle, { providerID: "google-ai-plan" })
```

Classification rules (derived directly from OpenCode 2.5.1's `opencode.provider.google-ai-plan` plugin):
- Ignore events when `closed` or when `(event?.providerID ?? event?.model?.providerID)` is present and not `"google-ai-plan"`.
- Ignore all statuses other than `200`, `402`, and `429`.
- **Single inline deadline (`2000ms`) for `402`/`429` handling (our call):**
  - Start one shared `2000ms` deadline as soon as a `402` or `429` response enters the hook.
  - The bounded body read (max `65536` bytes, cloned before any `await`, reader cancelled in `finally`) races against that same deadline so a stalled stream can never block the hook indefinitely.
  - Any remaining time in that `2000ms` budget is used to await the queued `--google-limit` worker before returning from `http.response`. If the budget expires while the worker is still running (e.g. slow cold credential refresh), `http.response` returns without throwing while the worker finishes within its normal `10000ms` process timeout.
- **HTTP `402` (OpenCode rewritten Google plan error):**
  - Parse JSON `error.message` (string).
  - **Monthly/daily quota exhaustion:** matches `/reached (?:your monthly|today's) .*?(?:allowance|limit)/i` (matches OpenCode 2.5.1's `"You've reached your monthly Google AI Ultra allowance in third-party apps..."`).
    - Parse optional countdown from OpenCode's formatted text (`It resets in ...`):
      - `(\d+)d (\d+)h` -> `d * 86400 + h * 3600`
      - `(\d+)h (\d+)m` -> `h * 3600 + m * 60`
      - `(\d+)m` -> `m * 60`
      - Accept if within `[300, MAX_PAUSE]`, else `null` (1h fallback).
    - Dispatch `--google-limit` with `{ kind: "quota", observed_at_ms, event_id, retry_after_seconds }`.
  - **Ineligible account (our call):** matches `/doesn't have an eligible Google AI/i`.
    - Dispatch `--google-limit` with `{ kind: "ineligible", observed_at_ms, event_id, retry_after_seconds: null }`.
  - Ignore unsupported-model / unsupported-feature messages (`"isn't available on the"`).
- **HTTP `429` (raw Google response if plugin hook runs before OpenCode's built-in hook):**
  - Parse JSON `error` (`message` and `details` for `google.rpc.QuotaFailure` violations and `google.rpc.RetryInfo.retryDelay`), plus `retry-after` header (numeric seconds or HTTP-date) and `retry in <duration>` in `message`.
  - Ignore unsupported model / zero-quota responses (`limit: 0`, `quotaValue === "0"`, or `"please upgrade your tier"` without a retry delay).
  - Require **explicit monthly/daily quota evidence** — either a monthly/daily message regex (`/reached (?:your monthly|today's) .*?(?:allowance|limit)/i` or `/rate limit exceeded(?: for model \S+)? \((?:limit: \d+ )?(?:tokens|requests|usage|allowance) per (?:month|day)\)/i`) OR a `QuotaFailure` violation whose `quotaId` matches `/Month|Per30Days|Week|PerDay/`. A bare long `Retry-After` without monthly/daily evidence is treated as a transient rate limit and ignored (never turned into a multi-day outage).
  - When monthly/daily evidence is present, dispatch `--google-limit` with `{ kind: "quota", observed_at_ms, event_id, retry_after_seconds }` where `retry_after_seconds` is the parsed delay in whole seconds if in `[300, MAX_PAUSE]`, else `null`.
- **HTTP `200` (early recovery):**
  - Never read or clone the `200` response body (streaming SSE body stays untouched).
  - Fast local check before spawning Python:
    - If a Google worker is currently in flight or queued in this process, do **not** skip — enqueue the `clear` immediately so an in-flight `402` write cannot outrun a newer `200` in the same process.
    - Otherwise inspect `join(stateDir, "google-limit.json")` via `lstat` (refuse symlinks/non-regular files, ignore `ENOENT`) and bounded read; if missing, malformed, `cleared === true`, or `until <= Math.floor(now / 1000)`, return immediately with zero Python spawns.
  - Accepted cross-process residual (our call): if two separate OpenCode processes experience a `402` in Process A and a `200` in Process B within the brief window before Process A creates `google-limit.json`, Process B's `200` sees `ENOENT` and skips; the next `200` after Process A writes the file clears it immediately. Preserving zero spawns on unpaused `200`s outweighs spawning Python on every `200`.
  - Fire and forget (never delay streaming `200` responses).
- **Worker serialization, coalescing, and same-process selection visibility (our call):**
  - Check `(await inspectRouter()).state === "on"` before spawning Python.
  - Serialize Google mark/clear worker runs (1 in flight).
  - Coalescing rules when a new event arrives while a worker is already busy:
    - Pending `mark` + new `mark` of the same `kind`: keep the newer `observed_at_ms` and `event_id`, AND preserve the **maximum effective `until`** (`max(pendingUntil, nextUntil)` converted back to `retry_after_seconds` relative to the newer `observed_at_ms`, capped at `MAX_PAUSE`) so a queued 30-day mark is never lost behind a later 1-hour fallback mark.
    - Pending `mark` + new `clear` (or `clear` + `mark`, or `mark` of a different `kind`): the newer event supersedes the pending one.
  - Same-process selection visibility: `smart_router_select` (and `vibe_council_roster`) await `googleLimit.settle(signal)` (bounded to `2000ms` or the request's abort signal) before invoking `select.py`, only when a Google mark/clear worker is actually active or pending in this process (zero cost when idle). This ensures the very next pick in the same process sees a recent exhaustion or recovery even if a cold credential refresh took longer than `http.response`'s inline cap.

### 5. CLI Entry Point (`scripts/select.py`)

Add two internal modes to `scripts/select.py` (and include both in `OTHER_MODES`):
- `--google-limit`: reads `{ kind, observed_at_ms, event_id, retry_after_seconds }` (`kind` in `("quota", "ineligible")`, `retry_after_seconds` is `null` or `int` in `[0, MAX_PAUSE]`; invalid shapes fail closed with `{ state: "failed" }`), calls `opencode_account.record_google_limit(...)`, outputs `{ state: "marked" | "skipped", ... }`.
- `--google-limit-clear`: reads `{ observed_at_ms, event_id }`, calls `opencode_account.clear_google_limit(...)`, outputs `{ state: "cleared" | "skipped" }`.

### 6. Live-Check Authorization Boundary (`scripts/live_check.py`)

- Keep `AUTHORIZED = ("claude-agent", "openai", "opencode-go")` unchanged so adding `google-ai-plan` to `config/routes.json` does not authorize live inference on a fourth path without explicit user approval and a `2.5.1+` CLI.
- Update `authorized_paths(config)` to validate that:
  - Every rule in `config/routes.json` has a unique provider and `billing_class == "included_subscription"`.
  - Every provider in `AUTHORIZED` is present in `config/routes.json`.
  - Return only `{provider: harness}` for `provider in AUTHORIZED`, and set `PATHS = authorized_paths(...)` (or filter `PATHS` to `AUTHORIZED`) so `check_injection` continues checking the 3 authorized paths cleanly.

### 7. Documentation

- `docs/development.md`: document the observed OpenCode 2.5.1 `google-ai-plan` behavior, credential structure, error mapping, lack of usage meter, `agy` non-equivalence, and what was and was not observed live.
- `README.md`: update the plan list wording ("Claude, ChatGPT, Google AI, or OpenCode Go") via the `impeccable` skill as required by `AGENTS.md`.

## Testing and Verification

All automated verification stays synthetic and offline:
- `tests/runtime/test_google_limit.py`: recording with Google countdown, fallback when omitted/out-of-range, never shortening an active pause of the same kind, ineligible-account `402` returning `billing_unverified` with no `quota_retry_at`, account binding isolation (different `sub`/generation unaffected), `200` early clear (for both `quota` and `ineligible`), out-of-order `402`/`200` monotonicity via `observed_at_ms`, stale account refresh on cold pause and on multi-day clear, malformed/symlinked store handling.
- `tests/runtime/test_opencode_account.py` / `tests/runtime/test_readers.py`: `google-ai-plan` credential acceptance (`oauth`/`google` + `metadata.sub`), refusal on missing/blank `sub`, wrong `methodID`/`type`, inactive/duplicate rows, continuity across token refresh, generation change on account switch, `_quota_gate` exhaustion and `billing_unverified` on rotation or ineligible pause, `quota_retry_at` reporting (present for quota pause, absent for ineligible pause), empty `ranking_meters`.
- `tests/runtime/test_selector.py` and `tests/runtime/test_council.py`: `google-ai-plan` selection, OpenRouter `google` creator scoring, cross-lab review independence with `google` lab, immediate re-routing to another plan when `google-ai-plan` is paused (`quota_exhausted` + `quota_retry_at`), Council 3-lab automatic seat pick and named seat check.
- `tests/plugin/google-limit-events.test.js` and `tests/plugin/plugin.test.js`: scoped `http.response` hook registration for both `openai` and `google-ai-plan`, `402` monthly exhaustion with `Xd Yh`/`Xh Ym`/`Xm`/no countdown, `402` ineligible account, raw `429` requiring explicit monthly/daily evidence (ignoring bare long `Retry-After`, burst, and zero-quota), coalescing two marks preserving the longer effective deadline, `200` fast-path zero-spawn when unpaused vs clear when paused or when a mark is in flight, shared `2000ms` deadline covering stalled body reads + inline await, same-process `settle()` before `smart_router_select` / `vibe_council_roster`, Smart Router off skips marking/clearing.
- `tests/tooling/test_live_check.py` and `tests/tooling/test_package.py`: updated `authorized_paths` subset behavior and full npm pack manifest parity.
- Gate commands:
  - `python3 -B scripts/validate.py`
  - `python3 -B -m unittest discover -s tests -t .`
  - `node --test "tests/**/*.test.js"`
  - `python3 -B scripts/package.py --output dist` and `python3 -B scripts/validate.py --root dist`

## Left to the Builder

- Exact helper function names and internal structure inside `runtime/google_limit.py` and `src/google-limit-events.js`.
- How `tests/plugin/plugin.test.js`'s mock hook registry represents multiple `http.response` hook registrations (one for `openai`, one for `google-ai-plan`).
- Whether `runtime/opencode_account.py` keeps thin wrapper calls into `google_limit` or `scripts/select.py` calls `google_limit` directly (subject to keeping `opencode_account.py` under 1000 lines and `validate.py`'s single-level `runtime.X` import rule).
