# Test Scope by Default Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Onboarded projects run affected tests per task and one full suite per branch, with local full runs queued across sessions and killed at a deadline.

**Architecture:** A shipped, stdlib-only Python wrapper (`scripts/run_queued.py`) admits one local full run at a time per OS user through an exclusive run lock, orders waiters with lock-held ticket files, and enforces a deadline. `src/skill-advice.js` adds a test-scope note to six Superpowers skills in every onboarded project; the notes name the wrapper by absolute path. `vibe-pull-requests` readiness requires the plan's full gate evidence on the current head.

**Tech Stack:** Node ESM (`node:test`), Python 3.11+ stdlib (`fcntl`, `subprocess`, `math`, `unittest`).

**Spec:** `docs/superpowers/specs/2026-12-06-test-scope-design.md`

## Test tiers for this plan

- Affected tier: each task names its command.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`
- Full gate: `ci` — the four `Check` workflow jobs `test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`, `test (macos-latest, Python 3.11)`, `test (macos-latest, Python 3.x)`. `Check` runs on pull requests, not branch pushes, so open the draft pull request first, then wait for the four jobs on its head. It runs once, after the final review and its fixes.
- Per-test timeout: none in this repository. Proposed to the human partner at plan hand-off; work does not wait for the answer.

## Global Constraints

- Python: stdlib only; no `runtime.*` import in `scripts/run_queued.py`; under 1000 lines; macOS and Linux.
- Every new shipped file goes in both `package.json` `files` and `scripts/manifest.py` `FILES` in the same commit.
- No machine paths (`/Users/<name>/`) in shipped files; the wrapper path in notes is computed from `import.meta.url`.
- Notes are gated on `onboarded() === true`; no new setting and no onboarding question.
- Every new note ends with the existing `OVERRIDE` sentence and names no model.
- `onboarded()` is called at most once per `skillNote` call.
- The queue needs independent behavior and security review regardless of the project's security-review setting: it touches shared machine state and runs commands.

## Review Focus

1. A waiter whose ticket sorts first appears while another run holds the slot: it waits; two runs never overlap. (Task 1, `test_early_ticket_never_preempts_running_slot`)
2. The wrapper is killed with SIGKILL mid-run: the next run waits until the orphaned command exits. (Task 1, `test_sigkilled_wrapper_keeps_slot_until_command_exits`)
3. A command whose child ignores SIGTERM passes its deadline: the group is killed with SIGKILL after the grace period and the slot frees. (Task 1, `test_deadline_kills_term_ignoring_group`)
4. An unsafe `DIR` (symlink or group/world-writable) with no queue yet: refused before anything is created beneath it. (Task 1, `test_unsafe_state_dir_refused`)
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
  - `M`: finite positive float (`math.isfinite(M) and M > 0`), default `60`. `DIR`: default `~/.local/state/vibe-workflow`; queue lives in `DIR/test-queue/`.
  - COMMAND runs as an argv list, no shell, inheriting stdin/stdout/stderr, in a new session (`start_new_session=True`). Compound commands are passed as `sh -c '<command>'`.
  - Exit codes: the command's own code; `128+n` when it died from signal `n` or the wrapper got SIGINT/SIGTERM; `124` deadline; `127` command not found; `2` usage error or unsafe state directory.
  - Stderr lines, exact prefixes: `vibe-workflow queue: waiting, {n} run(s) ahead` (each time `n` changes), `vibe-workflow queue: waiting for the running slot ({path})` (first in line but the run lock is held; `path` is the run lock), `vibe-workflow queue: started after waiting {s}s` (only if it waited), `vibe-workflow queue: stopped after {M} minutes as a hang` (deadline), `vibe-workflow queue: command not found: {name}`, `vibe-workflow queue: unsafe state directory: {path}`.

Queue mechanics (what the tests do not fully determine):

- State dirs, in order: if `DIR` is missing, create it with mode `0700`. `lstat` `DIR` and refuse (exit 2) if it is a symlink, not owned by `os.getuid()`, or `st_mode & 0o022`. Only then create `DIR/test-queue` (`0700`) if missing and check it the same way.
- Run lock: `DIR/test-queue/run.lock`, opened `O_CREAT|O_RDWR|O_NOFOLLOW`, mode `0600`. Only the holder of `flock(LOCK_EX)` on it runs. This alone guarantees no overlap; tickets only order waiters.
- Ticket: name `f"{time.time_ns():020d}-{os.getpid()}"`. Create `.{name}.new` with `O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW`, mode `0600`, take `flock(LOCK_EX)`, then `os.rename` to `{name}`. Scanners skip names starting with `.` and `run.lock`.
- Wait loop, every 0.2 s: list tickets sorted by name; for each other ticket, open it `O_RDWR|O_NOFOLLOW` and try `flock(LOCK_EX|LOCK_NB)`: acquired means its owner is gone, so unlink it and close; `BlockingIOError` means alive. When no live ticket sorts before ours, try `flock(run.lock, LOCK_EX|LOCK_NB)`; on success, run; otherwise keep waiting.
- Run: pass the run-lock descriptor to the command (`pass_fds=(run_fd,)`), so the lock stays held until the wrapper and the command have both exited, even if the wrapper is SIGKILLed. Deadline starts when the command starts. At the deadline, `os.killpg(pgid, SIGTERM)`, wait up to `GRACE = 5` seconds, then `os.killpg(pgid, SIGKILL)`; print the hang line; exit 124.
- SIGINT/SIGTERM to the wrapper, waiting or running: stop the command's group as above if running, then clean up and exit `128+n`.
- Always (`finally`): unlink our ticket, then close the ticket and run-lock descriptors.

- [ ] **Step 1: Write the failing tests** in `tests/tooling/test_run_queued.py`, each running the script as a subprocess with `--state-dir` set to a fresh `tempfile.mkdtemp()` (mode `0700`). Children are `sys.executable -c ...` snippets or `sh -c` strings that append `start <time>` / `end <time>` lines to a log file; wait on marker files, never fixed sleeps, with a 20 s cap per wait. To force a ticket that sorts first, launch the wrapper through `runpy` with `time.time_ns` patched to return `1`, the way `tests/tooling/test_archive.py` freezes `time.strftime`.

```python
def test_passes_exit_code_and_output(self):
    # child prints "hello" to stdout and exits 3
    # assert returncode == 3 and stdout == "hello\n"

def test_second_run_waits_for_first(self):
    # A: sh -c '<write start> && <wait for release file> && <write end>'  (compound command stays in the slot)
    # B started after A's "start"; B's stderr contains "vibe-workflow queue: waiting, 1 run(s) ahead"
    # release A; assert B's start >= A's end and B's stderr contains "started after waiting"

def test_arrival_order(self):
    # A holds (release file); start B, wait until B's stderr shows "waiting", then start C
    # release A; assert log order of starts is A, B, C

def test_simultaneous_runs_never_overlap(self):
    # start three wrappers back to back, each child sleeps 0.3 s between start and end lines
    # assert the three [start, end] intervals are pairwise disjoint

def test_early_ticket_never_preempts_running_slot(self):
    # A running (release file); start C with time.time_ns patched to 1, so C's ticket sorts before A's
    # assert C's stderr shows "waiting for the running slot" and C has not started; release A;
    # assert C's start >= A's end

def test_sigkilled_wrapper_keeps_slot_until_command_exits(self):
    # A's command writes its pid, waits for a release file, writes "end"; SIGKILL wrapper A
    # start B; assert B has not started while A's command lives; release A's command
    # assert B's start >= A's command "end"

def test_dead_ticket_is_reclaimed(self):
    # create an unlocked ticket file "00000000000000000001-1" in DIR/test-queue
    # run a quick command; assert it exits 0 promptly and that ticket file is gone

def test_deadline_stops_hung_run(self):
    # --deadline-minutes 0.01; child writes its pid, then sleeps 60
    # assert returncode == 124, stderr contains "stopped after 0.01 minutes as a hang", child pid not alive

def test_deadline_kills_term_ignoring_group(self):
    # --deadline-minutes 0.01; child ignores SIGTERM, starts a grandchild that ignores SIGTERM, writes both pids, sleeps 60
    # assert returncode == 124 within GRACE + 10 s, both pids not alive, and a following quick run exits 0 without waiting

def test_signal_stops_child_and_frees_slot(self):
    # A's child writes its pid then sleeps 60; send SIGTERM to wrapper A
    # assert A returncode == 128 + signal.SIGTERM, A's child not alive, no tickets left,
    # and a following quick run B exits 0 without a "waiting" line

def test_missing_command(self):
    # COMMAND "vibe-no-such-command-xyz"; assert returncode == 127,
    # stderr contains "command not found: vibe-no-such-command-xyz", no tickets left

def test_unsafe_state_dir_refused(self):
    # cases: DIR/test-queue is a symlink to a private dir; DIR/test-queue mode 0o777;
    # DIR itself a symlink with no test-queue; DIR mode 0o777 with no test-queue
    # assert returncode == 2, stderr contains "unsafe state directory", nothing created under DIR or its target

def test_usage_errors(self):
    # no "--" command; --deadline-minutes 0, -1, inf, nan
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
- Modify (only if the check rewrites it): `tests/tooling/opencode-verified.json`

**Interfaces:**
- Consumes: Task 1's CLI path `scripts/run_queued.py`.
- Produces: `skillNote(skill)` output gains a test-scope note for `writing-plans`, `executing-plans`, `subagent-driven-development`, `test-driven-development`, `using-git-worktrees` and `finishing-a-development-branch` when `onboarded()` is `true`. Composition order, joined by `"\n"`: existing skill note (with any sweep line), test-scope note, ship note. `PLAN_REVIEW` gains one ranked item.

`PLAN_REVIEW` change (exact): after "and steps a cheap implementer could misread;" insert " task test commands that do not cover the task's changes;".

Note texts (exact; `${QUEUE}` is `fileURLToPath(new URL("../scripts/run_queued.py", import.meta.url))`, `OVERRIDE` is the existing constant):

```js
const SIZED = "vibe-workflow: your human partner asks for test runs sized to the change. "
const RUN = `python3 -B '${QUEUE}' --deadline-minutes <twice the expected duration, or 60> -- sh -c '<full command>'`
const TIERS = "The affected tier is the tests of the changed modules plus their callers. The full gate is the whole " +
  "suite, once per branch, on the final tree. The plan header names both commands and where the full gate runs: " +
  "`ci <jobs>`, every CI job that together runs the full suite, hosted or self-hosted; or `local`, when no CI job " +
  "runs it. Running the full gate means: with `ci`, open the draft pull request if none exists, push, and wait " +
  `for every named job on the pushed head; with \`local\`, run \`${RUN}\`, which waits for other sessions' full ` +
  "runs and stops a hung run. "
const FAILED = "If the full gate fails: rerun the failing test once to rule out a flaky test; run it on the merge base, " +
  "and if it fails there, report it as predating the branch; if the branch added the test, the task that added it " +
  "owns the failure; otherwise run `git bisect run <failing test command>` over the branch to find the task that " +
  "broke it. "
const GATE = "After the final review and its fix pass, the full gate runs once, as finishing-a-development-branch's " +
  "Step 1. Keep this plan's workspace and ledger until that gate passes; if it fails, return to the fix pass. "
const TEST_NOTES = {
  "writing-plans": SIZED + TIERS + "Before writing tasks, read the project's test config, package scripts and CI " +
    "workflows, and write in the plan header: the affected-tier command form, the full command, where the full gate " +
    "runs, the expected full-run duration when known, and whether a per-test timeout stops hung tests; if none does, " +
    "propose one to your human partner when you hand over the plan, and do not wait for the answer. Each task names " +
    "its affected command as its test command. A task that touches shared test fixtures, test setup files, config, " +
    "schemas or test infrastructure names the full command, run through the queue. The final task names its " +
    "affected command too: the full gate is not a task. " + OVERRIDE,
  "executing-plans": SIZED + TIERS + "Each task's task-done runs the command its brief names, not the full suite. In " +
    "the fix pass after the final review, each fix runs its affected tests. " + GATE + FAILED + OVERRIDE,
  "subagent-driven-development": SIZED + TIERS + "Write into each implementer's brief, in these words: \"Run " +
    "`<the task's test command>` before committing. Run the full suite only if that is the command the task names, " +
    "and then only as written, through the queue.\" The implementer template otherwise asks for a full run before " +
    "each commit, and implementers never see this note. " + GATE + FAILED + OVERRIDE,
  "test-driven-development": SIZED + "Before you call a change done, run the affected tier: the tests of the " +
    "changed modules plus their callers. Inside a plan, run the command the task names. The full suite runs once " +
    "per branch, before integration, not per change. " + OVERRIDE,
  "using-git-worktrees": SIZED + "For the baseline, run only tests that already exist for the modules the plan " +
    "touches, never a test the plan will add; or, when the plan's full gate is `ci <jobs>`, use those jobs' result " +
    `on the base commit. Without a plan, run the full suite as \`python3 -B '${QUEUE}' --deadline-minutes 60 -- sh ` +
    "-c '<command>'`. " + OVERRIDE,
  "finishing-a-development-branch": SIZED + "Step 1's full suite is the plan's full gate, run once per branch. With " +
    "`ci <jobs>`, open the draft pull request first if none exists, push when the work is ready, not per task, and " +
    "require every named job to pass on the current head; a green check that does not run the suite, such as lint, " +
    `does not count. Otherwise run \`${RUN}\` on the current head and keep its output as the readiness evidence. ` +
    "If CI runs the full suite on every push and does not cancel superseded runs, propose that to your human " +
    "partner; never edit CI yourself. " + FAILED + OVERRIDE,
}
```

- [ ] **Step 1: Write the failing tests** in `tests/plugin/skill-advice.test.js`:
  - Copy the six texts and the `PLAN_REVIEW` change into the test file as constants (`QUEUE` computed there as `fileURLToPath(new URL("../../scripts/run_queued.py", import.meta.url))`).
  - `test("test-scope notes reach the six skills in any onboarded project")`: for settings `on`, `{ state: "off" }`, `{ state: "not_onboarded" }`, `null`, with `shipCheck: async () => false`: `test-driven-development` and `executing-plans` (plain and `superpowers:`-prefixed) return exactly their note; `writing-plans` returns `PLAN + "\n" + TEST_PLAN`.
  - `test("test-scope notes need an onboarded project")`: `isOnboarded: false` and an `onboarded` that throws give `null` for `test-driven-development`, `executing-plans` and `writing-plans`.
  - `test("test-scope notes name the quoted queue path and no model")`: every note matches `MODEL_NAME` negatively; the `executing-plans`, `using-git-worktrees` and `finishing-a-development-branch` notes contain `` `'${QUEUE}'` ``, and `QUEUE` starts with `/` and ends with `/scripts/run_queued.py`.
  - `test("onboarded is read once per skillNote")`: `calls.onboarded === 1` after one `skillNote("writing-plans")`.
  - Update existing expectations: `PLAN_STEP` gets the `PLAN_REVIEW` change; `using-git-worktrees` (lines 20, 45-46, 137-149: `WORKTREE[+"\n"+SWEEP_LINE]+"\n"+TEST_WORKTREE`, and with the git workflow off, `TEST_WORKTREE` alone); `finishing-a-development-branch` (lines 39-44, 87-94: workflow note, then `TEST_FINISH`, then `SHIP_FINISH`); `subagent-driven-development` (line 77: `TEST_SDD + "\n" + SHIP_FINAL`); `writing-plans` (lines 101-102: `PLAN + "\n" + TEST_PLAN`). Cases with `isOnboarded: false` keep their current expectations.

- [ ] **Step 2: Run them to verify they fail**

Run: `node --test tests/plugin/skill-advice.test.js`
Expected: FAIL on the new and updated tests.

- [ ] **Step 3: Implement** `TEST_NOTES`, the `PLAN_REVIEW` change and the composition in `createSkillAdvisor` in `src/skill-advice.js`, importing `fileURLToPath` from `node:url`. Read `onboarded()` lazily and once per call; any throw leaves the test note out and never throws (same `try`/`catch` style as now).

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
Expected: passes. If it fails, stop and report to your human partner. If it rewrote `tests/tooling/opencode-verified.json`, commit that file: `git commit -m "test: record injection check" tests/tooling/opencode-verified.json`.

### Task 3: Readiness rule and documentation

**Files:**
- Modify: `skills/vibe-pull-requests/references/procedure.md` (Readiness section, lines 35-40)
- Modify: `docs/development.md` (after the "Notes, as built" list ending line 1019)
- Modify: `README.md` (through the `impeccable` skill only)

**Interfaces:**
- Consumes: Task 1's CLI; Task 2's note names.

- [ ] **Step 1: Readiness.** In `procedure.md` Readiness, after "every required check passed (skipped, cancelled, timed-out and absent checks do not count);", add: "when the plan names the CI jobs that run the full suite, each of them counts as required here, whatever the repository marks as required; when the plan's full gate is local, a full run through the vibe-workflow queue on this head, whose passing output you observed, is required;".
- [ ] **Step 2: Development notes.** Add a "Test scope notes, as built" paragraph: the six skills, the `onboarded` gate, the composition order, the `PLAN_REVIEW` item, the wrapper's CLI, exit codes, run lock and ticket mechanics, and that `--injection` does not cover skill-load notes (as stated at line 1016).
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

1. Independent behavior and security review of the whole branch, with the queue (`scripts/run_queued.py`) as its named security focus, whatever the security-review setting.
2. The full gate runs once: open the draft pull request per `vibe-pull-requests`, then require the four `Check` jobs named above to pass on its head.
