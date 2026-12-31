# Headless Smart Router select Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan
> task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `vibe-select` and `vibe-select rate` answer with no session and no window. They go through an RPC that the
vibe-workflow plugin registers on the account's own OpenCode service. Paid tiers are possible only behind a
per-account opt-in.

**Architecture:** The plugin registers the RPC `vibe-workflow` with methods `select` and `rate`. With no session, the
launcher calls it through `opencode api post /api/rpc/vibe-workflow/<method>`. The RPC reuses the plugin's model list
and runner (`scripts/select.py`) and runs up to three passes: subscription, then metered `api`, then metered
`aggregator`. Python decides when a paid pass is allowed (`paid_eligible`). The plugin only runs a paid pass when the
gate file allows it.

**Tech Stack:** Node ES modules (no dependencies, no build), Python 3.11+ standard library.

**Spec:** `docs/superpowers/specs/2026-12-24-headless-select-design.md` (commit `5693e41c`). Read it before any task.

**Tests:**
- **Affected tier:**
  - Python: `python3 -B -m unittest -v tests.runtime.<module>` or `tests.tooling.<module>`.
  - Node: `node --test --test-timeout=120000 tests/plugin/<file>.test.js`.
  - Each task names its own.
- **Full gate:** `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js" && python3 -B scripts/package.py --output "$OUT/dist" && python3 -B scripts/validate.py --root "$OUT/dist"`.
  - It runs in **ci `test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`** (`.github/workflows/check.yml`).
  - This change touches process kill, file modes and path resolution, so `docs/development.md` "Local macOS checks"
    also applies before merge, through `scripts/run_queued.py`.
  - Expected duration is unknown, so the queue deadline is 60 minutes.
  - Node stops hung tests with `--test-timeout=120000`. Python's unittest has no per-test timeout.

## Global Constraints

- Python 3.11+ standard library only; Node ES modules with no dependencies and no build step.
- Keep each Python module within 1000 lines (`docs/development.md`). `runtime/selection/selector.py` is at 919, so any
  new logic it needs beyond threading goes in `review.py` or a new module.
- `index.js` (1193 lines) gets wiring only; new logic goes in `src/` files, one domain per file.
- Every new shipped file goes in `package.json` `files` (one exact path) **and** `scripts/manifest.py` in the same
  commit.
- Interactive behaviour stays unchanged:
  - `smart_router_select` and `smart_router_feedback` answers;
  - the loopback endpoint and its wire reasons (`foreign_session`, `not_agy_session`);
  - `config/routes.json`, the council roster, and `live_check.py`.
- stdout of `vibe-select` is exactly one JSON line. No secret, token, password, e-mail or credential ID goes in stdout,
  logs or stored records.
- Selection never launches, admits, reserves or permits spend: `admission`, `reservation` and `spend_permit` stay
  `false`.
- Paid tiers are possible only with `paid_tiers: true` in `headless.json`. Within that, only after `paid_eligible`, and
  never past a subscription answer of `selected`, including `below_level` answers.
- Gate file: `<state>/headless.json`, `{"v": 1, "enabled": true, "paid_tiers": false}`, mode 0600, owned by the user.
- Deadlines: RPC handler 20 s (`HEADLESS_DEADLINE_MS = 20000`); launcher child 25 s
  (`HEADLESS_TIMEOUT_SECONDS = 25`).
- Headless pick store: prefix `headless-pick/`, cap 500 (`HEADLESS_MAX_PICKS = 500`).
- Never route plain `google` (memory rule): it is not in the metered list. (Since 0.31.0 it is, for machines with
  `"paid_tiers": "only"`; everywhere else the rule still holds.)

## Execution Strategy

Use **superpowers:subagent-driven-development**, **serially**: one implementer at a time, each task reviewed before
the next starts. Overlap is not worth it here:
- most tasks write the same shared files (`package.json`, `scripts/manifest.py`, `index.js`);
- Task 6 depends on the interfaces of Tasks 1–5.

Order: 0 → 1 → 2 → 3 → 4 → 5 → 7 → 6 → 8 → 9. Task 7 runs before 6 because 6 wires the launcher helper that 7
extracts.

Deviations from the spec, decided while planning:
- **Aggregator trim.** Spec section 7 trims aggregator candidates to scored models (at most 64) in the plugin. The plugin
  cannot see scores, so it sends the aggregator models in their own pass, trimmed only to fit `MAX_BYTES`, and Python
  ranks them.
- **No plain `google`.** The metered list leaves out `google` (memory rule: never route plain `google`); spec section 7
  listed it as an example.
- **Launcher child environment.** The launcher's child keeps every `XDG_*` variable, not only `XDG_DATA_HOME` as in
  `child_env`. `opencode api` finds the account's service and its `service.json` through `XDG_CONFIG_HOME` and
  `XDG_STATE_HOME`.
- **Rater is always null.** Spec section 6 takes `rater` from the confirmed session's model. That session is the run of
  the very model being rated, so it would always be refused as `self_rating`. The worker rates as a program, so the
  headless `rater_model` is always null.
- **Rating binds a session.** The worker learns a run's session only after it selects, so an edit pick is stored in the
  `headless` bucket. `rate` accepts a pick whose `s` is either the `headless` hash or the confirmed session's hash. The
  card's `session` is the confirmed session's hash when there is one, else the bucket's.
- **One vote per bucket.** The bucket is one session, so a second rating of the same model and work kind with no
  confirmed session answers `already_rated` (`feedback.py` vote key). This is the user's "one bucket counts as one
  session" decision, pinned by a test.

Task 0 is a spike and needs the user's explicit authorization first (`AGENTS.md`). Its findings can change Tasks 6
and 8. If its stop condition triggers, halt and return to the user.

## Review Focus

1. `headless.json` that is a symlink, group-readable, or owned by another user → headless stays off
   (test in Task 4).
2. `opencode api` writing a warning or update notice to stdout before the JSON → `invalid_answer`, never two lines.
   The child runs with `OPENCODE_DISABLE_AUTOUPDATE=1` (test in Task 8).
3. The worker asking for the edit and review picks at the same moment → two answers with distinct `pick_id`s, both
   rateable (test in Task 6).
4. A headless `rate` naming an interactive `pick/` ID, or an interactive rate naming a headless ID →
   `ignored`/`unknown_pick`, no cross-over (test in Task 6).
5. `included_models` naming a metered model while `paid_tiers` is false → never selected; it shows in
   `unmatched_included` (test in Task 6).

---

### Task 0: Spike (throwaway, authorization required)

**Files:**
- Modify: `docs/superpowers/specs/2026-12-24-headless-select-design.md`, adding a "Spike findings (date)" section.
- No product code. Throwaway files go only in `/private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/`.

**Interfaces:**
- Produces: the findings the later tasks read, in particular:
  - the exact `opencode api` stdout and exit code for success, an RPC error, an unregistered RPC and an unreachable
    service;
  - whether `ctx.rpc.register` accepts a plain definition object.

- [ ] **Step 1:** Build a throwaway local plugin (`export default { id: "spike-rpc", async setup(ctx) { … } }`). It
  registers a plain object `{ id: "spike-rpc", methods: { ping: { input: {type:"object"}, output: {type:"object"},
  errors: {} } }, events: {} }` with `ctx.rpc.register(def, { ping: async () => ({ ok: true, models: <count of
  ctx.model.list()>, session: <typeof ctx.session.get> }) })`. Load it in a private `opencode serve --standalone` with
  an empty config folder (as `live_check.py --injection` does: private config dir, `OPENCODE*` removed). Make no model
  call.
- [ ] **Step 2:** Against that server, run `opencode api --server <url> post /api/rpc/spike-rpc/ping --data
  '{"input":{}}'` and record stdout and exit code. Repeat with an unknown method, an unknown rpc ID, and a stopped
  server. Time a first call right after start (cold) and a second call.
- [ ] **Step 3:** Record whether the RPC answered with no session and no location loaded. Record whether
  `ctx.model.list()` lists models only for connected providers (`enabled`) at the default location. Record whether
  `ctx.storage` values survive a server restart.
- [ ] **Step 4 (as `<worker-account>`, read-only):** `sudo -u <worker-account> -H env -i HOME=/Users/<worker-account>
  PATH=/opt/homebrew/bin:/usr/bin:/bin opencode api get /api/info`. Record whether discovery and the `service.json`
  password work with no flags. Record only "ok" or the error type, never the password.
- [ ] **Step 5:** Check whether a `--standalone --archived` run's session ID is visible to a different server's
  `ctx.session.get`. Use an existing archived session ID from the local database; do not start a model run.
- [ ] **Step 6 (as `<worker-account>`, read-only):** Record whether `python3` (3.11+) and `codex` resolve on the service's
  PATH. That PATH is the `PATH` key in `/Library/LaunchDaemons/<worker-launchdaemon>.plist`. Read the file;
  do not change it.
- [ ] **Step 7:** Time a real cold `--headless` select. Use this checkout's `scripts/select.py --state-dir <a copy of
  this user's state folder> --headless`, with this user's model list as `models` and account facts older than
  900 s, and use the `select.py` from Task 3 if it exists yet; otherwise time the plain select. Record the time and
  which inline reads ran.
- [ ] **Step 8:** Write the findings section. **Stop condition:** halt and return to the user, with no further
  tasks, if any of these holds:
  - `ctx.rpc.register` rejects a plain object and needs `@opencode/plugin`;
  - `opencode api` cannot reach the worker's service in Step 4;
  - the RPC is not served before a location loads;
  - `python3` 3.11+ is not on the service's PATH.

  If the cold select in Step 7 takes over 6 s (a third of the 20 s budget, since up to three passes share it), add a
  task before Task 6. That task makes `--headless` answer from the last stored account batch instead of running inline
  reads, and the user approves it first.
- [ ] **Step 9:** Commit the findings: `git commit -m "docs: record headless select spike findings" -- docs/superpowers/specs/2026-12-24-headless-select-design.md`.

### Task 1: Metered routes and their observation source (Python)

**Files:**
- Create: `config/metered-routes.json`, `runtime/accounts/metered_source.py`
- Modify:
  - `runtime/selection/routing_paths.py`
  - `runtime/selection/selector.py` (threading only)
  - `runtime/accounts/opencode_account.py` (one function)
  - `scripts/manifest.py`, `package.json`
- Test: `tests/runtime/test_routing.py`, `tests/runtime/test_selector.py`, new `tests/runtime/test_metered_source.py`,
  `tests/tooling/test_live_check.py`, and `tests/tooling/test_package.py`. Add the new shipped files to its
  hard-coded `expected` set (~line 140).

**Interfaces:**
- Produces:
  - `routing_paths.METERED: Path` (`config/metered-routes.json`); `routing_paths.load_rules(path=RULES) -> dict`;
    `routing_paths.routes(models, rules=None)`. `rules` is a list of rule dicts; `None` means `load_rules()['paths']`.
  - `selector.select(request, *, state_dir, source=None, fetch=None, now=None, cancelled=None, rules=None,
    strict_lab=False)`. `strict_lab` is accepted here and threaded to `_choose`, but stays unused until Task 2.
    `rules` is threaded to exactly these calls:
    - `routing_paths.routes(models)` in `_candidates` (~247) and in `_unmatched_for` (~361);
    - the `load_rules()['paths']` read in `_excluded` (~83);
    - `_entry_identity` (~817), used for the review author: it gets the default rules **plus** `rules`, so an author
      that was itself a metered pick still has a known lab.

    `_model_identity` (~826, rater identity) keeps the default rules. Council calls pass nothing, so they are
    unchanged.
  - `metered_source.MeteredSource(settings_path)`: an observation source whose routes are always billing-verified
    with no quota problem.
  - `opencode_account.refused(settings_path, family) -> bool`: True only when that family's stored part has no
    complete record and its last failure reason is in `REFUSED`. "This sign-in is not that subscription" is a settled
    fact, not a passing failure.
- `config/metered-routes.json` shape: `{"version": 1, "paths": [rule, …]}`. Each rule has `path`, `provider`,
  `harness`, `billing_class: "metered"`, `paid_tier` (`"api"` | `"aggregator"`), `account`, `pool`, `windows: []` and
  `window_unit: "utilization_thousandths"`, with an optional `subscription_family`. Shipped rules:
  - `metered-anthropic-api`: `anthropic`, `api`;
  - `metered-openai-api`: `openai`, `api`, `subscription_family: "chatgpt"`;
  - `metered-openrouter`: `openrouter`, `aggregator`.

- [ ] **Step 1: Write the failing tests**
  - `test_routes_uses_given_rules`: `routes(models, rules=[metered openrouter rule])` keeps only `openrouter` models,
    with `billing_class == "metered"` and `paid_tier == "aggregator"`.
  - `test_routes_default_rules_unchanged`: `routes(models)` returns what it returned before, for the existing
    fixtures.
  - `test_metered_source_billing_is_valid`: `subscription_billing.fact(MeteredSource(p), route, now)` is not `None`;
    `routing_observations.eligible([route], source, now)` keeps the route with an empty excluded list.
  - `test_select_with_metered_rules_and_source`: `select(request, state_dir=…, rules=[…], source=MeteredSource(…))`
    with a score cache that scores an openrouter model → `state == "selected"`, `route.billing_class == "metered"`,
    `spend_permit is False`.
  - `test_refused_family`:
    - a stored `chatgpt` part whose failure reason is `opencode_chatgpt_unsupported` → `refused(...) is True`;
    - reason `opencode_timeout` → `False`;
    - a complete record → `False`.
  - `test_live_check_ignores_metered_file`: `live_check.authorized_paths` on the shipped `config/routes.json` still
    passes, and `live_check` never opens `metered-routes.json`.
- [ ] **Step 2: Run them to make sure they fail.** Command:
  `python3 -B -m unittest -v tests.runtime.test_routing tests.runtime.test_selector tests.runtime.test_metered_source tests.tooling.test_live_check`.
  Expected: errors on the missing `rules` parameter, module and function.
- [ ] **Step 3: Implement.**
  - `MeteredSource` provides every method `routing_observations` and `selector` call on a source:
    - `acquire_billing` and `recheck_quota` are no-ops;
    - `billing` returns a fact with exactly `subscription_billing.FIELDS`: `producer: "metered"`, the route's
      `path`, `account` and `pool`, `observed_at: now`, `valid_until: now + 60`,
      `paid_crossover: "provider_managed"`;
    - `quota` and `quota_for_billing` return `None`;
    - `quota_recheck_key` returns `None`;
    - `windows` returns `[]` and `ranking_meters` returns `{}`;
    - `usage_refresh_due` returns `False`, and `quota_retry_at` and `chatgpt_cooldown` return `None`.

    Run the selector tests to find any other method it calls.
  - Register `config/metered-routes.json` and `runtime/accounts/metered_source` in `package.json` and
    `scripts/manifest.py`.
- [ ] **Step 4: Run** the Step 2 command, `python3 -B -m unittest -v tests.tooling.test_package` and
  `python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "add metered route rules and their observation source"` with the files above.

### Task 2: Strict-lab review ordering (Python)

**Files:**
- Modify: `runtime/selection/review.py`, `runtime/selection/selector.py` (`_choose` and the held-route reopening only)
- Test: `tests/runtime/test_review.py`, `tests/runtime/test_selector.py`

**Interfaces:**
- Consumes: `select(..., strict_lab=False)` from Task 1.
- Produces:
  - `review.split(peers, labs, author_lab, prices, *, band=usage_balance.BAND)`; `band=math.inf` disables the price
    band.
  - `review.strict_order(items, labs, author_lab) -> list`: items whose lab is known and differs from `author_lab`
    first, then the rest. The order within each group is kept.
  - With `strict_lab=True`:
    - the author fallback (`selector.py` ~688–691) is skipped;
    - the below-level review branch drops author items and applies `strict_order`;
    - the held-route reopening never returns the author;
    - when the author is the only candidate left, the answer is `no_selection` with reason `only_author`;
    - a same-lab pick has `reviewer_basis == "quota"`.

- [ ] **Step 1: Write the failing tests** (the selector tests use the existing fixture helpers):
  - `test_strict_lab_ignores_price_band`: an other-lab qualifying peer priced 3× the cheapest same-lab peer.
    Non-strict picks the same-lab peer (`reviewer_basis == "price"`); strict picks the other-lab one,
    `reviewer_independent is True`.
  - `test_strict_lab_same_lab_when_other_exhausted`: the other-lab routes are excluded with `quota_exhausted` →
    the pick is the same-lab non-author, `reviewer_independent is False`, `reviewer_basis == "quota"`, and it is not
    in `excluded_models`.
  - `test_strict_lab_never_returns_author`: only the author route is eligible. Non-strict returns it (today's
    behaviour, pinned); strict returns `state == "no_selection"`, `reason == "only_author"`.
  - `test_strict_lab_below_level_prefers_other_lab`: no route clears the level; one other-lab and one same-lab
    below-level route → the other-lab one, `below_level is True`.
  - `test_strict_lab_held_never_author`: the author route is paused (held), the others are excluded → no author pick.
  - `test_strict_lab_author_only_at_level_falls_to_below`: the author is the only route at level, and one other-lab
    and one same-lab non-author route sit below it. Today `_choose` keeps `below = False` and returns nothing. Strict
    falls through to the below-level order and picks the other-lab route with `below_level is True`. It answers
    `only_author` only when no non-author route exists at any level.
  - `test_strict_order_stable` in `test_review.py`.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_review tests.runtime.test_selector`. Expected:
  FAIL.
- [ ] **Step 3: Implement** the interfaces above. Keep `selector.py` under 1000 lines: the ordering logic lives in
  `review.py`, and `_choose` only branches on `strict`.
- [ ] **Step 4: Run** the Step 2 command. Expected: PASS, with every existing selector test unchanged.
- [ ] **Step 5: Commit:** `git commit -m "add strict-lab review ordering for headless picks"`.

### Task 3: Headless passes and the paid gate (Python)

**Files:**
- Create: `runtime/selection/headless.py`
- Modify: `scripts/select.py`, `scripts/manifest.py`, `package.json`
- Test: new `tests/runtime/test_headless.py`, `tests/runtime/test_select_cli.py`, `tests/tooling/test_package.py` (`expected` set)

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - `headless.PASSING = frozenset({'quota_exhausted', 'constraint', 'unscored', 'context_limit'})`.
  - `headless.select_subscription(request, *, state_dir, cancelled=None) -> dict`: `select(..., strict_lab=True)`
    with the default rules. Here `settings` is `Path(state_dir) / 'router.json'`. A `no_selection` answer gets
    `paid_eligible: bool`; it is True only when **all** of these hold:
    1. `reason` is `no_eligible_route` or `no_recommendation` (`no_models` is **never** eligible: an empty or failed
       model list must not open a paid pass);
    2. every route that `routing_paths.routes(request['models'])` builds appears in `excluded`, so no live route went
       unchosen (for example the strict author skip, or `chosen = []` at `selector.py` ~699);
    3. every entry of `excluded` has a reason in `PASSING`, or is `billing_unverified` and
       `opencode_account.refused(settings, opencode_account.family({'route': entry['route']}))`. `excluded` entries
       hold the route-ID string `"path:model"`, not a route dict.

    `only_author` is never eligible. Any other state carries no `paid_eligible` key.
  - `headless.select_metered(request, tier, *, state_dir, cancelled=None) -> dict`:
    - rules are the metered rules with `paid_tier == tier`;
    - a rule with `subscription_family` is dropped unless `refused(settings, that family)`;
    - it calls `select(..., rules=…, source=MeteredSource(settings), strict_lab=True)`;
    - a `selected` answer gets `billing: "metered"` and `paid_tier: tier`.
  - `scripts/select.py`:
    - `--headless` runs `select_subscription`;
    - `--headless --metered api|aggregator` runs `select_metered`;
    - `--metered` without `--headless` is a parser error;
    - `headless` and `metered` join `OTHER_MODES`, so `--usage-refresh` refuses them as it refuses the others;
    - an exception answers `result("blocked", "selector_unavailable")`, as today.

- [ ] **Step 1: Write the failing tests:**
  - `test_paid_eligible_true_when_all_exhausted`;
  - `test_paid_eligible_false_on_billing_unverified_not_refused`, with family reason `opencode_timeout`;
  - `test_paid_eligible_true_when_unverified_family_refused`, with `opencode_chatgpt_unsupported`;
  - `test_paid_eligible_false_on_scores_unavailable`;
  - `test_paid_eligible_false_on_no_models`;
  - `test_paid_eligible_false_when_a_routed_route_is_not_excluded`: one route is live but unchosen, the rest are
    exhausted;
  - `test_paid_eligible_false_on_only_author`;
  - `test_usage_refresh_refuses_headless_flags` (in `test_select_cli.py`);
  - `test_selected_below_level_has_no_paid_eligible`;
  - `test_metered_openai_only_when_chatgpt_refused`;
  - `test_metered_answer_marks_billing_and_tier`;
  - `test_cli_headless_flags` (in `test_select_cli.py`): `--metered` alone exits with a parser error;
    `--headless --metered aggregator` prints one JSON line.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_headless tests.runtime.test_select_cli`.
  Expected: FAIL.
- [ ] **Step 3: Implement** `headless.py` and the two flags. Register `runtime/selection/headless` in `package.json`
  and the manifest.
- [ ] **Step 4: Run** the Step 2 command, `python3 -B -m unittest -v tests.tooling.test_package` and `python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "add headless selection passes and the paid-tier gate"`.

### Task 4: Account gate reader (Node)

**Files:**
- Create: `src/headless-gate.js`
- Modify: `package.json`, `scripts/manifest.py`
- Test: new `tests/plugin/headless-gate.test.js`, `tests/tooling/test_package.py` (`expected` set)

**Interfaces:**
- Produces: `export const GATE_FILE = "headless.json"` and
  `export async function readGate(stateDir) -> { enabled: boolean, paid_tiers: boolean }`. It never throws.
  `{ enabled: false, paid_tiers: false }` is returned unless the file passes every check:
  - it is a regular file (checked with `lstat`, not a symlink);
  - it is owned by `process.getuid()` and has mode exactly `0o600`;
  - it is at most 4096 bytes;
  - it parses to an object with exactly the keys `v`, `enabled` and `paid_tiers`;
  - `v === 1`, `enabled === true`, and `paid_tiers` is a boolean.

  `paid_tiers` is true only when it is literally `true`.

- [ ] **Step 1: Write the failing tests:**
  - a valid file → `{true, false}`, and `{true, true}` with `paid_tiers: true`;
  - each of these → off: missing, symlink, mode `0o644`, extra key, `enabled: "true"`, `v: 2`, malformed JSON,
    oversized.
- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/headless-gate.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**, and register the file.
- [ ] **Step 4: Run** the Step 2 command, `python3 -B -m unittest -v tests.tooling.test_package` and `python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "add the headless account gate reader"`.

### Task 5: Headless pick store (Node)

**Files:**
- Create: `src/headless-picks.js`
- Modify: `package.json`, `scripts/manifest.py`
- Test: new `tests/plugin/headless-picks.test.js`, `tests/tooling/test_package.py` (`expected` set)

**Interfaces:**
- Produces: `export const HEADLESS_PREFIX = "headless-pick/"`, `export const HEADLESS_MAX_PICKS = 500`, and
  `export function createHeadlessPicks({ store, enqueue, ttlMs, now = Date.now })`, which returns:
  - `put(pickID, record)`: queues the write, then prunes expired records and the oldest beyond 500;
  - `async get(pickID) -> record | null`: returns null when missing, malformed or expired;
  - `clear()`: queues the removal of every `headless-pick/` key.

  `record` is the same shape `storePick` writes today:
  `{ v: 1, s, t, work_kind, size_group, rateable, refs: [...] }`.
- Consumes: the `store` (`ctx.storage`) and the `enqueue` queue from `index.js`. Pass them in; do not copy the queue.

- [ ] **Step 1: Write the failing tests:**
  - `put` then `get` round-trips;
  - the 501st put evicts the oldest;
  - expired → `null`;
  - `clear` removes only `headless-pick/` keys and leaves a `pick/x` key;
  - a store with no `set` makes every call a no-op that returns `null`.
- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/headless-picks.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**, and register the file.
- [ ] **Step 4: Run** the Step 2 command, `python3 -B -m unittest -v tests.tooling.test_package` and `python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "add the headless pick store"`.

### Task 7: Launcher installed for every account (Node)

**Files:**
- Create: `src/launcher.js`
- Modify: `src/orchestrator-endpoint.js` (import the moved helpers), `package.json`, `scripts/manifest.py`
- Test: `tests/plugin/orchestrator-endpoint.test.js`, new `tests/plugin/launcher.test.js`, `tests/tooling/test_package.py` (`expected` set)

**Interfaces:**
- Produces: `export const LAUNCHER_DIR = "orchestrator"`, `export const LAUNCHER_NAME = "vibe-select"`,
  `export function privateFolder(path) -> boolean`, `export function writeAtomic(folder, name, content, mode)`, and
  `export function ensureLauncher(stateDir, source) -> string | null`. `ensureLauncher` makes or checks
  `<stateDir>/orchestrator` with the same checks `startEndpoint` applies today (state folder owned by the user and
  not group- or other-writable; the orchestrator folder private), installs the launcher (0700), and returns its path.
  It returns null on any failure and never throws.
- `startEndpoint` keeps its behaviour and uses these helpers. `LAUNCHER_DIR` stays exported from
  `orchestrator-endpoint.js` (re-export) for existing importers.

- [ ] **Step 1: Write the failing tests** in `launcher.test.js`:
  - `ensureLauncher` installs the file with mode 0700 and the exact source;
  - a second call with the same source does not rewrite the file (same mtime and inode);
  - a group-writable state folder → `null`;
  - an `orchestrator` path that is a symlink → `null`.
- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/launcher.test.js tests/plugin/orchestrator-endpoint.test.js`.
  Expected: the new tests FAIL, and the existing ones pass.
- [ ] **Step 3: Implement**: move the helpers, add `ensureLauncher`, and register `src/launcher.js`.
- [ ] **Step 4: Run** the Step 2 command, `python3 -B -m unittest -v tests.tooling.test_package` and `python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "extract the launcher helpers and install the launcher for every account"`.

### Task 6: The headless RPC and its wiring (Node)

**Files:**
- Create: `src/headless-rpc.js`
- Modify:
  - `index.js` (wiring only): the `models()` option, the `runRouter` flags, the deps object, the `ensureLauncher` call
    at setup, and reading `config/metered-routes.json`;
  - `package.json`, `scripts/manifest.py`
- Test: new `tests/plugin/headless-rpc.test.js`, `tests/plugin/plugin.test.js` (wiring and no-change checks only), `tests/tooling/test_package.py` (`expected` set)

**Interfaces:**
- Consumes: `readGate` (Task 4), `createHeadlessPicks` (Task 5), `ensureLauncher` (Task 7), and the Python flags from
  Task 3. Shape and error findings come from Task 0.
- Produces:
  - `export const HEADLESS_DEADLINE_MS = 20000`.
  - `export const HEADLESS_RPC = { id: "vibe-workflow", methods: { select: { input, output, errors: {} }, rate: { … } },
    events: {} }`, where:
    - `select.input = { type: "object", properties: { request: <endpoint select schema>, session_id: { type:
      "string", pattern: "^ses[A-Za-z0-9_]{1,253}$" } }, required: ["request"], additionalProperties: false }`;
    - `rate.input` has the same shape around the endpoint rate schema;
    - each `output = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"],
      additionalProperties: false }`.
  - `export async function registerHeadlessRpc(ctx, deps) -> { close() } | null`. `deps` is:
    - `stateDir`;
    - `models({ signal, wait: false, routable })`, called **once** per select with a predicate that accepts any
      rule's models. The handler splits the result three ways (subscription, `api`, `aggregator`) with the `routable`
      predicates below. `wait: false` keeps the AGY cold-start wait (`AGY_WAIT_MS`) from using up the deadline;
    - `run(request, { signal, flags })`, which resolves to the runner's answer object;
    - `finish(answer, pickFields)`, which applies `withModelRef` and `boundedAnswer` and returns the string.
      `registerHeadlessRpc` owns `pick_id`: it makes it (`randomBytes(8).toString("hex")`, as `selectAnswer` does) and
      passes it in `pickFields`;
    - `pickRefs(answer)`, `SIZE_GROUPS`, `sessionHash(id)`;
    - `sessionExists(id) -> boolean`, which uses `ctx.session.get`;
    - `feedback(card, { signal })`, which runs the existing feedback operation;
    - `picks` (from `createHeadlessPicks`);
    - `settle(signal)` (`googleLimit.settle`);
    - `routable`: `{ subscription, api, aggregator }` predicates.
  - `index.js` changes:
    - `models()` accepts `routable` (default: today's `routable`), applied in place of the fixed one;
    - `runRouter(request, { …, flags = [] })` appends `flags` to the `select.py` arguments;
    - `ensureLauncher(state, source)` runs once at setup, whatever plugins are installed.
- `select` method flow:
  1. Read the gate. Off → `picks.clear()` and `{"state":"no_selection","reason":"headless_disabled"}`.
  2. List models once and split them. If the subscription part is empty, answer the plain no-models answer. Never
     run a paid pass on an empty or failed model list.
  3. Pass 1: run with `flags ["--headless"]` and the subscription models.
  4. If that answer is not `no_selection`, or `paid_tiers` is false, or `paid_eligible !== true`, stop.
  5. Pass 2: `["--headless","--metered","api"]` with the `api` models.
  6. If pass 2 is not `selected`, pass 3: `"aggregator"` with the `aggregator` models. Entries are trimmed from the
     end until the request fits `MAX_BYTES`.
  7. A `selected` answer stores a pick through `picks.put`: `s = sessionHash(confirmed session ID or "headless")`,
     `work_kind`, `size_group` and `rateable` built as in `selectAnswer`.
  8. No notices and no `pending_ratings`. Strip `paid_eligible` from the answer.

  One `AbortController` is aborted at `HEADLESS_DEADLINE_MS`, which answers `{"state":"failed","reason":"timeout"}`.
  The deadline is checked again before each pass and before `picks.put`, so a timed-out select never stores a pick or
  starts another pass.
- `rate` method flow:
  - Gate off → `ignored`/`headless_disabled`, and `picks.clear()`.
  - Otherwise `picks.get`. The pick matches when its `s` is the `headless` hash, or the confirmed `session_id`'s hash.
    Anything else, or a missing pick → `ignored`/`unknown_pick`.
  - The `expired`, `not_rateable` and `not_offered` rules apply as in `rateCard`.
  - The card is built as in `rateCard`. `session` is the confirmed session's hash when there is one, else the
    `headless` hash. `rater_model` and `rater_entry` are always null: the worker rates as a program, and the session
    it passes is the rated model's own run.
  - It returns `{ answer: JSON.stringify(result) }`.

- [ ] **Step 1: Write the failing tests** in `headless-rpc.test.js`, with a fake `ctx.rpc.register` that captures the
  handlers and fake deps:
  - gate off → `headless_disabled`, and `run` is never called;
  - no `session_id` → the pick's `s` is the `headless` hash; a confirmed session → its own hash; an unconfirmed
    session → the `headless` hash;
  - a signed-in provider in no rule never reaches `run`'s models;
  - `paid_tiers: false` → exactly one `run` call, whatever `paid_eligible` says;
  - `paid_tiers: true` with `paid_eligible: false` → one call;
  - `paid_tiers: true` with `paid_eligible: true` → the api pass, then the aggregator pass only if api is not
    `selected`;
  - pass 1 `selected` with `below_level: true` → no paid pass;
  - an aggregator list over `MAX_BYTES` is trimmed and the request fits;
  - a `run` that never resolves → `timeout` after the deadline (use a fake clock or a short deadline injected
    through deps);
  - Review Focus 3: two concurrent selects → distinct `pick_id`s, both retrievable;
  - Review Focus 4: rating a `pick/` ID → `unknown_pick`;
  - Review Focus 5: `included_models` naming an `openrouter/…` model with `paid_tiers: false` → `run`'s models
    contain no openrouter entry;
  - rate round-trip → `feedback` called once with the right `session` and `rating`, and `rater_model: null`;
  - rate with the gate off → `picks.clear` called; select with the gate off → `picks.clear` called;
  - `models` failing (returns `[]`) with `paid_tiers: true` → one answer, no `run` call, no paid pass;
  - `models` is called once, with `wait: false`;
  - a pick stored in the `headless` bucket and rated with a confirmed `session_id` → accepted, and the card's
    `session` is that session's hash;
  - a pick stored under session A and rated with confirmed session B → `unknown_pick`;
  - two ratings of the same model and work kind with no `session_id` → the second answer is the runner's
    `already_rated` (pin it with a fake `feedback` that refuses the repeated vote key);
  - the deadline expiring between pass 1 and pass 2 → one `timeout` answer, no second `run`, no `picks.put`.

  In `plugin.test.js`:
  - setup with a host that has `rpc.register` registers `vibe-workflow`, and a host without it still loads;
  - the existing tool-list and `selectAnswer` fixtures stay byte-identical;
  - `models()` with no option behaves as before;
  - the launcher is installed at setup with no CLI-provider plugin listed.
- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/headless-rpc.test.js tests/plugin/plugin.test.js`.
  Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `src/headless-rpc.js` and the `index.js` wiring. If Task 0 found that `ctx.rpc.register`
  needs another definition shape, use that shape and record it in a comment. Register `src/headless-rpc.js`.
- [ ] **Step 4: Run** the full Node suite through the queue, since `plugin.test.js` is shared:
  `python3 -B scripts/run_queued.py --deadline-minutes 60 -- sh -c 'node --test --test-timeout=120000 "tests/**/*.test.js"'`,
  then `python3 -B -m unittest -v tests.tooling.test_package` and `python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "register the headless select and rate RPC"`.

### Task 8: The launcher's headless branch (Python)

**Files:**
- Modify: `scripts/vibe-select.py`
- Test: `tests/runtime/test_vibe_select_cli.py`

**Interfaces:**
- Consumes: the RPC from Task 6, and the `opencode api` shapes and exit codes from Task 0.
- Produces:
  - `HEADLESS_TIMEOUT_SECONDS = 25`;
  - `def opencode_binary() -> str | None`: `OPENCODE_BIN` when it is absolute and executable, else
    `shutil.which("opencode")`;
  - `def headless_env() -> dict`: keeps `PATH HOME USER LOGNAME LANG LC_ALL TMPDIR SHELL` and every `XDG_*`, and
    adds `OPENCODE_DISABLE_AUTOUPDATE=1`;
  - `def headless(path, request) -> tuple[dict, int]`, which:
    - pops a top-level `session_id` from `request`;
    - runs `[binary, "api", "post", f"/api/rpc/vibe-workflow/{path}", "--data", json.dumps({"input": {"request":
      request, **({"session_id": sid} if sid else {})}})]`, with `stdin=DEVNULL`, stdout capped at `MAX_BYTES + 1`,
      stderr discarded, the 25 s timeout, and the child killed on expiry;
    - returns the parsed `output.answer` object, or a fixed refusal.
  - Refusals:
    - no binary or an unreachable service → `service_unavailable`;
    - an unregistered RPC or method (shape from Task 0) → `plugin_unavailable`;
    - expiry → `timeout`;
    - anything else malformed, oversized, or not exactly one JSON object with a string `answer` that parses to an
      object with a string `state` → `invalid_answer`.

    Every headless answer exits 0.
  - `main` runs the headless branch for `select` and `rate` only when the session is unset or empty, or when the
    forwarding loop would return `no_endpoint`. `foreign_session`, `not_agy_session`, `timeout` and every forwarded
    answer stay as today. `council` and `onboard` with no session still answer `no_session`, exit 2.

- [ ] **Step 1: Write the failing tests** with a stub `opencode` script on a temporary `PATH`; the stub writes a
  canned stdout and exit code:
  - no session + `select` → the stub receives exactly `api post /api/rpc/vibe-workflow/select --data <body>`, the body
    has `input.request` without `session_id`, and stdout is the answer line, exit 0;
  - `session_id` in the request → moved to `input.session_id`;
  - session set but no endpoint files → headless path;
  - an endpoint answering `foreign_session` → unchanged refusal, and the stub is not run;
  - a stub that sleeps past the timeout (patch the constant down in-process) → `{"state":"failed","reason":"timeout"}`
    and the child is gone;
  - Review Focus 2: stub stdout `"warning: …\n{…}"` → `invalid_answer`, exactly one stdout line;
  - stub stderr holding a secret-shaped string `sk-live-…` → not in stdout;
  - an RPC-not-registered stub output → `plugin_unavailable`; no `opencode` on `PATH` → `service_unavailable`;
  - `council` with no session → `no_session`, exit 2;
  - every test asserts that stdout has exactly one line.

  Update `test_missing_session_is_refused_without_a_request` to the new behaviour for `select`, and keep it for
  `council`.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_vibe_select_cli`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the Step 2 command. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "answer vibe-select headless through the plugin RPC"`.

### Task 9: Documentation

**Files:**
- Modify: `docs/development.md`, adding a section "Headless select: what is known" that covers:
  - the gate file and its checks;
  - the three passes and `paid_eligible`;
  - the strict-lab rule;
  - the pick prefix and its cap;
  - the launcher branch and its refusals;
  - the Task 0 findings;
  - what is not observed live.
- Modify: `README.md`, **only through the `impeccable` skill**. The Guardrails line "Smart Router never spends money.
  It only suggests." must stay true. Add one short "Unattended use" note: headless picks are off until a per-account
  file turns them on, and paid tiers are a separate opt-in. A paid pick is still only a suggestion.
- Modify: the design doc's "Status" line → implemented.

- [ ] **Step 1:** Write the `docs/development.md` section.
- [ ] **Step 2:** Load `impeccable` and make the README edit through it.
- [ ] **Step 3: Run** `python3 -B scripts/validate.py` and `python3 -B -m unittest -v tests.tooling.test_package`.
  Expected: PASS.
- [ ] **Step 4: Commit:** `git commit -m "document headless select"`.

## After the tasks (not tasks; each needs the user's authorization)

- The full gate: push and open a draft pull request, and wait for both CI jobs on the pushed head. Then run the local
  macOS checks.
- Acceptance as `<worker-account>`, using the task's `sudo -u <worker-account> -H env -i …` command. First, the user creates
  `/Users/<worker-account>/.local/state/vibe-workflow/smart-router/headless.json` (0600). The plugin reaches `<worker-account>` only
  through a merge to `main`, which its `github:fcoouto/vibe-workflow#main` entry installs, or a local plugin path the
  user approves.
- Worker-side changes, reported to its session and not made here:
  - stop setting `OPENCODE_SESSION_ID` for router calls;
  - add `session_id` (the first `--format json` event's `sessionID`) to select and rate requests;
  - keep its jobs' `OPENCODE_CONFIG` providers in step with the service's.
