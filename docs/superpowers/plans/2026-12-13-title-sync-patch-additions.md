# Title Sync for Patch Additions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Start Title Sync from confirmed patch additions.

**Architecture:** Filter `execute.after` result metadata before scheduling work.
Reuse artifact classification and the existing write route.

**Tech Stack:** JavaScript ES modules, Node test runner, OpenCode V2.

**Spec:** [Patch additions](../specs/2026-12-13-title-sync-patch-additions-design.md)

**Affected:** `node --test tests/plugin/{session-titles,session-facts,plugin,onboarding,pr-hook}.test.js`

**Full gate:** CI `Check` / `test` (Ubuntu and macOS, Python 3.11 and 3.x).
Locally use the full-run queue with a fresh output directory:
`python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output "$OUT" && python3 -B scripts/validate.py --root "$OUT"`.
Duration unknown; no global per-test timeout.

## Global Constraints

No dependencies, new listeners, command parsing, Git probes or polling.
Keep the existing `write` behavior and manual title opt-out.

## Review Focus

Plan-first batches, unrelated topics, child routing, malformed results and
muted tasks all need coverage in Task 1.

### Task 1: Feed confirmed additions into the title queue

**Files:**
- Modify: `src/session-titles.js`
- Test: `tests/plugin/session-titles.test.js`

**Interfaces:** `execute.after` receives `result.metadata.files: { file, status }[]`.
Reuse `route(sessionID, path, admitted)`; no new public interface.

- [ ] Use the host fixture to verify `patch` activation for a single spec, a child plan without a spec, and mixed batches in either order. Assert the root meter, selected spec and matching plan. Check ignored results do no session work and edits cannot revive a silenced task.
- [ ] Run `node --test --test-name-pattern=patch tests/plugin/session-titles.test.js`. Confirm missing activation fails.
- [ ] Filter added paths, select at most one task as specified, and queue its paths under the same admission so a move invalidates both.
- [ ] Validate with `python3 -B scripts/validate.py` and commit the two files by path.
- [ ] Run `node --test tests/plugin/{session-titles,session-facts,plugin,onboarding,pr-hook}.test.js`. Expect zero failures.
