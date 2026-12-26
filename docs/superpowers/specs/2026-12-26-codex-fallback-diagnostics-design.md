# Codex Fallback Discovery and Recheck Failure Diagnostics

## Intent and Why

On 26 December 2026, Smart Router kept blocking OpenAI/ChatGPT routes on a
three-day-old pause (`chatgpt-limit.json`, marked 23 December, `until` 26
December 23:46 CET) long after the weekly ChatGPT quota had rolled over to 0%
used.

Root cause:

1. `runtime/plans/chatgpt/codex.py` (`_command`) stops at the first executable
   `codex` on `PATH` (`/opt/homebrew/bin/codex`, a Homebrew cask binary with
   `com.apple.quarantine` set). That binary stalled inside `_dyld_start`, so
   every `codex app-server` read hit `codex_timeout`.
2. A second working binary already existed on the machine inside the signed
   macOS app bundle
   (`/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`),
   which answered `account/rateLimits/read` in `0.69s` and produced a reading
   that releases the stale pause immediately.
3. Both `codex.read_windows` and `opencode_account.refresh_chatgpt_usage`
   swallowed the `codex_timeout` failure silently, storing only `ok: false`
   with no reason. Sessions saw only an unverified cooldown with no indication
   that Codex quota rechecks were timing out.

A read-only spike ruled out reading ChatGPT usage directly with OpenCode's
`openai` OAuth token (`methodID: chatgpt-token-sharing`):
`GET https://chatgpt.com/backend-api/wham/usage` returned HTTP 401
(`rejected_by_access_enforcement` / `no_matching_rule`). Direct reading from
`~/.codex/auth.json` was rejected to preserve Smart Router's credential boundary
(and because `auth.json` cannot self-refresh or read Keychain-stored tokens).

## Goals

1. **Recover automatically when the first `codex` binary fails or hangs.** Try
   remaining distinct `codex` binaries on `PATH` and, on macOS, the trusted
   ChatGPT.app bundled Codex binary within the existing bounded timeout.
2. **Make failed quota rechecks visible.** Record the fixed failure reason on
   `chatgpt_usage` and surface it in `chatgpt_cooldown` diagnostics and
   `no_selection` advice when a pause cannot be verified.
3. **Preserve existing contracts.** Keep `read_windows` / `read_reset` return
   values, healthy-path `chatgpt_cooldown` fields, credential boundaries, and
   the 5-second total timeout ceiling unchanged.

## Non-Goals and Anti-Goals

- **No reading `~/.codex/auth.json`.** Smart Router never opens Codex's auth
  file directly; `codex app-server` remains the sole reader.
- **No `vibe-prepare-my-workspace` changes.** User explicitly excluded
  workspace-doctor changes; runtime recovery handles fresh Homebrew upgrades
  automatically.
- **No persisted binary cache or quarantine state.** No binary paths, mtimes,
  or `ctypes` `getxattr` checks on disk or in process.
- **No changes to injected system notes.** Only `chatgpt_cooldown` diagnostic
  payloads and `failureAdvice` messages on `no_selection` change.
- **No weakening of fail-closed pause rules.** A failed or timed-out recheck
  never releases or shortens an active pause.
- **No raw stderr, file paths, or OS error strings in diagnostics.** Only fixed
  allowlisted reason codes cross the state and plugin boundaries.

## Constraints

- **Standard library only** (Python 3.11+ and Node ESM; zero new dependencies).
- **Layout cap:** `runtime/accounts/opencode_account.py` is already 904 lines
  (over the 600-line target). Keep new logic in
  `runtime/plans/chatgpt/codex.py` (186 lines) and
  `runtime/plans/chatgpt/limit.py` (237 lines), with only thin wiring in
  `opencode_account.py` and `runtime/accounts/routing_observations.py`.
- **Backward compatibility for callers and test mocks:** Existing tests patch
  `opencode_account.codex_reset.read_windows` with `return_value=(meters, quota)`
  or `side_effect=lambda **kwargs: (meters, quota)`. `read_windows` must remain
  the function called by `refresh_chatgpt_usage` and keep returning
  `(meters, quota)` when `quota=True` (and `meters` when `quota=False`).
- **Healthy-path schema stability:** When the latest `chatgpt_usage` attempt did
  not fail (or no attempt exists), `chatgpt_cooldown` must emit the exact same
  keys as today (`estimated_until`, `recovery`, optional `source`).

## Approaches Considered

1. **Stateless timeout split (chosen):** Collect up to 3 distinct `codex`
   candidates (`PATH` matches in order, plus macOS `ChatGPT.app` bundled binary
   after trust checks). Split the existing `timeout` (default `5.0s`) evenly
   across remaining candidates (`remaining / remaining_count`). Record fixed
   `ReadError` codes on `chatgpt_usage` and surface optional `recheck_error`.
   - *Tradeoff:* Zero new persisted state and zero macOS `ctypes` code. While a
     quarantined binary remains first on `PATH`, each refresh (at most once per
     15 minutes, or on inline pause recheck) spends ~2.5 s timing out candidate
     1 before candidate 2 answers (~3.2 s total).
2. **Stateless timeout split + macOS `ctypes` quarantine demotion (rejected):**
   Check `com.apple.quarantine` via `ctypes` `getxattr` on macOS and move
   quarantined binaries to the end of the list.
   - *Tradeoff:* Avoids the ~2.5 s wait on quarantined casks, but adds macOS
     `ctypes` code for a narrow failure mode (non-quarantine hangs still split
     timeout).
3. **Persisted failed-binary demotion (rejected):** Store failed binary path +
   `(mtime, size)` in `opencode-account.json` to skip it during a cooldown.
   - *Tradeoff:* Adds persisted schema, invalidation edge cases, and a
     persisted-path trust boundary.

## Decided Design

### 1. Candidate Discovery and macOS Bundle Trust (`runtime/plans/chatgpt/codex.py`)

- Replace single-candidate `_command(environ)` with `_commands(environ)`:
  - Collect executable `codex` entries from every absolute directory in
    `lifecycle._absolute_path(environ.get('PATH')).split(':')` in order,
    checking `os.path.isfile(candidate)` and `os.access(candidate, os.X_OK)`.
  - On `sys.platform == 'darwin'`, append
    `MACOS_BUNDLE_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'`
    only when `_same_user_home(environ)` and `_trusted_fallback(MACOS_BUNDLE_CODEX)`
    both return `True`.
  - **`_same_user_home(environ)`** *(builder-check call)*: returns `True` only
    when `environ.get('HOME')` is a non-empty absolute path whose `realpath`
    equals `os.path.realpath(pwd.getpwuid(os.getuid()).pw_dir)`. This lets real
    macOS sessions fall back to ChatGPT.app while keeping isolated subprocess
    tests (such as `tests/runtime/test_select_cli.py`, which run with a
    temporary `HOME` and no `VCW_TEST_HOME`) from escaping to host apps or
    Keychain credentials, with zero new env-var switches.
  - Deduplicate candidates by `os.path.realpath(path)` preserving first-seen
    order, and cap at `MAX_CANDIDATES = 3`.
  - Raise `lifecycle.ReadError('codex_unavailable')` if no candidate survives.
- **`_trusted_fallback(path)`** verifies all of the following (any `OSError`
  returns `False`):
  - `os.path.realpath(path)` stays strictly inside
    `os.path.realpath('/Applications/ChatGPT.app') + os.sep` (no symlink
    escaping the app bundle).
  - `/Applications/ChatGPT.app` itself is a real directory (`not is_symlink`,
    `S_ISDIR`), owned by `0` (root) or `os.getuid()`, with `mode & 0o022 == 0`.
  - Every directory from `/Applications/ChatGPT.app` down to the binary's
    parent is owned by `0` or `os.getuid()` with `mode & 0o022 == 0` (and not a
    symlink escaping the bundle).
  - The binary itself (`os.lstat(path)`) is a regular file (`S_ISREG`, not a
    symlink), executable (`os.access(path, os.X_OK)`), owned by `0` or
    `os.getuid()`, with `mode & 0o022 == 0`.
  - Note: `/Applications` itself on macOS is `0775` (`root:admin`), so
    `_trusted_fallback` validates from `/Applications/ChatGPT.app` downward
    rather than rejecting `/Applications`'s `admin` group write bit.
- **Explicit `command` override:** When a caller passes `command=...` (e.g.,
  unit tests), run only `[command]` without scanning `PATH` or macOS fallbacks.
- **`VCW_TEST_HOME` guard:** Refuses immediately before discovery or process
  spawn, as today.

### 2. Bounded Timeout Split and Fallback Loop (`runtime/plans/chatgpt/codex.py`)

- Validate `_env(environ)` once before the candidate loop. An invalid
  `CODEX_HOME` (`codex_home_invalid`) fails immediately without trying
  candidates.
- Track one shared deadline `overall = time.monotonic() + timeout` across the
  candidate loop (used by both `read_reset` and `read_windows`):
  - For candidate `index` of `len(candidates)`:
    - `remaining = overall - time.monotonic()`. If `remaining <= 0`, stop and
      report the last error (`codex_timeout` if none recorded).
    - `share = remaining / (len(candidates) - index)`.
      - 1 candidate: gets full `remaining` (behavior unchanged).
      - 2 candidates with `timeout = 5.0`: candidate 1 gets `2.5s`; if it fails
        quickly (e.g., `codex_exited` in 50 ms), candidate 2 gets `~4.95s`; if
        candidate 1 times out, candidate 2 still gets `~2.2s`.
    - For `read_windows`, wrap each candidate in `GUARD` with
      `repr(share + lifecycle.STOP_GRACE)` and stamp
      `started = math.floor(time.time())` immediately before each attempt so
      the winning attempt's `earliest..latest` bounds only the exchange that
      answered.
  - **What triggers fallback:** `lifecycle.ReadError`, `OSError`, and
    `subprocess.SubprocessError` advance to the next candidate and record the
    attempt's fixed error code (mapping `OSError` / `SubprocessError` to
    `'codex_unavailable'`, and `ReadError` to its message when in `ERRORS` else
    `'codex_unavailable'`).
  - **What stops fallback:** A valid JSON-RPC response from `_exchange` stops
    the loop even if the returned payload has no matching meters (avoids
    re-querying OpenAI when Codex already answered).
  - If every candidate fails, the loop ends with the last candidate's fixed
    error code (or `codex_timeout` if budget ran out before the next candidate
    could start).

### 3. Fixed Error Codes and `chatgpt_usage` Recording

- Export `ERRORS` in `runtime/plans/chatgpt/codex.py`:
  ```python
  ERRORS = frozenset({
      'codex_unavailable',
      'codex_home_invalid',
      'codex_timeout',
      'codex_exited',
      'codex_protocol_invalid',
      'codex_protocol_error',
      'codex_protocol_unexpected',
  })
  ```
- Extend `codex.read_windows` with an optional keyword parameter
  `diagnostics=None`:
  - When `diagnostics` is a `dict` and the read fails with an error in `ERRORS`,
    set `diagnostics['error'] = reason`.
  - When the exchange succeeds (or `VCW_TEST_HOME` refuses), leave
    `diagnostics` untouched (no `'error'` key).
  - Return value remains unchanged: `(meters, quota)` when `quota=True`,
    `meters` when `quota=False`.
- Thin wiring in `runtime/accounts/opencode_account.py`:
  - `refresh_chatgpt_usage` creates `diag = {}` and passes `diagnostics=diag`
    to `codex_reset.read_windows(...)`.
  - In `publish(part)`:
    - If `meters` is non-empty: enforce the existing `paused` deadline gate
      (`cancelled() or time.monotonic() >= deadline` aborts publication), and
      omit `error` (clear any previous `error` from `bound`).
    - If `meters` is empty *(builder-check call)*: allow failure-only
      publication (`finished` and optional `error` in `codex_reset.ERRORS`)
      even when `time.monotonic() >= deadline` (because `_stop()` adds
      `0.3s`–`0.6s` after a `codex_timeout` on synchronous pause paths), while
      still enforcing `not cancelled()`, non-blocking lock (`block=False`),
      current `_billable(...)` binding, and the start watermark check. In
      `verify(part)`, skip the `time.monotonic() >= deadline` check only when
      `not meters` (still checking `_billable` and `not cancelled()`).
  - In `start(part)`: keep `bound` without an `error` field (an interrupted
    worker before `publish` leaves `finished=None, ok=False` with no guessed
    error).
  - In `_storable_usage(usage)` *(builder-check call)*: keep `_storable` and
    `_storable_usage` fast paths untouched (shared with `antigravity_usage`).
    Only in `_storable_usage`'s damaged-record recovery branch preserve `error`
    when `usage.get('error') in codex_reset.ERRORS`; rely on `publish()`,
    `chatgpt_recheck_failure()`, and `limit.diagnostic()` for write/read
    allowlisting.
  - Add a small helper `chatgpt_recheck_failure(settings_path, now, *, binding=None)`
    in `opencode_account.py` returning `(error, attempt_at)` only when the
    current binding's `chatgpt_usage` has `ok is False`,
    `error in codex_reset.ERRORS`, and a valid `attempt_at` (`finished` if
    present and `>= started`, else `started`), else `None`.

### 4. Cooldown Diagnostic Surface

- `runtime/plans/chatgpt/limit.py` (`diagnostic`):
  - Accept optional `recheck_failure=None` (either `(error, attempt_at)` or
    `None`; `recheck_error` alone is not attached without active-pause
    relevance).
  - *(Builder-check call)* Attach `detail['recheck_error'] = error` ONLY when:
    1. The effective pause is still active: `(revision or value)['until'] > now`
       (never attached once a `revision` has released the pause, even while
       `chatgpt_cooldown` with `source='codex'` is emitted on selected picks).
    2. `error in codex_reset.ERRORS` and `attempt_at` is an int with
       `attempt_at <= now`.
    3. The failure is relevant to this pause:
       - If a `revision` exists, `attempt_at >= revision['reference']['meter']['latest']`.
       - Either `attempt_at >= value['marked_at']` (the failure happened at or
         after the pause was marked), OR the failure's cooldown is still
         actively blocking rechecks at `now` (`now - attempt_at < cooldown`,
         using `CHATGPT_COOLDOWN = 900`).
    Otherwise omit `recheck_error`.
- `runtime/accounts/routing_observations.py` (`LocalSource.chatgpt_cooldown`):
  - Pass `recheck_failure` from `opencode_account.chatgpt_recheck_failure(...)`
    to `chatgpt_limit.diagnostic(self.settings_path.parent, now, binding=binding,
    recheck_failure=...)`.
  - `cooldown_details(...)` already forwards `detail` unchanged.
- `src/council.js` (`cooldownDetails`):
  - Allowlist the exact same fixed `RECHECK_ERRORS` set.
  - Reject malformed `recheck_error` values (same strict rule as `source`);
    copy valid `recheck_error` onto `cooldown`.
- `index.js` (`failureAdvice`):
  - When `cooldown?.recheck_error` is in the fixed set:
    - *(Builder-check call)* Return dedup key
      `` `${cause}_chatgpt_cooldown_${cooldown.recheck_error}` `` instead of
      `` `${cause}_chatgpt_cooldown` `` so a newly appearing recheck failure
      surfaces once even if the session already saw a generic cooldown notice
      earlier. Keep `` `${cause}_chatgpt_cooldown` `` unchanged when
      `recheck_error` is absent.
    - Append a concise note after `"OpenCode has not verified quota recovery."`:
      - `codex_timeout`: `"Last Codex quota recheck timed out."`
      - `codex_unavailable`: `"Codex CLI was unavailable for quota recheck."`
      - any other allowed code:
        `` `Last Codex quota recheck failed (${cooldown.recheck_error}).` ``
  - When `recheck_error` is absent, dedup key and output text are byte-for-byte
    identical to today.

### 5. Verification Strategy

- **Unit tests (Python & Node):**
  - `tests/runtime/test_chatgpt_limit.py`:
    - PATH fallback (first hangs -> second answers within 5 s; first exits fast
      -> second gets remaining budget; realpath deduplication; cap at 3;
      explicit `command` skips fallback; `VCW_TEST_HOME` refuses before
      discovery).
    - macOS bundle fallback (`_trusted_fallback` accepts valid owned bundle,
      rejects symlink escape, rejects world/group-writable file or dir, rejects
      wrong owner; skipped on non-darwin; skipped when `HOME` does not match
      the OS user's home so isolated subprocess tests stay sandboxed).
    - `read_windows(..., diagnostics=diag)` populates fixed `ERRORS` on
      timeout, unavailable, exited, protocol error, invalid `CODEX_HOME`, and
      leaves `diag` empty on success.
    - `limit.diagnostic(..., recheck_failure=...)` includes valid fixed codes
      only while the pause is active and the failure is relevant, suppresses
      `recheck_error` once a `revision` releases the pause, and ignores
      unknown/arbitrary strings.
  - `tests/runtime/test_readers.py` & `tests/runtime/test_selector.py`:
    - Failed `refresh_chatgpt_usage` stores `chatgpt_usage.error` (including on
      synchronous `paused=True` timeout past `deadline` when not cancelled),
      surfaces `chatgpt_cooldown.recheck_error` during an active pause, clears
      `error` on next successful read, and preserves/drops `error` cleanly in
      `_storable_usage` recovery.
  - `tests/plugin/council.test.js` & `tests/plugin/plugin.test.js`:
    - `cooldownDetails` forwards allowlisted `recheck_error` and drops/rejects
      unknown values.
    - `failureAdvice` appends the timeout/unavailable/code message and includes
      `recheck_error` in the session dedup key when present, staying unchanged
      when absent.
- **Live read-only verification (local, no live state mutation, no inference):**
  - Run `codex.read_windows(quota=True, diagnostics=diag)` with real `PATH`
    while `/opt/homebrew/bin/codex` remains quarantined: verify it falls back
    to ChatGPT.app's bundled `codex` within 5 s and returns live `0%` meters.
  - Run `limit.revised_end` against a temporary copy of `chatgpt-limit.json`
    to confirm the fallback reading releases the stale pause.

## Left to the Builder

- Exact helper decomposition inside `runtime/plans/chatgpt/codex.py` and
  `runtime/accounts/opencode_account.py` (within the 600-line layout rule for
  `codex.py` and `limit.py`, and minimal wiring in `opencode_account.py`).
- Exact wording of any `codex.py` docstrings and test helper structure.
- Keeping `codex.ERRORS` and `src/council.js` / `index.js` allowlists in sync
  (a shared constant or parity test is encouraged).
