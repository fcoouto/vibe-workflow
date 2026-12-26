# Codex Fallback Discovery and Recheck Failure Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically fall back across distinct `codex` executables (including macOS `ChatGPT.app`'s bundled binary) within the existing 5 s timeout, and record/surface fixed-code Codex recheck failure reasons on active ChatGPT pauses.

**Architecture:** `runtime/plans/chatgpt/codex.py` discovers up to 3 distinct executable `codex` candidates (PATH plus a trust-checked macOS `ChatGPT.app` fallback when `HOME` matches `pwd.getpwuid`), splits the shared `timeout` evenly across remaining candidates for both `read_reset` and `read_windows`, and reports fixed error codes via an optional `diagnostics` dict without changing return values. `runtime/accounts/opencode_account.py` persists `chatgpt_usage.error` (allowing failure-only writes past `deadline` when not cancelled), `runtime/plans/chatgpt/limit.py` attaches `recheck_error` to `diagnostic()` only while the pause is active and the failure is relevant, and `src/council.js` + `index.js` allowlist and render the error with a per-error session dedup key.

**Tech Stack:** Python 3.11+ standard library (`unittest`), Node.js 22+ ESM (`node:test`, `node:assert/strict`). No new dependencies and no new shipped files (`package.json` and `scripts/manifest.py` stay unchanged).

**Spec:** `docs/superpowers/specs/2026-12-26-codex-fallback-diagnostics-design.md`

## Global Constraints

- Standard library only (Python 3.11+ and Node ESM; zero new dependencies).
- Never open `~/.codex/auth.json`; `codex app-server` remains the sole reader.
- Never change `vibe-prepare-my-workspace` or injected system notes.
- Never weaken fail-closed pause rules: a failed or timed-out recheck never releases or shortens an active pause.
- Never emit raw stderr, file paths, or OS error strings in diagnostics: only fixed allowlisted codes in `codex.ERRORS`.
- Preserve `read_windows` and `read_reset` return shapes and mock compatibility (`return_value=(meters, quota)` and `side_effect=lambda **kwargs: (meters, quota)`).
- Keep healthy-path `chatgpt_cooldown` payloads and `failureAdvice` output/dedup keys byte-for-byte identical when no failure occurred.
- Layout health: `runtime/accounts/opencode_account.py` (904 lines), `index.js` (1236 lines), `tests/runtime/test_readers.py` (3910 lines), `tests/runtime/test_selector.py` (2924 lines), and `tests/plugin/plugin.test.js` (4722 lines) already exceed caps. Keep only thin wiring in `opencode_account.py` and `index.js`; place new runtime logic in `codex.py` (186 lines) and `limit.py` (237 lines), new JS logic in `src/council.js` (220 lines), and new tests in `tests/runtime/test_chatgpt_limit.py` (540 lines), `tests/runtime/test_chatgpt_recheck_diagnostics.py` (new), `tests/plugin/council.test.js` (439 lines), and `tests/plugin/chatgpt-cooldown-notice.test.js` (new). Flag `opencode_account.py` and `index.js` for a separate follow-up split.

## Review Focus

1. **Zero or negative remaining budget after candidate 1 stops:** When candidate 1 exhausts the total `timeout` (including `_stop()` grace), candidate 2 must not spawn with a non-positive timeout and `diagnostics['error']` must stay `'codex_timeout'` (pinned in Task 1).
2. **Broken symlink, directory, or non-executable `codex` earlier on `PATH`:** Discovery skips non-executable entries, directories, and dangling symlinks without crashing or consuming one of the `MAX_CANDIDATES = 3` slots (pinned in Task 1).
3. **Symlinked `ChatGPT.app` or writable intermediate parent dir inside the bundle:** `_trusted_fallback` rejects a symlinked `ChatGPT.app`, an intermediate symlink escaping the bundle, or a group/world-writable intermediate dir even when the leaf binary is `0755` (pinned in Task 1).
4. **Synchronous `paused=True` timeout with concurrent cancellation or late positive meters:** Failure-only publication past `deadline` must still abort when `cancelled()` is `True`, and positive `meters` must still abort past `deadline` (pinned in Task 2).
5. **Python/JS `ERRORS` drift and untrusted `recheck_error` in `index.js`:** A parity test pins `src/council.js`'s `RECHECK_ERRORS` equal to `runtime.plans.chatgpt.codex.ERRORS`, and `index.js` `failureAdvice` ignores unknown `recheck_error` strings without leaking them or altering the dedup key (pinned in Task 3).

---

### Task 1: Codex fallback candidate discovery, timeout split, and fixed error diagnostics

**Files:**
- Modify: `runtime/plans/chatgpt/codex.py`
- Test: `tests/runtime/test_chatgpt_limit.py`

**Interfaces:**
- Produces in `runtime/plans/chatgpt/codex.py`:
  - `MAX_CANDIDATES = 3`
  - `MACOS_BUNDLE_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'`
  - `ERRORS = frozenset({'codex_unavailable', 'codex_home_invalid', 'codex_timeout', 'codex_exited', 'codex_protocol_invalid', 'codex_protocol_error', 'codex_protocol_unexpected'})`
  - `_same_user_home(environ) -> bool`
  - `_trusted_fallback(path, *, app_root='/Applications/ChatGPT.app') -> bool`
  - `_commands(environ) -> list[list[str]]` (replaces `_command`; returns `[[path, 'app-server'], ...]`, raises `lifecycle.ReadError('codex_unavailable')` if empty)
  - `read_reset(*, now, timeout=TIMEOUT, environ=None, command=None) -> int | None` (now uses fallback loop and shared budget when `command is None`)
  - `read_windows(*, timeout=TIMEOUT, environ=None, command=None, quota=False, diagnostics=None)` (unchanged return value; sets `diagnostics['error']` to a code in `ERRORS` on failure when `type(diagnostics) is dict`, untouched on protocol success or `VCW_TEST_HOME` refusal)

- [ ] **Step 1: Write failing tests in `tests/runtime/test_chatgpt_limit.py`**

Add tests to `tests/runtime/test_chatgpt_limit.py` covering:
- `test_path_fallback_hanging_first_binary_uses_second_within_budget`: two `PATH` dirs; first `codex` sleeps 60 s, second returns a valid weekly `0%` meter (`read_windows`) and a valid reset (`read_reset`). With `timeout=2.0`, both succeed in under `2.5` s, `diagnostics` stays `{}`, and `earliest` is stamped at or after the second binary started (not before candidate 1 hung).
- `test_path_fallback_fast_exit_leaves_remaining_budget_for_next`: first `codex` exits `1` immediately, second sleeps `0.4` s then answers; with `timeout=1.0`, `read_windows` succeeds.
- `test_discovery_deduplicates_realpath_skips_invalid_and_caps_at_three`: `PATH` contains (a) a directory named `codex`, (b) a dangling symlink named `codex`, (c) a non-executable file named `codex`, (d) two symlink aliases pointing to the same exiting binary, (e) a second exiting binary, (f) a third exiting binary, (g) a fourth working binary. Verify only 3 distinct candidates are tried (fourth is never entered) and `diagnostics == {'error': 'codex_exited'}`.
- `test_zero_remaining_budget_does_not_spawn_second_candidate`: candidate 1 hangs past the total `timeout` (e.g. `timeout=0.4` where `_stop()` consumes remaining budget before candidate 2); verify candidate 2's marker file is never created and `diagnostics == {'error': 'codex_timeout'}`.
- `test_explicit_command_skips_fallback_and_vcw_test_home_refuses_cleanly`: passing `command=[exiting_bin]` with a working `codex` on `PATH` does not fall back (`diagnostics == {'error': 'codex_exited'}`); setting `VCW_TEST_HOME` returns `{}` and leaves `diagnostics == {}`.
- `test_protocol_success_with_empty_meters_does_not_fall_back`: candidate 1 returns valid JSON-RPC `{"rateLimits": {}}` (no `codex` limitId), candidate 2 is working; verify candidate 2 is never entered and `diagnostics == {}`.
- `test_macos_bundle_fallback_trust_and_home_guard`:
  - `_trusted_fallback` accepts a real directory tree under `app_root` (`0755` dirs, `0755` regular file owned by current uid);
  - rejects symlinked `app_root`, symlinked intermediate directory escaping `app_root`, group-writable (`0o775`) or world-writable (`0o777`) intermediate dir, group/world-writable binary, symlink binary, and wrong `st_uid` (via `mock.patch('os.lstat', ...)` or mocked `getuid`);
  - `_commands` appends `MACOS_BUNDLE_CODEX` only when `sys.platform == 'darwin'` and `_same_user_home(environ)` is `True` (patched `pwd.getpwuid` matching `HOME`), and omits it when `HOME` points to a temp dir or is absent, or when `sys.platform != 'darwin'`.
- `test_read_windows_diagnostics_records_fixed_error_codes`: test each failure mode (`codex_unavailable` with empty `PATH`, `codex_home_invalid` with relative `CODEX_HOME` before trying candidates, `codex_timeout`, `codex_exited`, `codex_protocol_invalid`, `codex_protocol_error`, `codex_protocol_unexpected`) populates `diagnostics['error']` with the exact code in `codex_reset.ERRORS`.

- [ ] **Step 2: Run the new tests to verify they fail**

Run: `python3 -B -m unittest -v tests.runtime.test_chatgpt_limit`
Expected: FAIL (`AttributeError` / assertion failures for `ERRORS`, `diagnostics`, `_trusted_fallback`, `_commands`).

- [ ] **Step 3: Implement fallback discovery, timeout split, and `diagnostics` in `runtime/plans/chatgpt/codex.py`**

Implement in `runtime/plans/chatgpt/codex.py`:
- Import `pwd` and `stat`.
- Define `MAX_CANDIDATES = 3`, `MACOS_BUNDLE_CODEX`, and `ERRORS`.
- Add `_same_user_home(environ)`: return `False` unless `HOME` is a non-empty absolute `str`; resolve `os.path.realpath(home)` and compare with `os.path.realpath(pwd.getpwuid(os.getuid()).pw_dir)` (catch `(OSError, KeyError)` -> `False`).
- Add `_trusted_fallback(path, *, app_root='/Applications/ChatGPT.app')`:
  - Verify `app_root` is a real directory (`lstat`, not symlink, `S_ISDIR`, `st_uid in (0, uid)`, `st_mode & 0o022 == 0`).
  - Resolve `real_root = os.path.realpath(app_root)` and `real_path = os.path.realpath(path)`; require `real_path.startswith(real_root + os.sep)`.
  - Walk every path component strictly below `app_root` up to the binary's parent: `lstat` each, require `st_uid in (0, uid)` and `st_mode & 0o022 == 0`; if symlink, require its `realpath` stays inside `real_root + os.sep`; require `S_ISDIR` on resolved dir.
  - On `path` itself: `lstat` must be `S_ISREG` (not symlink), `st_uid in (0, uid)`, `st_mode & 0o022 == 0`, and `os.access(path, os.X_OK)`.
  - Any `OSError` / `ValueError` returns `False`.
- Replace `_command(environ)` with `_commands(environ)`:
  - Collect from `lifecycle._absolute_path(environ.get('PATH')).split(':')`: keep `candidate` when `os.path.isfile(candidate)` and `os.access(candidate, os.X_OK)`.
  - If `sys.platform == 'darwin'` and `_same_user_home(environ)` and `_trusted_fallback(MACOS_BUNDLE_CODEX)`: include `MACOS_BUNDLE_CODEX`.
  - Deduplicate by `os.path.realpath(candidate)` (catching `OSError` to skip broken entries), keeping first-seen order and capping at `MAX_CANDIDATES`.
  - Raise `lifecycle.ReadError('codex_unavailable')` if empty.
- Add a shared `_run_candidates(candidates, env, timeout, *, guarded=False)` helper:
  - `overall = time.monotonic() + timeout`, `last_error = None`.
  - Loop `for index, cmd in enumerate(candidates)`:
    - `remaining = overall - time.monotonic()`.
    - If `remaining <= 0`: raise `lifecycle.ReadError(last_error or 'codex_timeout')`.
    - `share = remaining / (len(candidates) - index)`.
    - Build `target = [sys.executable, '-I', '-B', '-S', '-c', GUARD, repr(share + lifecycle.STOP_GRACE), *cmd]` when `guarded` else `cmd`.
    - Stamp `started = math.floor(time.time())`.
    - Run `_exchange(target, env, share)` and return `(result, started, math.ceil(time.time()))`.
    - Catch `lifecycle.ReadError` (keep message if in `ERRORS` else `'codex_unavailable'`) and `(OSError, subprocess.SubprocessError)` (map to `'codex_unavailable'`) into `last_error`, then continue to next candidate.
  - After the loop, raise `lifecycle.ReadError(last_error or 'codex_unavailable')`.
- Update `read_reset` and `read_windows` to validate `_env(environ)` once, resolve `candidates = [command] if command is not None else _commands(environ)`, and call `_run_candidates(...)`.
- In `read_windows(..., diagnostics=None)`: on `lifecycle.ReadError as error`, if `type(diagnostics) is dict`: set `diagnostics['error'] = str(error) if str(error) in ERRORS else 'codex_unavailable'`; on `(OSError, ValueError, RecursionError, subprocess.SubprocessError)`: set `diagnostics['error'] = 'codex_unavailable'` if `type(diagnostics) is dict` and `'error' not in diagnostics`. Never set `diagnostics['error']` when `VCW_TEST_HOME` is set or when `_run_candidates` returns a JSON-RPC result.

- [ ] **Step 4: Run affected Python tests to verify Task 1 passes**

Run: `python3 -B -m unittest -v tests.runtime.test_chatgpt_limit tests.runtime.test_select_cli`
Expected: PASS (including `UsageRefreshCliTest` on macOS, proving the `HOME` guard keeps isolated subprocess tests from escaping to `/Applications/ChatGPT.app`).

- [ ] **Step 5: Commit Task 1**

```bash
git add runtime/plans/chatgpt/codex.py tests/runtime/test_chatgpt_limit.py
git commit -m "feat(codex): add fallback binary discovery, timeout split, and fixed error diagnostics"
```

---

### Task 2: Persist `chatgpt_usage.error` and surface active-pause `recheck_error` diagnostics

**Files:**
- Modify: `runtime/plans/chatgpt/limit.py`
- Modify: `runtime/accounts/opencode_account.py` (thin wiring only; file is 904 lines, above 600-line cap)
- Modify: `runtime/accounts/routing_observations.py`
- Create: `tests/runtime/test_chatgpt_recheck_diagnostics.py`

**Interfaces:**
- Consumes from Task 1: `codex_reset.ERRORS`, `codex_reset.read_windows(..., diagnostics=diag)`.
- Produces:
  - `runtime/accounts/opencode_account.py`:
    - `refresh_chatgpt_usage`: passes `diagnostics=diag` to `codex_reset.read_windows`; on failure (`not meters`), permits `publish` and `verify` past `deadline` while still enforcing `not cancelled()`, `block=False`, `_billable(...)`, and start watermark, and writes `error` when `diag.get('error') in codex_reset.ERRORS`; on success (`meters` non-empty), omits `error`.
    - `_storable_usage`: in its damaged-record recovery branch only, preserves `error` when `usage.get('error') in codex_reset.ERRORS`.
    - `chatgpt_recheck_failure(settings_path, now, *, binding=None) -> tuple[str, int] | None`: returns `(error, attempt_at)` when the current proved account's `chatgpt_usage` has `ok is False`, `error in codex_reset.ERRORS`, and valid `attempt_at` (`finished` if int and `>= started`, else `started`), else `None`.
  - `runtime/plans/chatgpt/limit.py`:
    - `diagnostic(state_dir, now, *, binding=None, recheck_failure=None, cooldown=900) -> dict`: attaches `detail['recheck_error'] = error` only when `(revision or value)['until'] > now`, `error in codex_reset.ERRORS`, `type(attempt_at) is int and attempt_at <= now`, `attempt_at >= revision['reference']['meter']['latest']` if `revision is not None`, and (`attempt_at >= value['marked_at']` or `now - attempt_at < cooldown`).
  - `runtime/accounts/routing_observations.py`:
    - `LocalSource.chatgpt_cooldown(now)` passes `recheck_failure=opencode_account.chatgpt_recheck_failure(self.settings_path, now, binding=binding)` and `cooldown=opencode_account.CHATGPT_COOLDOWN` to `chatgpt_limit.diagnostic(...)`.

- [ ] **Step 1: Write failing tests in `tests/runtime/test_chatgpt_recheck_diagnostics.py`**

Create `tests/runtime/test_chatgpt_recheck_diagnostics.py` covering:
- `test_failed_refresh_records_error_and_success_clears_it`: mock `read_windows` setting `diagnostics['error'] = 'codex_timeout'` and returning `({}, None)` -> `chatgpt_usage['error'] == 'codex_timeout'`, `chatgpt_recheck_failure` returns `('codex_timeout', finished)`; next successful read returning valid meters removes `error` and `chatgpt_recheck_failure` returns `None`.
- `test_paused_timeout_past_deadline_still_persists_failure_unless_cancelled`:
  - Call `recheck_chatgpt_limit` with a hanging fake `codex` (or mock advancing `time.monotonic()` past `deadline` and setting `diagnostics['error'] = 'codex_timeout'`, returning `({}, None)`): verify `chatgpt_usage` persists `finished` and `error == 'codex_timeout'`, and `chatgpt_cooldown` surfaces `recheck_error == 'codex_timeout'`.
  - Repeat with `cancelled` becoming `True` during `read_windows`: verify `publish` aborts and `error` is NOT written.
  - Repeat with positive `meters` returning past `deadline`: verify `publish` still aborts and does NOT release the pause.
- `test_diagnostic_scopes_recheck_error_to_active_pause_and_relevant_failures`:
  - Active pause + failure at `marked_at` -> includes `recheck_error`.
  - Active pause + failure 60 s before `marked_at` (still within `CHATGPT_COOLDOWN = 900`) -> includes `recheck_error`.
  - Active pause + failure 1200 s before `marked_at` (cooldown already expired before `now`) -> omits `recheck_error`.
  - Released pause (`revision['until'] <= now`) + subsequent failed refresh -> `diagnostic` keeps `source='codex'` and OMITS `recheck_error` (never leaks onto healthy selected picks).
  - Active revised pause (`revision['until'] > now`) + failure predating `revision['reference']['meter']['latest']` -> omits `recheck_error`.
  - Unknown/arbitrary error string (e.g. `'raw stderr path'`) -> ignored and omitted.
- `test_storable_usage_recovery_preserves_valid_error_and_drops_invalid`: damaged `chatgpt_usage` (with `NaN` in `ranking`) preserves `error='codex_timeout'` and drops `error='bogus'`; healthy `antigravity_usage` is unaffected.
- `test_selector_surfaces_recheck_error_on_paused_chatgpt_and_omits_when_healthy`: end-to-end `selector.select` / `LocalSource.chatgpt_cooldown` emits `chatgpt_cooldown['recheck_error'] == 'codex_timeout'` when ChatGPT is excluded for `quota_exhausted` after a failed recheck, and omits `recheck_error` when no recheck failed.

- [ ] **Step 2: Run the new tests to verify they fail**

Run: `python3 -B -m unittest -v tests.runtime.test_chatgpt_recheck_diagnostics`
Expected: FAIL (`AttributeError` / unexpected keyword `recheck_failure`).

- [ ] **Step 3: Implement `limit.py`, `opencode_account.py`, and `routing_observations.py` changes**

- In `runtime/plans/chatgpt/limit.py`:
  - Update `diagnostic(state_dir, now, *, binding=None, recheck_failure=None, cooldown=900)`:
    - Compute `effective = (revision or value)['until']`.
    - When `effective > now` and `isinstance(recheck_failure, tuple)` and `len(recheck_failure) == 2`:
      - Unpack `error, attempt_at = recheck_failure`.
      - Validate `error in codex_reset.ERRORS` and `type(attempt_at) is int` and `attempt_at <= now`.
      - Require `(revision is None or attempt_at >= revision['reference']['meter']['latest'])` and `(attempt_at >= value['marked_at'] or now - attempt_at < cooldown)`.
      - If valid, set `detail['recheck_error'] = error`.
- In `runtime/accounts/opencode_account.py` (minimal thin wiring only):
  - In `_storable_usage(usage)`: in the damaged-record recovery return dict, include `'error': usage['error']` when `usage.get('error') in codex_reset.ERRORS`.
  - In `refresh_chatgpt_usage`:
    - Create `diag = {}` and call `codex_reset.read_windows(environ=environ, command=command, timeout=timeout, quota=True, diagnostics=diag)`.
    - In `publish(part)`: check `if paused and (cancelled() or (meters and time.monotonic() >= deadline)): raise ValueError('deadline')`. When `not meters` and `diag.get('error') in codex_reset.ERRORS`, set `change['error'] = diag['error']`. (When `meters` is non-empty, `bound` has no `error`, so `change` omits `error`.)
    - In `verify(part)`: check `if _billable(part, int(time.time())) is None or cancelled() or (meters and time.monotonic() >= deadline): raise ValueError('deadline')`.
  - Add `chatgpt_recheck_failure(settings_path, now, *, binding=None)`:
    - Read `part = _part(observations._read(_store(settings_path)), 'chatgpt')`, find `record = _complete(part, now)` (if `binding is not None`, verify `(record['key'], record['generation']) == binding`), get `usage = _usage(part, record)`.
    - If `usage` has `ok is False`, `usage.get('error') in codex_reset.ERRORS`, and valid `started = usage.get('started')`: return `(usage['error'], finished if routing._amount(finished) and finished >= started else started)`. Else return `None`. Catch `(OSError, ValueError, TypeError)` -> `None`.
- In `runtime/accounts/routing_observations.py`:
  - In `LocalSource.chatgpt_cooldown(self, now)`: fetch `failure = opencode_account.chatgpt_recheck_failure(self.settings_path, now, binding=binding)` and pass `recheck_failure=failure, cooldown=opencode_account.CHATGPT_COOLDOWN` to `chatgpt_limit.diagnostic(...)`.

- [ ] **Step 4: Run affected Python tests to verify Task 2 passes**

Run: `python3 -B -m unittest -v tests.runtime.test_chatgpt_recheck_diagnostics tests.runtime.test_chatgpt_limit tests.runtime.test_chatgpt_reading_pause tests.runtime.test_readers tests.runtime.test_selector`
Expected: PASS (all existing mocks and assertions remain green).

- [ ] **Step 5: Commit Task 2**

```bash
git add runtime/plans/chatgpt/limit.py runtime/accounts/opencode_account.py runtime/accounts/routing_observations.py tests/runtime/test_chatgpt_recheck_diagnostics.py
git commit -m "feat(chatgpt): record recheck failure codes and surface them on active cooldown diagnostics"
```

---

### Task 3: Plugin allowlist, `failureAdvice` wording, and session dedup key

**Files:**
- Modify: `src/council.js`
- Modify: `index.js` (thin wiring only; file is 1236 lines, above 600-line cap)
- Modify: `tests/plugin/council.test.js`
- Create: `tests/plugin/chatgpt-cooldown-notice.test.js`

**Interfaces:**
- Consumes from Task 1 & 2: `chatgpt_cooldown.recheck_error` values from `codex.ERRORS`.
- Produces in `src/council.js`:
  - `export const RECHECK_ERRORS = new Set(["codex_unavailable", "codex_home_invalid", "codex_timeout", "codex_exited", "codex_protocol_invalid", "codex_protocol_error", "codex_protocol_unexpected"])`
  - `export function recheckAdvice(cooldown)` -> `{ keySuffix, note }`:
    - When `RECHECK_ERRORS.has(cooldown?.recheck_error)`:
      - `keySuffix = `_${cooldown.recheck_error}``
      - `note`:
        - `'codex_timeout'` -> `" Last Codex quota recheck timed out."`
        - `'codex_unavailable'` -> `" Codex CLI was unavailable for quota recheck."`
        - any other allowed code -> `` ` Last Codex quota recheck failed (${cooldown.recheck_error}).` ``
    - Otherwise returns `{ keySuffix: "", note: "" }`.
  - Updated `cooldownDetails(value)` in `src/council.js`: allows optional `recheck_error` only if `RECHECK_ERRORS.has(value.recheck_error)`; rejects malformed `recheck_error` by returning `{}` (matching `source`).
- Produces in `index.js`:
  - Imports `recheckAdvice` from `./src/council.js` (same import line).
  - In `failureAdvice(answer)`: calls `const extra = recheckAdvice(cooldown)` and returns `` [`${cause}_chatgpt_cooldown${extra.keySuffix}`, `${message} ChatGPT cooldown is estimated to end at ${until.toISOString()}. OpenCode has not verified quota recovery.${extra.note}`] ``.

- [ ] **Step 1: Write failing tests in `tests/plugin/council.test.js` and `tests/plugin/chatgpt-cooldown-notice.test.js`**

- In `tests/plugin/council.test.js`:
  - Extend cooldown forwarding tests to assert:
    - Each allowed `recheck_error` (e.g. `codex_timeout`, `codex_unavailable`, `codex_protocol_error`) is forwarded on `chatgpt_cooldown`.
    - An invalid `recheck_error` (e.g. `"raw stderr"`, `123`, `""`) causes `chatgpt_cooldown` to be dropped (`undefined`), matching invalid `source`/`recovery`.
    - `recheckAdvice` returns exact wording and `keySuffix` for `codex_timeout`, `codex_unavailable`, another allowed code (`codex_exited`), and `{ keySuffix: "", note: "" }` for missing/unknown values.
- Create `tests/plugin/chatgpt-cooldown-notice.test.js`:
  - Parity test: run `python3 -B -c "import json; from runtime.plans.chatgpt import codex; print(json.dumps(sorted(codex.ERRORS)))"` and assert exact equality with `[...RECHECK_ERRORS].sort()`.
  - End-to-end `index.js` `select` notice + dedup test (using a minimal echo selector fixture):
    1. First `no_selection` with plain `chatgpt_cooldown` (no `recheck_error`) -> emits plain notice without extra sentence.
    2. Second `no_selection` with same plain `chatgpt_cooldown` -> `notice: null` (deduped).
    3. Third `no_selection` with `chatgpt_cooldown` adding `recheck_error: "codex_timeout"` -> emits notice ONCE containing `"Last Codex quota recheck timed out."`.
    4. Fourth `no_selection` with same `recheck_error: "codex_timeout"` -> `notice: null` (deduped).
    5. Fifth `no_selection` with untrusted `recheck_error: "arbitrary_error"` -> treated as plain cooldown (ignored, deduped against plain key, arbitrary string never appears in `notice`).

- [ ] **Step 2: Run the new Node tests to verify they fail**

Run: `node --test --test-timeout=120000 tests/plugin/council.test.js tests/plugin/chatgpt-cooldown-notice.test.js`
Expected: FAIL (`RECHECK_ERRORS` / `recheckAdvice` missing, `recheck_error` dropped).

- [ ] **Step 3: Implement `src/council.js` and thin wiring in `index.js`**

- In `src/council.js`:
  - Export `RECHECK_ERRORS` and `recheckAdvice(cooldown)`.
  - Update `cooldownDetails(value)` to validate `value.recheck_error === undefined || RECHECK_ERRORS.has(value.recheck_error)` and copy `cooldown.recheck_error = value.recheck_error` when present.
- In `index.js`:
  - Add `recheckAdvice` to the existing `import { createRoster, registerCouncil } from "./src/council.js"` line.
  - Wire `const extra = recheckAdvice(cooldown)` into `failureAdvice(answer)` (lines 202-205).

- [ ] **Step 4: Run affected Node tests to verify Task 3 passes**

Run: `node --test --test-timeout=120000 tests/plugin/council.test.js tests/plugin/chatgpt-cooldown-notice.test.js tests/plugin/plugin.test.js`
Expected: PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/council.js index.js tests/plugin/council.test.js tests/plugin/chatgpt-cooldown-notice.test.js
git commit -m "feat(plugin): allowlist and render ChatGPT recheck_error cooldown diagnostics"
```

---

### Final Verification (after Task 3)

1. **Queued full gate (unmodified, clean tree before/after):**
   - `python3 -B scripts/validate.py`
   - `python3 -B -m unittest discover -s tests -t .`
   - `node --test --test-timeout=120000 "tests/**/*.test.js"`
   - `python3 -B scripts/package.py --output <tmp-dist> && python3 -B scripts/validate.py --root <tmp-dist>`
   (Run via `run_queued.py` once after all tasks commit.)
2. **Live read-only verification (local, no live state mutation, no inference):**
   - With `/opt/homebrew/bin/codex` still quarantined, run `codex.read_windows(quota=True, diagnostics=diag)` against real `PATH`/`HOME` and verify fallback to `ChatGPT.app`'s bundled `codex` returns `0%` meters within 5 s with `diag == {}`.
   - Copy `~/.local/state/vibe-workflow/smart-router/chatgpt-limit.json` into a temp dir and verify `chatgpt_limit.revised_end(...)` releases the stale Dec 23 pause using the live fallback reading.
3. **Follow-up layout note:** Report current line counts of `runtime/accounts/opencode_account.py` (oversized > 600) and `index.js` (oversized > 600) and offer a separate follow-up split task.
