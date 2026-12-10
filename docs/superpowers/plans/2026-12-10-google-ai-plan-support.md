# Google AI Plan Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add full Smart Router and Vibe Council support for OpenCode's native `google-ai-plan` ("Google AI Ultra plan") subscription provider, including OAuth `sub` account proof, monthly quota and ineligible-account pausing via scoped `http.response` hook, and immediate HTTP `200` early recovery.

**Architecture:** Add `opencode-google-subscription` (`google-ai-plan`) to `config/routes.json` and creator `google` in `runtime/scores.py`. Keep `runtime/opencode_account.py` under 1000 lines by isolating pause storage and account-bound record/clear orchestration in a new `runtime/google_limit.py` module, exposed via `--google-limit` and `--google-limit-clear` in `scripts/select.py`. Observe `402`/`429` exhaustion and `200` recovery through a new `src/google-limit-events.js` helper wired to a `{ providerID: "google-ai-plan" }` `http.response` hook in `index.js`, with same-process `settle()` before selection and council calls.

**Tech Stack:** Python 3.11+ standard library, Node.js 22+ ES modules, `unittest`, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-10-google-ai-plan-support-design.md`

## Testing Gates

- **Affected-tier command form:**
  - Python: `python3 -B -m unittest tests.<group>.<module>`
  - Node: `node --test tests/<group>/<file>.test.js`
  - Package boundary: `python3 -B scripts/validate.py`
- **Full gate command:**
  `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && out="$(mktemp -d)" && trap 'rm -rf "$out"' EXIT && python3 -B scripts/package.py --output "$out/dist" && python3 -B scripts/validate.py --root "$out/dist"`
- **Where the full gate runs:** `ci test` (`.github/workflows/check.yml` job `test` across Ubuntu/macOS and Python 3.11/3.x); locally via `python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1796888910779/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 10 -- sh -c '<full gate command>'`.
- **Expected full-run duration:** ~20–30 seconds locally (~2–3 minutes in CI).
- **Per-test timeout:** None enforced by `unittest` or `node --test` by default (internal subprocess calls carry 5s–60s timeouts; `run_queued.py` enforces the full-run deadline).

## Global Constraints

- Python 3.11+ standard library and JavaScript ES modules only; zero external dependencies.
- Every shipped Python module must stay at or under 1000 lines (`runtime/opencode_account.py` is currently 972 lines).
- `scripts/validate.py` permits only single-level `runtime.<module>` imports.
- Every new shipped file must be listed in both `scripts/manifest.py` and `package.json` `files` in the same change.
- Deterministic tests only: synthetic hosts, credentials, HTTP responses, clocks, and isolated private state directories; no live inference or network calls in tests.
- No model names in routing rules, injected notes, or policy copy (names belong only in evidence, examples, and test fixtures).
- `README.md` updates must go through the `impeccable` skill (`AGENTS.md`).

## Review Focus

1. **Stalled or slow `402`/`429` response body stream**: `src/google-limit-events.js` must cancel a stalled reader within the shared `2000ms` inline deadline and use only the remaining budget (never a fresh timeout) to await the worker after a slow body read (pinned in Task 4).
2. **Symlinked, corrupt, or future-timestamped `google-limit.json`**: `runtime/google_limit.py` `status()` must fail closed to `(None, None)`, `record`/`clear` must reject future `observed_at_ms` (`observed_at_ms // 1000 > now`) and unsafe symlinks, and `src/google-limit-events.js`'s `200` fast-path must refuse symlinks via `lstat` and ignore malformed JSON without throwing (pinned in Tasks 2 and 4).
3. **Stale `opencode-account.json` (> 900s old) when HTTP `200` clears a multi-day pause**: `google_limit.clear_for_account` must run one bounded `opencode_account.refresh(..., families=('google',))` when an active pause file exists and clear the pause for the matching binding, while skipping without calling `refresh` when no active pause exists (pinned in Task 3).
4. **In-flight `402` body read raced by a newer `200`, and queued 30-day `402` followed by 1-hour fallback `402`**: `src/google-limit-events.js` must track in-flight `402`/`429` reads so a newer `200` suppresses an older in-flight `402` before it can write a pause, and coalescing two queued marks must preserve the longer effective reset deadline (pinned in Task 4).
5. **Raw `429` with a long `Retry-After` (e.g. `600s`) but no monthly/daily quota evidence, and pay-per-use `google` credentials without `google-ai-plan`**: bare long `Retry-After` `429`s must be ignored as transient rate limits, and pay-per-use `google` API keys/models must never satisfy `google-ai-plan` proof or routing (pinned in Tasks 3 and 4).

---

### Task 1: Route config, Google creator mapping, and live-check subset guard

**Files:**
- Modify: `config/routes.json`
- Modify: `runtime/scores.py:17`
- Modify: `scripts/live_check.py:83-98`
- Test: `tests/runtime/test_scores.py`, `tests/tooling/test_live_check.py`

**Interfaces:**
- Produces:
  - `config/routes.json` path entry: `{"path": "opencode-google-subscription", "provider": "google-ai-plan", "harness": "opencode provider google-ai-plan", "billing_class": "included_subscription", "account": "google-ai-plan", "pool": "google-ai-subscription", "windows": ["monthly"], "window_unit": "utilization_thousandths"}`
  - `runtime.scores.CREATOR['opencode-google-subscription'] == 'google'`
  - `scripts.live_check.authorized_paths(config: dict) -> dict[str, str]` returning `{provider: harness}` for `provider in AUTHORIZED` only, while asserting every rule in `config["paths"]` has a unique provider and `billing_class == "included_subscription"` and `set(AUTHORIZED) <= set(all_providers)`
  - `scripts.live_check.PATHS == authorized_paths(json.loads(ROUTES.read_text()))`

- [ ] **Step 1: Write failing tests in `tests/runtime/test_scores.py` and `tests/tooling/test_live_check.py`**

In `tests/runtime/test_scores.py`, add a test asserting `scores.CREATOR['opencode-google-subscription'] == 'google'` and `scores.lookup(cache, 'gemini-4-neon', scores.CREATOR['opencode-google-subscription'])` resolves `creator == 'google'` and `score_source == 'openrouter'`.

In `tests/tooling/test_live_check.py`, update `test_only_the_three_authorized_subscription_paths_may_run` and add `test_extra_included_subscription_route_is_accepted_but_not_run_by_injection`:
```python
def test_extra_included_subscription_route_is_accepted_but_not_run_by_injection(self):
    config = json.loads(live_check.ROUTES.read_text())
    self.assertIn("google-ai-plan", {rule["provider"] for rule in config["paths"]})
    self.assertEqual(set(live_check.authorized_paths(config)), set(live_check.AUTHORIZED))
    self.assertEqual(set(live_check.PATHS), set(live_check.AUTHORIZED))
    bad = {"paths": [*config["paths"], {"provider": "paid", "harness": "h", "billing_class": "metered"}]}
    with self.assertRaisesRegex(ValueError, "authorized"):
        live_check.authorized_paths(bad)
    dup = {"paths": [*config["paths"], config["paths"][0]]}
    with self.assertRaisesRegex(ValueError, "authorized"):
        live_check.authorized_paths(dup)
```

- [ ] **Step 2: Run affected tests to verify failure**

Run: `python3 -B -m unittest tests.runtime.test_scores tests.tooling.test_live_check`
Expected: FAIL (`KeyError: 'opencode-google-subscription'`, `google-ai-plan` absent from `config/routes.json`).

- [ ] **Step 3: Implement route entry, creator map, and live-check subset guard**

- In `config/routes.json`, append the `opencode-google-subscription` entry to `paths`.
- In `runtime/scores.py:17`, add `'opencode-google-subscription': 'google'` to `CREATOR`.
- In `scripts/live_check.py:86-98`, update `authorized_paths(config)` to check:
  - `isinstance(rules, list)` and every rule is a `dict` with non-empty string `provider`, non-empty string `harness`, and `billing_class == "included_subscription"`
  - no duplicate `provider` values across `rules`
  - `set(AUTHORIZED) <= set(all_paths)`
  - return `{provider: all_paths[provider] for provider in AUTHORIZED}`
- Set `PATHS = authorized_paths(json.loads(ROUTES.read_text()))` so `--injection` continues probing only `AUTHORIZED`.

- [ ] **Step 4: Run full gate through queue (config change touches shared `config/routes.json`)**

Run:
```sh
python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1796888910779/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 10 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && out="$(mktemp -d)" && trap '\''rm -rf "$out"'\'' EXIT && python3 -B scripts/package.py --output "$out/dist" && python3 -B scripts/validate.py --root "$out/dist"'
```
Expected: PASS across validation, Python tests, Node tests, and package export.

- [ ] **Step 5: Commit**

```sh
git add config/routes.json runtime/scores.py scripts/live_check.py tests/runtime/test_scores.py tests/tooling/test_live_check.py
git commit -m "feat: add google-ai-plan route config and creator mapping"
```

---

### Task 2: Google pause store and recovery module (`runtime/google_limit.py`)

**Files:**
- Create: `runtime/google_limit.py`
- Create: `tests/runtime/test_google_limit.py`
- Modify: `scripts/manifest.py:2-7`
- Modify: `package.json` (`files` array)
- Modify: `tests/tooling/test_package.py:140-145`

**Interfaces:**
- Consumes: `runtime.continuity._hex`, `runtime.routing._amount`, `runtime.storage` (`CLOCK_MARGIN`, `_locked`, `_read`, `_write`)
- Produces (`runtime/google_limit.py`):
  - Constants: `FILE = 'google-limit.json'`, `LOCK = '.google-limit.lock'`, `MIN_RESET = 300`, `FALLBACK = 3600`, `MAX_PAUSE = 31 * 86400 + storage.CLOCK_MARGIN`, `KINDS = ('quota', 'ineligible')`
  - `active_pause(state_dir: Path, now: int) -> bool` — pure local read; `True` iff a valid unexpired `cleared is False` record exists on disk (regardless of binding; used to short-circuit `clear_for_account` without calling `opencode api`).
  - `status(state_dir: Path, now: int, *, binding: tuple[str, str] | None) -> tuple[str | None, int | None]` — returns `('quota', remaining_seconds)` for an active `quota` pause matching `binding`, `('ineligible', None)` for an active `ineligible` pause matching `binding`, or `(None, None)` when missing, malformed, cleared, expired, or mismatched binding.
  - `record(state_dir: Path, now: int, *, kind: str, observed_at_ms: int, event_id: str, binding: tuple[str, str], retry_after_seconds: int | None = None) -> dict` — validates inputs, acquires `.google-limit.lock`, enforces `observed_at_ms` monotonicity and `event_id` dedupe for same binding, honors `[MIN_RESET, MAX_PAUSE]` for `quota` (`source='google'`) else `FALLBACK` (`source='fallback'`), always uses `FALLBACK` (`source='fallback'`) for `ineligible`, never shortens an active same-kind pause on the same binding, replaces on different kind or different binding, writes 0600 JSON, returns the persisted record.
  - `clear(state_dir: Path, now: int, *, observed_at_ms: int, event_id: str, binding: tuple[str, str]) -> dict | None` — acquires `.google-limit.lock`; if an active unexpired pause exists for the exact same `binding` and `observed_at_ms > old['observed_at_ms']` and `event_id != old.get('event_id')`, writes the cleared tombstone `{version: 1, cleared: True, observed_at_ms, event_id, binding: list(binding)}` and returns it; otherwise writes nothing and returns `None`.

- [ ] **Step 1: Write failing unit tests in `tests/runtime/test_google_limit.py`**

Cover every store invariant with concrete assertions:
- `test_record_honors_google_reset_countdown_up_to_31_days`: `retry_after_seconds=25*86400` -> `source == 'google'`, `status(...) == ('quota', 25*86400)`, file mode `0o600`.
- `test_record_falls_back_to_one_hour_when_retry_absent_or_out_of_range`: `retry_after_seconds` in `(None, 0, 299, MAX_PAUSE + 1)` -> `source == 'fallback'`, `until == marked_at + 3600`.
- `test_record_never_shortens_active_same_kind_pause`: 14-day mark followed by later 1-hour fallback mark on same binding keeps 14-day `until` and `source == 'google'`.
- `test_record_ineligible_uses_one_hour_fallback_and_reports_ineligible_status`: `kind='ineligible'`, even with `retry_after_seconds=86400`, stores `until == marked_at + 3600`, `source == 'fallback'`, `status(...) == ('ineligible', None)`; switching from `quota` to `ineligible` (or vice versa) on newer `observed_at_ms` replaces the active pause with the new kind's `until`.
- `test_binding_isolation_ignores_other_accounts_and_overwrites_on_new_binding`: pause for `('a'*32, 'b'*32)` gives `status(..., binding=('c'*32, 'd'*32)) == (None, None)` and `status(..., binding=None) == (None, None)`; recording on the new binding replaces the file.
- `test_clear_writes_tombstone_and_blocks_older_stale_mark`: `record` at `t=1000_000`, `clear` at `t=1005_000` -> `status(...) == (None, None)` and `active_pause(...) is False`; a lagging `record` at `t=1002_000` is ignored and leaves the tombstone intact; a newer `record` at `t=1010_000` pauses again.
- `test_clear_ignores_stale_wrong_binding_or_already_expired`: `clear` with `observed_at_ms <= old['observed_at_ms']`, duplicate `event_id`, different binding, or expired/absent pause returns `None` and does not overwrite an unrelated active pause.
- `test_record_and_clear_reject_future_observed_at_ms`: `observed_at_ms = (now + 1) * 1000` raises `ValueError` in both `record` and `clear`, so a future timestamp cannot persist or suppress a later legitimate clear.
- `test_malformed_and_symlinked_store_fail_closed`: corrupt JSON, wrong `version`, missing fields, or `google-limit.json` symlinked to another file -> `status(...) == (None, None)` and `active_pause(...) is False`; `record`/`clear` raise `storage.StorageError` on symlinked `google-limit.json`.

- [ ] **Step 2: Run test to verify failure**

Run: `python3 -B -m unittest tests.runtime.test_google_limit`
Expected: FAIL (`ModuleNotFoundError: No module named 'runtime.google_limit'`).

- [ ] **Step 3: Implement `runtime/google_limit.py` and register in package manifests**

- Implement `runtime/google_limit.py` with the exact constants and functions in the Interfaces block. Validate `binding` as a 2-tuple/list of 32-char lowercase hex strings (`continuity._hex`), `kind in KINDS`, `observed_at_ms` as positive int with `observed_at_ms // 1000 <= now` (strictly non-future, matching spec), and `event_id` via `continuity._hex`.
- Register `"google_limit"` in `scripts/manifest.py` `RUNTIME`, `"runtime/google_limit.py"` in `package.json` `files`, and `"google_limit"` in `tests/tooling/test_package.py`.

- [ ] **Step 4: Run affected tests**

Run: `python3 -B scripts/validate.py && python3 -B -m unittest tests.runtime.test_google_limit tests.tooling.test_package`
Expected: PASS.

- [ ] **Step 5: Commit**

```sh
git add runtime/google_limit.py tests/runtime/test_google_limit.py scripts/manifest.py package.json tests/tooling/test_package.py
git commit -m "feat: add google-ai-plan pause and recovery store"
```

---

### Task 3: OpenCode Google account proof, quota gating, and CLI modes

**Files:**
- Modify: `runtime/opencode_account.py` (keep strictly <= 1000 lines!)
- Modify: `runtime/google_limit.py` (add `record_for_account` and `clear_for_account`)
- Modify: `runtime/routing_observations.py:81-90`
- Modify: `scripts/select.py`
- Test: `tests/runtime/test_google_limit.py`, `tests/runtime/test_readers.py`, `tests/runtime/test_select_cli.py`, `tests/runtime/test_selector.py`, `tests/runtime/test_council.py`, `tests/tooling/test_package.py`

**Interfaces:**
- Consumes: Task 1 (`config/routes.json`, `scores.CREATOR`), Task 2 (`google_limit.status`, `active_pause`, `record`, `clear`, `KINDS`, `MAX_PAUSE`).
- Produces:
  - `runtime.opencode_account`:
    - `PATHS['google'] = 'opencode-google-subscription'`
    - `POOLS['google'] = 'google-ai-subscription'`
    - `'opencode_google_unsupported'` in `REFUSED`
    - `_google(rows) -> str` returning `_digest('google', sub, row['id'])`
    - `billing_fact` returning `paid_crossover='unknown'` for `google`
    - `_quota_gate` returning `(EXHAUSTED, left)` for `quota`, `(BILLING_UNVERIFIED, None)` for `ineligible` or rotated producer, `(None, None)` otherwise
  - `runtime.google_limit`:
    - `record_for_account(settings_path: Path, *, kind: str, observed_at_ms: int, event_id: str, retry_after_seconds: int | None = None, command=None, environ=None) -> dict` returning `{'state': 'marked', 'kind': ..., 'until': ..., 'source': ...}` or `{'state': 'skipped'}`
    - `clear_for_account(settings_path: Path, *, observed_at_ms: int, event_id: str, command=None, environ=None) -> dict` returning `{'state': 'cleared'}` or `{'state': 'skipped'}`
  - `runtime.routing_observations.LocalSource.quota_retry_at`: includes `'google'` alongside `('claude', 'go')`
  - `scripts/select.py`: `--google-limit` and `--google-limit-clear` flags (both in `OTHER_MODES`), strict JSON validation, never echoing raw input on error.

- [ ] **Step 1: Write failing tests across runtime and CLI suites**

1. `tests/runtime/test_readers.py`:
   - `test_google_account_proves_oauth_sub_and_keeps_generation_across_token_refresh`: active `google-ai-plan` row (`type='oauth'`, `methodID='google'`, `metadata={'sub': 'sub-1', 'email': 'u@example.invalid', 'dpopKey': {'k': 'secret'}}`) -> `billing_fact` succeeds with `paid_crossover == 'unknown'`, raw tokens/email/dpopKey absent from `opencode-account.json`; refreshing `access`/`refresh` keeps generation; changing `sub` rotates generation; missing/blank `sub`, wrong `type`, wrong `methodID`, inactive or duplicate active rows, or a pay-per-use `google` API key credential without `google-ai-plan` all fail with `'opencode_google_unsupported'` and clear continuity.
   - `test_google_quota_gate_and_retry_at`: active `quota` pause returns `('quota_exhausted', left)` and `LocalSource.quota_retry_at` returns `now + left`; active `ineligible` pause returns `('billing_unverified', None)` and `quota_retry_at` returns `None`; `ranking_meters` returns `{}`; `quota_recheck_key` returns `None`; rotated or missing account when `producer` is supplied returns `('billing_unverified', None)`.
2. `tests/runtime/test_google_limit.py`:
   - `test_record_for_account_refreshes_when_account_absent_and_skips_when_unproved`: cold store calls `opencode_account.refresh(..., families=('google',))` once; if still unproved returns `{'state': 'skipped'}` and writes no file.
   - `test_clear_for_account_skips_without_refresh_when_unpaused`: absent or cleared `google-limit.json` returns `{'state': 'skipped'}` without calling `opencode_account.refresh`.
   - `test_clear_for_account_refreshes_stale_account_to_clear_multiday_pause`: 14-day pause with `opencode-account.json` > 900s old triggers one `opencode_account.refresh(..., families=('google',))`, matches `(key, generation)`, writes tombstone, and returns `{'state': 'cleared'}`.
3. `tests/runtime/test_selector.py` and `tests/runtime/test_council.py`:
   - Google model selected with OpenRouter `google` creator, cross-lab review independence (`reviewing='claude-agent/opus'` picks `google-ai-plan/gemini-4-neon` with `reviewer_independent is True`), paused Google route excluded as `quota_exhausted` with `quota_retry_at` and selection immediately falls back to another valid subscription plan.
   - Pay-per-use `google` provider models (even alongside a `google` API key) are ignored by `routing_paths.routes` and never selected.
   - `selector.feedback_submit` records a card for a `google-ai-plan` pick (`creator: 'google'`) rated by another lab, and refuses `self_rating` when the same `google-ai-plan` model attempts to rate itself.
   - Council automatic 3-seat pick includes `google-ai-plan` as third lab (`anthropic`, `openai`, `google`), and named seat check reports `ok`, `quota_exhausted` (+ `quota_retry_at`), and `billing_unverified`.
4. `tests/runtime/test_select_cli.py` and `tests/tooling/test_package.py`:
   - `--google-limit` and `--google-limit-clear` accept valid payloads, reject malformed/oversized/future-timestamp/invalid-kind payloads with `{"state":"failed"}` and zero sentinel echo, and `--usage-refresh --google-limit` / `--usage-refresh --google-limit-clear` fail closed with `{"state":"failed"}`.

- [ ] **Step 2: Run affected tests to verify failure**

Run: `python3 -B -m unittest tests.runtime.test_google_limit tests.runtime.test_readers tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_select_cli tests.tooling.test_package`
Expected: FAIL (missing `google` family, `record_for_account`, `clear_for_account`, CLI flags).

- [ ] **Step 3: Implement account proof, quota gate, orchestration, and CLI flags**

- In `runtime/opencode_account.py` (verify final line count <= 1000!):
  - Import `google_limit` alongside existing runtime imports.
  - Add `google='opencode-google-subscription'` to `PATHS`, `google='google-ai-subscription'` to `POOLS`, `'opencode_google_unsupported'` to `REFUSED`.
  - Add `_google(rows)` validating `_selected(rows, 'google-ai-plan')`, `value.get('type') == 'oauth'`, `value.get('methodID') == 'google'`, `metadata` dict, and stripped non-empty printable `sub`; return `_digest('google', sub, row['id'])`.
  - Handle `name == 'google'` in `_observe` (`return _google(rows), {}`) and `_quota_gate`: check `route.get('pool') == POOLS['google']`; read `found = _account(settings_path, 'google', now)`; if `producer is not None and (found is None or _producer('google', found) != producer)`, return `(BILLING_UNVERIFIED, None)`; otherwise read `kind, left = google_limit.status(Path(settings_path).parent, now, binding=(found['key'], found['generation']) if found else None)` and return `(EXHAUSTED, left)` for `'quota'`, `(BILLING_UNVERIFIED, None)` for `'ineligible'`, or `(None, None)` otherwise.
  - Verify `ranking_meters` returns `{}` for `google` (existing `if name != 'go' ... return {}` already returns `{}`).
- In `runtime/google_limit.py`, add `record_for_account` and `clear_for_account` (importing `opencode_account` lazily inside the functions to avoid top-level import cycles):
  - `clear_for_account`: check `active_pause(state_dir, now)` first; if `False`, return `{'state': 'skipped'}` without calling `opencode_account.refresh`. Otherwise resolve `opencode_account._account(settings_path, 'google', now)`, refreshing `families=('google',)` once if `None`, then call `clear(...)`.
  - `record_for_account`: resolve `_account(settings_path, 'google', now)`, refreshing `families=('google',)` once if `None`; if still `None`, return `{'state': 'skipped'}`; otherwise call `record(...)` and return `{'state': 'marked', 'kind': saved['kind'], 'until': saved['until'], 'source': saved['source']}` (or `'skipped'` if a newer clear tombstone won).
- In `runtime/routing_observations.py:83`, include `'google'` in `quota_retry_at`: `if opencode_account.family(route) not in ('claude', 'go', 'google'): return None`.
- In `scripts/select.py`, add `--google-limit` and `--google-limit-clear`, include `'google_limit'` and `'google_limit_clear'` in `OTHER_MODES`, add `google_limit_mark(state_dir, raw)` and `google_limit_clear(state_dir, raw)` with strict schema/type/range checks (`observed_at_ms` positive int `<= now_ms`, `continuity._hex(event_id)`, `kind in google_limit.KINDS`, `retry_after_seconds is None or (type is int and 0 <= value <= google_limit.MAX_PAUSE)`).

- [ ] **Step 4: Run affected tests and validate 1000-line cap**

Run: `python3 -B scripts/validate.py && python3 -B -m unittest tests.runtime.test_google_limit tests.runtime.test_readers tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_select_cli tests.tooling.test_package`
Expected: PASS, including `validate.py` line-count and import checks.

- [ ] **Step 5: Commit**

```sh
git add runtime/opencode_account.py runtime/google_limit.py runtime/routing_observations.py scripts/select.py tests/runtime/test_google_limit.py tests/runtime/test_readers.py tests/runtime/test_selector.py tests/runtime/test_council.py tests/runtime/test_select_cli.py tests/tooling/test_package.py
git commit -m "feat: add google-ai-plan account proof, quota gating, and select CLI modes"
```

---

### Task 4: Plugin `http.response` hook (`src/google-limit-events.js`, `index.js`)

**Files:**
- Create: `src/google-limit-events.js`
- Create: `tests/plugin/google-limit-events.test.js`
- Modify: `index.js`
- Modify: `scripts/manifest.py:9-10`
- Modify: `package.json` (`files` array)
- Modify: `tests/plugin/plugin.test.js`
- Modify: `tests/tooling/test_package.py:120-121`

**Interfaces:**
- Consumes: Task 3 (`scripts/select.py --google-limit` and `--google-limit-clear` JSON contracts).
- Produces (`src/google-limit-events.js`):
  - `createGoogleLimitHandler({ stateDir, enabled, run, now = Date.now, inlineBudgetMs = 2000, settleBudgetMs = 2000 }) -> { handle(event): Promise<void>, settle(signal?): Promise<void>, close(): void }`
    - `run(operation, payload)` where `operation` is `"google_limit"` (`{ kind, observed_at_ms, event_id, retry_after_seconds }`) or `"google_limit_clear"` (`{ observed_at_ms, event_id }`).
  - `index.js` registers both `http.response` hooks (`{ providerID: "openai" }` and `{ providerID: "google-ai-plan" }`), adds `google_limit` / `google_limit_clear` operations to `runRouter` (10s timeout, returns `null` on exit 0), awaits `googleLimit.settle(signal)` before `runRouter` in `smart_router_select` and `vibe_council_roster` (`check`/`pick`), and calls `googleLimit.close()` on plugin cleanup.

- [ ] **Step 1: Write failing tests in `tests/plugin/google-limit-events.test.js` and `tests/plugin/plugin.test.js`**

In `tests/plugin/google-limit-events.test.js`:
- `test("402 monthly exhaustion parses Xd Yh, Xh Ym, Xm, and missing countdown")`: verifies exact `retry_after_seconds` values and `null` when countdown absent or `< 300` / `> 31d+60s`; awaits worker inline before `handle` resolves.
- `test("402 ineligible account records kind ineligible; unsupported feature 402 is ignored")`: `"Your Google account doesn't have an eligible Google AI Ultra plan..."` -> `{ kind: "ineligible", retry_after_seconds: null }`; `"This model or feature isn't available..."` -> no `run` call.
- `test("raw 429 requires explicit monthly/daily evidence and parses QuotaFailure, message wording, HTTP-date Retry-After, and message countdowns")`:
  - `429` with `Retry-After: 600` and generic message (no monthly/daily wording or `QuotaFailure` `Month|Per30Days|Week|PerDay`) -> ignored.
  - `429` with `QuotaFailure` `quotaId: "GenerateContentPer30Days"` + `RetryInfo.retryDelay: "3600s"` -> `{ kind: "quota", retry_after_seconds: 3600 }`.
  - `429` with message-only evidence (`"You've reached your monthly allowance. Please retry in 2h30m"`) -> `{ kind: "quota", retry_after_seconds: 9000 }`.
  - `429` with message `"rate limit exceeded (tokens per day)"` and HTTP-date `Retry-After` header 4000s ahead of `now()` -> `{ kind: "quota", retry_after_seconds: 4000 }`.
  - `429` with `quotaValue: "0"` or `"please upgrade your tier"` (no retry) -> ignored.
  - `429` burst (`Retry-After: 30`) -> ignored.
- `test("200 skips Python with zero spawns when unpaused, clears when active pause file exists or worker/read is in flight, and never reads body")`:
  - No `google-limit.json`, or `cleared: true`, or expired `until <= now`, or symlinked/malformed `google-limit.json` -> zero `run` calls, `response.clone` / `body.getReader` never touched.
  - Active unexpired `google-limit.json` -> fires `google_limit_clear` without awaiting it in `handle`.
  - `200` arriving while a `402` worker is still in flight -> queues `google_limit_clear` even before `google-limit.json` exists on disk.
  - `200` arriving at `t2` while an older `402` (`t1 < t2`) is still reading its body -> older `402` sees `t1 <= latestRecoveryMs` when its body finishes and is dropped without ever invoking `google_limit` (no stale pause written).
- `test("coalescing two queued marks preserves the longer effective deadline")`: worker busy, 30-day `402` queued, then 1-hour fallback `402` arrives -> dispatched payload preserves the 30-day effective `until` relative to the newer `observed_at_ms`; a `clear` after a pending `mark` (or `mark` after `clear`) supersedes cleanly.
- `test("shared inline deadline cancels a stalled 402/429 body stream and subtracts slow body read time from worker wait")`:
  - Stalled stream (`inlineBudgetMs: 50`, `read()` never resolves) -> `reader.cancel()` called, `handle` returns within ~150ms without throwing.
  - Slow read + slow worker (`inlineBudgetMs: 120`, body read takes `70ms`, worker takes `120ms`) -> `handle` returns at ~`120ms` (using only the remaining ~`50ms` budget, not a fresh `120ms` timer), while the worker still finishes in the background.
- `test("settle awaits an in-flight worker after handle times out, and returns promptly when idle, over budget, or aborted")`:
  - Worker takes `80ms`, `inlineBudgetMs: 20`, `settleBudgetMs: 500` -> `handle` returns at ~`20ms`, then `settle()` awaits until the worker completes at ~`80ms`.
  - Worker exceeds `settleBudgetMs: 40` (or `signal` aborts) -> `settle()` returns promptly without hanging.
- `test("disabled router, closed handler, or non-google providerID skips all work")`.

In `tests/plugin/plugin.test.js`:
- Update `host()` helper to record multiple hooks per hook name (`hookEntries`: array of `{ callback, options }`, keeping `hooks.get("http.response")` calling all registered `http.response` callbacks for backward compatibility and adding `hookOptionsList("http.response")` to assert both `{ providerID: "openai" }` and `{ providerID: "google-ai-plan" }`).
- Add `"src/google-limit-events.js"` to `fixture()`'s copied file list.
- Add integration tests verifying `google-ai-plan` models pass `models()` filter while pay-per-use `google` models are filtered out, `402` invokes `--google-limit` and `smart_router_select` / `vibe_council_roster` settle before selecting, and `200` with an active `google-limit.json` invokes `--google-limit-clear`.

- [ ] **Step 2: Run Node tests to verify failure**

Run: `node --test tests/plugin/google-limit-events.test.js tests/plugin/plugin.test.js`
Expected: FAIL (`ERR_MODULE_NOT_FOUND` for `src/google-limit-events.js`, missing `google-ai-plan` hook).

- [ ] **Step 3: Implement `src/google-limit-events.js`, wire `index.js`, and update manifests**

- Implement `src/google-limit-events.js` matching the Interfaces block and spec section 4 (clone before any `await`, track `inFlightResponses` and `latestRecoveryMs` so a newer `200` suppresses any older `402`/`429` still reading its body, share one `inlineBudgetMs` deadline across bounded body read with `reader.cancel()` and inline worker wait, strict `402`/`429` classifiers, `lstat` symlink check + bounded JSON check on `200`, serialized single-flight queue with max-`until` mark coalescing, `settle(signal)`, `close()`).
- Wire into `index.js`:
  - Import `createGoogleLimitHandler` from `./src/google-limit-events.js`.
  - Extend `runRouter` for `operation === "google_limit"` (`--google-limit`, 10s timeout) and `"google_limit_clear"` (`--google-limit-clear`, 10s timeout).
  - Register `ctx.session.hook("http.response", googleLimit.handle, { providerID: "google-ai-plan" })`.
  - Await `googleLimit.settle(signal)` before calling `runRouter` in `smart_router_select` and in `createRoster`'s `check` and `pick` callbacks.
  - Call `googleLimit.close()` in `setup`'s cleanup return function.
- Register `"src/google-limit-events.js"` in `scripts/manifest.py` `FILES`, `package.json` `files`, and `tests/tooling/test_package.py`.

- [ ] **Step 4: Run full gate through queue (edits shared `tests/plugin/plugin.test.js` harness and `package.json`)**

Run:
```sh
python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1796888910779/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 10 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && out="$(mktemp -d)" && trap '\''rm -rf "$out"'\'' EXIT && python3 -B scripts/package.py --output "$out/dist" && python3 -B scripts/validate.py --root "$out/dist"'
```
Expected: PASS.

- [ ] **Step 5: Commit**

```sh
git add src/google-limit-events.js index.js scripts/manifest.py package.json tests/plugin/google-limit-events.test.js tests/plugin/plugin.test.js tests/tooling/test_package.py
git commit -m "feat: add google-ai-plan http.response pause and recovery hook"
```

---

### Task 5: Development documentation and README update

**Files:**
- Modify: `docs/development.md`
- Modify: `README.md` (via `impeccable` skill per `AGENTS.md`)

**Interfaces:**
- Consumes: All behavior implemented in Tasks 1–4.
- Produces: Accurate developer documentation of OpenCode 2.5.1 `google-ai-plan` observations and synthetic vs live verification status; updated Smart Router plan sentence in `README.md`.

- [ ] **Step 1: Add `Google AI Ultra plan` section to `docs/development.md`**

Record plainly:
- Observed live on 2026-12-10 (OpenCode 2.5.1 desktop service, `opencode` 2.3.2 CLI, `agy usage --json`, OpenRouter cache):
  - `google-ai-plan` credential shape in `/api/credential` (`oauth`/`google` + `metadata.sub`), readable by both 2.3.2 and 2.5.1 CLI.
  - Five active tool-capable models listed by OpenCode 2.5.1, four scored under creator `google` in OpenRouter.
  - OpenCode 2.5.1's `opencode.provider.google-ai-plan` HTTP response mapping (1-minute burst `429` vs rewritten `402` monthly allowance and ineligible account).
  - Why `agy usage` is not used (Antigravity 5h/weekly pool is separate from Google's monthly third-party pilot pool).
  - Why `scripts/live_check.py` `AUTHORIZED` remains on the 3 CLI-2.3.2 paths until `2.5.1+` is on `PATH` and authorized.
- Clearly separate what is verified by synthetic tests only (live `402` exhaustion, live `200` clearing after pause, `--injection` on `google-ai-plan`).

- [ ] **Step 2: Update `README.md` line 46 via the `impeccable` skill**

Load `impeccable` per `AGENTS.md` and update line 46 of `README.md` so the Smart Router intro lists Google AI alongside Claude, ChatGPT, and OpenCode Go (keeping `README.md` short and free of banned model names).

- [ ] **Step 3: Run affected verification**

Run: `python3 -B scripts/validate.py && node --test tests/skills/council-skill.test.js`
Expected: PASS (no banned model IDs in `README.md`, valid package boundary).

- [ ] **Step 4: Commit**

```sh
git add docs/development.md README.md
git commit -m "docs: document google-ai-plan support in development guide and README"
```
