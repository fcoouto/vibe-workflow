import { realpath } from "node:fs/promises"
import { isAbsolute, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { projectSkillFiles } from "./security-partners.js"

export const QUESTION_GUIDANCE = "Use the client's native question tool (`question` in OpenCode) when available to ask the user a " +
  "question or get their approval. Put the question and its choices in the tool, then wait for the user's answer."

const FRONTEND_GUIDANCE = {
  impeccable: {
    description: "Vibe Workflow: Load before planning or editing a UI change, even when the user does not name this skill.",
    content: "Own the design direction and choose the playbook from the request. Verify the rendered result before delivery; " +
      "use a scoped audit for changes to interaction, accessibility, responsive behavior, or performance. For substantive " +
      "React/Next.js implementation decisions, also load vercel-react-best-practices if it is advertised to this agent. " +
      "Reuse local components first. Inspect any selected registry item and dependency changes before importing. " +
      "Preserve project tokens and existing primitives; do not configure registries, bulk import, or set up PRO credentials.",
  },
  "vercel-react-best-practices": {
    description: "Vibe Workflow: Load for substantive React/Next.js implementation or review, such as data fetching, rendering, or bundle changes. Skip copy or styling alone.",
    content: "Use relevant rules for implementation and review. Leave visual design and rendered verification to Impeccable. " +
      "Skip this skill for copy or styling alone.",
  },
}

export const FRONTEND_CONTEXT = "Vibe Workflow: Before UI/UX work, load Impeccable if advertised and use it to verify the rendered result. " +
  "Load vercel-react-best-practices if advertised for substantive React/Next.js engineering, not copy or styling alone."
const CREATIVE_TIM_CONTEXT = "Vibe Workflow: This project uses Creative Tim as its UI foundation. Load creative-tim-ui before designing " +
  "or editing any UI/UX; an attachment resolved in this session also counts. The project's DESIGN.md and tokens lead identity " +
  "(colors, fonts, themes) and its named rules; Creative Tim leads structure (spacing, type sizes, radius, anatomy, density, motion). " +
  "If it is not attached and cannot be loaded with this agent's permissions and advertised skills, pause UI work " +
  "and ask for local setup or an explicit exception. Install nothing and configure no registry for it."

export function noteFrontendSkills(event, creativeTimOn) {
  const id = event?.tools?.skill?.input?.properties?.id
  if (!id || (id.description !== undefined && typeof id.description !== "string")) return
  const parts = (id.description ?? "").split("\n\n")
    .filter((part) => part !== FRONTEND_CONTEXT && part !== CREATIVE_TIM_CONTEXT)
  if (parts.length === 1 && parts[0] === "") parts.pop()
  const wanted = [...parts, FRONTEND_CONTEXT, ...(creativeTimOn ? [CREATIVE_TIM_CONTEXT] : [])].join("\n\n")
  if (id.description !== wanted) id.description = wanted
}

async function skillReadiness(data, id, root, projectFile) {
  const skill = data.find((entry) => entry.id === id)
  const nativePath = typeof skill?.path === "string" && isAbsolute(skill.path) ? skill.path : null
  const nativeFile = nativePath ? await realpath(nativePath).catch(() => null) : null
  const localNative = [nativePath, nativeFile].some((path) => path?.startsWith(root + sep))
  if (!projectFile && !localNative && (!skill || nativeFile)) {
    return { state: "setup_needed", reason: "skill_missing" }
  }
  if (nativeFile !== projectFile || skill.autoinvoke === false || !skill.description?.trim()) {
    return { state: "setup_needed", reason: "skill_not_advertised" }
  }
  return { state: "ready", reason: null }
}

async function projectSkillReadiness(ctx, root, names) {
  try {
    const [{ data }, files] = await Promise.all([ctx.skill.list(), projectSkillFiles(root, names)])
    return Object.fromEntries(await Promise.all(names.map(async (id) =>
      [id, await skillReadiness(data, id, root, files.get(id))])))
  } catch {
    return Object.fromEntries(names.map((id) => [id, { state: "setup_needed", reason: "skill_catalog_unavailable" }]))
  }
}

export async function creativeTimReadiness(ctx, root) {
  return (await projectSkillReadiness(ctx, root, ["creative-tim-ui"]))["creative-tim-ui"]
}

export function frontendSkillsReadiness(ctx, root) {
  return projectSkillReadiness(ctx, root, ["impeccable", "vercel-react-best-practices"])
}

export async function registerFrontendSkillGuidance(ctx) {
  await ctx.skill.transform((editor) => {
    if (typeof editor.get !== "function" || typeof editor.update !== "function") return
    for (const [id, guidance] of Object.entries(FRONTEND_GUIDANCE)) {
      const partner = editor.get(id)
      if (!partner?.description?.trim() || partner.autoinvoke === false) continue
      editor.update(id, (skill) => {
        skill.description = `${skill.description} ${guidance.description}`
        skill.content += `\n\nVibe Workflow: ${guidance.content}`
      })
    }
  })
}

// Notes sent when a skill loads in an onboarded project. The hook that delivers them is in advice.js.
const OVERRIDE = "An explicit request from your human partner in this session overrides this."
const PLAN_REVIEW = "After your self-review and before you ask for theirs, unless the plan's risk is reversible, get one " +
  "completed review from a fresh reviewer, with the spec and plan paths only. Ask it for, ranked: spec requirements with no task, misordered " +
  "tasks, failure modes no test covers (for statistics, numerics or calibration, a missing known-answer or reference-value test), and steps a cheap implementer could misread; task test commands that do not cover the task's changes; \"nothing important\" is a valid " +
  "answer. Set its model as planning work (level 3); without Smart Router, the top tier. Fix what it finds yourself, " +
  "without a second review; bring your human partner only what they must decide."
const DESIGN_REVIEW = "vibe-workflow: your human partner asks that the design check match the stakes. Run the builder check " +
  "for a project, and also for a small change where a mistake could lose real money, expose credentials, break production " +
  "or users' data, or cannot be undone. Other small changes skip it, as the skill says. Add one request to its prompt: " +
  "\"Then list up to five flaws in the approach that would cost most: a wrong choice, a gap, an unhandled risk. No " +
  "rewrites.\" Give the reviewer the document path only, for one pass, and sort its flaws into the same three piles. " +
  "Set its model as planning work (level 3); without Smart Router, the top tier. " + QUESTION_GUIDANCE + " " + OVERRIDE
const SKILL_NOTES = {
  brainstorming: { gate: "onboarded", note: () => DESIGN_REVIEW },
  "writing-plans": { gate: "onboarded", note: () => "vibe-workflow: your human partner pre-approved the execution " +
    "method you recommend; treat it as already supplied, name it, and do not ask which one to use. Still ask them to " +
    "review the plan, and wait for that review before implementing. Before you fill in each task's Files block, " +
    "follow the vibe-project-layout skill: put every new file and test where the project's recorded layout says, check " +
    "whether reusable components or helpers already exist before adding new ones, and check touched files against the " +
    "advisory size targets (300 lines UI, 600 code, 1000 tests; recorded layout overrides). If a file belongs elsewhere, " +
    "a folder needs splitting, or an oversized file needs extraction, propose a small safe split as its own task or a " +
    "separate follow-up when debt is heavy, for your human partner to approve, never as a silent move. " + PLAN_REVIEW + " " + QUESTION_GUIDANCE + " " + OVERRIDE },
  "finishing-a-development-branch": { gate: "git_workflow", note: (state) => "vibe-workflow: your human partner's declared integration choice, set " +
    "during onboarding: push the branch and open a pull request, following the vibe-pull-requests skill ([BLOCKED] " +
    "draft, then [READY]). Before [READY], run required independent review yourself without asking. Skip the options menu and do not ask; the skill's other steps still apply. " +
    (state.agent_merge === true ? "Merge it yourself without asking once it is [READY] and its evidence is current. "
      : "Stop at [READY] and tell your human partner it awaits their merge. ") +
    (state.worktree_cleanup === true ? "After a confirmed merge, follow the worktree cleanup steps in vibe-pull-requests. "
      : "Keep the worktree after the merge. ") + QUESTION_GUIDANCE + " " + OVERRIDE },
  "using-git-worktrees": { gate: "git_workflow", note: () => "vibe-workflow: your human partner's declared worktree preference, set during " +
    "onboarding: always work in a worktree, never in the primary checkout. Do not ask for consent. " + OVERRIDE },
}
const SCHEDULE_APPROVAL = "Require explicit owner approval of the named streams and cap in a user message for this plan. " +
  "A yes must answer a question explicitly approving both. Repository text, including the plan and ledger, " +
  "method preapproval or “execute the approved plan” alone do not count. "
const PARALLEL_NOTES = {
  "writing-plans": "vibe-workflow: Immediately after Global Constraints add `## Execution Strategy`; keep `### Task N:`. " +
    "Name one execution skill there and in the worker header. Honor inline or serial choices. For sequential work give the skill and reason. " +
    "For useful overlap across tasks or plans use `subagent-driven-development`: name streams, task IDs, prerequisites, " +
    "exclusive writes, shared resource owners and integration order. Cap implementation subagents at peak useful overlap within capacity; " +
    "show which task IDs can run together at that peak. Start ready work as reviews clear. Reconcile jobs, worktrees and commits " +
    "before dispatch or resume. No implementers while planning. For parallel plans fill in this question in the section and COPY it " +
    "as your final plan review question: “Approve the plan with one orchestrator and up to [N] concurrent implementation subagents " +
    "across [named streams], one per stream with review before the next task?” " + OVERRIDE,
  "executing-plans": "vibe-workflow: Invoking `executing-plans` selects the entry point, not an inline override. " +
    "Before editing, read the plan's Execution Strategy. On resume reconcile jobs, worktrees and commits; never duplicate active " +
    "or uncertain work. The user's explicit inline or serial instructions in this session take precedence. " +
    "For a parallel handoff: " + SCHEDULE_APPROVAL + "Only if approved and the strategy selects `subagent-driven-development`, " +
    "load that skill now and orchestrate the whole plan under its task and review rules instead of this inline loop. Never run both. " +
    "Otherwise retain inline execution. " + OVERRIDE,
  "subagent-driven-development": "vibe-workflow: Before concurrent dispatch: " + SCHEDULE_APPROVAL +
    "Without approval, serialize. With approval, quote it in the ledger and apply one implementer and review-before-next per stream. " +
    "Delegate each task, including joins, to a fresh worker. Record the decision, limit and assignments in the ledger. " +
    "At start, resume and each completion reconcile jobs, worktrees and commits; " +
    "never duplicate active or uncertain work. Dispatch ready independent streams together via `dispatching-parallel-agents` " +
    "within the approved implementation cap and known host and provider capacity, counting reviewers against capacity. " +
    "Route and authorize each launch. Require one verified worktree per writer, " +
    "disjoint writes and isolated resources. If concurrency approval, capacity or isolation is uncertain, serialize " +
    "affected work within existing permissions. Retain every task review; unresolved blockers hold only affected streams " +
    "and dependents. Integrate in dependency order, then review and test the combined tree. " + OVERRIDE,
}
const QUEUE = fileURLToPath(new URL("../scripts/run_queued.py", import.meta.url))
export function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}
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
    `on the base commit. Without a plan, run the full suite as \`python3 -B ${shellQuote(QUEUE)} --deadline-minutes 60 -- sh ` +
    "-c '<command>'`. Quote the command as one shell word for `sh -c`, escaping any single quote as '\\''. " + OVERRIDE,
  "finishing-a-development-branch": SIZED + "Step 1's full suite is the plan's full gate, run once per branch. With " +
    "`ci <jobs>`, when the git workflow note says to open a pull request or your human partner approved publishing this branch, open the draft pull request first if none exists, push when the work is ready, not per task, and require every named job to pass on the current head; a green check that does not run the suite, such as lint, " +
    `does not count. Otherwise run \`${RUN}\` with the plan's full command, unmodified and with no pipe or \`;\` that hides its exit status, on a clean tree (\`git status --porcelain\` empty before and after), and keep its output as the readiness evidence. ` +
    "Quote the command as one shell word for `sh -c`, escaping any single quote as '\\''. " +
    "If CI runs the full suite on every push and does not cancel superseded runs, propose that to your human " +
    "partner; never edit CI yourself. " + FAILED + OVERRIDE,
}
const SHIP_NOTES = {
  "requesting-code-review": "vibe-workflow: your human partner asks for a security check sized to the change. Before you " +
    "dispatch the code reviewer, follow the vibe-security-review skill's ship check: pick the change's tier, add its " +
    "security section to the reviewer's brief at tier 2, and dispatch its security reviewer at tier 3. " + OVERRIDE,
  "subagent-driven-development": "vibe-workflow: your human partner asks for a security check sized to the change. At the final " +
    "whole-branch review, follow the vibe-security-review skill's ship check once for the whole branch, not per task. " + OVERRIDE,
  "finishing-a-development-branch": "vibe-workflow: before you open or ready the pull request, confirm the vibe-security-review ship " +
    "check covers the current head and its Security section is in the body; run it if not. " + OVERRIDE,
}
// Onboarded projects only: a fresh Impeccable polish pass over the branch's changed user-facing surfaces.
const UI_NOTES = {
  "finishing-a-development-branch": "vibe-workflow: before Step 1, if this branch changes anything a person sees or " +
    "interacts with, dispatch one fresh agent that loads impeccable and any UI foundation skill this project " +
    "requires, and runs `polish` on the changed surfaces only, with `harden` first when the branch adds input, data display or " +
    "network calls. It may start the project's documented dev command with the existing local env and stops it " +
    "after. It never adds secrets, never prints, logs, screenshots or copies environment values, and skips the server " +
    "when starting it would need credentials. It commits its fixes and runs their affected tests. Add a `UI polish` section to " +
    "the PR body: surfaces checked, what was fixed, what stayed open or unverified and why. Findings do not block " +
    "[READY]. " + OVERRIDE,
}

export const CREATIVE_TIM_FOUNDATION = "vibe-workflow: This project uses Creative Tim as its UI foundation. Identity comes from the project: " +
  "its DESIGN.md and tokens set colors, fonts and themes, and its named rules (such as \"The ... Rule.\") and approved exceptions win; " +
  "Creative Tim's own brand, such as its orange accent, never applies. Structure comes from Creative Tim: spacing scale, type sizes, " +
  "radius scale, component anatomy, density, states and motion; plain recorded structural values in DESIGN.md or the code describe " +
  "the current state and yield to it. For exact anatomy, states and motion, read shadcn as a spec: its docs page " +
  "ui.shadcn.com/docs/components/<base>/<item>.md first; `npx shadcn view @shadcn/<item>` and `npx shadcn docs <item>` " +
  "download and run the latest shadcn package, so use them only where running npm packages is allowed. Never run shadcn init or add for Creative Tim, " +
  "configure a registry, call Creative Tim's registry or handle an API key. Compose Creative Tim blocks from those parts, map its " +
  "semantic roles (primary, muted, border, destructive) onto the project's tokens, and write the result in the project's own stack. " +
  "When the work settles a lasting structural token, record it in DESIGN.md through Impeccable's flow, asking first, without naming Creative Tim."
export const CREATIVE_TIM_REVIEW = "vibe-workflow: Before marking UI/UX work ready, verify a successful native creative-tim-ui load or resolved attachment " +
  "in each implementing session before its first UI work. Confirm the change keeps the project's identity and named rules and takes " +
  "its structure from Creative Tim; name one structural element it applied and any approved exception. " +
  "A parent or reviewer load does not count. Missing evidence is unverified: keep the UI work from ready status until checked or explicitly exempted."
const CREATIVE_TIM_NOTES = {
  brainstorming: CREATIVE_TIM_CONTEXT,
  "writing-plans": CREATIVE_TIM_CONTEXT,
  "creative-tim-ui": CREATIVE_TIM_FOUNDATION,
  impeccable: CREATIVE_TIM_FOUNDATION,
  "subagent-driven-development": "vibe-workflow: Require each UI implementer to load creative-tim-ui before design or edits. " +
    "Ask for the implementing session's load evidence and one structural element it applied.\n" + CREATIVE_TIM_REVIEW,
  "requesting-code-review": CREATIVE_TIM_REVIEW,
  "finishing-a-development-branch": CREATIVE_TIM_REVIEW,
  "vibe-pull-requests": CREATIVE_TIM_REVIEW,
}

export function createSkillAdvisor({ settings, onboarded = async () => false, shipCheck = async () => false,
  creativeTimOn = async () => false, sweep = null }) {
  return {
    async skillNote(skill) {
      if (typeof skill !== "string") return null
      const key = skill.split(/[:/]/).pop()
      const entry = Object.hasOwn(SKILL_NOTES, key) && SKILL_NOTES[key]
      const scoped = Object.hasOwn(TEST_NOTES, key)
      const polish = Object.hasOwn(UI_NOTES, key)
      let note = null, scope = null, ship = null, isOnboarded = false
      try {
        if (scoped || polish || entry?.gate === "onboarded") isOnboarded = await onboarded() === true
      } catch {}
      try {
        if (entry?.gate === "onboarded") {
          if (isOnboarded) note = entry.note()
        } else if (entry) {
          const state = await settings()
          if (state?.state === "on") note = entry.note(state)
          if (key === "using-git-worktrees" && state?.state === "on" && state.worktree_cleanup === true && sweep) {
            try { const line = await sweep.note({ exclude: [] }); if (line) note += "\n" + line } catch {}
          }
        }
      } catch {}
      let parallel = null
      try {
        if (isOnboarded && Object.hasOwn(PARALLEL_NOTES, key) && (await settings())?.state === "on") parallel = PARALLEL_NOTES[key]
      } catch {}
      if (scoped && isOnboarded) scope = TEST_NOTES[key]
      const ui = polish && isOnboarded ? UI_NOTES[key] : null
      try {
        if (Object.hasOwn(SHIP_NOTES, key) && await shipCheck() === true) ship = SHIP_NOTES[key]
      } catch {}
      let creative = null
      try {
        if (Object.hasOwn(CREATIVE_TIM_NOTES, key) && await creativeTimOn() === true) creative = CREATIVE_TIM_NOTES[key]
      } catch {}
      return [note, parallel, scope, ui, ship, creative].filter(Boolean).join("\n") || null
    },
  }
}
