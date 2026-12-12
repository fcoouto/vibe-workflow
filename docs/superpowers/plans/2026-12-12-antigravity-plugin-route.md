# Antigravity Plugin Route Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Smart Router and the Council route the `opencode-antigravity-auth` plugin's `google/antigravity-*` models as their own subscription path, scored by their exact OpenRouter entries.

**Architecture:** A new pure module `runtime/antigravity.py` folds effort-suffixed IDs into base models, names each base's lab, quota group and concrete IDs, and reads the plugin's accounts file for a quota gate and ranking meters. `routing_paths.routes` applies a rule's `model_prefix` and calls the fold. The selector maps the chosen effort back to the concrete ID and marks the answer `effort_in_id`. The account proof reuses `/api/credential`. To stay under the 1000-line limit, the credential-row parsers first move out of `runtime/opencode_account.py`.

**Tech Stack:** Python 3.11+ stdlib (`unittest`), Node 22+ ES modules (`node:test`).

**Spec:** `docs/superpowers/specs/2026-12-12-antigravity-plugin-route-design.md`

**Tests:**
- Affected tier, per task: the runtime tier `python3 -B -m unittest discover -s tests/runtime -t .` (the changed modules plus their callers: account, selector, council, quota modules all share it) and/or `node --test tests/plugin/<module>.test.js`, run from the repo root. Tasks that touch `config/routes.json` or `tests/__init__.py` run the full command through the queue: `python3 -B '/Users/fcouto/.cache/opencode/npm/@fcoouto/vibe-workflow@latest/1797033168269/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 60 -- sh -c '<full command>'`.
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
- Modify: `runtime/opencode_account.py:232-301` (move `_digest`, `_selected`, `_subject`, `_claude`, `_native`, `_google`, `_chatgpt`, `_console`; `_go_key` at 303-305 stays)
- Modify: `package.json` (`files`), `scripts/manifest.py` (`RUNTIME`)
- Test: `tests/runtime/test_readers.py` (existing, unchanged), `tests/tooling/test_package.py`

**Interfaces:**
- Produces: `runtime.opencode_credentials` with `digest(*parts) -> str`, `selected(rows, integration) -> dict | None`, `subject(token) -> str | None`, `claude(rows, native) -> tuple[str, str]`, `native(native) -> str`, `google(rows) -> str`, `chatgpt(rows) -> str`, `console(rows) -> tuple`. It raises `processes.ReadError` with the same reason strings as today.
- `opencode_account` keeps module-level aliases `_native = opencode_credentials.native` and `_digest = opencode_credentials.digest`, because `claude_usage.py:450,487` and `test_readers.py` call `opencode_account._native`.

- [ ] **Step 1:** Run `python3 -B -m unittest discover -s tests/runtime -t .` and record the pass count as the baseline.
- [ ] **Step 2:** Move the eight functions verbatim, drop the leading underscore, and import with `from runtime import opencode_credentials as credentials`. Update the call sites at `opencode_account.py:339,439,476,857-863,993`. Add the file to `package.json` `files` and `scripts/manifest.py`.
- [ ] **Step 3:** Run `python3 -B -m unittest discover -s tests/runtime -t . && python3 -B -m unittest tests.tooling.test_package && python3 -B scripts/validate.py`. Expected: the same runtime pass count, validate OK, and `wc -l runtime/opencode_account.py` ≤ 935.
- [ ] **Step 4:** Commit: `refactor: move OpenCode credential-row parsers to their own module`.

### Task 2: Plugin side: routable models and `effort_in_id`

**Files:**
- Modify: `index.js:140-146` (`modelRef`), `index.js:326-328,355-363` (provider set, `models()` filter)
- Modify: `src/council.js:131` (named seat check; `pickedRows` already accepts a listed ID with `variant: null`, so it needs no change)
- Test: `tests/plugin/plugin.test.js`, `tests/plugin/council.test.js`

**Interfaces:**
- Produces: `routable(provider, id) -> boolean`, built in `index.js` from `config/routes.json` rules. It is true when a rule has this `provider` and either no `model_prefix` or `id.startsWith(model_prefix)`. The council factory gets it as a new optional option `routable`, kept beside `providers`. When it is absent, it defaults to `(p) => providers.has(p)`, so the existing `council.test.js` factory calls (:19, :133, :188) keep passing unchanged.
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
- Modify: `config/routes.json` (new rule), `runtime/routing_paths.py:21-41` (`model_prefix`, fold), `runtime/selector.py:60-66,96-109,198-221,576-584` (key, creator, concrete target, exclusion, `_model_identity`), the selector's answer builder (strip private fields), `runtime/council.py:10-18,47-48` (roster pairing), `runtime/council.py:79` (seat `id`/`variant`)
- Modify: `package.json`, `scripts/manifest.py`
- Test: `tests/runtime/test_antigravity.py` (new), `tests/runtime/test_selector.py`, `tests/runtime/test_council.py`, `tests/tooling/test_live_check.py`, `tests/plugin/plugin.test.js`

**Interfaces:**
- Produces in `runtime/antigravity.py`:
  - `PATH = 'opencode-antigravity-subscription'`, `PREFIX = 'antigravity-'`.
  - `split(model_id: str) -> tuple[str, str | None, bool] | None`: returns `(backend_base, effort, tiered)`, or `None` without the prefix. The effort is the last hyphen segment when it is in `routing.EFFORTS`. `tiered` is true only for `-tiered-<effort>`, and that segment is removed from the base. An ID ending in a bare `-tiered` (the plugin drops these) returns `None`.
  - `fold(items: list[dict]) -> list[dict]`: input and output use the `routing_paths.routes` item shape (rule fields plus `route`, `model`, `model_id`, `family`, `variants`, `context_limit`, `released`, `demand`). One item per base, in the order each base first appears:
    - `model = PREFIX + base`, `route = f'{PATH}:{model}'`, `model_id = base` (so `selector._key` gives the OpenRouter key), `family = None`, `demand = None`, `released = 0`.
    - `variants`: the offered efforts in `routing.EFFORTS` order.
    - `context_limit`: the minimum across the group (`None` if any member is `None`).
    - `targets`: {effort, or `''` for none: concrete id}. A plain ID wins over a tiered one for the same effort.
    - `members`: every concrete id folded in, tiered ones included.
  - `target(route: dict, effort: str | None) -> str`; `concrete(route: dict) -> list[str]` (returns `members`).
  - `creator_of(base: str) -> str | None`: `claude-` → `anthropic`, `gemini-`/`gemma-` → `google`, `gpt-oss-` → `openai`, else `None`.
  - `base_of(model_id: str) -> str | None`: the backend base for any concrete id (`split(...)[0]`).
  - `PRIVATE = ('targets', 'members', 'home')`: fields that never leave the selector or council answer.
- Produces in the selector: a candidate on `PATH` keeps `model_id` (the base) and `targets`. Its `model` becomes `antigravity.target(item, effort)` only when the answer is built, together with `effort_in_id = True`; `effort` stays for display. Every gate and meter reads `model_id` and `targets`, never `model`. Council seats on `PATH` use `id = concrete`, `variant = None`.

- [ ] **Step 1: Failing tests in `tests/runtime/test_antigravity.py`.**
  - `test_split`: `antigravity-claude-opus-5-5-high` → `('claude-opus-5-5','high',False)`; `antigravity-gemini-4-hydrogen-tiered-xhigh` → `('gemini-4-hydrogen','xhigh',True)`; `antigravity-gemini-3.5-flash-lite` → `('gemini-3.5-flash-lite',None,False)`; `antigravity-x-tiered` → `None`; `gemini-4-neon` → `None`.
  - `test_split_odd_suffixes`: `antigravity-x-1-max` → effort `max`; `antigravity-x-1-ultra` → base `x-1-ultra`, effort `None`; `antigravity-` → `None`.
  - `test_fold_observed_catalog`: `OBSERVED`, the 21 IDs from the spec's evidence, folds to exactly 6 bases with variants `claude-opus-5-5 [low,medium,high]`, `claude-sonnet-5-5 [low,medium,high]`, `gemini-4-carbon [low,medium,high]`, `gemini-4-neon [low,medium,high,xhigh]`, `gemini-4-hydrogen [low,medium,high,xhigh]`, `gemini-3.5-flash-lite []`. `targets['high']` for hydrogen is `antigravity-gemini-4-hydrogen-high`, and its `members` include both tiered IDs.
  - `test_tiered_only_effort_is_target`: a catalog with only `antigravity-x-1-tiered-high` gives `targets == {'high': 'antigravity-x-1-tiered-high'}`.
  - `test_fold_respects_cap`: 513 models still raise `invalid_request` in `routing_paths.routes`, before folding.
  - `test_coverage_exact_openrouter` (user requirement): a synthetic score cache with the six spec entries (`anthropic/claude-opus-5-5` 59, `anthropic/claude-sonnet-5-5` 55, `google/gemini-4-neon` 62, `google/gemini-4-carbon` 60, `google/gemini-4-hydrogen` 54, `google/gemini-3-5-flash-lite` 12), plus `-batch` decoys with a different price. Run `selector._candidates(OBSERVED models, level, ...)` with a fake source that makes every route eligible. Every Antigravity candidate has `score_source == 'openrouter'`, the expected score and non-batch price, and `pool['creators'][route]` equals the expected creator. None is in `excluded` as `unscored`. At level 3 the candidates are exactly the bases whose score clears level 3 by `routing`'s own threshold (compute the expected set from the same threshold constant, not a literal).
- [ ] **Step 2: Failing tests in the selector, council and plugin.**
  - `test_selector.py` `test_plain_google_model_never_routes`: `google/gemini-4-neon` in the models gives no route and no `excluded` entry.
  - `test_selector.py` `test_antigravity_pick_is_concrete`: with only Antigravity routes eligible, for `work_kind` `implementation` at level 1 and `planning` at level 3, the pick has `effort == routing.effort_for(level, route['variants'], work_kind=...)`, `model == antigravity.target(route, effort)`, and `effort_in_id is True`. The answer and every alternative contain none of `antigravity.PRIVATE`.
  - `test_selector.py` `test_excluding_concrete_id_excludes_base`: `excluded_models` naming `google/antigravity-claude-opus-5-5-high`, or the tiered `google/antigravity-gemini-4-hydrogen-tiered-high`, → reason `constraint` for that base's route.
  - `test_selector.py` `test_concrete_id_identity_is_base`: `rater_id` with model `{provider:'google', id:'antigravity-claude-sonnet-5-5-low'}` → `{creator:'anthropic', key:'claude-sonnet-5-5'}`; `review_lab('google/antigravity-claude-opus-5-5-high', ...)` → `'anthropic'`.
  - `test_council.py` `test_antigravity_seat_is_concrete`: a picked seat on this path has `id` starting `antigravity-`, ending in an effort, and `variant is None`.
  - `test_council.py` `test_roster_named_efforts_of_one_base`: named seats `google/antigravity-claude-opus-5-5-low` and `-high` plus a Claude-plan seat → state `checked`, three seats in request order, each with its own requested `id` and its route's status.
  - `test_live_check.py`: `authorized_paths` accepts the new rule and never lists `google` among probed providers.
- [ ] **Step 3:** Run `python3 -B -m unittest tests.runtime.test_antigravity tests.runtime.test_selector tests.runtime.test_council tests.tooling.test_live_check -v`. Expected: the new tests FAIL.
- [ ] **Step 4:** Implement:
  - Add the rule verbatim from spec §1 to `config/routes.json`.
  - In `routes()`, skip items whose ID lacks the rule's `model_prefix`, and pass the items routed on `antigravity.PATH` through `antigravity.fold`.
  - In the selector, the creator for `PATH` comes from `antigravity.creator_of(item['model_id'])` at the three `scores.CREATOR.get(...)` sites and in `_identify`. `_model_identity` passes `antigravity.base_of(model['id'])` as the `model_id` when the ID has the prefix.
  - `excluded()` also matches `provider/<id>` and bare `<id>` for every `antigravity.concrete(item)`.
  - The answer builder swaps in the concrete `model`, sets `effort_in_id`, and drops `antigravity.PRIVATE` from the route and alternatives. Council `pick` drops them from seats.
  - `council.roster` routes each requested model on its own (`routing_paths.routes([model])` must give exactly one route, else `invalid_request` as today), dedupes routes for the eligibility check, and builds seat rows from each model's own route. This replaces the `len(found) != len(models)` check and the `zip`.
  - Add `runtime/antigravity.py` to `package.json` and `scripts/manifest.py`.
- [ ] **Step 5:** Run the full command through the queue (this task changes `config/routes.json`, which `plugin.test.js` and `test_package` read). Expected: all PASS, validate OK.
- [ ] **Step 6:** Commit: `feat(router): fold and score Antigravity plugin models`.

### Task 4: Account proof for the Antigravity family

**Files:**
- Modify: `runtime/opencode_credentials.py` (add `antigravity(rows)`), `runtime/opencode_account.py:47-51,70-71,857-863` (`PATHS`, `POOLS`, `REFUSED`; in the refresh dispatch add the `'antigravity'` branch before line 863, where any unknown family falls through to the Go reader)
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
- [ ] **Step 4:** Run the runtime tier `python3 -B -m unittest discover -s tests/runtime -t .` (`FAMILIES` feeds the selector, council and limit modules). Expected: PASS. Also run `python3 -B scripts/validate.py`. Expected: OK.
- [ ] **Step 5:** Commit: `feat(router): prove the Antigravity plugin account from its credential`.

### Task 5: Quota reader and per-group gate

**Files:**
- Modify: `runtime/antigravity.py` (reader and gate), `runtime/opencode_account.py` `_quota_gate` (new branch), `runtime/routing_observations.py:83` (`quota_retry_at` families gain `'antigravity'`), `tests/__init__.py` (remove `OPENCODE_CONFIG_DIR` from the test environment at import, so no test reads the developer's real accounts file; this runs inside OpenCode sessions, where it may be set)
- Test: `tests/runtime/test_antigravity.py`, `tests/runtime/test_selector.py`

**Interfaces:**
- Produces:
  - `accounts_path(environ: Mapping[str, str]) -> Path`: `OPENCODE_CONFIG_DIR` if set, else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`, joined with `antigravity-accounts.json`. Verified against the plugin's `getConfigDir` (`storage.js:133-141`, 2.1.2). There is no project-local accounts file.
  - `read_pool(path: Path) -> list[dict] | None`: `None` for a missing, unreadable, symlinked, non-regular, over 1 MiB or invalid file. Otherwise one dict per account with only `enabled`, `verification_required`, `quota` {group: {fraction, reset_at (s)}}, `updated_at` (s) and `marks` {key: until (s)}, with malformed fields dropped.
  - `group_of(base: str) -> str | None` (spec §5).
  - `gate(pool: list[dict] | None, route: dict, now: int) -> tuple[str | None, int | None]`, returning `('billing_unverified', None)`, `('quota_exhausted', seconds_left)` or `(None, None)`. It reads the route's `model_id` (base) and `members`, never `model`. A blocked account's reset is its future mark, else `remainingFractionResetTime`, else `resetTime`; the route's `left` is the earliest across accounts.
- Constants: `FRESH = 1800`, `LOW = 0.10`, `MAX_BYTES = 1 << 20`.

- [ ] **Step 1: Failing tests in `test_antigravity.py`.** Each test writes a fixture file in a temporary home.
  - `test_zero_usable_accounts_is_unverified`: every account `enabled: false` or `verificationRequired: true` → `('billing_unverified', None)`.
  - `test_missing_or_no_cache_not_blocked`: missing file, `[]` caches, or a stale cache (`updated_at = now - 1801`) with fraction 0 → `(None, None)`.
  - `test_fresh_low_blocks_group_only`: a fresh `claude` group at 0.05 with reset `now+3600` → the Claude base gives `('quota_exhausted', 3600)` and a Gemini base gives `(None, None)`.
  - `test_all_accounts_rule`: two usable accounts, one exhausted → not blocked. Both exhausted → `left` is the earlier reset. One exhausted usable account plus one disabled account with headroom → blocked.
  - `test_retry_precedence`: a mark wins over the cache's reset. `remainingFractionResetTime` wins over `resetTime`. With only `resetTime`, that is used.
  - `test_marks`: `claude` mark at `now+600` blocks Claude even with a stale cache. `gemini-antigravity:antigravity-gemini-4-neon-high` and `gemini-antigravity:gemini-4-neon-high` each block the neon base. `gemini-antigravity` blocks every Gemini base. A past mark does nothing.
  - `test_future_dated_cache_is_not_fresh`: `updated_at = now + 120` → not blocked by the cache.
  - `test_read_pool_rejects_bad_files`: a symlink, a 1 MiB + 1 file, non-JSON, `accounts` not a list, a string `remainingFraction` → `None`, or the field dropped. No exception.
  - `test_read_pool_keeps_no_secrets`: the returned structure's `repr` contains none of the fixture's `refreshToken`, `email`, `projectId` or `id`.
  - `test_accounts_path`: the three precedence cases.
- [ ] **Step 2: Failing tests in `test_selector.py`.** These use the real `routing_observations.LocalSource` with a proved Antigravity account store, built the way `test_google_limit.py` builds its proved store, and `OPENCODE_CONFIG_DIR` patched to the temp home.
  - `test_antigravity_group_pause_reports_retry`: an exhausted `gemini-pro` group excludes the neon, carbon and hydrogen routes as `quota_exhausted`, with `quota_retry_at` in the answer. Claude routes stay eligible.
  - `test_antigravity_changed_login_is_unverified`: the stored producer differs from the current account → `billing_unverified`.
- [ ] **Step 3:** Run `python3 -B -m unittest tests.runtime.test_antigravity tests.runtime.test_selector -v`. Expected: the new tests FAIL.
- [ ] **Step 4:** Implement. The `_quota_gate` branch for `'antigravity'` checks the pool and producer like the `google` branch, then returns `antigravity.gate(antigravity.read_pool(antigravity.accounts_path(os.environ)), route, now)`.
- [ ] **Step 5:** Run the full command through the queue (this task changes `tests/__init__.py`). Expected: PASS and validate OK.
- [ ] **Step 6:** Commit: `feat(router): gate Antigravity quota groups from the plugin's cache`.

### Task 6: Home-plan tie-break and Antigravity meters

**Files:**
- Modify: `runtime/routing.py:117-119` (`_cheapest_first`), `runtime/selector.py` (set `home` on candidates), `runtime/usage_balance.py:20-24` (`SIBLINGS['antigravity'] = {}`), `runtime/antigravity.py` (`meters`), `runtime/opencode_account.py` `ranking_meters` (new branch)
- Test: `tests/runtime/test_routing.py`, `tests/runtime/test_selector.py`, `tests/runtime/test_council.py`, `tests/runtime/test_antigravity.py`, `tests/runtime/test_usage_balance.py`

**Interfaces:**
- Produces:
  - `routing.HOME = {'anthropic': 'opencode-claude-subscription', 'openai': 'opencode-chatgpt-subscription', 'google': 'opencode-antigravity-subscription'}`.
  - Candidates carry `home: bool`, set in `selector._candidates`. It is true only when the candidate's catalog key also appears on another path in the same pool (the same model on two plans) and `HOME.get(pool['labs'][route]) == path`. Use the named lab, never `pool['creators']`, which can be a score donor's creator. `_cheapest_first` becomes `(price, -score, score_source == 'family', -released, not item.get('home', False), route)`. So the home rule only reorders copies of one model, as the spec says; ties between different models keep today's route-name order.
  - `antigravity.meters(pool, route, now) -> dict[str, dict]`: `{}` unless exactly one usable account has a cache younger than `storage.FRESH_SECONDS` (900 s, what `usage_balance.fresh_meter` accepts; not the gate's `FRESH`) for the route's group, with a future reset. Otherwise one `usage_balance` meter: `used_percent = (1 - fraction) * 100`, `earliest = latest = updated_at`, `reset_at`, `duration` `18000` keyed `'5h'` when `reset_at - updated_at <= 18000`, else `604800` keyed `'7d'` when ≤ 604800, else `{}`. `discrete = True`.

- [ ] **Step 1: Failing tests.**
  - `test_selector.py` `test_home_plan_wins_exact_tie`: the same key, price and score on the Claude plan and Antigravity → the Claude plan comes first. For a Gemini tie between `opencode-google-subscription` and Antigravity → Antigravity comes first. Two different models at an exact full tie keep route-name order.
  - `test_routing.py` `test_cheapest_first_home_key`: `home` sorts after `released` and before `route`; a missing `home` counts as false.
  - `test_council.py` `test_council_seats_follow_home_plan`: the Anthropic seat sits on the Claude plan, the Google seat on Antigravity, whatever the meters say.
  - `test_selector.py` `test_balancing_moves_tie_to_antigravity`: Antigravity has a one-account fresh meter with 20% used and a reset in 2 h, and the Claude plan's meter shows plenty of headroom with a far reset → the pick moves to Antigravity. With no Antigravity meter → the Claude plan.
  - `test_antigravity.py` `test_meters`: the window boundaries at 18000/18001 and 604800/604801 s; two usable accounts → `{}`; a cache 900 s old → `{}`; the shape passes `usage_balance.fresh_meter`.
  - `test_selector.py` `test_antigravity_over_90_used_no_boost`: the same setup as the balancing test at 91% used → the Claude plan keeps the pick.
  - `test_usage_balance.py` `test_antigravity_needs_no_sibling`: a lone `5h` Antigravity meter can boost.
- [ ] **Step 2:** Run `python3 -B -m unittest tests.runtime.test_routing tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_antigravity tests.runtime.test_usage_balance -v`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement as in Interfaces. `ranking_meters` for `'antigravity'` returns `antigravity.meters(...)` after the same marker check as the other families.
- [ ] **Step 4:** Run the runtime tier `python3 -B -m unittest discover -s tests/runtime -t .` and `python3 -B scripts/validate.py` (`_cheapest_first` and `ranking_meters` are shared by feedback, the CLI and readers). Expected: PASS and OK.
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
