# AGY execution metadata implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Send valid AGY shell requests with execution metadata to OpenCode.

**Architecture:** Change only shell input classification in `hostChecks`. Exercise the existing permission bridge with `permissionProbe`.

**Tech Stack:** Node ES modules, synthetic ACP.

**Spec:** `docs/superpowers/specs/2026-12-13-agy-execution-metadata-design.md`

**Affected:** `node --test "tests/plugin/*.test.js"`

**Full gate:** ci Check `test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`, `test (macos-latest, Python 3.11)`, `test (macos-latest, Python 3.x)`. About 8 minutes; no global per-test timeout. Use 10 seconds for the new integration test. Baseline ba907fc0 passed run 49151598363.

```sh
python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output "$RUNNER_TEMP/dist" && python3 -B scripts/validate.py --root "$RUNNER_TEMP/dist"
```

## Global constraints

No automatic approval, new dependencies, live shell execution via AGY, installation or configuration changes.

## Review focus

Reported timeout, future units, external directories, host denial despite flags, and malformed or elevated input.

### Task 1: Separate timing metadata from shell authority

**Files:** `tests/plugin/agy-acp.test.js`, `src/agy-acp.js`.

**Interfaces:** Keep `hostChecks(toolCall, directory, cwd, worktree, readOnly)` and its result shape.

- [ ] Add “shell execution metadata leaves permission decisions to OpenCode” with a 10s timeout. Probe `CommandLine: "pwd"` with `NotificationTimeoutSeconds: 120`, legacy fields, future timing names, boolean flags and `BypassSandbox: false`. With `Cwd: "/outside"` check `assert.deepEqual(calls.map(c => c.resources), [["/outside/*"], ["pwd"]])`, no shell save, `allow_once`, `agy_permission_denied` and `agy_permission_read_only`.
- [ ] Assert `agy_permission_invalid` before host calls for strings or nested timing values, `items`, malformed flags, extra paths, conflicting directories and sandbox bypass. Check nonfinite timing directly with `hostChecks`.
- [ ] Run `node --test tests/plugin/agy-acp.test.js`. Expect `agy_permission_invalid` for valid timing metadata.
- [ ] Implement the spec's timing and flag checks with `Number.isFinite`, requiring a timing term and unit except for the two legacy names. Keep the existing command and directory validation and host assertion path.
- [ ] Run `node --test tests/plugin/agy-acp.test.js`; expect zero failures.
- [ ] Run `python3 -B scripts/validate.py` and `git diff --check`, commit by path, then run `node --test "tests/plugin/*.test.js"`; expect zero failures.
