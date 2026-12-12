# Smart Router quota recovery implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Avoid exhausted routes for four hours when reset is unknown and tell coordinators how to replace a rejected launch.

**Architecture:** Change the existing plan-specific quota defaults and Google's queued-event arithmetic. Align the router and review instructions with the existing exclusions input.

**Tech Stack:** Python 3.11+ standard library, JavaScript ES modules, Node 22+ tests.

**Spec:** [Quota recovery](../specs/2026-12-12-router-quota-reselection-design.md)

**Affected:** `python3 -B -m unittest <modules>` and `node --test <files>` as listed below.

**Full gate:** CI `Check / test` (ubuntu-latest and macos-latest, each Python 3.11 and 3.x). Without publication, run once locally:

```sh
python3 -B scripts/run_queued.py --deadline-minutes 60 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output dist && python3 -B scripts/validate.py --root dist'
```

Duration unknown; no suite-wide per-test timeout.

## Global constraints

No new dependencies, polling, inference probes, dispatch logic or retry budgets.
Use synthetic accounts and clocks. Keep recommendations advisory and notes model-neutral.
Validate before each commit, then run affected tests. Require independent behavior/security review.

## Review focus

1. A second unknown reset must not increase the four-hour interval.
2. Old one-hour Google records must expire at their original deadline.
3. Google ineligibility must never acquire a four-hour pause.
4. Merging queued quota errors must preserve the later deadline.
5. A rejected launch must not consume a review or authorize a retry of a native denial.

### Task 1: Fixed fallback

**Files:** `runtime/plans/{google,chatgpt}/limit.py`, `src/google-limit-events.js`, `tests/runtime/test_{google_limit,chatgpt_limit,readers}.py`, `tests/plugin/google-limit-events.test.js`, `docs/development.md`.

**Interfaces:** Existing Google `record`/`status` and ChatGPT `mark`/`record`/`remaining`; no schema changes.

- [ ] Update fallback expectations. Test repeated failures (`until == second + 14400`), one second left and exact expiry, legacy Google expiry at 3600, and a queued two-hour mark followed by a missing reset (`retry_after_seconds === null`). Retain ineligibility, early clear and known reset cases.
- [ ] Check the reverse queue order (`14400 - 10` after ten seconds); reject stored Google ineligible/14400 and quota/7200 fallbacks. Reload quota/14400. Check that a later shorter reset preserves a legacy Google deadline and an active ChatGPT fallback.
- [ ] Run affected tests; expect failures at the old one-hour deadlines and queue merge. Legacy expiry and invalid spans are initially green guards.
- [ ] Use 14,400 seconds in both quota stores and Google's quota queue. Validate Google fallback spans by kind, accepting legacy quota records and only 3,600 seconds for ineligibility. Preserve longer active deadlines. Update the module comments and development guide.
- [ ] Run `python3 -B scripts/validate.py`, commit the listed paths, then verify both commands pass:

```sh
python3 -B -m unittest tests.runtime.test_google_limit tests.runtime.test_chatgpt_limit tests.runtime.test_readers tests.runtime.test_select_cli tests.runtime.test_selector tests.runtime.test_council
node --test tests/plugin/google-limit-events.test.js tests/plugin/plugin.test.js
```

### Task 2: Explicit reselection

**Files:** `index.js`, `src/skill-advice.js`, `tests/plugin/{plugin,skill-advice}.test.js`, `tests/tooling/opencode-verified.json` (successful probe only).

**Interfaces:** `ROUTER_NOTE`, selector description and `PLAN_REVIEW`; reuse `constraints.excluded_models` with the failed `model_ref`.

- [ ] Change the existing delivery tests to expect reselection on quota or expired access before work starts, retaining previous exclusions and native denials. Expect one completed plan review rather than one dispatch.
- [ ] Run affected tests; expect the old single-request and single-dispatch guidance to fail.
- [ ] In `index.js` keep `ROUTER_NOTE` as double-quoted literals joined by `+` for `note_texts`. After `files, spec, risk.` use: “If quota exhaustion or expired provider access blocks a recommended launch before work starts, repeat the same smart_router_select request with the failed model_ref added to constraints.excluded_models. A failed launch does not count as a review. If there is no recommendation, show its notice when present and do not retry. Never override a native denial; routing grants no launch or spending authority.”
- [ ] Start `definitions` with “One request per delegated task unless quota exhaustion or expired provider access prevents launch.” In `PLAN_REVIEW` replace “dispatch one fresh reviewer, once,” with “get one completed review from a fresh reviewer,”. Leave historical specs as written.
- [ ] Validate with `python3 -B scripts/validate.py`, commit the code and tests, then verify:

```sh
node --test tests/plugin/plugin.test.js tests/plugin/skill-advice.test.js
python3 -B -m unittest tests.tooling.test_live_check tests.runtime.test_selector
python3 -B scripts/live_check.py --injection
```

- [ ] Stop and report if injection fails. On success validate and commit any updated record, then run `python3 -B -m unittest tests.tooling.test_opencode_version`.
