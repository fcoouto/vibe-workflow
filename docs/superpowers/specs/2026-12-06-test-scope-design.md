# Design: test scope by default

Status: approved design pending; two independent reviews folded in. Nothing built.

## Intent and why

Default vibe-workflow behavior for every onboarded project. As projects grow,
their suites grow, and two costs grow with them:

1. Agents wait for full suites (real case: ~23 minutes per run; one hang
   burned 40).
2. Several sessions on one machine run full suites at once and fight for CPU.

Cause: the Superpowers skills vibe-workflow builds on run the full suite once
per task, not once per branch:

- `executing-plans`: each task ends with `scripts/task-done ... -- <test
  command>`, "the test command the brief names for the whole task"
  (`SKILL.md:226`); it rejects deferring runs to the end because "per-step runs
  are how you learn which step broke it" (`:314`); in the fix pass after the
  final review, every fix runs the whole suite (`:282`).
- `subagent-driven-development` implementer prompt: focused test while editing,
  full suite once before each task's commit (`implementer-prompt.md:47`).
- `test-driven-development`: run the project's test command before calling a
  change done.
- `using-git-worktrees`: full "clean baseline" in every new worktree
  (`SKILL.md:121`).
- `finishing-a-development-branch`: full suite before integrating.

A 5-task plan with 3 review fixes runs the full suite about 8 times. Nothing
covers hangs or contention between sessions.

## Goals

- One full-suite run per branch, on the final tree, in the cheapest place that
  does not load the user's machine.
- Keep the purpose of per-step runs (find which step broke it) without a full
  run per step.
- Local full runs of one OS user's sessions never overlap.
- A hung run is killed at a deadline.
- Works for any language and any (or no) CI.
- No change to the project's AGENTS.md, no edit to Superpowers files, no new
  onboarding question.

## Non-goals

- vibe-workflow computing affected tests itself (import graphs, coverage).
- Editing a user's CI or test configuration without approval.
- Persisting test commands per project.
- Coordinating with CI runners or other OS users.

## Anti-goals

- A regression reaches the main branch because no full run covered the final
  tree.
- "Tests pass" claimed from an affected-tier run.
- Test commands read from a committed file and injected into agent prompts.

## Approaches considered

Where the full gate runs:

- A. CI as the full gate. Frees the machine; needs CI that runs the full suite.
- B. A machine-wide local queue. Works without CI; queued sessions wait, but
  runs never contend.
- C. Fewer full runs only. No answer to contention.
- Chosen: A and B, picked per plan by whether CI runs the full suite. A default
  must handle projects with and without such CI.

Where the test commands live:

- AGENTS.md `## Testing` section: rejected; the user wants no AGENTS.md change.
- `.vibe-workflow/settings.json`: rejected; that file accepts only booleans by
  design (`src/project.js:172`) and is committed, so injecting its strings into
  prompts would let a pushed "test command" run on agents' machines.
- The plan: chosen. Superpowers already runs "the command the brief names", so
  this adds no new command source.

## Design

### 1. Activation

On for every onboarded project, including projects onboarded before this
ships. No onboarding question and no new setting: the notes use the existing
`onboarded` gate, like the `brainstorming` and `writing-plans` notes in
`src/skill-advice.js`. An explicit request from the user in a session
overrides it (the existing override sentence).

### 2. Reconciling with Superpowers

`using-superpowers` states user instructions outrank skills. The notes use
vibe-workflow's existing "your human partner asks..." form. No Superpowers file
changes.

- Per task: the affected tier (tests of the changed modules plus their
  callers). Breakage inside that scope still shows at its step.
- Fallback: a task touching shared test fixtures, test setup files (such as
  `conftest.py`), config, schemas or test infrastructure runs the full command
  for that task, through the local queue.
- Fix pass after the final review: the affected tier per fix. The full gate
  runs once, after the final review and its fix pass (or after the final review
  when nothing needs fixing). `executing-plans`'s own rule still holds: the pass
  is not over until the gate is green.
- A failed full gate: rerun the failing test once to rule out a flaky test.
  Then run it on the merge base: if it fails there, it predates the branch;
  report it, no bisect. If the test is new, the task that added it owns it.
  Otherwise each task is its own commit; `git bisect run <failing test>` over
  the branch finds the step.

### 3. Commands live in the plan

The `writing-plans` note asks the plan author to read the project's test
config, package scripts and CI workflows, and to write into the plan header:

- the affected-tier command form for this project;
- the full command and where the full gate runs:
  - `ci <jobs>`: every CI job that together runs the full suite (all shards),
    hosted or self-hosted;
  - `local`: no CI job runs the full suite;
- the expected full-run duration when known (CI history or the user);
- whether a per-test timeout that kills hung tests exists. If not, the plan
  proposes one to the user; declining does not block work.

Each task brief names its affected command; the final task runs the affected
tier like the others. The full gate is a step after the final review, not a
task.

The existing plan review (`PLAN_REVIEW` in `src/skill-advice.js`) gains one
item: each brief's affected command covers that task's changes.

### 4. Notes per skill

- `writing-plans`: section 3.
- `executing-plans`: section 2; each task's `task-done` runs the brief's
  affected command; the full gate after the final review.
- `subagent-driven-development`: section 2, and the controller writes into
  each implementer's brief, explicitly, "run `<affected command>` before
  committing; do not run the full suite". The implementer template otherwise
  demands a full run, and the child never sees the skill note.
- `test-driven-development`: outside a plan, run the affected tier before
  calling the change done; the full gate runs before integration.
- `using-git-worktrees`: the baseline runs only tests that already exist, for
  the modules the plan touches, or uses the named CI jobs' result on the base
  commit. Never a test the plan will add.
- `finishing-a-development-branch` and `vibe-pull-requests` readiness: with a
  `ci` gate, every named job must pass on the current head with the base
  unchanged since (the existing readiness rule); a green lint-only check does
  not count. Push when the work is ready, not per task. With a `local` gate,
  run the full command through the queue.

### 5. Local queue

A shipped wrapper runs a command while holding a slot under
`~/.local/state/vibe-workflow/`: `<wrapper> -- <full command>`.

- Scope: sessions of one OS user that use the wrapper. CI is outside it.
- One slot by default. Sessions wait in arrival order.
- The slot frees when the wrapped process exits for any reason; a slot whose
  owner process is gone is reclaimed.
- Deadline: the wrapper kills the run at 2x the expected duration from the plan
  header, or 60 minutes when unknown, and reports it as a hang.
- It prints queue position and wait time.

### 6. Result reuse

None locally: a clean tree with an unchanged `HEAD` cannot prove which tree a
run tested. CI results are already tied to a head commit.

### 7. CI cost

Push once the work is ready, not per task. Cancelling superseded CI runs is
proposed to the user, never edited in.

## Costs accepted

- A break outside the affected scope surfaces at the end, not at its step;
  later tasks may need rework. The fallback and the bisect procedure bound it.
- Each plan rediscovers the commands; quality varies; the plan review checks.
- Work outside plans, and harnesses without vibe-workflow, do not get the
  tiers. Caveman `surgical-patch` and `verify-and-stop` are already
  proportional.
- No persistent off switch; a user opts out per session. Add one only if asked.

## Constraints

- Smallest sufficient change; reuse `src/skill-advice.js`, the `onboarded` gate
  and the existing plan review.
- New shipped files listed in `package.json` `files` and `scripts/manifest.py`.
- Failing test first for nontrivial behavior; independent behavior and
  security review (the queue touches shared machine state and runs commands).

## Calls made by the designer

- One queue slot; deadline 2x expected or 60 minutes.
- No local result reuse.
- Self-hosted CI counts as a `ci` gate.
- Baseline: existing tests of touched modules, or CI on the base commit.
- No persistent off switch (follows from "no extra onboarding question").

## Left to the builder

- Note wording, wrapper language (Node or the shipped Python runtime), lock
  mechanics, plan-header format.
