# Antigravity Usage Reader Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rank Antigravity routes with named 5-hour and weekly readings from a bounded background `agy usage --json` read, the way ChatGPT uses Codex.

**Architecture:** A new `runtime/plans/antigravity/agy.py` holds the guarded exchange, the parser, the meters and the refresh worker. The worker stores its batch under the Antigravity part of the account store, bound to the proved account, using the account store's existing helpers through deferred imports. The selector's internal `usage_refresh` flag becomes a list of plan names. `scripts/select.py` and `index.js` pass that list to one background child.

**Tech Stack:** Python 3 standard library, `unittest`; Node `node:test` for the plugin.

**Spec:** `docs/superpowers/specs/2026-12-12-agy-usage-reader-design.md`

**Base:** branch `feat/agy-usage-reader`, stacked on `chore/runtime-layout` (`a1ebe29`).

**Test runs:**
- Affected tier: `python3 -B -m unittest <modules> ` (names per task) and, for plugin changes, `node --test tests/plugin/plugin.test.js`.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`.
- Full gate: `ci test` (the `test` job matrix in `.github/workflows/check.yml`) once a pull request is approved; otherwise `local` through `run_queued.py`. Expected duration about 3 minutes locally.
- Per-test timeout: none. Python `unittest` has no per-test timeout. Hung subprocess tests rely on each reader's own bound.

## Global Constraints

- The read runs only in the background child, never in a pick. Zero tokens, one process, a 5-second bound (`TIMEOUT = 5.0`) plus `processes.STOP_GRACE`, no retries, polls or timers.
- Refuse to read when `VCW_TEST_HOME` is set in the given environ. Tests pass an explicit environ without it and a fake command.
- Environment allowlist for the child: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TMPDIR`. `PATH` goes through `processes._absolute_path`; `TMPDIR` is kept only if `processes._private_dir` accepts it. `cwd='/'`, `stdin=PIPE` closed right after start (so `processes._stop`, which closes stdin, works unchanged), `stderr=DEVNULL`, own session.
- Store only `used_percent`, `earliest`, `latest`, `reset_at`, `duration` and `discrete` per meter, plus the attempt record. Never store raw output, ids, names or descriptions.
- Due rule: the same as ChatGPT's (`opencode_account._usage_due`): 60 s spacing, 900 s cooldown after a failure, renewal at 900 s age or the earliest reset.
- A reading never pauses, unpauses, admits or authorizes. Answers keep `admission`, `reservation` and `spend_permit` false.
- `runtime/accounts/opencode_account.py` must stay under 1000 lines (`validate.py` rejects more).
- Rules, comments and docs name levels and facts, never models.
- Failing test first. Run `python3 -B scripts/validate.py` before each commit.

## Review Focus

1. **The child environment lacks something `agy` needs** (keychain or config lookup outside `HOME`). Expected: the read fails cleanly as `failed` with a cooldown, never hangs. Pinned by Task 1 `test_a_command_that_never_exits_is_killed_at_the_bound`. The live check after Task 4 confirms that the allowlist is enough.
2. **The output arrives without a trailing newline, in chunks, or with a large banner first.** Expected: parse the full stdout up to the byte bound; anything over it is a failed read. Pinned by Task 1 `test_chunked_and_oversized_output`.
3. **Several plugin accounts.** Expected: no meters from either source, and no read is asked for. Pinned by Task 2 `test_several_plugin_accounts_use_no_source` and Task 3 `test_several_plugin_accounts_never_ask`.
4. **An account rotation during the read.** Expected: nothing is published, and the result is `unbound`. Pinned by Task 2 `test_a_rotation_during_the_read_publishes_nothing`.
5. **A plugin-file 5-hour meter alone after the sibling change.** Expected: it earns no boost but still blocks a promotion at more than 90% used. Pinned by Task 2 `test_plugin_file_five_hour_alone_no_longer_boosts`.

---

### Task 1: Guarded exchange and parser

**Files:**
- Create: `runtime/plans/antigravity/agy.py`
- Modify: `runtime/processes.py` (receive `GUARD`), `runtime/plans/chatgpt/codex.py` (import `GUARD` from `processes`; behavior unchanged)
- Modify: `scripts/manifest.py` `RUNTIME` (add `"plans/antigravity/agy"` after `"plans/antigravity/route"`), `package.json` `files` (add `"runtime/plans/antigravity/agy.py"`), `tests/tooling/test_package.py` expected list
- Test: `tests/runtime/test_agy.py` (new)

**Interfaces:**
- Produces, in `runtime/plans/antigravity/agy.py`:
  - `TIMEOUT = 5.0`, `MAX_OUTPUT = 256 << 10`, `LOCK = '.antigravity-usage.lock'`, `FIELD = 'antigravity_usage'`
  - `GROUPS = (('3p-', 'claude'), ('gemini-', 'gemini-pro'))`, `WINDOWS = {'5h': ('5h', 18000), 'weekly': ('7d', 604800)}`
  - `read_meters(*, timeout=TIMEOUT, environ=None, command=None) -> dict`: batch meters keyed `'<group>:<5h|7d>'` (for example `'claude:5h'`), each in `usage_balance.FIELDS` shape with `discrete=True`. Returns `{}` on any failure. `command` replaces the `[agy_path, 'usage', '--json']` argv in tests.
  - `parse(answer, started, received) -> dict`: the pure parser used by `read_meters`.
- Produces, in `runtime/processes.py`: `GUARD`, the guard program moved verbatim from `codex.py`. `codex.py` uses `from runtime.processes import GUARD`, and the name `codex_reset.GUARD` must keep working.

- [ ] **Step 1: Write the failing tests** in `tests/runtime/test_agy.py`. Fixture `SAMPLE` is the 12 December shape with these buckets: `gemini-weekly` (0.8564971089363098, reset `NOW + 2 days`), `gemini-5h` (0.9562636613845825, `NOW + 1 hour`), `3p-weekly` (0.7594825625419617, `NOW + 6 days`) and `3p-5h` (0.8090025782585144, `NOW + 2 hours`). Write resets as ISO strings with a `Z` suffix. Use `status: "SUCCESS"`, `usage.total_tokens: 0` and `command.name: "usage"`. Tests:
  - `test_sample_yields_named_meters`: `parse(SAMPLE, NOW, NOW + 2)` has exactly the keys `{'claude:5h', 'claude:7d', 'gemini-pro:5h', 'gemini-pro:7d'}`. For `'claude:5h'`, assert `used_percent` with `assertAlmostEqual(..., (1 - 0.8090025782585144) * 100)`, and assert the other fields exactly: `earliest=NOW, latest=NOW + 2, reset_at=NOW + 7200, duration=18000, discrete=True`.
  - `test_refusals_yield_nothing`: each of these gives `{}`: `status != "SUCCESS"`; `total_tokens` set to 1; `command.name` set to `"login"`; `groups` not a list; the top level not a dict.
  - `test_buckets_are_dropped_alone`: an unknown prefix (`other-5h`), an unknown window (`"daily"`), a fraction of `1.2`, `-0.1` or `"0.5"`, a reset at or before `received`, a 5-hour reset beyond `received + 18000 + CLOCK_MARGIN`, and a reset without a timezone. Each drops only its own bucket; the other keys remain.
  - `test_disagreeing_duplicates_are_dropped`: two `3p-5h` buckets with different fractions drop `'claude:5h'` only.
  - `test_read_meters_runs_the_fake_command`: write an executable fake `agy` that prints `json.dumps(SAMPLE)` and exits. `read_meters(environ=ENV, command=[fake])` returns the four keys. `earliest` is at most `latest`, and both are within 10 s of `time.time()`.
  - `test_chunked_and_oversized_output`: a fake command that writes the JSON in 1-byte flushes with no trailing newline parses. One that writes `MAX_OUTPUT + 1` bytes returns `{}`.
  - `test_a_command_that_never_exits_is_killed_at_the_bound`: a fake command that sleeps 60 s. `read_meters(timeout=0.5, ...)` returns `{}` in under 3 s, and no process from its group is left (check with `os.killpg(pgid, 0)` raising `ProcessLookupError`, as the Codex tests do in `tests/runtime/test_readers.py`).
  - `test_malformed_answers_fail`: invalid JSON, valid JSON followed by extra bytes, and `total_tokens` missing or `true` (a bool is not a count) each give `{}`.
  - `test_child_environment_is_allowlisted`: a fake command that writes its environment to a file. Only allowlisted names reach it; a `SECRET_SENTINEL` variable in the given environ does not.
  - `test_refuses_under_test_home_and_without_agy`: `environ={'VCW_TEST_HOME': '/x', 'PATH': ...}` gives `{}` with the command never run (the fake writes a marker file). `environ={'PATH': empty_dir}` with no command also gives `{}`.

- [ ] **Step 2: Run them and confirm they fail**

Run: `python3 -B -m unittest tests.runtime.test_agy -v`
Expected: `ModuleNotFoundError: No module named 'runtime.plans.antigravity.agy'`.

- [ ] **Step 3: Implement** the Interfaces. Find `agy` the way `codex._command` finds `codex`, on the allowlisted `PATH`, and run `[agy, 'usage', '--json']`. Start it under `GUARD` exactly as `codex.read_windows` does. Read stdout with a selector until EOF, the deadline or `MAX_OUTPUT`, then call `processes._stop(process, normal)`. Take `started = math.floor(time.time())` before the exchange and `received = math.ceil(time.time())` after it. Parse resets with `route._iso`. Then move `GUARD` and update the manifest, `package.json` and `test_package.py`.

- [ ] **Step 4: Run the affected tier**

Run: `python3 -B scripts/validate.py && python3 -B -m unittest tests.runtime.test_agy tests.runtime.test_readers tests.runtime.test_chatgpt_limit tests.tooling.test_package`
Expected: `validation: passed`; all OK.

- [ ] **Step 5: Commit**

```bash
git add runtime/plans/antigravity/agy.py runtime/processes.py runtime/plans/chatgpt/codex.py scripts/manifest.py package.json tests/runtime/test_agy.py tests/tooling/test_package.py
git commit -m "feat(antigravity): read named quota windows from agy usage"
```

### Task 2: Stored batch, refresh worker and ranking meters

**Files:**
- Modify: `runtime/plans/antigravity/agy.py`
- Modify: `runtime/accounts/opencode_account.py` (`ranking_meters` Antigravity branch; `_storable` keeps `antigravity_usage` through `_storable_usage`)
- Modify: `runtime/selection/usage_balance.py:24` (`'antigravity': {'5h': ('7d',)}`)
- Test: `tests/runtime/test_agy.py`, `tests/runtime/test_usage_balance.py`, `tests/runtime/test_selector.py` (`HomePlanTest`)

**Interfaces:**
- Consumes: `read_meters` (Task 1). From `opencode_account`, through imports inside functions only (`opencode_account` imports this module at top level): `_store`, `_part`, `_billable`, `_transition`, `_usage_due`, `POOLS`, `family`; also `continuity._proved`, `storage._locked`, `usage_balance.batch_after`, `usage_balance.batch_meters`.
- Produces:
  - `agy.refresh(settings_path, *, environ=None, command=None) -> str`: one of `'stored'`, `'busy'`, `'not_due'`, `'unbound'`, `'failed'`. It mirrors the non-paused path of `opencode_account.refresh_chatgpt_usage`. Return `unbound` before taking the lock when no billable `antigravity` record exists. Take `LOCK` without blocking (`busy`). Under the account transition, recheck the binding and `_usage_due`, then write the start record `dict(key, generation, started, finished=None, ok=False, reset=None, ranking=<previous>)` under `part[FIELD]`. Call `read_meters`. Publish only when the same key, generation and `started` still hold. On success set `ok=True`, `reset` to the earliest reset, and `ranking=usage_balance.batch_after(previous, earliest=earliest, latest=latest, meters=meters)` (keyword-only). Any exception returns `failed`.
  - `agy.due(settings_path, route, now, *, marker) -> bool`: true only for an Antigravity route whose `route.group_of(model_id)` is `claude` or `gemini-pro` (the groups `agy` reports) and whose billing marker still equals `marker`, while the plugin accounts file shows exactly one usable account and `_usage_due` holds. It mirrors `opencode_account.chatgpt_usage_due`.
  - `agy.meters(usage, record, pool, route, now) -> dict`: `{}` unless `pool` has exactly one usable account (`route._usable`), `usage` is bound to `record['key']` and `record['generation']`, and the route's `route.group_of(model_id)` has fresh batch meters. Then return them renamed to `'5h'` and `'7d'`.
  - In `opencode_account.ranking_meters`, the Antigravity branch becomes: read the pool once, then `agy.meters(part.get(agy.FIELD), record, pool, route, now)` or, if that is empty, `antigravity.meters(pool, route, now)`.

- [ ] **Step 1: Write the failing tests.**
  - In `tests/runtime/test_agy.py`: `test_refresh_stores_a_bound_batch_and_meters_read_it`, `test_due_timing` (with distinct `started` and `finished`: a success is not due before 60 s, then is due at its earliest reset or at 900 s age; a completed failure cools down 900 s from `finished`, an interrupted one from `started`), `test_busy_lock_returns_busy`, `test_unbound_without_a_proved_account`, `test_a_rotation_during_the_read_publishes_nothing` (the fake command bumps the generation while it runs; result `'unbound'`), `test_a_killed_worker_leaves_the_cooldown` (the assertions of `test_readers.ChatgptUsageTest.test_a_killed_worker_releases_the_os_lock_and_the_start_record_suppresses_another_read`, harness `from runtime.plans.antigravity import agy`; the fake `agy` cannot wait on stdin, so it opens a FIFO barrier, then sleeps), `test_several_plugin_accounts_use_no_source` (two usable accounts give `{}` even with a fresh batch and a fresh plugin cache), `test_a_failed_read_keeps_the_previous_batch` (still served until its age or each meter's own reset), `test_stale_proof_at_publication_publishes_nothing`, `test_plugin_file_fallback_when_the_group_has_no_fresh_batch` and `test_flash_and_unknown_groups_are_never_due`. Build account fixtures the way the existing Antigravity tests in `tests/runtime/test_selector.py` (`AntigravityQuotaTest`) and `tests/runtime/test_readers.py` do.
  - In `tests/runtime/test_usage_balance.py`, rename `test_antigravity_needs_no_sibling` to `test_antigravity_five_hour_needs_a_weekly_sibling`. With `{'5h': meter(20, 2, 5)}` the score is `1`. With `{'5h': meter(20, 2, 5), '7d': meter(30, 96, 168)}` it is `0.8 / 0.4`. Keep the 91% case at `1` and the empty case at `None`.
  - In `HomePlanTest`, give `hinted()` an optional weekly reading. `test_balancing_moves_tie_to_antigravity` passes `{"5h": fresh(20, 7200, 18000), "7d": fresh(30, 4 * 86400, 604800)}` and keeps its assertions. Add `test_plugin_file_five_hour_alone_no_longer_boosts`: a 5-hour reading alone keeps `CLAUDE_OPUS` first. `test_antigravity_over_90_used_no_boost` gets a weekly reading in both cases and keeps its assertions.

- [ ] **Step 2: Run and confirm they fail**

Run: `python3 -B -m unittest tests.runtime.test_agy tests.runtime.test_usage_balance tests.runtime.test_selector.HomePlanTest -v`
Expected: the new tests fail (`AttributeError` for `refresh`, `due` and `meters`; the sibling score is still 2.0).

- [ ] **Step 3: Implement** the Interfaces. In `opencode_account.py`, add a top-level `from runtime.plans.antigravity import agy` beside `route as antigravity`. Then run `wc -l runtime/accounts/opencode_account.py`; it must print under 1000.

- [ ] **Step 4: Run the affected tier**

Run: `python3 -B scripts/validate.py && python3 -B -m unittest tests.runtime.test_agy tests.runtime.test_usage_balance tests.runtime.test_selector tests.runtime.test_readers tests.runtime.test_antigravity`
Expected: all OK.

- [ ] **Step 5: Commit**

```bash
git add runtime/plans/antigravity/agy.py runtime/accounts/opencode_account.py runtime/selection/usage_balance.py tests/runtime/test_agy.py tests/runtime/test_usage_balance.py tests/runtime/test_selector.py
git commit -m "feat(antigravity): store agy readings per binding and rank with them"
```

### Task 3: Ask for the read, and run it in the background

**Files:**
- Modify: `runtime/accounts/routing_observations.py` (`usage_refresh_due` dispatches by family)
- Modify: `runtime/selection/selector.py` (`_usage_refresh` returns a sorted list of plan names; the answer sets `usage_refresh` only when that list is not empty)
- Modify: `scripts/select.py` (`usage_refresh`)
- Modify: `index.js` (`usageLater`)
- Test: `tests/runtime/test_selector.py` (`UsageRefreshTest`, `ReviewBalanceTest`), `tests/runtime/test_select_cli.py`, `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: `agy.due`, `agy.refresh` (Task 2); `opencode_account.chatgpt_usage_due`, `opencode_account.refresh_chatgpt_usage`.
- Produces:
  - `routing_observations.LocalSource.usage_refresh_due(route, now) -> bool`: calls `opencode_account.chatgpt_usage_due` for `chatgpt`, `agy.due` for `antigravity`, and returns `False` for anything else. It never raises.
  - `selector._usage_refresh(group, pool, qualifies) -> list[str]`: for each of `('antigravity', 'chatgpt')`, the first route of that family in the decision group (`_group`, unchanged) whose read is due. The group's other-subscription condition is unchanged. The internal answer field `usage_refresh` is that list, for example `["chatgpt"]`. It is absent when the list is empty.
  - `scripts/select.py --usage-refresh`: stdin must be exactly a JSON object `{"plans": [...]}`. `plans` is a nonempty list of distinct names from `("chatgpt", "antigravity")`; anything else answers `{"state": "failed"}`. It runs ChatGPT first, then Antigravity, and answers `{"states": {"<plan>": "<state>", ...}}`, where each state is in `USAGE_STATES` (any other value becomes `failed`). The other-mode refusals are unchanged.
  - `index.js usageLater(wanted, signal)`: accepts only an array. It keeps the known names, removes duplicates, sorts them, and returns early when none remain. It sends `{ plans }` and keeps the single-child guard and the 15-second stop.

- [ ] **Step 1: Write the failing tests.** Every existing assertion that `usage_refresh` is `True` becomes `["chatgpt"]`: in `tests/runtime/test_selector.py` (tuple assertions and the `Due` helper included), `tests/runtime/test_readers.py` (around lines 3760-3780), and the positive fixtures and expected stdin in `tests/plugin/plugin.test.js`. In `tests/runtime/test_select_cli.py`, the combined-mode refusal tests (around lines 167 and 295) send a valid `{"plans": ["chatgpt"]}`, so they still test the mode refusal and not the input. Add:
  - `UsageRefreshTest.test_an_antigravity_route_in_the_group_asks_for_its_read`: Claude and Antigravity copies of one model at an exact tie, with a `Due` source that answers true. `usage_refresh == ["antigravity"]`, and `due_reads` names the Antigravity route.
  - `UsageRefreshTest.test_both_plans_due_ask_once_each`: `usage_refresh == ["antigravity", "chatgpt"]`.
  - `UsageRefreshTest.test_antigravity_demand_needs_one_plugin_account`: through `routing_observations.LocalSource`, with a Claude route as the second subscription (an Antigravity-only roster cannot ask). One usable plugin account asks for `["antigravity"]`; two ask for nothing.
  - `UsageRefreshTest.test_flash_never_asks`: an Antigravity Gemini flash route alone asks for nothing; a flash route ahead of a supported Antigravity route still lets the supported one ask.
  - `test_select_cli.test_both_plans_run_once_each`: fake `codex` and `agy` commands that log each start. `{"plans": ["chatgpt", "antigravity"]}` runs each exactly once and answers both states, also when the ChatGPT read fails.
  - `test_select_cli`: `{"plans": ["chatgpt"]}` answers `{"states": {"chatgpt": ...}}`. `{}`, `{"plans": []}`, `{"plans": ["chatgpt", "chatgpt"]}`, `{"plans": ["go"]}`, extra keys, and otherwise valid input over `MAX_BYTES` answer `{"state": "failed"}`.
  - `plugin.test.js`: `usage_refresh: ["antigravity"]` starts one child whose stdin is `{"plans":["antigravity"]}`. `true`, `["go"]` and `[]` start none. A second request while one child runs starts none.

- [ ] **Step 2: Run and confirm they fail**

Run both, separately, so an expected Python failure does not skip Node: `python3 -B -m unittest tests.runtime.test_selector tests.runtime.test_select_cli tests.runtime.test_readers` and `node --test tests/plugin/plugin.test.js`
Expected: the new and changed tests fail in both.

- [ ] **Step 3: Implement** the Interfaces.

- [ ] **Step 4: Run the affected tier**

Run: `python3 -B scripts/validate.py && python3 -B -m unittest tests.runtime.test_selector tests.runtime.test_select_cli tests.runtime.test_readers tests.runtime.test_agy && node --test tests/plugin/plugin.test.js`
Expected: all OK.

- [ ] **Step 5: Commit**

```bash
git add runtime/accounts/routing_observations.py runtime/selection/selector.py scripts/select.py index.js tests/runtime/test_selector.py tests/runtime/test_select_cli.py tests/plugin/plugin.test.js
git commit -m "feat(router): request background usage reads per plan, Antigravity included"
```

### Task 4: Docs

**Files:**
- Modify: `docs/development.md` (in "Subscription usage balance: what is known", add an Antigravity paragraph; in "Demand and bounds", restate the child input as `{"plans": [...]}`)
- Modify: `docs/superpowers/specs/2026-12-12-antigravity-plugin-route-design.md` (add a status line saying that its section 5a meters are amended by the `agy` reader design)

- [ ] **Step 1:** In "Binding" (around line 1062), replace "its input is `{}`" with the `{"plans": [...]}` input, and say each plan binds to its own account record. In the Antigravity paragraph, say what is read (named windows per bucket prefix), where it is stored and what it is bound to. List the accepted limits: same Google account, several plugin accounts ignored, and Gemini flash on the plugin file. Say that a plugin-file 5-hour meter alone no longer boosts.
- [ ] **Step 2:** Run `python3 -B scripts/validate.py`. Expected: `validation: passed`.
- [ ] **Step 3: Commit**

```bash
git add docs/development.md docs/superpowers/specs/2026-12-12-antigravity-plugin-route-design.md
git commit -m "docs: describe the agy usage reader"
```

## After the tasks

- Full gate on the final tree (see header).
- Live check, only with the user's go-ahead for that run: one `scripts/select.py --usage-refresh` with `{"plans":["antigravity"]}` against the real state folder. Then one pick that includes an Antigravity route, to confirm that the stored meters appear in ranking.
