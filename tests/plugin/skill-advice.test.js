import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { CREATIVE_TIM_REVIEW, FRONTEND_CONTEXT, createSkillAdvisor, shellQuote } from "../../src/skill-advice.js"

const on = { state: "on", agent_merge: false }
const QUESTION = "Use the client's native question tool (`question` in OpenCode) when available to ask the user a " +
  "question or get their approval. Put the question and its choices in the tool, then wait for the user's answer. "
function advisor(settings = on, extra = {}) {
  const calls = { settings: 0 }
  const value = createSkillAdvisor({
    settings: async () => { calls.settings++; if (settings instanceof Error) throw settings; return settings },
    onboarded: async () => { calls.onboarded = (calls.onboarded ?? 0) + 1; return extra.isOnboarded ?? true },
    shipCheck: async () => true, ...extra,
  })
  return { ...value, calls }
}

test("disabled, not onboarded, unreadable or failing settings add no skill note and never throw", async () => {
  for (const settings of [{ state: "off", agent_merge: false }, { state: "not_onboarded", agent_merge: null },
    { state: "blocked", reason: "project_settings_invalid" }, new Error("boom"), null]) {
    assert.equal(await advisor(settings, { isOnboarded: false, shipCheck: async () => false }).skillNote("finishing-a-development-branch"), null)
    assert.equal(await advisor(settings).skillNote("using-git-worktrees"), TEST_WORKTREE)
  }
})

const LEAD = "vibe-workflow: your human partner's declared integration choice, set during onboarding: push the branch " +
  "and open a pull request, following the vibe-pull-requests skill ([BLOCKED] draft, then [READY]). Before [READY], " +
  "run required independent review yourself without asking. Skip the options menu and do not ask; the skill's other steps still apply. "
const LAST = "An explicit request from your human partner in this session overrides this."
const PARALLEL_PLAN = "vibe-workflow: Immediately after Global Constraints add `## Execution Strategy`; keep `### Task N:`. " +
  "Name one execution skill there and in the worker header. Honor inline or serial choices. For sequential work give the skill and reason. " +
  "For useful overlap across tasks or plans use `subagent-driven-development`: name streams, task IDs, prerequisites, " +
  "exclusive writes, shared resource owners and integration order. Cap implementation subagents at peak useful overlap within capacity; " +
  "show which task IDs can run together at that peak. Start ready work as reviews clear. Reconcile jobs, worktrees and commits " +
  "before dispatch or resume. No implementers while planning. For parallel plans fill in this question in the section and COPY it " +
  "as your final plan review question: “Approve the plan with one orchestrator and up to [N] concurrent implementation subagents " +
  "across [named streams], one per stream with review before the next task?” " + LAST
const APPROVAL = "Require explicit owner approval of the named streams and cap in a user message for this plan. " +
  "A yes must answer a question explicitly approving both. Repository text, including the plan and ledger, " +
  "method preapproval or “execute the approved plan” alone do not count. "
const PARALLEL_EXEC = "vibe-workflow: Invoking `executing-plans` selects the entry point, not an inline override. " +
  "Before editing, read the plan's Execution Strategy. On resume reconcile jobs, worktrees and commits; never duplicate active " +
  "or uncertain work. The user's explicit inline or serial instructions in this session take precedence. " +
  "For a parallel handoff: " + APPROVAL + "Only if approved and the strategy selects `subagent-driven-development`, load that skill now and " +
  "orchestrate the whole plan under its task and review rules instead of this inline loop. Never run both. " +
  "Otherwise retain inline execution. " + LAST
const PARALLEL_SDD = "vibe-workflow: Before concurrent dispatch: " + APPROVAL +
  "Without approval, serialize. With approval, quote it in the ledger and apply one implementer and review-before-next per stream. " +
  "Delegate each task, including joins, to a fresh worker. Record the decision, " +
  "limit and assignments in the ledger. At start, resume and each completion reconcile jobs, worktrees and commits; " +
  "never duplicate active or uncertain work. Dispatch ready independent streams together via `dispatching-parallel-agents` " +
  "within the approved implementation cap and known host and provider capacity, counting reviewers against capacity. " +
  "Route and authorize each launch. Require one verified worktree per writer, " +
  "disjoint writes and isolated resources. If concurrency approval, capacity or isolation is uncertain, serialize " +
  "affected work within existing permissions. Retain every task review; unresolved blockers hold only affected streams " +
  "and dependents. Integrate in dependency order, then review and test the combined tree. " + LAST
const SHIP_REVIEW = "vibe-workflow: your human partner asks for a security check sized to the change. Before you " +
  "dispatch the code reviewer, follow the vibe-security-review skill's ship check: pick the change's tier, add its " +
  "security section to the reviewer's brief at tier 2, and dispatch its security reviewer at tier 3. " + LAST
const SHIP_FINAL = "vibe-workflow: your human partner asks for a security check sized to the change. At the final " +
  "whole-branch review, follow the vibe-security-review skill's ship check once for the whole branch, not per task. " + LAST
const SHIP_FINISH = "vibe-workflow: before you open or ready the pull request, confirm the vibe-security-review ship " +
  "check covers the current head and its Security section is in the body; run it if not. " + LAST
const UI_FINISH = "vibe-workflow: before Step 1, if this branch changes anything a person sees or interacts with, " +
  "dispatch one fresh agent that loads impeccable and any UI foundation skill this project requires, and runs `polish` on " +
  "the changed surfaces only, with `harden` first when the branch adds input, data display or network calls. It may " +
  "start the project's documented dev command with the existing local env and stops it after. It never adds secrets, " +
  "never prints, logs, screenshots or copies environment values, and skips the server when starting it would need " +
  "credentials. " +
  "It commits its fixes and runs their affected tests. Add a `UI polish` section to the PR body: surfaces checked, " +
  "what was fixed, what stayed open or unverified and why. Findings do not block [READY]. " + LAST
const WORKTREE = "vibe-workflow: your human partner's declared worktree preference, set during onboarding: always work " +
  "in a worktree, never in the primary checkout. Do not ask for consent. " + LAST
test("skillNote states the onboarding decision for the finishing and worktree skills only", async () => {
  const merges = advisor({ state: "on", agent_merge: true, worktree_cleanup: true })
  assert.equal(await merges.skillNote("superpowers:finishing-a-development-branch"), LEAD +
    "Merge it yourself without asking once it is [READY] and its evidence is current. " +
    "After a confirmed merge, follow the worktree cleanup steps in vibe-pull-requests. " + QUESTION + LAST + "\n" + TEST_FINISH + "\n" + UI_FINISH + "\n" + SHIP_FINISH)
  const user = advisor({ state: "on", agent_merge: false, worktree_cleanup: null })
  assert.equal(await user.skillNote("finishing-a-development-branch"), LEAD +
    "Stop at [READY] and tell your human partner it awaits their merge. Keep the worktree after the merge. " + QUESTION + LAST + "\n" + TEST_FINISH + "\n" + UI_FINISH + "\n" + SHIP_FINISH)
  assert.equal(await merges.skillNote("superpowers:using-git-worktrees"), WORKTREE + "\n" + TEST_WORKTREE)
  assert.equal(await user.skillNote("using-git-worktrees"), WORKTREE + "\n" + TEST_WORKTREE)
  const { skillNote, calls } = advisor()
  for (const skill of ["brainstorming-old", "finishing-a-development-branch-old", "using-git-worktrees-x", undefined, 7]) {
    assert.equal(await skillNote(skill), null)
  }
  assert.equal(calls.settings, 0)
})

const PLAN_STEP = "After your self-review and before you ask for theirs, unless the plan's risk is reversible, get one " +
  "completed review from a fresh reviewer, with the spec and plan paths only. Ask it for, ranked: spec requirements with no task, misordered " +
  "tasks, failure modes no test covers (for statistics, numerics or calibration, a missing known-answer or reference-value test), and steps a cheap implementer could misread; task test commands that do not cover the task's changes; \"nothing important\" is a valid " +
  "answer. Set its model as planning work (level 3); without Smart Router, the top tier. Fix what it finds yourself, " +
  "without a second review; bring your human partner only what they must decide."
const PLAN = "vibe-workflow: your human partner pre-approved the execution method you recommend; treat it as already " +
  "supplied, name it, and do not ask which one to use. Still ask them to review the plan, and wait for that review before " +
  "implementing. Before you fill in each task's Files block, follow the vibe-project-layout skill: put every new file " +
  "and test where the project's recorded layout says, check whether reusable components or helpers already exist before adding new ones, " +
  "and check touched files against the advisory size targets (300 lines UI, 600 code, 1000 tests; recorded layout overrides). " +
  "If a file belongs elsewhere, a folder needs splitting, or an oversized file needs extraction, propose a small safe split " +
  "as its own task or a separate follow-up when debt is heavy, for your human partner to approve, never as a silent move. " + PLAN_STEP + " " + QUESTION + LAST
const DESIGN = "vibe-workflow: your human partner asks that the design check match the stakes. Run the builder check for a " +
  "project, and also for a small change where a mistake could lose real money, expose credentials, break production or " +
  "users' data, or cannot be undone. Other small changes skip it, as the skill says. Add one request to its prompt: " +
  "\"Then list up to five flaws in the approach that would cost most: a wrong choice, a gap, an unhandled risk. No " +
  "rewrites.\" Give the reviewer the document path only, for one pass, and sort its flaws into the same three piles. " +
  "Set its model as planning work (level 3); without Smart Router, the top tier. " + QUESTION + LAST
const QUEUE = fileURLToPath(new URL("../../scripts/run_queued.py", import.meta.url))
const SIZED = "vibe-workflow: your human partner asks for test runs sized to the change. "
const RUN = `python3 -B ${shellQuote(QUEUE)} --deadline-minutes <twice the expected duration, or 60> -- sh -c '<full command>'`
const TIERS = "The affected tier is the tests of the changed modules plus their callers. The full gate is the whole " +
  "suite, once per branch, on the final tree. The plan header names both commands and where the full gate runs: " +
  "`ci <jobs>`, every CI job that together runs the full suite, hosted or self-hosted; or `local`, when no CI job " +
  "runs it. Running the full gate means: with `ci`, when the git workflow note says to open a pull request or your human partner approved publishing this branch, open the draft pull request if none exists, push, and wait for every named job on the pushed head, and otherwise run it locally as below; " +
  `with \`local\`, run \`${RUN}\`, which waits for other sessions' full ` +
  "runs and stops a hung run. Quote the command as one shell word for `sh -c`, escaping any single quote as '\\''. "
const FAILED = "If the full gate fails: rerun the failing test once to rule out a flaky test; run it on the merge base, " +
  "and if it fails there, report it as predating the branch; if the branch added the test, the task that added it " +
  "owns the failure; otherwise run `git bisect run <failing test command>` over the branch to find the task that " +
  "broke it. "
const GATE = "After the final review and its fix pass, the full gate runs once, as finishing-a-development-branch's " +
  "Step 1. Keep this plan's workspace and ledger until that gate passes; if it fails, return to the fix pass. "
const TEST_PLAN = SIZED + TIERS + "Before writing tasks, read the project's test config, package scripts and CI " +
  "workflows, and write in the plan header: the affected-tier command form, the full command, where the full gate " +
  "runs, the expected full-run duration when known, and whether a per-test timeout stops hung tests; if none does, " +
  "propose one to your human partner when you hand over the plan, and do not wait for the answer. Each task names " +
  "its affected command as its test command. A task that touches shared test fixtures, test setup files, config, " +
  "schemas or test infrastructure names the full command, run through the queue. The final task names its " +
  "affected command too: the full gate is not a task. " + LAST
const TEST_EXEC = SIZED + TIERS + "Each task's task-done runs the command its brief names, not the full suite. In " +
  "the fix pass after the final review, each fix runs its affected tests. " + GATE + FAILED + LAST
const TEST_SDD = SIZED + TIERS + "Write into each implementer's brief, in these words: \"Run " +
  "`<the task's test command>` before committing. Run the full suite only if that is the command the task names, " +
  "and then only as written, through the queue.\" The implementer template otherwise asks for a full run before " +
  "each commit, and implementers never see this note. " + GATE + FAILED + LAST
const TEST_TDD = SIZED + "Before you call a change done, run the affected tier: the tests of the " +
  "changed modules plus their callers. Inside a plan, run the command the task names. The full suite runs once " +
  "per branch, before integration, not per change. " + LAST
const TEST_WORKTREE = SIZED + "For the baseline, run only tests that already exist for the modules the plan " +
  "touches, never a test the plan will add; or, when the plan's full gate is `ci <jobs>`, use those jobs' result " +
  `on the base commit. Without a plan, run the full suite as \`python3 -B ${shellQuote(QUEUE)} --deadline-minutes 60 -- sh ` +
  "-c '<command>'`. Quote the command as one shell word for `sh -c`, escaping any single quote as '\\''. " + LAST
const TEST_FINISH = SIZED + "Step 1's full suite is the plan's full gate, run once per branch. With " +
  "`ci <jobs>`, when the git workflow note says to open a pull request or your human partner approved publishing this branch, open the draft pull request first if none exists, push when the work is ready, not per task, and require every named job to pass on the current head; a green check that does not run the suite, such as lint, " +
  `does not count. Otherwise run \`${RUN}\` with the plan's full command, unmodified and with no pipe or \`;\` that hides its exit status, on a clean tree (\`git status --porcelain\` empty before and after), and keep its output as the readiness evidence. ` +
  "Quote the command as one shell word for `sh -c`, escaping any single quote as '\\''. " +
  "If CI runs the full suite on every push and does not cancel superseded runs, propose that to your human " +
  "partner; never edit CI yourself. " + FAILED + LAST
const MODEL_NAME = /haiku|opus|sonnet|fable|astra|terra|luna|gemini/i

test("skillNote asks for a UI polish pass when finishing a branch in an onboarded project only", async () => {
  assert.doesNotMatch(UI_FINISH, MODEL_NAME)
  assert.equal(await advisor({ state: "off" }).skillNote("superpowers:finishing-a-development-branch"),
    TEST_FINISH + "\n" + UI_FINISH + "\n" + SHIP_FINISH)
  assert.equal(await advisor({ state: "off" }, { isOnboarded: false, shipCheck: async () => true })
    .skillNote("finishing-a-development-branch"), SHIP_FINISH)
  const failing = advisor(on, { onboarded: async () => { throw new Error("boom") }, shipCheck: async () => false })
  const note = await failing.skillNote("finishing-a-development-branch")
  assert.ok(note.startsWith(LEAD))
  assert.ok(!note.includes(UI_FINISH))
  const { skillNote } = advisor(on)
  for (const key of ["verification-before-completion", "requesting-code-review", "subagent-driven-development",
    "finishing-a-development-branch-old"]) {
    assert.ok(!((await skillNote(key)) ?? "").includes(UI_FINISH), key)
  }
  assert.match(await advisor(on, { creativeTimOn: async () => true }).skillNote("finishing-a-development-branch"),
    /UI polish.*vibe-security-review ship.*creative-tim-ui load/s)
})

test("skillNote sends the ship check on review and final-review skills only when the security review is on", async () => {
  for (const note of [SHIP_REVIEW, SHIP_FINAL, SHIP_FINISH]) assert.doesNotMatch(note, MODEL_NAME)
  for (const settings of [on, { state: "off" }, null]) {
    const { skillNote } = advisor(settings)
    assert.equal(await skillNote("superpowers:requesting-code-review"), SHIP_REVIEW)
    const execution = settings === on ? PARALLEL_SDD + "\n" + TEST_SDD : TEST_SDD
    assert.equal(await skillNote("subagent-driven-development"), execution + "\n" + SHIP_FINAL)
  }
  const off = advisor(on, { shipCheck: async () => false })
  assert.equal(await off.skillNote("requesting-code-review"), null)
  assert.equal(await off.skillNote("subagent-driven-development"), PARALLEL_SDD + "\n" + TEST_SDD)
  assert.equal(await advisor(on, { isOnboarded: false, shipCheck: async () => true }).skillNote("requesting-code-review"), SHIP_REVIEW)
  assert.equal(await advisor(on, { shipCheck: async () => { throw new Error("boom") } }).skillNote("requesting-code-review"), null)
})

test("Creative Tim opt-in sets the structural foundation and its readiness review", async () => {
  const { skillNote } = advisor(on, { creativeTimOn: async () => true })
  for (const skill of ["brainstorming", "writing-plans"]) {
    const note = await skillNote(skill)
    assert.match(note, /Vibe Workflow: This project uses Creative Tim as its UI foundation\. Load creative-tim-ui before/)
    assert.match(note, /Install nothing and configure no registry for it\./)
  }
  assert.match(await skillNote("subagent-driven-development"), /each UI implementer.*creative-tim-ui.*structural element/is)
  for (const skill of ["creative-tim-ui", "impeccable", "superpowers:impeccable", "skills/creative-tim-ui"]) {
    const note = await skillNote(skill)
    assert.match(note, /^vibe-workflow: /)
    assert.match(note, /Identity comes from the project.*DESIGN\.md.*named rules/s)
    assert.match(note, /Structure comes from Creative Tim.*spacing.*motion/s)
    assert.match(note, /ui\.shadcn\.com\/docs\/components\/<base>\/<item>\.md first/)
    assert.match(note, /npx shadcn view @shadcn\/<item>.*npx shadcn docs <item>.*download and run the latest shadcn package.*only where running npm packages is allowed/s)
    assert.match(note, /Never run shadcn init or add.*registry.*API key/s)
    assert.match(note, /orange accent, never applies/)
    assert.match(note, /Compose Creative Tim blocks from those parts, map its semantic roles/)
    assert.match(note, /record it in DESIGN\.md through Impeccable's flow, asking first, without naming Creative Tim\.$/)
  }
  for (const skill of ["requesting-code-review", "finishing-a-development-branch", "vibe-pull-requests"]) {
    assert.match(await skillNote(skill), /creative-tim-ui.*implementing session.*identity.*structure.*unverified/is)
  }
  assert.doesNotMatch(await advisor().skillNote("finishing-a-development-branch"), /Creative Tim/)
})

test("Creative Tim off, unreadable or failing adds no Creative Tim note to any skill", async () => {
  for (const creativeTimOn of [async () => false, async () => { throw new Error("boom") }, async () => null]) {
    const { skillNote } = advisor(on, { creativeTimOn })
    assert.equal(await skillNote("creative-tim-ui"), null)
    assert.equal(await skillNote("impeccable"), null)
    for (const skill of ["brainstorming", "finishing-a-development-branch"]) {
      assert.doesNotMatch((await skillNote(skill)) ?? "", /Creative Tim|creative-tim-ui|shadcn/)
    }
  }
})

test("finishing gets the security note alone when the git workflow is off, and after the workflow note when on", async () => {
  assert.equal(await advisor({ state: "off" }).skillNote("finishing-a-development-branch"), TEST_FINISH + "\n" + UI_FINISH + "\n" + SHIP_FINISH)
  const user = advisor({ state: "on", agent_merge: false, worktree_cleanup: null })
  const workflow = LEAD + "Stop at [READY] and tell your human partner it awaits their merge. Keep the worktree after the merge. " + QUESTION + LAST
  assert.equal(await user.skillNote("finishing-a-development-branch"), workflow + "\n" + TEST_FINISH + "\n" + UI_FINISH + "\n" + SHIP_FINISH)
  assert.equal(await advisor({ state: "off" }, { shipCheck: async () => false }).skillNote("finishing-a-development-branch"), TEST_FINISH + "\n" + UI_FINISH)
  assert.equal(await advisor(new Error("boom")).skillNote("finishing-a-development-branch"), TEST_FINISH + "\n" + UI_FINISH + "\n" + SHIP_FINISH)
  assert.equal(await advisor(on, { shipCheck: async () => { throw new Error("boom") } }).skillNote("finishing-a-development-branch"), workflow + "\n" + TEST_FINISH + "\n" + UI_FINISH)
  assert.equal(await advisor({ state: "off" }, { onboarded: async () => { throw new Error("boom") } }).skillNote("finishing-a-development-branch"), SHIP_FINISH)
})

test("skillNote pre-approves the recommended execution method in any onboarded project", async () => {
  assert.doesNotMatch(PLAN, MODEL_NAME)
  for (const settings of [on, { state: "off" }, { state: "not_onboarded" }, null]) {
    const { skillNote } = advisor(settings)
    const plan = settings === on ? PLAN + "\n" + PARALLEL_PLAN : PLAN
    assert.equal(await skillNote("superpowers:writing-plans"), plan + "\n" + TEST_PLAN)
    assert.equal(await skillNote("writing-plans"), plan + "\n" + TEST_PLAN)
  }
  const fresh = advisor(on, { isOnboarded: false })
  assert.equal(await fresh.skillNote("writing-plans"), null)
  const failing = advisor(on, { onboarded: async () => { throw new Error("boom") } })
  assert.equal(await failing.skillNote("writing-plans"), null)
  const { skillNote, calls } = advisor(on, { isOnboarded: false })
  for (const skill of ["writing-plans-old", "brainstorming-old", "toString", "__proto__"]) assert.equal(await skillNote(skill), null)
  assert.equal(calls.settings, 0)
  assert.equal(calls.onboarded, undefined)
})

test("skillNote sends the stakes-sized design review in any onboarded project", async () => {
  assert.doesNotMatch(DESIGN, MODEL_NAME)
  for (const settings of [on, { state: "off" }, { state: "not_onboarded" }, null]) {
    const { skillNote } = advisor(settings)
    assert.equal(await skillNote("superpowers:brainstorming"), DESIGN)
    assert.equal(await skillNote("brainstorming"), DESIGN)
  }
  const fresh = advisor(on, { isOnboarded: false })
  assert.equal(await fresh.skillNote("brainstorming"), null)
  const failing = advisor(on, { onboarded: async () => { throw new Error("boom") } })
  assert.equal(await failing.skillNote("brainstorming"), null)
})

const SWEEP_LINE = 'vibe-workflow: merged worktrees still on disk (JSON): [{"path":"/work/feature-a","branch":"feature-a","repair":false}]. ' +
  "Sweep them per the worktree cleanup steps in vibe-pull-requests."
function sweepFake(result) {
  const sweep = { calls: [], note: async (options) => { sweep.calls.push(options); if (result instanceof Error) throw result; return result } }
  return sweep
}
const CLEANUP = { state: "on", agent_merge: false, worktree_cleanup: true }

test("the worktree note adds the sweep list when cleanup is on", async () => {
  const sweep = sweepFake(SWEEP_LINE)
  assert.equal(await advisor(CLEANUP, { sweep }).skillNote("using-git-worktrees"), WORKTREE + "\n" + SWEEP_LINE + "\n" + TEST_WORKTREE)
  assert.deepEqual(sweep.calls, [{ exclude: [] }])
  for (const worktree_cleanup of [false, null]) {
    const off = sweepFake(SWEEP_LINE)
    assert.equal(await advisor({ ...CLEANUP, worktree_cleanup }, { sweep: off }).skillNote("using-git-worktrees"), WORKTREE + "\n" + TEST_WORKTREE)
    assert.deepEqual(off.calls, [])
  }
  const disabled = sweepFake(SWEEP_LINE)
  assert.equal(await advisor({ ...CLEANUP, state: "off" }, { sweep: disabled }).skillNote("using-git-worktrees"), TEST_WORKTREE)
  assert.deepEqual(disabled.calls, [])
  for (const result of [null, new Error("boom")]) {
    assert.equal(await advisor(CLEANUP, { sweep: sweepFake(result) }).skillNote("using-git-worktrees"), WORKTREE + "\n" + TEST_WORKTREE)
  }
})

test("other skills never read the sweep", async () => {
  const sweep = sweepFake(SWEEP_LINE)
  const { skillNote } = advisor(CLEANUP, { sweep })
  for (const skill of ["finishing-a-development-branch", "writing-plans", "brainstorming"]) await skillNote(skill)
  assert.deepEqual(sweep.calls, [])
})

test("unknown Git or onboarding state omits only the advice that needs it", async () => {
  for (const settings of [{ state: "blocked" }, new Error("unreadable")]) {
    const { skillNote } = advisor(settings)
    assert.equal(await skillNote("writing-plans"), PLAN + "\n" + TEST_PLAN)
    assert.equal(await skillNote("executing-plans"), TEST_EXEC)
    assert.equal(await skillNote("subagent-driven-development"), TEST_SDD + "\n" + SHIP_FINAL)
  }
  for (const onboarded of [async () => false, async () => { throw new Error("unreadable") }]) {
    const { skillNote, calls } = advisor(on, { onboarded })
    assert.equal(await skillNote("writing-plans"), null)
    assert.equal(await skillNote("executing-plans"), null)
    assert.equal(await skillNote("subagent-driven-development"), SHIP_FINAL)
    assert.equal(calls.settings, 0)
  }
})

test("test-scope notes reach the six skills in any onboarded project", async () => {
  for (const settings of [on, { state: "off" }, { state: "not_onboarded" }, null]) {
    const { skillNote } = advisor(settings, { shipCheck: async () => false })
    assert.equal(await skillNote("test-driven-development"), TEST_TDD)
    assert.equal(await skillNote("superpowers:test-driven-development"), TEST_TDD)
    const entry = settings === on ? PARALLEL_EXEC + "\n" + TEST_EXEC : TEST_EXEC
    assert.equal(await skillNote("executing-plans"), entry)
    assert.equal(await skillNote("superpowers:executing-plans"), entry)
    assert.ok((await skillNote("writing-plans")).endsWith(TEST_PLAN))
  }
})

test("test-scope notes need an onboarded project", async () => {
  const fresh = advisor(on, { isOnboarded: false })
  const failing = advisor(on, { onboarded: async () => { throw new Error("boom") } })
  for (const { skillNote } of [fresh, failing]) {
    for (const skill of ["test-driven-development", "executing-plans", "writing-plans"]) assert.equal(await skillNote(skill), null)
  }
})

test("test-scope notes name the quoted queue path and no model", async () => {
  for (const note of [TEST_PLAN, TEST_EXEC, TEST_SDD, TEST_TDD, TEST_WORKTREE, TEST_FINISH]) assert.doesNotMatch(note.replaceAll(shellQuote(QUEUE), ""), MODEL_NAME)
  for (const note of [TEST_EXEC, TEST_WORKTREE, TEST_FINISH]) assert.ok(note.includes(shellQuote(QUEUE)))
  assert.ok(QUEUE.startsWith("/") && QUEUE.endsWith("/scripts/run_queued.py"))
})

test("shellQuote escapes apostrophes for POSIX shells", () => {
  assert.equal(shellQuote("/a/O'Brien/run.py"), "'/a/O'\\''Brien/run.py'")
  assert.equal(shellQuote("/plain/x.py"), "'/plain/x.py'")
})

test("the frontend context and Creative Tim review are exported non-empty strings", () => {
  for (const text of [FRONTEND_CONTEXT, CREATIVE_TIM_REVIEW]) {
    assert.equal(typeof text, "string")
    assert.ok(text.length > 0)
  }
})

test("onboarded is read once per skillNote", async () => {
  for (const skill of ["writing-plans", "finishing-a-development-branch", "using-git-worktrees", "test-driven-development"]) {
    const { skillNote, calls } = advisor(on)
    await skillNote(skill)
    assert.equal(calls.onboarded, 1, skill)
  }
})
