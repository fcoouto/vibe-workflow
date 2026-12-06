# Test Scope by Default Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Onboarded projects run affected tests per task and one full suite per branch, with local full runs queued across sessions and killed at a deadline.

**Architecture:** A shipped, stdlib-only Python wrapper (`scripts/run_queued.py`) serializes local full runs of one OS user through lock-held ticket files and enforces a deadline. `src/skill-advice.js` adds a test-scope note to six Superpowers skills in every onboarded project; the notes name the wrapper by absolute path. `vibe-pull-requests` readiness counts the plan's named full-suite CI jobs as required.

**Tech Stack:** Node ESM (`node:test`), Python 3.11+ stdlib (`fcntl`, `subprocess`, `unittest`).

**Spec:** `docs/superpowers/specs/2026-12-06-test-scope-design.md`

## Test tiers for this plan

- Affected tier: each task names its command.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`
- Full gate: `ci` — the four `Check` workflow jobs `test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`, `test (macos-latest, Python 3.11)`, `test (macos-latest, Python 3.x)` on the pull request head. It runs once, after the final review and its fixes.
- Per-test timeout: none in this repository; not proposed (suites here finish in minutes).

## Global Constraints

- Python: stdlib only; no `runtime.*` import in `scripts/run_queued.py`; under 1000 lines; macOS and Linux.
- Every new shipped file goes in both `package.json` `files` and `scripts/manifest.py` `FILES` in the same commit.
- No machine paths (`/Users/<name>/`) in shipped files; the wrapper path in notes is computed from `import.meta.url`.
- Notes are gated on `onboarded() === true`; no new setting and no onboarding question.
- Every new note ends with the existing `OVERRIDE` sentence and names no model.
- `onboarded()` is called at most once per `skillNote` call.

## Review Focus

1. Wrapper stopped by SIGTERM or SIGINT mid-run: its child process group is stopped, its ticket removed, and the next session starts. (Task 1, `test_signal_stops_child_and_frees_slot`)
2. Three sessions started at the same instant: their runs never overlap. (Task 1, `test_simultaneous_runs_never_overlap`)
3. A command that does not exist: exit 127 with a message, ticket removed. (Task 1, `test_missing_command`)
4. A state directory that is a symlink, not owned by the user, or group/world-writable: refused with exit 2 before any ticket is written. (Task 1, `test_unsafe_state_dir_refused`)
5. A project that is not onboarded, or whose onboarding check throws: no test-scope note on any skill. (Task 2, `test-scope notes need an onboarded project`)

---

### Task 1: Queue wrapper

**Files:**
- Create: `scripts/run_queued.py`
- Create: `tests/tooling/test_run_queued.py`
- Modify: `package.json` (`files`, after `"scripts/select.py"`)
- Modify: `scripts/manifest.py` (`FILES`, after `"scripts/select.py"`)

**Interfaces:**
- Produces: CLI `python3 -B scripts/run_queued.py [--deadline-minutes M] [--state-dir DIR] -- COMMAND [ARGS...]`.
  - `M`: positive float, default `60`. `DIR`: default `~/.local/state/vibe-workflow`; queue lives in `DIR/test-queue/`.
  - COMMAND runs as an argv list, no shell, inheriting stdin/stdout/stderr, in a new session (`start_new_session=True`).
  - Exit codes: the command's own code; `128+n` when it died from signal `n` or the wrapper got SIGINT/SIGTERM; `124` deadline; `127` command not found; `2` usage error or unsafe state directory.
  - Stderr lines, exact prefixes: `vibe-workflow queue: waiting, {n} run(s) ahead` (each time `n` changes), `vibe-workflow queue: started after waiting {s}s` (only if it waited), `vibe-workflow queue: stopped after {M} minutes as a hang` (deadline), `vibe-workflow queue: command not found: {name}`, `vibe-workflow queue: unsafe state directory: {path}`.

Queue mechanics (the algorithm the tests do not fully determine):

- State dir: create `DIR/test-queue` with mode `0700`; then `lstat` it and refuse (exit 2) if it is a symlink, not owned by `os.getuid()`, or `st_mode & 0o022`. Check `DIR` the same way when the wrapper created neither.
- Ticket: name `f"{time.time_ns():020d}-{os.getpid()}"`. Create `.{name}.new` with `O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW`, mode `0600`, take `fcntl.flock(fd, LOCK_EX)`, then `os.rename` to `{name}`. The lock is held on the open descriptor for the wrapper's life, so a crashed owner's ticket is unlocked. Scanners skip names starting with `.`.
- Wait loop, every 0.2 s: list tickets sorted by name; for each other ticket, open it `O_RDWR|O_NOFOLLOW` and try `flock(LOCK_EX|LOCK_NB)`: acquired means its owner is gone, so unlink it and close; `BlockingIOError` means alive. Run when no live ticket sorts before ours.
- Run: deadline starts when the command starts. At the deadline, `os.killpg(pgid, SIGTERM)`, wait up to 10 s, then `SIGKILL`; print the hang line; exit 124.
- SIGINT/SIGTERM to the wrapper, waiting or running: stop the child group as above if running, then clean up and exit `128+n`.
- Always (`finally`): unlink our ticket, then close its descriptor.

- [ ] **Step 1: Write the failing tests** in `tests/tooling/test_run_queued.py`, each running the script as a subprocess with `--state-dir` set to a fresh `tempfile.mkdtemp()` (mode `0700`). Children are `sys.executable -c ...` snippets that append `start <time>` / `end <time>` lines to a log file; wait on marker files, never fixed sleeps, with a 20 s cap per wait.

```python
def test_passes_exit_code_and_output(self):
    # child prints "hello" to stdout and exits 3
    # assert returncode == 3 and stdout == "hello\n"

def test_second_run_waits_for_first(self):
    # A: writes "start", waits for a release file, writes "end"
    # B: started after A's "start" appears; B's stderr contains "vibe-workflow queue: waiting, 1 run(s) ahead"
    # release A; assert B's start time >= A's end time and B's stderr contains "started after waiting"

def test_arrival_order(self):
    # A holds (release file); start B, wait until B's stderr shows "waiting", then start C
    # release A; assert log order of starts is A, B, C

def test_simultaneous_runs_never_overlap(self):
    # start three wrappers back to back, each child sleeps 0.3 s between start and end lines
    # assert the three [start, end] intervals are pairwise disjoint

def test_dead_ticket_is_reclaimed(self):
    # create an unlocked ticket file "00000000000000000001-1" in DIR/test-queue
    # run a quick command; assert it exits 0 promptly and that ticket file is gone

def test_deadline_stops_hung_run(self):
    # --deadline-minutes 0.01; child writes its pid to a file, then sleeps 60
    # assert returncode == 124, stderr contains "stopped after 0.01 minutes as a hang", child pid no longer alive

def test_signal_stops_child_and_frees_slot(self):
    # A's child writes its pid then sleeps 60; send SIGTERM to wrapper A
    # assert A returncode == 128 + signal.SIGTERM, A's child pid not alive, test-queue has no tickets,
    # and a following quick run B exits 0 without a "waiting" line

def test_missing_command(self):
    # COMMAND "vibe-no-such-command-xyz"; assert returncode == 127,
    # stderr contains "command not found: vibe-no-such-command-xyz", test-queue has no tickets

def test_unsafe_state_dir_refused(self):
    # three cases: DIR/test-queue is a symlink to a private dir; DIR/test-queue has mode 0o777;
    # (skip the not-owned case: it needs another user)
    # assert returncode == 2, stderr contains "unsafe state directory", no ticket written anywhere

def test_usage_errors(self):
    # no "--" command; --deadline-minutes 0; --deadline-minutes -1
    # assert returncode == 2 each
```

- [ ] **Step 2: Run them to verify they fail**

Run: `python3 -B -m unittest tests.tooling.test_run_queued -v`
Expected: FAIL/ERROR, script missing.

- [ ] **Step 3: Implement `scripts/run_queued.py`** with `main(argv: list[str] | None = None) -> int` and `if __name__ == "__main__": sys.exit(main())`, per the mechanics above. Module docstring: one line saying it serializes one user's local full test runs and stops hung ones. Add it to `package.json` `files` and `scripts/manifest.py` `FILES`.

- [ ] **Step 4: Run the affected tier**

Run: `python3 -B -m unittest tests.tooling.test_run_queued tests.tooling.test_package -v && python3 -B scripts/validate.py`
Expected: all pass; `validation: passed (65 files, ...)`.

- [ ] **Step 5: Commit**

```bash
git add scripts/run_queued.py tests/tooling/test_run_queued.py package.json scripts/manifest.py
git commit -m "feat: queue local full test runs across sessions"
```

### Task 2: Test-scope notes

**Files:**
- Modify: `src/skill-advice.js`
- Modify: `tests/plugin/skill-advice.test.js`

**Interfaces:**
- Consumes: Task 1's CLI path `scripts/run_queued.py`.
- Produces: `skillNote(skill)` output gains a test-scope note for `writing-plans`, `executing-plans`, `subagent-driven-development`, `test-driven-development`, `using-git-worktrees` and `finishing-a-development-branch` when `onboarded()` is `true`. Composition order, joined by `"\n"`: existing skill note (with any sweep line), test-scope note, ship note.

Note texts (exact; `${QUEUE}` is `fileURLToPath(new URL("../scripts/run_queued.py", import.meta.url))`, `OVERRIDE` is the existing constant):

```js
const SIZED = "vibe-workflow: your human partner asks for test runs sized to the change. "
const TIERS = "The affected tier is the tests of the changed modules plus their callers. The full gate is the whole " +
  "suite, once per branch, on the final tree. The plan header names both commands and where the full gate runs: " +
  "`ci <jobs>`, every CI job that together runs the full suite, hosted or self-hosted; or `local`, when no CI job " +
  "runs it. Running the full gate means: with `ci`, push and wait for every named job on the pushed head; with " +
  `\`local\`, run \`python3 -B ${QUEUE} --deadline-minutes <twice the expected duration, or 60> -- <full command>\`, ` +
  "which waits for other sessions' full runs and stops a hung run. "
const FAILED = "If the full gate fails: rerun the failing test once to rule out a flaky test; run it on the merge base, " +
  "and if it fails there, report it as predating the branch; if the branch added the test, the task that added it " +
  "owns the failure; otherwise run `git bisect run <failing test command>` over the branch to find the task that " +
  "broke it. "
const GATE = "After the final review and its fix pass, the full gate runs once, as finishing-a-development-branch's " +
  "Step 1; if it fails, return to the fix pass. "
const TEST_NOTES = {
  "writing-plans": SIZED + TIERS + "Before writing tasks, read the project's test config, package scripts and CI " +
    "workflows, and write in the plan header: the affected-tier command form, the full command, where the full gate " +
    "runs, the expected full-run duration when known, and whether a per-test timeout stops hung tests; if none does, " +
    "propose one to your human partner and do not wait for the answer. Each task names its affected command as its " +
    "test command. A task that touches shared test fixtures, test setup files, config, schemas or test " +
    "infrastructure names the full command, run through the queue. The final task names its affected command too: " +
    "the full gate is not a task. The plan reviewer also checks that each task's affected command covers that " +
    "task's changes. " + OVERRIDE,
  "executing-plans": SIZED + TIERS + "Each task's task-done runs the command its brief names, not the full suite. In " +
    "the fix pass after the final review, each fix runs its affected tests. " + GATE + FAILED + OVERRIDE,
  "subagent-driven-development": SIZED + TIERS + "Write into each implementer's brief, in these words: \"Run " +
    "`<the task's affected command>` before committing; do not run the full suite.\" The implementer template " +
    "otherwise asks for a full run before each commit, and implementers never see this note. " + GATE + FAILED + OVERRIDE,
  "test-driven-development": SIZED + "Before you call a change done, run the affected tier: the tests of the " +
    "changed modules plus their callers. Inside a plan, run the command the task names. The full suite runs once " +
    "per branch, before integration, not per change. " + OVERRIDE,
  "using-git-worktrees": SIZED + "For the baseline, run only tests that already exist for the modules the plan " +
    "touches, never a test the plan will add; or, when the plan's full gate is `ci <jobs>`, use those jobs' result " +
    `on the base commit. Without a plan, run the full suite as \`python3 -B ${QUEUE} --deadline-minutes 60 -- ` +
    "<command>`. " + OVERRIDE,
  "finishing-a-development-branch": SIZED + "Step 1's full suite is the plan's full gate, run once per branch. With " +
    "`ci <jobs>`, push when the work is ready, not per task, and require every named job to pass on the current " +
    "head; a green check that does not run the suite, such as lint, does not count. Otherwise run " +
    `\`python3 -B ${QUEUE} --deadline-minutes <twice the expected duration, or 60> -- <full command>\`. ` + FAILED + OVERRIDE,
}
```

- [ ] **Step 1: Write the failing tests** in `tests/plugin/skill-advice.test.js`:
  - Copy the six texts above into the test file as constants (`QUEUE` computed there as `fileURLToPath(new URL("../../scripts/run_queued.py", import.meta.url))`).
  - `test("test-scope notes reach the six skills in any onboarded project")`: for settings `on`, `{ state: "off" }`, `{ state: "not_onboarded" }`, `null`, with `shipCheck: async () => false`: `test-driven-development` and `executing-plans` (plain and `superpowers:`-prefixed) return exactly their note; `writing-plans` returns `PLAN + "\n" + TEST_PLAN`.
  - `test("test-scope notes need an onboarded project")`: `isOnboarded: false` and an `onboarded` that throws give `null` for `test-driven-development`, `executing-plans` and `writing-plans`.
  - `test("test-scope notes name the queue by absolute path and no model")`: every note matches `MODEL_NAME` negatively; the `executing-plans`, `using-git-worktrees` and `finishing-a-development-branch` notes contain `QUEUE`, and `QUEUE` starts with `/` and ends with `/scripts/run_queued.py`.
  - `test("onboarded is read once per skillNote")`: `calls.onboarded === 1` after one `skillNote("writing-plans")`.
  - Update existing expectations to the new composition order: `using-git-worktrees` (lines 20, 45-46, 137-149: `WORKTREE[+"\n"+SWEEP_LINE]+"\n"+TEST_WORKTREE`, and with git workflow off, `TEST_WORKTREE` alone), `finishing-a-development-branch` (lines 39-44, 87-94: workflow note, then `TEST_FINISH`, then `SHIP_FINISH`), `subagent-driven-development` (line 77: `TEST_SDD + "\n" + SHIP_FINAL`), `writing-plans` (lines 101-102: `PLAN + "\n" + TEST_PLAN`). Cases with `isOnboarded: false` keep their current expectations.

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test tests/plugin/skill-advice.test.js`
Expected: FAIL on the new and updated tests.

- [ ] **Step 3: Implement** `TEST_NOTES` and the composition in `createSkillAdvisor` in `src/skill-advice.js`, importing `fileURLToPath` from `node:url`. Read `onboarded()` lazily and once per call; any throw leaves the test note out and never throws (same `try`/`catch` style as now).

- [ ] **Step 4: Run the affected tier**

Run: `node --test tests/plugin/skill-advice.test.js tests/plugin/plugin.test.js`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/skill-advice.js tests/plugin/skill-advice.test.js
git commit -m "feat: size test runs in onboarded projects"
```

- [ ] **Step 6: Run the injection check** (pre-authorized by `AGENTS.md` when injected notes change)

Run: `python3 -B scripts/live_check.py --injection`
Expected: passes. If it fails, stop and report to your human partner.

### Task 3: Readiness rule and documentation

**Files:**
- Modify: `skills/vibe-pull-requests/references/procedure.md` (Readiness section, line 35-40)
- Modify: `docs/development.md` (after the "Notes, as built" list ending line 1019)
- Modify: `README.md` (through the `impeccable` skill only)

**Interfaces:**
- Consumes: Task 1's CLI; Task 2's note names.

- [ ] **Step 1: Readiness.** In `procedure.md` Readiness, after "every required check passed (skipped, cancelled, timed-out and absent checks do not count);", add: "when the plan names the CI jobs that run the full suite, each of them counts as required here, whatever the repository marks as required;".
- [ ] **Step 2: Development notes.** Add a "Test scope notes, as built" paragraph: the six skills, the `onboarded` gate, the composition order, the wrapper's CLI, exit codes and ticket mechanics, and that `--injection` does not cover skill-load notes (as stated at line 1016).
- [ ] **Step 3: README.** Load the `impeccable` skill and add at most four lines saying onboarded projects run affected tests per task and one full suite per branch, with local full runs queued. No new section unless the skill's review calls for one.
- [ ] **Step 4: Run the affected tier**

Run: `python3 -B scripts/validate.py && python3 -B -m unittest tests.tooling.test_package -v`
Expected: pass.

- [ ] **Step 5: Commit**

```bash
git add skills/vibe-pull-requests/references/procedure.md docs/development.md README.md
git commit -m "docs: record test scope notes and readiness rule"
```

## After the final review

The full gate runs once: open the pull request per `vibe-pull-requests` and require the four `Check` jobs named above to pass on its head.
