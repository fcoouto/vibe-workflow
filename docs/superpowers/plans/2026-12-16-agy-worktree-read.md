# AGY read diagnostic implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Explain a read through a non-directory with one optional `reason`.

**Architecture:** Reuse the initial path walk and the existing first-refusal string. Translate that private signal back into the original error plus the reason only when returning the reported refusal.

**Tech Stack:** Node ES modules, `node:test`, existing Python fake ACP worker.

**Spec:** `docs/superpowers/specs/2026-12-16-agy-worktree-read-design.md`

**Schedule:** Native, one writer for this single dependent change. On resume check jobs, worktree status and commits before continuing.

**Affected:** `node --test "tests/plugin/*.test.js" "tests/skills/*.test.js"`; new ACP test timeout 10 seconds. No universal per-test timeout.

**Full gate:** ci Check `test (ubuntu-latest, Python 3.11)` and `test (ubuntu-latest, Python 3.x)` once on the final head. Duration varies. If unpublished, run the equivalent through `scripts/run_queued.py --deadline-minutes 60` with a fresh export path:

```sh
python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output dist && python3 -B scripts/validate.py --root dist
```

## Global Constraints

No new filesystem probes, Git rules, prompt changes or permission changes. Never return paths or raw exceptions.

## Review Focus

Only a failed read qualifies. Malformed input, other operations, host denial, successful reads and a later refusal must not introduce or replace the reason.

---

### Task 1: Carry the read diagnostic through the existing refusal path

**Files:** `tests/plugin/agy-acp.test.js`, `src/agy-acp.js`, `index.js`.

**Interface:** `hostChecks(toolCall, directory, cwd, worktree)` and the corresponding failed turn retain `error: "agy_permission_invalid"` and `operation: "read"`, adding only `reason: "path_component_not_directory"`.

- [ ] In `read ENOTDIR explains only the reported refusal`, use `permissionProbe` with a regular file `private-marker` and read `private-marker/child`. Assert the interface above, `assert.equal(calls.length, 0)` and `assert.doesNotMatch(JSON.stringify(result), /private-marker|ENOTDIR/)`. Assert no `reason` for a malformed read, edit beneath that file, denied read or successful read. Exercise two refusals in both orders; only the first counts.
- [ ] Assert the exact three-field `hostChecks` result directly. In the same test group, replace a directory with a file during approval: expect `agy_permission_changed` without a reason. After a refused read, a final reply must stay completed and an interrupted reply must stay `agy_incomplete_reply`; neither gets `reason`.
- [ ] Run `node --test --test-name-pattern="read ENOTDIR" tests/plugin/agy-acp.test.js`; expect the missing reason.
- [ ] In `src/agy-acp.js` add `reason` to the invalid decision only for `operation === "read"` with `error.code === "ENOTDIR"` in the existing path catch. In `index.js` only the initial error callback returns `decision.reason ?? decision.error`. Keep post-approval reinspection unchanged.
- [ ] In `src/agy-acp.js` translate the first `turn.permissionError` string `"path_component_not_directory"` to the specified public error and reason only on an unanswered `end_turn`. Never expose that string as `error`. Keep other outcomes intact.
- [ ] Run the affected command and `python3 -B scripts/validate.py`; expect zero failures.
- [ ] Commit only the task files as `fix: explain AGY reads through non-directories`. Rerun the affected command and obtain independent behavior and security review before the full gate.
