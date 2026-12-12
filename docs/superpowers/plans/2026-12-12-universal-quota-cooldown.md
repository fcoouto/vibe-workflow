# Universal quota cooldown implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pause only the exhausted quota for four hours when its reset is unavailable, across every plan.

**Architecture:** Share the fallback duration beside existing quota timing constants. Construct deadlines at observation time in the adapters, before reset validation would discard confirmed exhaustion. Exercise every configured path through its actual adapter.

**Tech Stack:** Python 3.11+ standard library, existing Node tests.

**Spec:** [One exhaustion rule](../specs/2026-12-12-universal-quota-cooldown-design.md)

**Affected:** `python3 -B -m unittest <modules>` and `node --test <files>` as listed below. Native execution; shared risk.

**Full gate:** CI `Check / test` on ubuntu-latest and macos-latest, each Python 3.11 and 3.x. Duration unknown; no global per-test timeout. Without publication, run once locally with a fresh export path:

```sh
python3 -B scripts/run_queued.py --deadline-minutes 60 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output dist && python3 -B scripts/validate.py --root dist'
```

## Global constraints

No new reads, stores, inference, dependencies, polling, retries or authority. Keep provider proof, scope, timestamp validation, recovery and ranking separate. Use synthetic clocks, homes and transports. Validate with `python3 -B scripts/validate.py` before each commit; rerun affected tests afterward. Require independent behavior and security review.

In Tasks 1 and 2, test the same timeline: a first real reset at +600 gives 600 seconds. A missing, malformed or too-distant reset on otherwise confirmed exhaustion gives 14,400. Replay the stored observation at +61: 14,339 remain. A strictly newer confirmation at +61 instead ends at +14,461. A subsequent shorter exhausted reset cannot cut that deadline. A healthy row with an unusable reset neither starts nor clears a pause. A valid elapsed reset never creates a fallback.

## Review focus

1. Replaying a cached zero must not restart its four-hour clock.
2. A known reset that passed must not turn into a fresh fallback.
3. Contradictory Claude rows must not invent an account-wide limit or clear a sibling.
4. A Go fallback must not become a ranking window or weaken a prior entitlement refusal.
5. Adding a subscription path must require an executable fallback case.

### Task 1: Shared timing and Go workspace windows

**Files:** `runtime/storage.py`, `runtime/plans/{chatgpt,google}/limit.py`, `runtime/plans/go/usage.py`, `runtime/accounts/opencode_account.py` (Go proof guards), `tests/runtime/test_readers.py`.

**Interface:** `storage.QUOTA_FALLBACK_SECONDS: int = 14400`. Keep `sample(key, deadline, *, reader, refused=None)` returning `(started, meters, ranking)` and `merge(previous, reading, now, *, strictly_newer=False)` returning bound meters.

- [ ] Add `test_go_rate_limited_without_reset` for each of rolling, weekly and monthly. With a valid percent and `rate-limited`, omit or corrupt the reset. Assert `quota_retry_after(...) == 14400`, `active(..., now + 14400) == {}` and no corresponding ranking hint. Test a valid shorter reset, expired reset, bad status, invalid percent, `ok` at 100%, a retained longer deadline, newer same-window recovery, and a prior refusal with only fallback evidence.
- [ ] Run `python3 -B -m unittest tests.runtime.test_readers -k test_go_rate_limited_without_reset`; expect a missing pause.
- [ ] Assert two model routes sharing a workspace see the same pause. Extend `test_go_refusal_cannot_be_bypassed_by_a_throttled_or_empty_refresh` with a fallback-only response after backoff; billing must remain unverified.
- [ ] Share the duration across the two existing fallback paths and Go. Separate validated provider timestamps from fallback-only quota evidence in `sample`. Keep `valid` strict on disk. In `opencode_account.py`'s refusal guard (line 929) require original valid meters (`sample[2]` with nonempty hints) before allowing the success path to `finish` (line 944) to clear a refusal. Retain both identity checks. Retain the later deadline on successive exhausted samples, advancing ordering as usual. Preserve Google's legacy records and one-hour ineligibility. Keep the existing Node queue check against 14,400 seconds; no cross-language runtime reads.
- [ ] Run `python3 -B -m unittest tests.runtime.test_storage tests.runtime.test_google_limit tests.runtime.test_chatgpt_limit tests.runtime.test_readers tests.runtime.test_usage_balance tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_select_cli` and `node --test tests/plugin/google-limit-events.test.js`; expect no failures.
- [ ] Validate, commit task files as `fix: share quota fallback timing and cover Go workspace limits`, rerun affected tests.

### Task 2: Claude account and scoped meters

**Files:** `runtime/plans/claude/quota.py`, `tests/runtime/test_claude_quota.py`, `tests/runtime/test_readers.py`.

**Interface:** `evidence(use, models, *, started, received, include_usage=False)` returns the existing sample or `None`; `merge(previous, sample, *, now)` preserves the existing record format.

- [ ] Add `test_full_meter_without_reset` for direct 5h/7d, named weekly, family and exact model. Assert `reset_at == NOW + 14401` for receipt at `NOW + 0.75`, scope isolation, exact expiry, no synthetic `usage`, and preservation of valid siblings. Include missing, malformed and out-of-window resets; reject conflicting percentages, ambiguous legacy rows and expired known resets. Prefer a single agreeing real reset. Test a longer active deadline, overlapping stale recovery and newer healthy evidence. Add `test_claude_fallback_gate` through a bound reader and the real quota gate.
- [ ] Run `python3 -B -m unittest tests.runtime.test_claude_quota tests.runtime.test_readers -k full_meter_without_reset -k claude_fallback_gate`; expect missing meters or missing exclusion.
- [ ] Preserve independently valid 100% readings only for attributable scopes. Settle duplicates before assigning `latest + storage.QUOTA_FALLBACK_SECONDS`; never match untyped rows by a missing or invented reset. A fallback-only scoped row leaves `scopes_complete=False`; test that an omitted sibling's hold survives. Keep cache ordering, longer exhausted deadlines and ranking based only on native resets.
- [ ] Run `python3 -B -m unittest tests.runtime.test_claude_quota tests.runtime.test_readers tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_select_cli tests.runtime.test_usage_balance`; expect no failures.
- [ ] Validate, commit as `fix: preserve scoped Claude exhaustion without a reset`, rerun affected tests.

### Task 3: Antigravity groups and future provider coverage

**Files:** `runtime/plans/antigravity/route.py`, `tests/runtime/test_antigravity.py`, `tests/runtime/test_selector.py`, new `tests/runtime/test_quota_cooldown.py`, `docs/development.md`.

**Interface:** `_blocked(account, base, group, now)` returns a deadline or `None`; `gate(pool, route, now)` still returns `(reason, seconds_left)`.

- [ ] Add `test_zero_without_reset` with the plugin cache updated at `NOW`. Assert `gate` reports `("quota_exhausted", 12599)` at `NOW + 1801`, one second left at `NOW + 14399`, then `(None, None)` at expiry. Cover a healthy replacement, a second usable account, distinct groups, model marks, missing/future timestamps, an elapsed reset, and positive low balance without reset. Update the nine-day invalid reset case to expect `14400 - 60` for zero only.
- [ ] Update the 1,801-second-old zero with known reset in `test_missing_or_no_cache_not_blocked` to expect `("quota_exhausted", 3600)`. Assert missing/future observation times and resets at or before observation do not block. Check `meters(...) == {}` for fallback-only evidence and unchanged account file bytes.
- [ ] Add `test_antigravity_fallback_selection_and_council` to `AntigravityQuotaTest` with a real local source. For zero in `gemini-pro` at `NOW - 60` without reset, assert `quota_retry_at == NOW + 14340`, only that group's routes excluded, and named council seats in blocked and unaffected groups report `quota_exhausted` and `ok` respectively.
- [ ] Add `test_each_path_expires_at_four_hours` mapping `routing_paths.load_rules()['paths']` by path to executable synthetic cases. Exercise Google `record/status`, ChatGPT `record/remaining`, Go `sample/active` with `time.time` frozen, Claude `evidence/merge/remaining` and Antigravity `gate`. Assert every registered path has a case and each blocks at 14,399 seconds and releases at 14,400.
- [ ] Run `python3 -B -m unittest tests.runtime.test_antigravity tests.runtime.test_quota_cooldown tests.runtime.test_selector.AntigravityQuotaTest`; expect missing Antigravity exclusion.
- [ ] For exact zero with a nonfuture timestamp, honor a real reset through `updated_at + HORIZON`, ignoring ordinary freshness. A parsed elapsed reset never triggers fallback. For missing, unreadable or too-distant resets use `updated_at + storage.QUOTA_FALLBACK_SECONDS`. Keep existing active mark precedence. Test and suppress fallback only for routes covered by a mark ending in `(updated_at, now]`; marks ending at or before `updated_at` cannot release the newer zero. Do not infer mark creation time. Keep soft guard freshness, all-usable-accounts logic and ranking. Document the adapter contract and required path test.
- [ ] Run `python3 -B -m unittest tests.runtime.test_antigravity tests.runtime.test_agy tests.runtime.test_quota_cooldown tests.runtime.test_readers tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_select_cli tests.runtime.test_usage_balance`; expect no failures.
- [ ] Validate, commit as `fix: gate exhausted Antigravity groups and require cooldown coverage per plan`, rerun affected tests.
