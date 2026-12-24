# Google AI Plan Usage Reader Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Read the Google AI plan's monthly allowance straight from Google, so `google-ai-plan` routes pause at 0% until the real reset and rank like other plans. Share Go's HTTPS transport and backoff to do it.

**Architecture:** A new shared `runtime/https_reader.py` holds the secret-on-stdin HTTPS child and the per-account attempt guard. Go becomes a thin user of it, with unchanged behavior. A new `runtime/plans/google/usage.py` reads `getUsagePerUserQuota` after the account proof Smart Router already runs. It turns the reply into a standard `monthly` ranking meter and into pauses through `runtime/plans/google/limit.py`.

**Tech Stack:** Python 3.11+ standard library only (`http.client`, `subprocess`, `json`), `unittest`.

**Spec:** `docs/superpowers/specs/2026-12-24-google-usage-reader-design.md`

**Tests:**
- Affected tier: `python3 -B -m unittest -v <test modules>` (each task names its modules).
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js"`.
- Where the full gate runs: `ci test` (`.github/workflows/check.yml`, job `test` on ubuntu-latest with Python 3.11 and 3.x). It runs once on the final tree when the branch is published; otherwise run it locally through the queue (`run_queued.py`).
- Expected full-run duration: unknown. Node tests have a 120-second per-test timeout. Python `unittest` has no per-test timeout.

## Global Constraints

- Host `generativelanguage.googleapis.com`, path `/v1alpha:getUsagePerUserQuota`, method `GET`. No redirects followed; a response with an `Age` header other than `0` is rejected.
- Headers: `Authorization: Bearer <token>`, `Accept: application/json`, `Cache-Control: no-cache, no-store`, `User-Agent: opencode/<running OpenCode version>`.
- The token lives only on the child's stdin. Never on argv, in the environment, in logs, in stored state or in an exception message. Never refreshed or written.
- Token from the active `google-ai-plan` row: `value.type == 'oauth'`, `value.methodID == 'google'`, `value.access` (observed 264 characters), `value.expires` integer epoch **milliseconds**. An expired or missing token skips the read, and a skip is not a failure.
- Reply: `remainingPercentage` a finite number in 0..100 (observed integer, `0` present at exhaustion); `resetTime` RFC 3339 with zone, in the future, at most `limit.MAX_PAUSE` ahead. Missing `remainingPercentage` means no reading, never 0%. `modelUsages` is ignored.
- 401, 403 or 404: no change to billing, routing or the account record; a 24-hour (`86400` s) backoff for that account. Other failures: `processes.FAILURE_BACKOFF` (300 s). Spacing after success: 60 s.
- A Google read runs only after `_record` publishes a Google account, outside the account write lock, with its own timeout bounded by the remaining refresh deadline. With under 2 s left it is skipped.
- Release rules: a reading with allowance left, started strictly after the active pause's evidence, clears only a pause with source `reading`. A live HTTP 200 still clears any pause. Limit-event and `ineligible` pauses are never released by a reading.
- Go's existing tests pass unchanged. Every new shipped file goes in `package.json` `files`, `scripts/manifest.py` `RUNTIME` and the expected list in `tests/tooling/test_package.py`.
- `runtime/accounts/opencode_account.py` (999 lines) and `tests/runtime/test_readers.py` (3,908 lines) get only minimal wiring and no new tests. New tests go in new files.

## Execution Strategy

Use `subagent-driven-development`, with a fresh reviewer per task. This is security-sensitive code (OAuth token handling, a shared transport), so an independent check before each next task is worth its cost.

- **Stream A (transport):** Task 1, then Task 3, then Task 4.
- **Stream B (pause store):** Task 2, with exclusive writes to `runtime/plans/google/limit.py` and `tests/runtime/test_google_limit.py`.
- Peak overlap is 2: Tasks 1 and 2 can run together. Task 3 needs Task 1. Task 4 needs Tasks 2 and 3.
- Shared resource owners: Task 1 owns `package.json`, `scripts/manifest.py` and `tests/tooling/test_package.py` until it is merged; Task 3 edits them afterwards.
- Integration order: 1 and 2 (either order), then 3, then 4.

## Review Focus

1. **Token longer than Go's 256-character cap.** The observed token is 264 characters. Expect a read, not a silent skip. Pinned in Task 1 (`max_secret` parameter) and Task 3 (`test_reads_with_a_264_character_token`).
2. **Broken import in the shared child.** The child discards stderr, so a wrong boot path fails silently as "no reading". Expect a test failure. Pinned in Task 1 (`test_real_child_boots_and_returns_the_body`).
3. **A reading lengthens a limit-event pause, then a newer reading shows allowance.** Expect the pause to become a `reading` pause on lengthening and to be released by the newer reading (rule 3, then rule 4). Pinned in Task 2 (`test_lengthened_event_pause_becomes_a_reading_pause`).
4. **A stale reading after a 200 clear.** A reading started before the clear tombstone must not re-pause. Pinned in Task 2 (`test_reading_older_than_a_clear_is_ignored`).
5. **The credential row rotates between the proof and the token read.** The token must belong to the row that proved the stored key, or no read runs. Pinned in Task 3 (`test_token_from_another_row_is_not_used`).

---

### Task 1: Shared HTTPS reader and attempt guard; Go uses it

**Files:**
- Create: `runtime/https_reader.py`
- Modify: `runtime/plans/go/usage.py` (keep `http_usage`, `child`, `request`, `guard`, `refused`, `_attempts` as thin wrappers)
- Modify: `package.json` (add `"runtime/https_reader.py"` after `"runtime/processes.py"`), `scripts/manifest.py` (`"https_reader"` in `RUNTIME`), `tests/tooling/test_package.py` (expected list)
- Test: `tests/runtime/test_https_reader.py` (new)

**Interfaces:**
- Produces, in `runtime/https_reader.py`:
  - `REFUSED = 3` (child exit code); `MAX_ACCOUNTS = 8`
  - `fetch(host: str, path: str, headers: dict, timeout: float, *, max_body: int, refused: tuple[int, ...]) -> bytes | None`: raises `processes.ReadError('refused')` on a status in `refused`. Otherwise Go's current `http_usage` rules: `Age` header, non-200, body cap, `response.length`.
  - `serve(fetch_one: Callable[[str, float], bytes | None], timeout: float, *, max_secret: int) -> int`: reads at most `max_secret + 1` ASCII bytes from stdin, writes the body to stdout, returns `REFUSED` on `ReadError`, else `0`.
  - `request(secret: str, deadline: float, *, env: dict, module: str, args: tuple[str, ...] = (), max_secret: int, max_body: int, cancelled=lambda: False) -> dict | None`: boots `from <module> import child; sys.exit(child(float(sys.argv[2]), *sys.argv[3:]))` with `-I -B`, the repo root from `Path(__file__).resolve().parents[1]`, `cwd='/'` and stderr discarded. Raises `processes.ReadError('refused')` on exit `REFUSED`. Same guards as Go's `request` today: `VCW_TEST_HOME`, ASCII, no whitespace, length ≤ `max_secret`, deadline, cancellation and kill. Decodes JSON and rejects duplicate keys.
  - `attempts(path: Path) -> tuple[dict, bool]` and `refused(path: Path, key: str) -> bool`: Go's `_attempts` and `refused` with a path parameter.
  - `guard(path: Path, lock: str, key: str, deadline: float, *, cancelled, spacing: int, refused_backoff: int | None = None)`: a context manager yielding `None` or `reserve`, exactly Go's `guard`. When `refused_backoff` is set, an entry with `refused=True` waits `refused_backoff` instead of `FAILURE_BACKOFF`.
- Go wrappers keep their names and signatures. `request` maps `ReadError('refused')` to `ReadError('opencode_go_unsupported')`. `max_secret = routing.MAX_ID` and Go's `MAX_BODY` stay as today.

- [ ] **Step 1: Write the failing tests** in `tests/runtime/test_https_reader.py`:
  - `test_real_child_boots_and_returns_the_body`: run `https_reader.request` with `module='tests.runtime.https_child_stub'`. Clear `VCW_TEST_HOME` for this call only (`mock.patch.dict(os.environ, {"VCW_TEST_HOME": ""})`, as `test_readers.py:885` does). The stub is a small test helper module whose `child(timeout, *args)` calls `https_reader.serve` with a `fetch_one` that returns `b'{"ok": 1}'` when the secret is `"S" * 264`. Assert the result is `{"ok": 1}` with `max_secret=4096`.
  - `test_secret_over_the_cap_is_never_sent`: `max_secret=256` with a 257-character secret returns `None` and `Popen` is not called.
  - `test_refused_exit_raises_refused`: the stub child returns `REFUSED`; assert `ReadError` with `str(error) == 'refused'`.
  - `test_guard_refused_backoff_waits_a_day`: after a reservation that calls `refuse()` and never `finish`, a second `guard(..., refused_backoff=86400)` at `+301` s yields `None`, and at `+86401` s yields a reserve.
  - `test_fetch_maps_listed_statuses_to_refused`: with a patched `http.client.HTTPSConnection`, status 404 and `refused=(401, 403, 404)` raises `ReadError('refused')`; status 500 returns `None`.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_https_reader`. Expected: FAIL (`ModuleNotFoundError: runtime.https_reader`).
- [ ] **Step 3: Implement `runtime/https_reader.py`** by moving the generic bodies out of `runtime/plans/go/usage.py`. Then reduce the Go functions to wrappers that pass `host='opencode.ai'`, `path='/inference/go/v1/usage'`, Go's headers, `refused=(401, 403)`, `ATTEMPTS`, `LOCK`, `SPACING`, `max_secret=routing.MAX_ID` and `MAX_BODY`. Add `tests/runtime/https_child_stub.py`. Register `https_reader` in the three lists.
- [ ] **Step 4: Run** the full command through the queue: `python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1798040725501/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 60 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js"'`. Expected: all pass, with `tests.runtime.test_readers` unchanged. This task edits the package lists, so it runs the full command.
- [ ] **Step 5: Commit** `refactor: share the stdin-secret HTTPS reader and attempt guard`.

### Task 2: Google pause store accepts readings

**Files:**
- Modify: `runtime/plans/google/limit.py`
- Test: `tests/runtime/test_google_limit.py`

**Interfaces:**
- Produces:
  - `PAIRS` gains `('quota', 'reading')`. In `_stored`, source `reading` uses the same span bounds as `google` (`MIN_RESET <= span <= MAX_PAUSE`).
  - `from_reading(state_dir: Path, now: int | None, *, binding, observed_at_ms: int, reset_at: int, event_id: str) -> dict | None`: an exhausted reading.
    - A stored record for the same binding with `observed_at_ms >=` this one, or the same event, is returned unchanged. This covers a clear tombstone too.
    - An active `quota` pause with `until >= reset_at` keeps its deadline and source, and only takes the newer `observed_at_ms` and `event_id`.
    - Otherwise it writes `kind='quota', source='reading', marked_at=observed_at_ms // 1000, until=reset_at`.
    - An active `ineligible` pause is returned unchanged.
    - A span outside `MIN_RESET..MAX_PAUSE` writes nothing and returns `None`.
  - `release_reading(state_dir: Path, now: int | None, *, binding, observed_at_ms: int, event_id: str) -> dict | None`: tombstones only an active pause with `source == 'reading'`, the same binding and `observed_at_ms > old['observed_at_ms']`. Returns the tombstone or `None`.

- [ ] **Step 1: Write the failing tests** in `tests/runtime/test_google_limit.py`:
  - `test_reading_pause_lasts_until_reset`: after `from_reading(..., reset_at=NOW + DAY)`, `status(...)` gives `('quota', DAY)` at `NOW` and `(None, None)` at `NOW + DAY`.
  - `test_reading_never_shortens_a_longer_pause`: a `record(kind='quota', retry_after_seconds=2 * DAY)`, then `from_reading(reset_at=NOW + DAY)` observed later, keeps `until == NOW + 2 * DAY` and source `google`.
  - `test_lengthened_event_pause_becomes_a_reading_pause`: a fallback `record` at `NOW`, then `from_reading(observed NOW + 120, reset_at=NOW + 2 * DAY)`, gives source `reading` and `until == NOW + 2 * DAY`. A later `release_reading(observed NOW + 240)` clears it.
  - `test_reading_releases_only_its_own_pauses`: `release_reading` returns `None` for active `google`, `fallback` and `ineligible` pauses.
  - `test_same_time_reading_releases_nothing`: `release_reading` with `observed_at_ms` equal to the pause's returns `None`.
  - `test_reading_older_than_a_clear_is_ignored`: `clear(observed NOW + 60)`, then `from_reading(observed NOW + 30)`, leaves `status` as `(None, None)`.
  - `test_reading_leaves_ineligible_alone`: an active `ineligible` pause, then `from_reading`, still gives `('ineligible', None)`.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_google_limit`. Expected: FAIL (`AttributeError: from_reading`).
- [ ] **Step 3: Implement** both functions in `runtime/plans/google/limit.py` under `_guarded`, reusing `_read(..., strict=True)`, `_active`, `_binding`, `_event` and `_observed`.
- [ ] **Step 4: Run** `python3 -B -m unittest -v tests.runtime.test_google_limit tests.runtime.test_quota_cooldown`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: let a Google allowance reading start, lengthen and release its own pauses`.

### Task 3: Google usage reader

**Files:**
- Create: `runtime/plans/google/usage.py`
- Modify: `runtime/accounts/opencode_credentials.py` (add `google_token`)
- Modify: `package.json` (`"runtime/plans/google/usage.py"` after `limit.py`), `scripts/manifest.py` (`"plans/google/usage"` after `"plans/google/limit"`), `tests/tooling/test_package.py` (expected list)
- Test: `tests/runtime/test_google_usage.py` (new)

**Interfaces:**
- Consumes: `https_reader.fetch`, `serve`, `request`, `guard` and `refused` (Task 1).
- Produces:
  - `opencode_credentials.google_token(rows, key: str) -> str | None`: the active row's `value.access` only when `google(rows) == key`, `access` is ASCII text, and `expires` is an int greater than now in milliseconds. Otherwise `None`. It never raises for a missing token. It still raises `ReadError` when `google(rows)` does.
  - In `runtime/plans/google/usage.py`:
    - `HOST`, `PATH`, `ATTEMPTS = 'google-usage-attempts.json'`, `LOCK = '.google-usage.lock'`, `SPACING = 60`, `REFUSED_BACKOFF = 86400`, `MAX_SECRET = 4096`, `MAX_BODY = 32 << 10`, `MIN_LEFT = 2.0`
    - `child(timeout: float, user_agent: str) -> int`
    - `opencode_version(command: list[str], env: dict, deadline: float, state_dir: Path) -> str | None`: runs `[*command, '--version']` at most once per binary. The result is cached in `state_dir / 'opencode-version.json'`, keyed by the binary's realpath, `st_size` and `st_mtime_ns`. Output must match `^opencode v?(\d+\.\d+\.\d+)\s*$`. On any failure it returns `None` and the read is skipped.
    - `parse(answer, started: int, received: int) -> dict | None`: returns `dict(remaining=<number>, reset_at=<int>, started=started, received=received)` under the Global Constraints rules.
    - `hints(reading: dict) -> dict`: `{'monthly': dict(used_percent=100 - math.floor(remaining) if remaining < 100 else 0, earliest=started, latest=received, reset_at=reset_at, duration=None, discrete=True)}`. Only an exact `0` remaining reads as `100` used; `0.5` remaining reads as `99`.
    - `read_after_proof(settings_path: Path, rows: list, key: str, *, command: list[str], environ: dict, deadline: float) -> dict | None`: returns a `parse` result or `None`. Order:
      1. `google_token`
      2. `MIN_LEFT` check
      3. `https_reader.guard(..., spacing=SPACING, refused_backoff=REFUSED_BACKOFF)`
      4. `opencode_version`
      5. `https_reader.request(..., module='runtime.plans.google.usage', args=('opencode/' + version,))`
      6. `parse`

      `ReadError('refused')` calls the guard's `refuse()` and returns `None`. A success calls `finish(started)`.
    - `stored(previous: dict | None, key: str, generation: str, reading: dict) -> dict`: the `google_usage` record `dict(key=..., generation=..., ranking=usage_balance.batch_after(...))`, built with `hints(reading)`.
    - `apply_pause(state_dir: Path, binding: tuple, reading: dict) -> None`: `limit.from_reading` when `remaining == 0`, else `limit.release_reading`, with `observed_at_ms = started * 1000` and a fresh `secrets.token_hex(16)`.

- [ ] **Step 1: Write the failing tests** in `tests/runtime/test_google_usage.py`, with a patched transport, a patched version reader and a temporary state folder:
  - `test_parse_accepts_the_observed_reply`: `{"remainingPercentage": 0, "resetTime": "2027-01-01T08:00:00Z", "modelUsages": [...]}` at a time before the reset gives `remaining == 0` and `reset_at == 1798790400`.
  - `test_parse_rejects_bad_shapes`, one subtest per row: a missing `remainingPercentage`, `101`, `-1`, `True`, `"0"`, `NaN`, a reset in the past, a reset beyond `limit.MAX_PAUSE`, a reset without a zone, and a non-object. Each gives `None`.
  - `test_hints_are_a_monthly_meter`: remaining `0`, `37` and `0.5` give used `100`, `63` and `99`. Also `duration is None` and `discrete is True`.
  - `test_reads_with_a_264_character_token`: `read_after_proof` passes the 264-character token to `https_reader.request` (patched) and returns the parsed reading. The request headers carry `User-Agent: opencode/2.6.7`.
  - `test_expired_or_missing_token_skips_without_backoff`: `expires` one millisecond in the past, then a missing `access`. Both give `None` with `request` not called, and the attempts file is not created.
  - `test_token_from_another_row_is_not_used`: rows whose active Google row proves a different `key` give `None` and no request.
  - `test_refused_waits_a_day_and_changes_nothing_else`: `request` raises `ReadError('refused')`. The result is `None`, a second call 301 s later makes no request, and the account record is untouched.
  - `test_short_deadline_skips`: under 2 s left gives no request and no attempts entry.
  - `test_version_runs_once_per_binary`: two calls with an unchanged binary run `--version` once. Touching the binary's mtime runs it again. Unparseable output gives `None`.
  - `test_apply_pause_pauses_at_zero_and_releases_otherwise`: a reading at `0` then `limit.status` gives `('quota', ...)`. A later reading at `40` gives `(None, None)`.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_google_usage`. Expected: FAIL (`ModuleNotFoundError: runtime.plans.google.usage`).
- [ ] **Step 3: Implement** `runtime/plans/google/usage.py` and `google_token`. `child` calls `https_reader.serve(lambda token, t: https_reader.fetch(HOST, PATH, headers, t, max_body=MAX_BODY, refused=(401, 403, 404)), timeout, max_secret=MAX_SECRET)`. Register the file in the three lists.
- [ ] **Step 4: Run** the full command through the queue, as in Task 1 Step 4, because this task edits the package lists. Expected: all pass.
- [ ] **Step 5: Commit** `feat: read the Google AI plan allowance from Google`.

### Task 4: Wire the reader into the account proof, ranking and the cooldown standard

**Files:**
- Modify: `runtime/accounts/opencode_account.py` (minimal wiring only)
- Modify: `tests/runtime/test_quota_cooldown.py` (Google becomes a real adapter; remove it from `EXEMPT`)
- Modify: `docs/development.md` ("Quota cooldowns for every plan" and "Google AI Ultra plan: what is known")
- Test: `tests/runtime/test_google_usage.py` (wiring tests), `tests/runtime/test_quota_cooldown.py`

**Interfaces:**
- Consumes: `google_usage.read_after_proof`, `stored`, `apply_pause` and `hints` (Task 3); `google_limit.from_reading` and `release_reading` (Task 2).
- Produces:
  - In `_record`, after the account `publish` succeeds for `name == 'google'`:
    1. `reading = google_usage.read_after_proof(...)`.
    2. When there is a reading, one `_transition(settings_path, 'google', ...)` writes `google_usage` only while `continuity._proved(part, key) == generation`.
    3. Then `google_usage.apply_pause(Path(settings_path).parent, (key, generation), reading)`.
    4. Any exception from these steps is swallowed. The account proof result never changes.
  - In `ranking_meters`, for `name == 'google'`: `usage_balance.batch_meters(...)` of `part['google_usage']['ranking']` when its key and generation match the record, with `keep=lambda k: k == 'monthly'`. Hints whose `reset_at` fails the Task 3 `parse` horizon are dropped.

- [ ] **Step 1: Write the failing tests:**
  - In `tests/runtime/test_quota_cooldown.py`: add `Plans.google(at, percent, reset, previous)`. With `reset is None`, it calls `google.record(kind='quota')` (event fallback). Otherwise it builds a reading via `google_usage.parse` with a mocked `time.time()` and calls `google_usage.apply_pause`. Add `"opencode-google-subscription": ("google", lambda s, at: google.status(s, at, binding=BINDING)[0] == "quota")` to `BLOCKED`. Set `EXEMPT = {}`. The four standard tests now include Google.
  - In `tests/runtime/test_google_usage.py`, using the `ReaderTest`-style harness (fake `opencode` credential answer, `VCW_TEST_HOME` cleared only around a patched `https_reader.request`):
    - `test_proof_stores_a_google_reading_and_ranking_uses_it`: after `refresh(families=('google',))` with a patched reply at remaining `37`, `ranking_meters` for the Google route returns `{'monthly': ...}` with `used_percent == 63`.
    - `test_proof_at_zero_pauses_google_routes`: remaining `0` gives `_quota_gate(...)[0] == 'quota_exhausted'`, with `retry_after` equal to `reset_at - now`.
    - `test_failed_read_keeps_the_proof`: `request` raising `OSError` still gives `refresh(...)['state'] == 'stored'`, and the account stays proved.
    - `test_rotated_account_drops_the_reading`: the account proof rotates between the read and the publish, so no `google_usage` is written.
- [ ] **Step 2: Run** `python3 -B -m unittest -v tests.runtime.test_quota_cooldown tests.runtime.test_google_usage`. Expected: FAIL (Google not in `BLOCKED` paths; no ranking meter).
- [ ] **Step 3: Implement** the wiring in `opencode_account.py`, keeping each call site to a few lines that call into `google_usage`. Update `docs/development.md`:
  - Replace "Google AI uses its limit events and has no usage reading" with the reading behavior and the release rules.
  - Replace "Google's own usage meter ... is unobserved" with the observed 24 December shapes (no token, no account data).
- [ ] **Step 4: Run** `python3 -B -m unittest -v tests.runtime.test_quota_cooldown tests.runtime.test_google_usage tests.runtime.test_readers tests.runtime.test_google_limit`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: rank and pause Google AI plan routes from the allowance reading`.

## Follow-ups (not in this plan)

- Split `runtime/accounts/opencode_account.py` (999 lines; target 600).
- Split `tests/runtime/test_readers.py` (3,908 lines; target 1,000).
- If Google retires the endpoint after 9 January 2027, remove the Google reader (see the spec's "Removal").
