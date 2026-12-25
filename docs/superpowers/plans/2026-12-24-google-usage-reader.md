# Google AI Plan Usage Reader Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Read the Google AI plan's monthly allowance straight from Google, so `google-ai-plan` routes pause at 0% until the real reset and rank like other plans. Share Go's HTTPS transport and backoff to do it.

**Architecture:** A new shared `runtime/https_reader.py` holds the secret-on-stdin HTTPS child and the per-account attempt guard. Go becomes a thin user of it, with unchanged behavior. A safe split moves the `opencode` process helpers out of the 999-line `opencode_account.py` into `runtime/accounts/opencode_cli.py`, which makes room for the wiring and lets the Google reader reuse `child_env` without an import cycle. A new `runtime/plans/google/usage.py` reads `getUsagePerUserQuota` after a pick-driven account proof. It turns the reply into a standard `monthly` ranking meter and into pauses through `runtime/plans/google/limit.py`.

**Tech Stack:** Python 3.11+ standard library only (`http.client`, `subprocess`, `json`), `unittest`; Node only for existing plugin tests.

**Spec:** `docs/superpowers/specs/2026-12-24-google-usage-reader-design.md`

**Tests:**
- Affected tier: `python3 -B -m unittest -v <test modules>` (each task names its modules).
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js"`, run through the queue: `python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1798040725501/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 60 -- sh -c '<full command>'`.
- Where the full gate runs: `ci test` (`.github/workflows/check.yml`, job `test`, ubuntu-latest, Python 3.11 and 3.x), once on the final tree when the branch is published; otherwise locally through the queue.
- Expected full-run duration: unknown. Node has a 120-second per-test timeout. Python `unittest` has none.

## Global Constraints

- Host `generativelanguage.googleapis.com`, path `/v1alpha:getUsagePerUserQuota`, method `GET`. No redirects followed. A response with an `Age` header other than `0` is rejected.
- Headers: `Authorization: Bearer <token>`, `Accept: application/json`, `Cache-Control: no-cache, no-store`, `User-Agent: opencode/<running OpenCode version>`.
- The token lives only in memory and on the child's stdin. Never on argv, in an environment, in logs, in a stored file or in an exception message. Never refreshed or written.
- Token from the active `google-ai-plan` row of the rows the proof already read: `value.type == 'oauth'`, `value.methodID == 'google'`, `value.access` (observed 264 characters), `value.expires` integer epoch **milliseconds**. An expired or missing token skips the read, and a skip is not a failure. No second credential read.
- Reply: `remainingPercentage` a finite number in 0..100 (observed integer, `0` present at exhaustion); `resetTime` RFC 3339 with zone, in the future, at most `limit.MAX_PAUSE` ahead. A missing `remainingPercentage` means no reading, never 0%. `modelUsages` is ignored.
- Success means a 200 that parses. Any other outcome is a failure with `processes.FAILURE_BACKOFF` (300 s), except 401, 403 or 404, which wait `86400` s. Refusal changes no billing, routing or account record, and is not sticky: the next attempt after the backoff starts unrefused. Spacing after success: 60 s.
- Reads are pick-driven only (cooldown rule 5). The Google read runs only from a `refresh` a pick asked for (`LocalSource.acquire_billing`), never from the limit-event path (`limit._account_record`).
- The Google read runs after `_record` publishes a Google account, outside the account write lock. Its timeout is bounded by the remaining refresh deadline, and it is skipped with under 2 s left. Every exception from it is caught before `_record`'s own handler, so the proof result never changes.
- Release rules: a reading with allowance left, started strictly after the active pause's evidence, clears only a pause with source `reading`. A 0% reading lengthens any active quota pause, keeping that pause's source. A live HTTP 200 still clears any pause. Limit-event and `ineligible` pauses are never released by a reading.
- Shipped modules stay at or under 1000 lines (`scripts/validate.py:33`). Every new shipped file goes in `package.json` `files`, `scripts/manifest.py` `RUNTIME` and the expected list in `tests/tooling/test_package.py`, at the same relative position in each.
- Go's existing tests pass unchanged before any Google code lands.

## Execution Strategy

Use `subagent-driven-development`, serially, with a fresh reviewer per task. Each task depends on the one before it, three of them edit the same package lists, and the code handles an OAuth token, so independent review before each next task is worth its cost. Peak useful overlap is 1.

Order: Task 1, then 2, 3, 4 and 5. Each task starts from the previous task's reviewed commit on branch `google-usage-reader`.

## Review Focus

1. **A token longer than Go's 256-character cap.** The observed token is 264 characters. Expect a read, not a silent skip. Pinned in Task 1 (`test_real_child_boots_and_returns_the_body`) and Task 4 (`test_reads_with_a_264_character_token`).
2. **A broken boot in a real plan child.** The child discards stderr, so a wrong `module=` or `child` arity fails silently. Expect a test failure. Pinned in Task 1 (`test_plan_children_boot`) for Go, and extended to Google in Task 4.
3. **The account rotates during the read.** Expect no reading stored and no pause written. Pinned in Task 3 (`test_reading_writes_nothing_when_verify_refuses`) and Task 5 (`test_rotated_account_drops_the_reading_and_the_pause`).
4. **A stale reading after a 200 clear.** A reading started before the clear tombstone must not re-pause. Pinned in Task 3 (`test_reading_older_than_a_clear_is_ignored`).
5. **The token leaks into state.** Expect the token in no file under the state folder, on no argv and in no env. Pinned in Task 5 (`test_token_is_never_stored_or_passed_outside_stdin`).

---

### Task 1: Shared HTTPS reader and attempt guard; Go uses it

**Files:**
- Create: `runtime/https_reader.py`
- Modify: `runtime/plans/go/usage.py`. Keep `http_usage`, `child`, `request`, `guard`, `refused`, `_attempts` with their current signatures as thin wrappers, and keep `import subprocess` (tests patch `go.subprocess.Popen`).
- Modify: `package.json` (`"runtime/https_reader.py"` right after `"runtime/processes.py"`), `scripts/manifest.py` (`"https_reader"` right after `"processes"` in `RUNTIME`), `tests/tooling/test_package.py` (same position)
- Modify: `tests/tooling/test_layout.py:18`. Replace `"runtime.plans.go.usage"` with `"runtime.https_reader"`, since the `parents[n]` boot moves.
- Create: `tests/runtime/https_child_stub.py`, `tests/runtime/test_https_reader.py`

**Interfaces (all in `runtime/https_reader.py`):**
- `REFUSED = 3` (child exit code); `MAX_ACCOUNTS = 8`.
- `fetch(host: str, path: str, headers: dict, timeout: float, *, max_body: int, refused: tuple[int, ...]) -> bytes | None`
  - A status in `refused` raises `processes.ReadError('refused')`.
  - Otherwise Go's current `http_usage` rules: the `Age` header, non-200, the body cap and `response.length`.
- `serve(fetch_one: Callable[[str, float], bytes | None], timeout: float, *, max_secret: int) -> int`: reads at most `max_secret + 1` ASCII bytes from stdin and writes the body to stdout. Returns `REFUSED` on `ReadError('refused')`, else `0`.
- `boot_source() -> str`: returns `'import sys; sys.path.insert(0, sys.argv[1]); from importlib import import_module; sys.exit(import_module(sys.argv[2]).child(float(sys.argv[3]), *sys.argv[4:]))'`.
- `request(secret: str, deadline: float, *, env: dict, module: str, args: tuple[str, ...] = (), max_secret: int, max_body: int, cancelled=lambda: False) -> dict | None`
  - Argv: `[sys.executable, '-I', '-B', '-c', boot_source(), <repo root>, module, str(left), *args]`, with the repo root from `Path(__file__).resolve().parents[1]`, `cwd='/'` and stderr discarded.
  - Exit `REFUSED` raises `ReadError('refused')`.
  - Same guards as Go's `request` today: `VCW_TEST_HOME`, ASCII, no whitespace, length ≤ `max_secret`, deadline, cancellation with kill and wait. Decodes JSON and rejects duplicate keys.
- `attempts(store: Path) -> tuple[dict, bool]` and `refused(store: Path, key: str) -> bool`, where `store` is the full path of the attempts JSON file. Same validation as Go's `_attempts`.
- `guard(store: Path, lock: str, key: str, deadline: float, *, cancelled, spacing: int, refused_backoff: int | None = None, sticky_refusal: bool = True)`: a context manager yielding `None` or `reserve`, exactly Go's `guard` when called with defaults.
  - With `refused_backoff`, an entry with `refused=True` waits `refused_backoff` instead of `FAILURE_BACKOFF`.
  - With `sticky_refusal=False`, each reservation starts with `denied=False`, and overflow is not inherited.
- Go passes `store=Path(settings_path).parent / ATTEMPTS`, `lock=LOCK`, `spacing=SPACING`, `max_secret=routing.MAX_ID` and `max_body=MAX_BODY`. Go's `request` maps `ReadError('refused')` to `ReadError('opencode_go_unsupported')`. Go's `child(timeout)` keeps its arity and calls `serve`.

- [ ] **Step 1: Write the failing tests** in `tests/runtime/test_https_reader.py`:
  - `test_real_child_boots_and_returns_the_body`: call `https_reader.request("S" * 264, ..., module='tests.runtime.https_child_stub', max_secret=4096, max_body=1024)` with `VCW_TEST_HOME` cleared only around the call (`mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""})`, as `tests/runtime/test_readers.py:885`). The stub's `child(timeout)` calls `serve`, whose `fetch_one` returns `b'{"ok": 1}'` only for that exact secret. Assert the result is `{"ok": 1}`.
  - `test_plan_children_boot`: for `("runtime.plans.go.usage", 0)` (module and extra-arg count), run `[sys.executable, '-I', '-B', '-c', "import sys, inspect; sys.path.insert(0, sys.argv[1]); from importlib import import_module; f = import_module(sys.argv[2]).child; assert len(inspect.signature(f).parameters) == 1 + int(sys.argv[3])", root, module, str(n)]` and assert exit 0.
  - `test_secret_over_the_cap_is_never_sent`: a 257-character secret with `max_secret=256` returns `None`, and `subprocess.Popen` (patched on `https_reader.subprocess`) is not called.
  - `test_refused_exit_raises_refused`: the stub returns `REFUSED` for secret `"R"`. Assert `ReadError` with `str(error) == 'refused'`.
  - `test_fetch_maps_listed_statuses_to_refused`: with a patched `http.client.HTTPSConnection`, status 404 and `refused=(401, 403, 404)` raises `ReadError('refused')`, and status 500 returns `None`.
  - `test_guard_refused_backoff_waits_a_day_and_is_not_sticky`: with `refused_backoff=86400, sticky_refusal=False`:
    1. A reservation calls `refuse()` and never `finish`.
    2. A guard at `+301` s yields `None`; at `+86401` s it yields a reserve.
    3. That reservation also fails without `refuse()`, and a guard at `+86401 + 301` s yields a reserve. The failure was not inherited as a refusal.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_https_reader`. Expected: FAIL (`ModuleNotFoundError: runtime.https_reader`).
- [ ] **Step 3: Implement** `runtime/https_reader.py` by moving the generic bodies out of `runtime/plans/go/usage.py`. Reduce Go to wrappers. Add the stub. Register the module in the three lists and update `test_layout.py`.
- [ ] **Step 4: Run** the full command through the queue. Expected: all pass, with `tests/runtime/test_readers.py` unchanged.
- [ ] **Step 5: Commit** `refactor: share the stdin-secret HTTPS reader and attempt guard`.

### Task 2: Move the `opencode` process helpers out of `opencode_account.py` (safe split)

**Files:**
- Create: `runtime/accounts/opencode_cli.py`
- Modify: `runtime/accounts/opencode_account.py`. Remove the moved bodies and add `from runtime.accounts.opencode_cli import ENV_ALLOWLIST, LAUNCH_FLAGS, MAX_OUTPUT, child_env, read_catalog, _read_command, _remaining, _wait_readable, _catalog_child` so every existing name and patch target on `opencode_account` still resolves.
- Modify: `package.json` (`"runtime/accounts/opencode_cli.py"` right after `"runtime/accounts/opencode_account.py"`), `scripts/manifest.py` (`"accounts/opencode_cli"` right after `"accounts/opencode_account"`), `tests/tooling/test_package.py`
- Modify: `tests/tooling/test_layout.py`. Replace `"runtime.accounts.opencode_account"` with `"runtime.accounts.opencode_cli"`, since the `parents[2]` boot in `_catalog_child` moves.

**Interfaces:**
- Moves unchanged: `ENV_ALLOWLIST`, `LAUNCH_FLAGS`, `MAX_OUTPUT`, `child_env`, `_remaining`, `_wait_readable`, `read_catalog`, `_catalog_child`, `_read_command` (currently `runtime/accounts/opencode_account.py:71-230`).
- Stays in `opencode_account.py`: `default_command`, `_api`, `_call`. Tests patch `self.openc._call`, `read_catalog`, `default_command` and `_api`, and those names must stay looked up through `opencode_account`'s globals.
- `opencode_cli.py` imports only `runtime.processes`, `runtime.storage` and the standard library, never `opencode_account`.

- [ ] **Step 1: Confirm the baseline.** Run `python3 -B -m unittest tests.runtime.test_readers tests.tooling.test_layout tests.tooling.test_package` and note it passes.
- [ ] **Step 2: Move the code** as listed, and register the file in the three lists.
- [ ] **Step 3: Run** the full command through the queue. Expected: all pass with no test edits beyond `test_layout.py` and `test_package.py`, and `wc -l runtime/accounts/opencode_account.py` reports at most 850.
- [ ] **Step 4: Commit** `refactor: move the opencode process helpers out of the account module`.

### Task 3: Google pause store accepts readings

**Files:**
- Modify: `runtime/plans/google/limit.py`
- Test: `tests/runtime/test_google_limit.py`

**Interfaces:**
- `PAIRS` gains `('quota', 'reading')`. In `_stored`, source `reading` uses the same span bounds as `google` (`MIN_RESET <= span <= MAX_PAUSE`).
- `from_reading(state_dir: Path, now: int | None, *, binding, observed_at_ms: int, reset_at: int, event_id: str, verify=None) -> dict | None`, for an exhausted reading:
  - **No write**, returning the stored record:
    - a record for the same binding with `observed_at_ms >=` this one (a clear tombstone included), or the same event;
    - an active `ineligible` pause for the same binding.
  - **Lengthen:** an active `quota` pause for the same binding keeps its source and `marked_at`, and takes `until=max(old until, reset_at)` and the newer `observed_at_ms` and `event_id`.
  - **New pause:** in every other case (no record, an expired one, or another binding's record), write `kind='quota', source='reading', marked_at=observed_at_ms // 1000, until=reset_at`. Writing over another binding's record requires `verify` to be given and to return True.
  - **Nothing written, returns `None`:** a span outside `MIN_RESET..MAX_PAUSE`, or `verify()` returning False (run under the lock just before the write).
- `release_reading(state_dir: Path, now: int | None, *, binding, observed_at_ms: int, event_id: str, verify=None) -> dict | None`
  - Tombstones only an active pause with `source == 'reading'`, the same binding and `observed_at_ms > old['observed_at_ms']`, and only when `verify` (if given) returns True.
  - Returns the tombstone or `None`.

- [ ] **Step 1: Write the failing tests** in `tests/runtime/test_google_limit.py`:
  - `test_reading_pause_lasts_until_reset`: `from_reading(..., reset_at=NOW + DAY)` gives `status` `('quota', DAY)` at `NOW` and `(None, None)` at `NOW + DAY`.
  - `test_reading_never_shortens_a_longer_pause`: a `record(kind='quota', retry_after_seconds=2 * DAY)`, then a later `from_reading(reset_at=NOW + DAY)`, keeps `until == NOW + 2 * DAY` and source `google`.
  - `test_reading_lengthens_an_event_pause_and_keeps_its_source`: a fallback `record` at `NOW`, then `from_reading(observed NOW + 120, reset_at=NOW + 2 * DAY)`, gives `until == NOW + 2 * DAY` and source `fallback`. A later `release_reading(observed NOW + 240)` returns `None`.
  - `test_reading_releases_only_its_own_pauses`: `release_reading` returns `None` for active `google`, `fallback` and `ineligible` pauses, and a tombstone for a `reading` pause.
  - `test_same_time_reading_releases_nothing`: `release_reading` with an `observed_at_ms` equal to the pause's returns `None`.
  - `test_reading_older_than_a_clear_is_ignored`: `clear(observed NOW + 60)`, then `from_reading(observed NOW + 30)`, leaves `status` at `(None, None)`.
  - `test_reading_leaves_ineligible_alone`: an active `ineligible` pause, then `from_reading`, still gives `('ineligible', None)`.
  - `test_reading_writes_nothing_when_verify_refuses`: `from_reading(..., verify=lambda: False)` and `release_reading(..., verify=lambda: False)` leave the store unchanged.
  - `test_reading_replaces_another_binding_only_when_verified`: another binding's active pause stays without `verify`, and is replaced with `verify=lambda: True`.
  - `test_a_live_clear_ends_a_reading_pause`: `from_reading`, then `clear(observed later, same binding)`, gives `(None, None)`.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_google_limit`. Expected: FAIL (`AttributeError: from_reading`).
- [ ] **Step 3: Implement** both functions under `_guarded`, reusing `_read(..., strict=True)`, `_active`, `_binding`, `_event` and `_observed`.
- [ ] **Step 4: Run** `python3 -B -m unittest -v tests.runtime.test_google_limit tests.runtime.test_quota_cooldown tests.runtime.test_readers tests.runtime.test_select_cli && node --test --test-timeout=120000 tests/plugin/google-limit-events.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: let a Google allowance reading start, lengthen and release its own pauses`.

### Task 4: Google usage reader

**Files:**
- Create: `runtime/plans/google/usage.py`
- Modify: `runtime/accounts/opencode_credentials.py` (add `google_token`; amend the module docstring: one named function returns the Google token, only to the usage reader)
- Modify: `package.json` (`"runtime/plans/google/usage.py"` right after `"runtime/plans/google/limit.py"`), `scripts/manifest.py` (`"plans/google/usage"` right after `"plans/google/limit"`), `tests/tooling/test_package.py`
- Modify: `tests/runtime/test_https_reader.py` (add `("runtime.plans.google.usage", 1)` to `test_plan_children_boot`)
- Test: `tests/runtime/test_google_usage.py` (new)

**Interfaces:**
- Consumes: `https_reader.fetch`, `serve`, `request` and `guard` (Task 1); `opencode_cli.child_env`, `LAUNCH_FLAGS` and `_read_command` (Task 2); `limit.from_reading` and `release_reading` (Task 3).
- `opencode_credentials.google_token(rows, key: str, now_ms: int) -> str | None`
  - Returns the active row's `value.access` only when `google(rows) == key`, `access` is non-empty ASCII text without whitespace, and `expires` is an `int` greater than `now_ms`. Otherwise `None`.
  - It raises only what `google(rows)` raises.
- In `runtime/plans/google/usage.py`:
  - Constants: `HOST`, `PATH`, `ATTEMPTS = 'google-usage-attempts.json'`, `LOCK = '.google-usage.lock'`, `VERSION_FILE = 'opencode-version.json'`, `SPACING = 60`, `REFUSED_BACKOFF = 86400`, `MAX_SECRET = 4096`, `MAX_BODY = 32 << 10`, `MIN_LEFT = 2.0`.
  - `child(timeout: float, user_agent: str) -> int`: calls `serve` with a `fetch_one` that calls `fetch(HOST, PATH, headers, t, max_body=MAX_BODY, refused=(401, 403, 404))`.
  - `opencode_version(command: list[str], environ: dict, deadline: float, state_dir: Path) -> str | None`
    - Runs `_read_command([*command, '--version'], dict(child_env(environ), **LAUNCH_FLAGS), deadline)`.
    - The output must match `^opencode v?(\d+\.\d+\.\d+)\s*$`.
    - Only a success is cached, in `state_dir / VERSION_FILE`, keyed by the binary's realpath, `st_size` and `st_mtime_ns`, so it runs once per binary. Any failure returns `None` and is not cached.
  - `parse(answer, started: int, received: int) -> dict | None`: returns `dict(remaining=<number>, reset_at=<int>, started=started, received=received)` under the Global Constraints rules, with the horizon judged against `received`.
  - `hints(reading: dict) -> dict`: returns `{'monthly': dict(used_percent=used, earliest=started, latest=received, reset_at=reset_at, duration=None, discrete=True)}`, where `used = 100 if remaining == 0 else min(99, math.floor(100 - remaining))`.
  - `read_after_proof(settings_path: Path, rows: list, key: str, *, command: list[str], environ: dict, deadline: float) -> dict | None`. Returns a `parse` result or `None`. In order:
    1. `google_token(rows, key, now_ms)`: `None` returns `None` with no attempts entry.
    2. `deadline - time.monotonic() < MIN_LEFT` returns `None` with no attempts entry.
    3. Enter `https_reader.guard(Path(settings_path).parent / ATTEMPTS, LOCK, key, deadline, cancelled=lambda: False, spacing=SPACING, refused_backoff=REFUSED_BACKOFF, sticky_refusal=False)` and `reserve()`.
    4. `opencode_version(...)`: `None` returns `None`, and the unfinished reservation counts as a failure.
    5. `https_reader.request(token, deadline, env=child_env(environ), module='runtime.plans.google.usage', args=('opencode/' + version,), max_secret=MAX_SECRET, max_body=MAX_BODY)`.
    6. `parse`. A non-`None` result calls `finish(started)`. `ReadError('refused')` calls `refuse()`.
    It catches `OSError`, `ValueError` and `ReadError` and returns `None`.
  - `stored(previous: dict | None, key: str, generation: str, reading: dict) -> dict | None`: returns `dict(key=key, generation=generation, ranking=usage_balance.batch_after(prev_ranking, earliest=started, latest=received, meters=hints(reading)))`, where `prev_ranking` is taken only from a same-binding `previous`. Returns `None` when `batch_after` raises.
  - `apply_pause(state_dir: Path, binding: tuple, reading: dict, *, verify=None) -> None`: calls `limit.from_reading` when `remaining == 0`, else `limit.release_reading`, with `observed_at_ms = reading['started'] * 1000`, `reset_at = reading['reset_at']`, `event_id = secrets.token_hex(16)` and `verify`.

- [ ] **Step 1: Write the failing tests** in `tests/runtime/test_google_usage.py`, with a patched `https_reader.request` (with `VCW_TEST_HOME` cleared only around it), a patched `opencode_version` where not under test, and a temporary state folder:
  - `test_parse_accepts_the_observed_reply`: `{"remainingPercentage": 0, "resetTime": "2027-01-01T08:00:00Z", "modelUsages": [{"modelId": "gemini-4-neon", "usedPercentage": 78.5}]}` with `received = 1798790400 - DAY` gives `remaining == 0` and `reset_at == 1798790400`.
  - `test_parse_rejects_bad_shapes`, one subtest per value, each giving `None`: a missing `remainingPercentage`, `101`, `-1`, `True`, `"0"`, `float("nan")`, a reset before `received`, a reset beyond `received + limit.MAX_PAUSE`, a reset without a zone, `[]`.
  - `test_hints_are_a_monthly_meter`: remaining `0`, `37`, `0.5` and `100` give used `100`, `63`, `99` and `0`, with `duration is None` and `discrete is True`.
  - `test_reads_with_a_264_character_token`: `read_after_proof` passes the 264-character token as the secret, `args == ('opencode/2.6.7',)` and `module == 'runtime.plans.google.usage'`, and returns the parsed reading.
  - `test_child_sends_the_fixed_headers`: `child`'s `fetch_one` with a patched `HTTPSConnection` connects to `generativelanguage.googleapis.com`, calls `GET /v1alpha:getUsagePerUserQuota`, and sends the four headers with `User-Agent: opencode/2.6.7`.
  - `test_expired_or_missing_token_skips_without_backoff`: `expires = now_ms - 1`, then no `access`. Both give `None`, `request` is not called, and the attempts file does not exist.
  - `test_token_for_another_key_is_not_used`: a different `key` gives `None` and no request.
  - `test_refused_waits_a_day_then_a_timeout_waits_five_minutes`:
    1. `request` raises `ReadError('refused')`, and the call returns `None`.
    2. A call at `+301` s makes no request; a call at `+86401` s makes one.
    3. That second request returns `None` (a timeout), and a call at `+86401 + 301` s makes a request.
  - `test_bad_shape_counts_as_a_failure`: a 200 without `remainingPercentage` gives `None`. A call at `+61` s makes no request; one at `+301` s does.
  - `test_success_is_spaced_sixty_seconds`: after a good reading, a call at `+59` s makes no request and one at `+61` s does.
  - `test_short_deadline_skips`: under 2 s left gives no request and no attempts file.
  - `test_version_runs_once_per_binary_and_failures_are_not_cached`: two calls with an unchanged fake binary run `--version` once; touching its mtime runs it again; unparseable output gives `None`, and the next call runs it again.
  - `test_apply_pause_pauses_at_zero_and_releases_otherwise`: a reading at `0` gives `limit.status` `('quota', ...)`, and a later reading at `40` gives `(None, None)`.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_google_usage`. Expected: FAIL (`ModuleNotFoundError: runtime.plans.google.usage`).
- [ ] **Step 3: Implement** the module and `google_token`, and register the file in the three lists.
- [ ] **Step 4: Run** the full command through the queue. Expected: all pass.
- [ ] **Step 5: Commit** `feat: read the Google AI plan allowance from Google`.

### Task 5: Wire the reader into pick-driven proofs, ranking and the cooldown standard

**Files:**
- Modify: `runtime/accounts/opencode_account.py` (wiring only)
- Modify: `runtime/accounts/routing_observations.py` (`acquire_billing` passes `usage=True`)
- Modify: `tests/runtime/test_quota_cooldown.py` (Google becomes a real adapter; `EXEMPT = {}`)
- Modify: `docs/development.md` ("Quota cooldowns for every plan"; "Google AI Ultra plan: what is known")
- Test: `tests/runtime/test_google_usage.py` (wiring tests), `tests/runtime/test_quota_cooldown.py`

**Interfaces:**
- Consumes: `google_usage.read_after_proof`, `stored`, `apply_pause` and `parse` (Task 4); `google_limit.status` (existing).
- `refresh(..., usage: bool = False)`: passes `usage` to `_record`. Only `LocalSource.acquire_billing` passes `True`, and `limit._account_record` keeps the default.
- In `_record`, after the account `publish` succeeds, when `name == 'google' and usage`, inside its own `try ... except Exception: pass`:
  1. `reading = google_usage.read_after_proof(settings_path, rows, key, command=command, environ=environ, deadline=deadline)`.
  2. When there is a reading, one `_transition(settings_path, 'google', step)` where `step` raises `ValueError` unless `continuity._proved(part, key) == generation`, and writes `google_usage=google_usage.stored(part.get('google_usage'), key, generation, reading)`.
  3. After that write succeeds, `google_usage.apply_pause(Path(settings_path).parent, (key, generation), reading, verify=lambda: google_limit._still_proved(settings_path, (key, generation)))`.
- `_storable`: sanitise `part['google_usage']` with `usage_balance.storable_ranking`, as for `go_quota`.
- `ranking_meters`, for `name == 'google'`: returns `usage_balance.batch_meters(part['google_usage']['ranking'], now=now, keep=lambda k: k == 'monthly')` when its key and generation match the record. Drops a hint whose `reset_at` fails `google_usage.parse`'s horizon against its `latest`.

- [ ] **Step 1: Write the failing tests:**
  - In `tests/runtime/test_quota_cooldown.py`, add `Plans.google(at, percent, reset, previous)` and run it under `mock.patch("time.time", return_value=at)`, as the ChatGPT adapter does:
    - `reset is None` calls `google.record(self.state, at, kind='quota', observed_at_ms=at * 1000, event_id=secrets.token_hex(16), binding=BINDING)`.
    - Otherwise it builds `reading = google_usage.parse(dict(remainingPercentage=100 - percent, resetTime=stamp(reset)), at, at)` and calls `google_usage.apply_pause(self.state, BINDING, reading)`.
    - It returns `self.state`.
    - Add `"opencode-google-subscription": ("google", lambda s, at: google.status(s, at, binding=BINDING)[0] == "quota")` to `BLOCKED`.
  - In `tests/runtime/test_google_usage.py`, use the `ReaderTest` harness pattern from `tests/runtime/test_readers.py:69-140` (fake credential answers). Patch `google_usage.opencode_version` to return `"2.6.7"` and `https_reader.request` to return a reply. Use a Google row that carries `access` and `expires`.
    - `test_pick_proof_stores_a_reading_and_ranking_uses_it`: `refresh(families=('google',), usage=True)` at remaining `37` gives `ranking_meters` with `monthly.used_percent == 63`.
    - `test_limit_event_proof_does_not_read`: `refresh(families=('google',))` (no `usage`) never calls `request`.
    - `test_pick_proof_at_zero_pauses_google_routes`: remaining `0` gives `_quota_gate(settings, route, now)` `== ('quota_exhausted', reset_at - now)`.
    - `test_failed_or_refused_read_keeps_the_proof`: `request` raising `OSError`, then `ReadError('refused')`, still gives `refresh(...)['state'] == 'stored'`, a proved `_account(settings, 'google', now)`, and `billing_fact` unchanged.
    - `test_rotated_account_drops_the_reading_and_the_pause`: patch `google_limit._still_proved` to return False and make `continuity._proved` disagree at publish. Then no `google_usage` is stored and `google_limit.status` is `(None, None)`.
    - `test_token_is_never_stored_or_passed_outside_stdin`: after a read, the token string appears in no file under the state folder, in no `Popen` argv and in no env value. Only the `request` secret argument carries it.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_quota_cooldown tests.runtime.test_google_usage`. Expected: FAIL (Google missing from `BLOCKED`; `refresh` has no `usage` parameter).
- [ ] **Step 3: Implement** the wiring. Update `docs/development.md`:
  - The cooldown paragraph: Google uses its limit events and a reading; a reading releases only its own pauses.
  - "Google AI Ultra plan: what is known": the observed 24 December shapes (no token, no account data) and the 24-hour refusal backoff.
  - Confirm `wc -l runtime/accounts/opencode_account.py` is at most 1000.
- [ ] **Step 4: Run** the full command through the queue. It touches a shipped module near the cap and its callers. Expected: all pass.
- [ ] **Step 5: Commit** `feat: rank and pause Google AI plan routes from the allowance reading`.

## Follow-ups (not in this plan)

- Split `tests/runtime/test_readers.py` (3,908 lines; target 1,000).
- Split `runtime/accounts/opencode_account.py` (902 lines; target 600).
- `runtime/https_reader.py` imports two validators from `accounts.continuity` and `selection.routing`; accepted for now.
- If Google retires the endpoint after 9 January 2027, remove the Google reader (spec, "Removal").
