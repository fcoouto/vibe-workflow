# OpenCode Go Quota Recheck Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans for native execution. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reconsider a paused OpenCode Go route when a fresh key-bound workspace reading proves every blocking meter recovered.

**Architecture:** Add Go's existing usage exchange to the shared default policy delivered by the Claude plan. Resolve credentials through the existing OpenCode proof path; reuse the current meter parser and account-generation merge. No additional client integration.

**Tech stack:** Python 3.11+ standard library and existing JavaScript ES modules.

**Spec:** `docs/superpowers/specs/2026-12-08-subscription-quota-recovery-design.md`. Start from `main` after `2026-12-09-claude-quota-recheck.md` lands. This completes the quota scope for release `0.18.0`.

**Affected tier:** `python3 -B -m unittest tests.runtime.test_readers tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_select_cli tests.tooling.test_package`; native guard and child tests also run with `python3.11 -B -m unittest tests.runtime.test_readers`. Include `node --test tests/plugin/plugin.test.js tests/plugin/council.test.js` when checking the final answer.

**Full gate:** `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output dist && python3 -B scripts/validate.py --root dist`. Run once on the final head in all four `check.yml` matrix jobs (Ubuntu and macOS, each on Python 3.11 and 3.x) with fresh export paths. Allow about six minutes per job plus queue time. No uniform per-test timeout; bound fake processes and barriers. If not published, run the same checks through the local queue with a 60-minute deadline.

## Global Constraints

- One on-demand attempt per affected plan per decision, one start per verified Go account per 60 seconds, and a 300-second failed or interrupted backoff. Use the existing decision's 10-second monotonic budget; do not renew it at lock, credential, provider, usage or publication boundaries.
- Only the exact active Go key, Console account and workspace, supported provider endpoint, and matching account generation can own quota results. No credentials in files, argv, logs, artifacts or public results. Use the existing private child and fixed host.
- Unverified billing, an unsupported quota transport, and an adequate selection start no quota read. No polling, inference, background quota refresh, settings or install changes.
- Missing, malformed and ranking-only replies count as failed quota reads for backoff. They cannot renew billing or modify stored pauses.
- Preserve `paid_overflow`, ranking separation and advisory-only results. Review behavior and security before shipping.

## Review Focus

1. A stale, rotated or differently attributed Go credential cannot publish into the old workspace (Tasks 1 and 2).
2. Healthy rolling usage never clears monthly or weekly exhaustion when those meters are missing, invalid or still exhausted (Task 2).
3. Out-of-order or same-second healthy evidence cannot clear a newer exhaustion (Task 2).
4. Busy locks and cancellation must leave billing usable and the failed attempt durable (Task 1).
5. Claude and Go may both have viable paused routes; each can be tried once within one decision budget (Task 2).

### Task 1: Reuse the Go meter reader under a request-owned guard

**Files:** Extract the Go usage transport, meter parsing, merge and retry guard into `runtime/opencode_go.py`; modify `runtime/opencode_account.py`, `package.json`, and `scripts/manifest.py`. Extend `tests/runtime/test_readers.py` and `tests/tooling/test_package.py`. Keep Console account and provider proof in `opencode_account.py`. Do not add a package dependency or an import cycle.

**Interfaces:** Move `_go_sample(key, deadline)` as `opencode_go.sample(key, deadline)` and preserve its `(started, meters, ranking)` result. Keep the existing `_go_valid`, `_bound_go` and `_merge_go` semantics for ordinary account refresh. Add `opencode_account.recheck_go_quota(settings_path, route, *, marker, deadline, cancelled, command=None, environ=None) -> None`, routed through the source in Task 2. The marker is the withheld route's original opaque proof, and `cancelled()` reads the request latch. Use the existing account digest for private attempt spacing.

- [ ] **Write the failing tests.** Seed a Go account with a monthly pause and a fresh billing proof. Run two requests and, separately, race normal account proof acquisition against a recheck; both cases start one usage child, and the busy observer leaves the owner's attempt and usable billing intact. After success refuse at 59 seconds and allow at 60; after a failed or interrupted reply refuse at 299 and allow at 300. Before reservation, contend on either lock and assert no new attempt or backoff. After reservation, cancel before spawn, in the child, and after parsing before commit. Assert child exit if spawned, no meter update, and durable interruption backoff. Use the ordinary selection signal path and preserve stdin-only key handling.
- [ ] **Pin identity and deadline failures.** Rotate the Go key, Console workspace and account generation separately before start, during the exchange and before return. Include a replacement generation with the same key and org. An expired billing proof after a healthy quota response must leave the account timestamp, paid overflow and meters unchanged. An unsupported provider override, mismatched credential or unverified billing starts no usage read. With a fake monotonic clock, consume four seconds on the other plan, three resolving Go proof, and assert Go's child receives at most three. Reject publication at the exact deadline.
- [ ] **Verify red.** Run `python3 -B -m unittest tests.runtime.test_readers tests.tooling.test_package`. Expect absent guarded recheck behavior.
- [ ] **Reuse the transport and publication.** Extract the existing fixed-host meter code without changing accepted input or output. Keep the key on child stdin. Under a nonblocking, private Go usage guard check the original proof and backoff and persist a failed-by-default attempt before usage. Bound live entries; never evict a live attempt. Share the guard with ordinary proof acquisition; busy or throttled optional usage does not invalidate complete billing. Resolve the active key and Console org without fencing the current account; their digest and supported endpoint must match the proved binding. Re-read active credentials before publication to catch rotation during the read. At each phase check the same deadline and cancellation; unwind and stop the child on interruption. At publication require the original marker, current account generation, same provider capability, active attempt, and time remaining. The recheck accepts only strictly newer per-meter observations. Ordinary billing stays unchanged; failed or interrupted reads publish no new meters.
- [ ] **Verify and commit.** Run the Task 1 suite, validate the changed inventory, check the diff, commit, and run those checks against the commit.

### Task 2: Wire Go into shared selection and council rechecks

**Files:** `runtime/routing_observations.py`, `docs/development.md`; extend `tests/runtime/test_readers.py`, `tests/runtime/test_selector.py` and `tests/runtime/test_council.py`. Reuse the shared `quota_retry_at` result.

**Interfaces:** `LocalSource.quota_recheck_key(route)` supplies the Go plan key for its supported exact subscription path. Its `recheck_quota(route, *, marker, deadline, cancelled)` passes those unchanged to Task 1. Selector and council have no new client or provider branches.

- [ ] **Write the failing tests.** Show an exhausted monthly meter becoming available after one strictly newer healthy read with no account refresh. Assert exact meter state: healthy rolling changes only rolling; omitted or invalid monthly and exhausted weekly keep their prior observations and deadlines. A later healthy monthly row clears monthly only; an older or equal-second healthy row cannot. A stale or ambiguous exhausted row cannot revive cleared monthly or extend newer weekly. Assert one read on a viable missing pick and named or automatic seat, and zero when already adequate. With Claude and Go both viable, assert the first may leave the gap and the second may fill it within the budget. If the first uses the whole budget, the second does not start. Show that `quota_retry_at` reports the first meter expiry even though a later monthly block still gates the route there.
- [ ] **Verify red.** Run `python3 -B -m unittest tests.runtime.test_readers tests.runtime.test_selector tests.runtime.test_council tests.runtime.test_select_cli`. Expect failure for absent Go capability.
- [ ] **Connect the adapter.** Advertise the Go group only for the existing supported OpenCode Go path. Ask for one read only when the bound gate still has an active exhausted meter. Preserve all other valid meters using the existing merge policy; diagnostics show the next known quota expiry from confirmed evidence. Do not add recheck settings.
- [ ] **Verify and commit.** Run the Task 2 suites, validate, check the diff, commit, and run the complete affected tier. Record synthetic evidence in `docs/development.md`. Require independent behavior and security review and the full CI gate. After this and the Claude branch merge, update release PR #440 from `main` and verify the combined release candidate.
