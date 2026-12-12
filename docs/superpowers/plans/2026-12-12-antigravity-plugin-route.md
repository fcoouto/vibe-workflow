# Antigravity Plugin Route Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Smart Router and the Council route the `opencode-antigravity-auth` plugin's `google/antigravity-*` models as their own subscription path, scored by their exact OpenRouter entries.

**Architecture:** A new pure module `runtime/antigravity.py` folds effort-suffixed IDs into base models, names each base's lab, quota group and concrete IDs, and reads the plugin's accounts file for a quota gate and ranking meters. `routing_paths.routes` applies a rule's `model_prefix` and calls the fold. The selector maps the chosen effort back to the concrete ID and marks the answer `effort_in_id`. The account proof reuses `/api/credential`. To stay under the 1000-line limit, the credential-row parsers first move out of `runtime/opencode_account.py`.

**Tech Stack:** Python 3.11+ stdlib (`unittest`), Node 22+ ES modules (`node:test`).

**Spec:** `docs/superpowers/specs/2026-12-12-antigravity-plugin-route-design.md`

**Tests:**
- Affected tier, per task: `python3 -B -m unittest tests.runtime.test_<module> -v` and/or `node --test tests/plugin/<module>.test.js`, run from the repo root.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output "$(mktemp -d)/dist"`.
- Where the full gate runs: `ci test`, meaning all four matrix jobs of `.github/workflows/check.yml` (`ubuntu-latest`/`macos-latest` × Python `3.11`/`3.x`), on the pushed branch head.
- Expected duration: unknown.
- Per-test timeout: none (neither `unittest` nor `node --test` sets one here).

## Global Constraints

- Python 3.11+ standard library and JavaScript ES modules only. No dependencies.
- Every shipped Python module stays at or under 1000 lines (`scripts/validate.py`). `runtime/opencode_account.py` is at 998.
- Only single-level `from runtime import x` imports. `runtime/antigravity.py` and `runtime/opencode_credentials.py` must not import `opencode_account`, `selector` or `routing_observations` (no new cycle).
- A new shipped file goes in both `package.json` `files` (exact path) and `scripts/manifest.py` in the same commit. `tests/tooling/test_package.py` checks this.
- Deterministic tests only: synthetic catalogs, credential rows, accounts files, clocks, isolated homes. No network, no inference, no real `~/.config`.
- No model names in routing rules, injected notes or policy copy. Names appear only in evidence, labelled examples and test fixtures.
- Never read, keep, log or persist tokens, emails, project IDs or account IDs in clear text. Never write to the plugin's files.
- `README.md` changes only through the `impeccable` skill.
- Layout: runtime modules flat in `runtime/`; Python tests in `tests/runtime/test_<module>.py`; Node tests in `tests/plugin/<module>.test.js`.

## Review Focus

1. **A pay-per-use `google` model next to Antigravity ones.** It must never route, and a named council seat on it must answer that seat's `provider_not_on_plan`, never `roster_unavailable`. Test: Task 3 `test_plain_google_model_never_routes`; Task 2 `council named seat on plain google model`.
2. **`excluded_models` naming a concrete ID** (`google/antigravity-claude-opus-5-5-high`) must exclude its base. A user copying the `model_ref` they were given would expect that. Test: Task 3 `test_excluding_concrete_id_excludes_base`.
3. **An accounts file that is huge, a symlink, not JSON, or has odd field types.** It must neither block nor crash a pick. Test: Task 5 `test_read_pool_rejects_bad_files`.
4. **The quota group's reset moves between reads, or the clock is behind `cachedQuotaUpdatedAt`.** A future-dated cache counts as not fresh. Test: Task 5 `test_future_dated_cache_is_not_fresh`.
5. **A rating or review naming a concrete ID** must resolve to the base's lab and key, so ratings pool across efforts and cross-lab review sees `anthropic` for Claude-on-Antigravity. Test: Task 3 `test_concrete_id_identity_is_base`.

---

### Task 1: Move the credential-row parsers out of `opencode_account.py`

Behavior-preserving. Frees about 70 lines.

**Files:**
- Create: `runtime/opencode_credentials.py`
- Modify: `runtime/opencode_account.py:232-306` (move `_digest`, `_selected`, `_subject`, `_claude`, `_native`, `_google`, `_chatgpt`, `_console`)
- Modify: `package.json` (`files`), `scripts/manifest.py` (`RUNTIME`)
- Test: `tests/runtime/test_readers.py` (existing, unchanged), `tests/tooling/test_package.py`

**Interfaces:**
- Produces: `runtime.opencode_credentials` with `digest(*parts) -> str`, `selected(rows, integration) -> dict | None`, `subject(token) -> str | None`, `claude(rows, native) -> tuple[str, str]`, `native(native) -> str`, `google(rows) -> str`, `chatgpt(rows) -> str`, `console(rows) -> tuple`. It raises `processes.ReadError` with the same reason strings as today.
- `opencode_account` keeps module-level aliases `_native = opencode_credentials.native` and `_digest = opencode_credentials.digest`, because `claude_usage.py:450,487` and `test_readers.py` call `opencode_account._native`.

- [ ] **Step 1:** Run `python3 -B -m unittest tests.runtime.test_readers -v` and record the pass count as the baseline.
- [ ] **Step 2:** Move the eight functions verbatim, drop the leading underscore, and import with `from runtime import opencode_credentials as credentials`. Update the call sites at `opencode_account.py:339,439,476,857-863,993`. Add the file to `package.json` `files` and `scripts/manifest.py`.
- [ ] **Step 3:** Run `python3 -B -m unittest tests.runtime.test_readers tests.tooling.test_package -v && python3 -B scripts/validate.py`. Expected: same pass count, validate OK, and `wc -l runtime/opencode_account.py` ≤ 935.
- [ ] **Step 4:** Commit: `refactor: move OpenCode credential-row parsers to their own module`.

### Task 2: Plugin side: routable models and `effort_in_id`

**Files:**
- Modify: `index.js:140-146` (`modelRef`), `index.js:326-328,355-363` (provider set, `models()` filter)
- Modify: `src/council.js:131` (named seat check), `src/council.js:64,79` (picked rows)
- Test: `tests/plugin/plugin.test.js`, `tests/plugin/council.test.js`

**Interfaces:**
- Produces: `routable(provider, id) -> boolean`, built in `index.js` from `config/routes.json` rules. It is true when a rule has this `provider` and either no `model_prefix` or `id.startsWith(model_prefix)`. It is passed to the council factory where `providers` is passed today.
- Consumes (from Task 3): selector picks and alternatives may carry `effort_in_id: true`; council seats from this path carry `variant: null`.

- [ ] **Step 1: Failing tests.**
  - `plugin.test.js` `modelRef keeps a concrete id when effort_in_id`: pick `{provider:"google", model:"antigravity-claude-opus-5-5-high", effort:"high", effort_in_id:true}` → `model_ref === "google/antigravity-claude-opus-5-5-high"`. Without the flag, the existing `#high` behavior is unchanged.
  - `plugin.test.js` `models() sends only routable google models`: host list with `google/antigravity-gemini-4-neon-high` and `google/gemini-4-neon`, with a routes fixture holding the prefix rule → only the first reaches the router request.
  - `council.test.js` `council named seat on plain google model`: seat `google/gemini-4-neon` → that row has `status: "provider_not_on_plan"`, other seats are still checked, and the answer is not `roster_unavailable`.
- [ ] **Step 2:** Run `node --test tests/plugin/plugin.test.js tests/plugin/council.test.js`. Expected: the three new tests FAIL.
- [ ] **Step 3:** Implement `routable` and use it where `providers.has(...)` is used today. `modelRef` appends `#effort` only when `effort_in_id !== true`.
- [ ] **Step 4:** Rerun the Step 2 command. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(plugin): route by model prefix and keep effort-in-id model refs`.

### Task 3: Fold, route and score Antigravity models

**Files:**
- Create: `runtime/antigravity.py` (fold part)
- Modify: `config/routes.json` (new rule), `runtime/routing_paths.py:21-41` (`model_prefix`, fold), `runtime/selector.py:60-66,96-109,198-221` (key, creator, concrete target, exclusion), `runtime/council.py:79` (seat `id`/`variant`)
- Modify: `package.json`, `scripts/manifest.py`
- Test: `tests/runtime/test_antigravity.py` (new), `tests/runtime/test_selector.py`, `tests/runtime/test_council.py`, `tests/runtime/test_routing.py`, `tests/tooling/test_live_check.py`

**Interfaces:**
- Produces in `runtime/antigravity.py`:
  - `PATH = 'opencode-antigravity-subscription'`, `PREFIX = 'antigravity-'`.
  - `split(model_id: str) -> tuple[str, str | None, bool] | None`: returns `(backend_base, effort, tiered)`, or `None` without the prefix. The effort is the last hyphen segment when it is in `routing.EFFORTS`. `tiered` is true when `-tiered` sits just before the effort or at the end; it is removed from the base.
  - `fold(items: list[dict]) -> list[dict]`: input and output use the `routing_paths.routes` item shape. One item per base: `id = PREFIX + base`, `model = id`, `model_id = base` (so `selector._key` gives the OpenRouter key), `variants` in `routing.EFFORTS` order, `context_limit` the minimum, `released` 0, `targets` {effort or `''`: concrete id}. A plain ID wins over a tiered one for the same effort.
  - `target(route: dict, effort: str | None) -> str`; `concrete(route: dict) -> list[str]`.
  - `creator_of(base: str) -> str | None`: `claude-` → `anthropic`, `gemini-`/`gemma-` → `google`, `gpt-oss-` → `openai`, else `None`.
  - `base_of(model_id: str) -> str | None`: the base route id for any concrete id.
- Produces in the selector: a candidate on `PATH` has `model = antigravity.target(item, effort)`, `effort_in_id = True`, and keeps `effort` for display. Council seats on `PATH` use `id = concrete`, `variant = None`.

- [ ] **Step 1: Failing tests in `tests/runtime/test_antigravity.py`.**
  - `test_split`: `antigravity-claude-opus-5-5-high` → `('claude-opus-5-5','high',False)`; `antigravity-gemini-4-hydrogen-tiered-xhigh` → `('gemini-4-hydrogen','xhigh',True)`; `antigravity-gemini-3.5-flash-lite` → `('gemini-3.5-flash-lite',None,False)`; `gemini-4-neon` → `None`.
  - `test_fold_observed_catalog`: `OBSERVED`, the 21 IDs from the spec's evidence, folds to exactly 6 bases with variants `claude-opus-5-5 [low,medium,high]`, `claude-sonnet-5-5 [low,medium,high]`, `gemini-4-carbon [low,medium,high]`, `gemini-4-neon [low,medium,high,xhigh]`, `gemini-4-hydrogen [low,medium,high,xhigh]`, `gemini-3.5-flash-lite []`. `targets['high']` for hydrogen is `antigravity-gemini-4-hydrogen-high`, never the tiered one.
  - `test_tiered_only_effort_is_target`: a catalog with only `antigravity-x-1-tiered-high` gives `targets == {'high': 'antigravity-x-1-tiered-high'}`.
  - `test_coverage_exact_openrouter` (user requirement): a synthetic score cache with the six spec entries (`anthropic/claude-opus-5-5` 59, `anthropic/claude-sonnet-5-5` 55, `google/gemini-4-neon` 62, `google/gemini-4-carbon` 60, `google/gemini-4-hydrogen` 54, `google/gemini-3-5-flash-lite` 12), plus `-batch` decoys with a different price. Each folded base's `scores.lookup(cache, scores.normalize(model_id), creator_of(model_id))` has `score_source == 'openrouter'`, the expected creator, key and score, and non-batch prices.
- [ ] **Step 2: Failing tests in the selector and council.**
  - `test_selector.py` `test_plain_google_model_never_routes`: `google/gemini-4-neon` in the models gives no route and no `excluded` entry.
  - `test_selector.py` `test_antigravity_level_picks`: with only Antigravity routes eligible, level 1 picks a low effort and level 3 picks `antigravity-gemini-4-neon-high` or better. The pick has `effort_in_id: True` and `model` equal to the concrete ID.
  - `test_selector.py` `test_excluding_concrete_id_excludes_base`: `excluded_models: ['google/antigravity-claude-opus-5-5-high']` → reason `constraint` for route `opencode-antigravity-subscription:antigravity-claude-opus-5-5`.
  - `test_selector.py` `test_concrete_id_identity_is_base`: `rater_id` with model `{provider:'google', id:'antigravity-claude-sonnet-5-5-low'}` → `{creator:'anthropic', key:'claude-sonnet-5-5'}`; `review_lab('google/antigravity-claude-opus-5-5-high', ...)` → `'anthropic'`.
  - `test_council.py` `test_antigravity_seat_is_concrete`: a picked seat on this path has `id` starting `antigravity-`, ending in an effort, and `variant is None`.
  - `test_live_check.py`: `authorized_paths` accepts the new rule and never lists `google` among probed providers.
- [ ] **Step 3:** Run `python3 -B -m unittest tests.runtime.test_antigravity tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_routing tests.tooling.test_live_check -v`. Expected: the new tests FAIL.
- [ ] **Step 4:** Implement:
  - Add the rule verbatim from spec §1 to `config/routes.json`.
  - In `routes()`, skip items whose ID lacks the rule's `model_prefix`, and pass the items routed on `antigravity.PATH` through `antigravity.fold`.
  - In the selector, the creator for `PATH` comes from `antigravity.creator_of(item['model_id'])` at the three `scores.CREATOR.get(...)` sites and in `_identify`.
  - `excluded()` also matches `provider/<concrete>` for every `antigravity.concrete(item)`.
  - Add `runtime/antigravity.py` to `package.json` and `scripts/manifest.py`.
- [ ] **Step 5:** Rerun the Step 3 command. Expected: PASS. Also run `python3 -B scripts/validate.py`. Expected: OK.
- [ ] **Step 6:** Commit: `feat(router): fold and score Antigravity plugin models`.

### Task 4: Account proof for the Antigravity family

**Files:**
- Modify: `runtime/opencode_credentials.py` (add `antigravity(rows)`), `runtime/opencode_account.py:47-51,70-71,857-863` (`PATHS`, `POOLS`, `REFUSED`, refresh dispatch)
- Test: `tests/runtime/test_readers.py`

**Interfaces:**
- Produces: `opencode_credentials.antigravity(rows) -> str`. It requires `selected(rows, 'google')` with `value.type == 'oauth'`, `value.methodID == 'antigravity'` and `metadata.antigravityAccountId` a non-blank `routing._text`. It returns `digest('antigravity', account_id, row['id'])`, else raises `ReadError('opencode_antigravity_unsupported')`.
- `PATHS['antigravity'] = antigravity.PATH`, `POOLS['antigravity'] = 'antigravity-subscription'`. `billing_fact` gives `paid_crossover = 'unknown'` (the existing default branch).

- [ ] **Step 1: Failing tests in `test_readers.py`.**
  - `test_antigravity_oauth_row_proves_account`: an Antigravity OAuth row gives a stored account and a billing fact with `paid_crossover == 'unknown'`.
  - `test_antigravity_refusals`: each of these raises `opencode_antigravity_unsupported` and ends continuity: an API-key `google` row (`type: 'api'`), `methodID: 'google'`, a missing or blank `antigravityAccountId`, two active `google` rows, and no row.
  - `test_antigravity_store_has_no_secrets`: the stored record does not contain the account ID, the email or any token string from the fixture.
- [ ] **Step 2:** Run `python3 -B -m unittest tests.runtime.test_readers -v`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement as in Interfaces. Expected `wc -l runtime/opencode_account.py` ≤ 1000.
- [ ] **Step 4:** Rerun the Step 2 command. Expected: PASS. Also run `python3 -B scripts/validate.py`. Expected: OK.
- [ ] **Step 5:** Commit: `feat(router): prove the Antigravity plugin account from its credential`.

### Task 5: Quota reader and per-group gate

**Files:**
- Modify: `runtime/antigravity.py` (reader and gate), `runtime/opencode_account.py` `_quota_gate` (new branch), `runtime/routing_observations.py` (`quota_retry_at` families gain `'antigravity'`)
- Test: `tests/runtime/test_antigravity.py`, `tests/runtime/test_selector.py`

**Interfaces:**
- Produces:
  - `accounts_path(environ: Mapping[str, str]) -> Path`: `OPENCODE_CONFIG_DIR` if set, else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`, joined with `antigravity-accounts.json`.
  - `read_pool(path: Path) -> list[dict] | None`: `None` for a missing, unreadable, symlinked, non-regular, over 1 MiB or invalid file. Otherwise one dict per account with only `enabled`, `verification_required`, `quota` {group: {fraction, reset_at (s)}}, `updated_at` (s) and `marks` {key: until (s)}, with malformed fields dropped.
  - `group_of(base: str) -> str | None` (spec §5).
  - `gate(pool: list[dict] | None, route: dict, now: int) -> tuple[str | None, int | None]`, returning `('billing_unverified', None)`, `('quota_exhausted', seconds_left)` or `(None, None)`.
- Constants: `FRESH = 1800`, `LOW = 0.10`, `MAX_BYTES = 1 << 20`.

- [ ] **Step 1: Failing tests in `test_antigravity.py`.** Each test writes a fixture file in a temporary home.
  - `test_zero_usable_accounts_is_unverified`: every account `enabled: false` or `verificationRequired: true` → `('billing_unverified', None)`.
  - `test_missing_or_no_cache_not_blocked`: missing file, `[]` caches, or a stale cache (`updated_at = now - 1801`) with fraction 0 → `(None, None)`.
  - `test_fresh_low_blocks_group_only`: a fresh `claude` group at 0.05 with reset `now+3600` → the Claude base gives `('quota_exhausted', 3600)` and a Gemini base gives `(None, None)`.
  - `test_all_accounts_rule`: two usable accounts, one exhausted → not blocked. Both exhausted → `left` is the earlier reset.
  - `test_marks`: `claude` mark at `now+600` blocks Claude even with a stale cache. `gemini-antigravity:antigravity-gemini-4-neon-high` and `gemini-antigravity:gemini-4-neon-high` each block the neon base. `gemini-antigravity` blocks every Gemini base. A past mark does nothing.
  - `test_future_dated_cache_is_not_fresh`: `updated_at = now + 120` → not blocked by the cache.
  - `test_read_pool_rejects_bad_files`: a symlink, a 1 MiB + 1 file, non-JSON, `accounts` not a list, a string `remainingFraction` → `None`, or the field dropped. No exception.
  - `test_read_pool_keeps_no_secrets`: the returned structure's `repr` contains none of the fixture's `refreshToken`, `email`, `projectId` or `id`.
  - `test_accounts_path`: the three precedence cases.
- [ ] **Step 2: Failing test in `test_selector.py`.** `test_antigravity_group_pause_reports_retry`: an exhausted `gemini-pro` group excludes the neon, carbon and hydrogen routes as `quota_exhausted` with `quota_retry_at`. Claude routes stay eligible.
- [ ] **Step 3:** Run `python3 -B -m unittest tests.runtime.test_antigravity tests.runtime.test_selector -v`. Expected: the new tests FAIL.
- [ ] **Step 4:** Implement. The `_quota_gate` branch for `'antigravity'` checks the pool and producer like the `google` branch, then returns `antigravity.gate(antigravity.read_pool(antigravity.accounts_path(os.environ)), route, now)`.
- [ ] **Step 5:** Rerun the Step 3 command and `python3 -B scripts/validate.py`. Expected: PASS and OK.
- [ ] **Step 6:** Commit: `feat(router): gate Antigravity quota groups from the plugin's cache`.

### Task 6: Home-plan tie-break and Antigravity meters

**Files:**
- Modify: `runtime/routing.py:117-119` (`_cheapest_first`), `runtime/selector.py` (set `home` on candidates), `runtime/usage_balance.py:20-24` (`SIBLINGS['antigravity'] = {}`), `runtime/antigravity.py` (`meters`), `runtime/opencode_account.py` `ranking_meters` (new branch)
- Test: `tests/runtime/test_routing.py`, `tests/runtime/test_selector.py`, `tests/runtime/test_council.py`, `tests/runtime/test_antigravity.py`, `tests/runtime/test_usage_balance.py`

**Interfaces:**
- Produces:
  - `routing.HOME = {'anthropic': 'opencode-claude-subscription', 'openai': 'opencode-chatgpt-subscription', 'google': 'opencode-antigravity-subscription'}`.
  - Candidates carry `home: bool` (`HOME.get(creator) == path`). `_cheapest_first` becomes `(price, -score, score_source == 'family', -released, not item.get('home', False), route)`. Note: on an exact full tie this also orders two different models by home plan. Today the route name decides those, so this is a deliberate, narrow change.
  - `antigravity.meters(pool, route, now) -> dict[str, dict]`: `{}` unless exactly one usable account has a fresh cache for the route's group with a future reset. Otherwise one `usage_balance` meter: `used_percent = (1 - fraction) * 100`, `earliest = latest = updated_at`, `reset_at`, `duration` `18000` keyed `'5h'` when `reset_at - updated_at <= 18000`, else `604800` keyed `'7d'` when ≤ 604800, else `{}`. `discrete = True`.

- [ ] **Step 1: Failing tests.**
  - `test_routing.py` `test_home_plan_wins_exact_tie`: the same key, price and score on the Claude plan and Antigravity → the Claude plan comes first. For a Gemini tie between `opencode-google-subscription` and Antigravity → Antigravity comes first.
  - `test_council.py` `test_council_seats_follow_home_plan`: the Anthropic seat sits on the Claude plan, the Google seat on Antigravity, whatever the meters say.
  - `test_selector.py` `test_balancing_moves_tie_to_antigravity`: Antigravity has a one-account fresh meter with 20% used and a reset in 2 h, and the Claude plan's meter shows plenty of headroom with a far reset → the pick moves to Antigravity. With no Antigravity meter → the Claude plan.
  - `test_antigravity.py` `test_meters`: the window boundaries at 18000/18001 and 604800/604801 s; two usable accounts → `{}`; stale → `{}`; the shape passes `usage_balance.fresh_meter`.
  - `test_usage_balance.py` `test_antigravity_needs_no_sibling`: a lone `5h` Antigravity meter can boost.
- [ ] **Step 2:** Run `python3 -B -m unittest tests.runtime.test_routing tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_antigravity tests.runtime.test_usage_balance -v`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement as in Interfaces. `ranking_meters` for `'antigravity'` returns `antigravity.meters(...)` after the same marker check as the other families.
- [ ] **Step 4:** Rerun the Step 2 command and `python3 -B scripts/validate.py`. Expected: PASS and OK.
- [ ] **Step 5:** Commit: `feat(router): home-plan ties and Antigravity usage balancing`.

### Task 7: Docs

**Files:**
- Modify: `docs/development.md` (new section "Google Antigravity plugin: what is known", after "Google AI Ultra plan: what is known")
- Modify: `README.md` (Smart Router plan list, one line on the plugin's account warning). Only through the `impeccable` skill.
- Test: `tests/tooling/test_package.py`, `python3 -B scripts/validate.py`

- [ ] **Step 1:** Write the development section from the spec's Evidence, what Tasks 3-6 test synthetically, and the spec's Unknowns, labelled "not verified".
- [ ] **Step 2:** Load `impeccable`, then edit `README.md`: add the Antigravity plugin to the plans Smart Router uses, and quote the plugin's own warning once.
- [ ] **Step 3:** Run `python3 -B -m unittest tests.tooling.test_package -v && python3 -B scripts/validate.py`. Expected: PASS and OK.
- [ ] **Step 4:** Commit: `docs: Antigravity plugin route`.

## After the Tasks (not tasks)

- Full gate: `ci test` on the pushed head (all four matrix jobs).
- Live verification, spec §"Live Verification": each step needs the user's authorization, and any inference needs explicit approval.
