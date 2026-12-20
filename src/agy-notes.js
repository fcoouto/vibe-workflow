import { realpath } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { sessionProvider } from "./agy-client.js"
import { cliProvider } from "./cli-providers.js"
import { CREATIVE_TIM_FOUNDATION, CREATIVE_TIM_REVIEW, FRONTEND_CONTEXT, shellQuote } from "./skill-advice.js"

// agy-client clears input.system in its own context hook, so notes for its sessions travel through one per-session
// instruction entry, written on each prompt and removed when the session stops running AGY or has nothing to say.
export const ENTRY_KEY = "vibe-workflow.notes"
const MAX_SESSIONS = 256
// The longest one prompt may wait on the host. Past it the prompt returns with nothing remembered, so the next one tries again.
export const DEADLINE_MS = 1500
const QUEUE = fileURLToPath(new URL("../scripts/run_queued.py", import.meta.url))

// False only when a full-scope edit rule denies. A rule with a narrower resource or another action does not decide; the
// last full rule wins, and `ask` counts as can edit.
export function canEdit(rules) {
  let allowed = true
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule?.action !== "edit" && rule?.action !== "*") continue
    if (rule.resource !== "*") continue
    allowed = rule.effect !== "deny"
  }
  return allowed
}

// An agent may come in OpenCode 2.6.3's `{ location, data }` envelope; its permissions are the data's.
const rulesOf = (owner) => {
  const list = (owner?.data ?? owner)?.permissions
  return Array.isArray(list) ? list : []
}

// The Smart Router note for a top-level AGY session: the skill to load, and the launcher to run.
export function routerNote(launcher) {
  return "vibe-workflow: Smart Router is on. Before you delegate, load the smart-router skill and follow it. " +
    "Launch subagents only with OpenCode's subagent tool, never your built-in subagent. Smart Router command: " + launcher
}

// index.js keeps MODEL_NOTE for native providers; this copy only serves the AGY bridge line, so it cannot import that one.
const MODEL_RULE = "Your human partner asks you to set the subagent tool's `model` and variant in this project; this is " +
  "the explicit request that tool requires. Use the checked Council roster for Council seats. When Smart Router is off, " +
  "use the user's model, then the active skill's model, then the requested tier on this session's provider. Otherwise leave it unset."
const LAUNCH_ONLY = "vibe-workflow: Launch subagents only with OpenCode's subagent tool, never your built-in subagent."

// The subagent and command bridge line of a top-level AGY session. The Smart Router command appears only with a launcher.
export function bridgeNote(launcher, { routerOn = false, onboarded = false } = {}) {
  const hasLauncher = typeof launcher === "string" && launcher.length > 0
  const commands = hasLauncher
    ? ` When a skill calls vibe_workflow_onboard or vibe_council_roster, run: ${launcher} onboard '<json>' or ${launcher} council '<json>'.`
    : ""
  if (routerOn === true && hasLauncher) return routerNote(launcher) + commands
  return LAUNCH_ONLY + (onboarded === true ? " " + MODEL_RULE : "") + commands
}

const CREATIVE_TIM_LOAD = "vibe-workflow: Load creative-tim-ui before designing or editing any UI/UX, or pause and ask if " +
  "unavailable; install nothing and configure no registry.\n"
const TEST_RULE = "vibe-workflow: Before you call a change done, run the task's named test command, or the affected tests of " +
  "the changed modules plus their callers; run the full suite only when the task names it."
const OVERRIDE = "An explicit request from your human partner in this session overrides these defaults."
const CORE = "vibe-workflow: Project policy. Ask with ask_question for choices and approvals. Brainstorming: run the builder " +
  "check sized to stakes; list up to five costliest flaws, no rewrites; pass the path only; planning level 3, or the top tier " +
  "without Smart Router. Writing-plans: follow vibe-project-layout for each Files block; name the pre-approved execution method " +
  "without asking which; add ## Execution Strategy after Global Constraints. For parallel plans, copy \"Approve the plan with " +
  "one orchestrator and up to [N] concurrent implementation subagents across [named streams], one per stream with review before " +
  "the next task?\" and require the user's approval before concurrent dispatch. Unless reversible, get one fresh level-3 plan " +
  "review before asking the user."
const testGate = (queuePath) => "Tests: the plan header holds the affected and full commands. Run the full gate once on the " +
  `final tree, as \`ci <jobs>\` or python3 -B ${shellQuote(queuePath)} --deadline-minutes <twice expected, or 60> -- sh -c ` +
  "'<full command>'. On failure, check the merge base, then git bisect. Implementer briefs run the task's command, not the full suite."
const UI = "UI polish: before finishing-a-development-branch Step 1, impeccable polishes changed user-facing surfaces, with no " +
  "secrets; add a non-blocking UI polish PR section."
const GIT_ON = "Git workflow: work in a worktree without asking; if the primary checkout left main, report it and change nothing " +
  "there. After worktree_create leaves a detached HEAD, run git switch -c. After session_move, end the turn without asking the " +
  "user to reply continue. Finishing: skip the options menu; push, open a [BLOCKED] draft and mark it [READY] via vibe-pull-requests; " +
  "return it to [BLOCKED] on any push or base change; run git push, gh pr create, gh pr ready and gh pr merge plainly, alone or " +
  "joined only by &&. Before [READY], run required independent review yourself without asking."
const MERGE_ON = "Merge: merge [READY] PRs whose evidence is current yourself without asking, then fast-forward a clean primary checkout on main (ignoring .vibe-workflow/settings.json)."
const MERGE_OFF = "Merge off. Stop at [READY] and tell the user it awaits their merge."
const CLEANUP_ON = "Cleanup: before [READY], check leftovers per vibe-pull-requests and delete nothing; after a confirmed merge, " +
  "clean up, sweeping older idle merged worktrees (session_move out first if inside one)."
const CLEANUP_OFF = "Cleanup off. Keep the worktree after merge."
const SHIP = "Security: run vibe-security-review's ship check once per branch; the PR Security section covers the current " +
  "head before [READY] or merge."

// The coordinator's rules: the live git workflow lines follow their settings, and the rest is fixed text.
function projectPolicy({ gitWorkflow, shipCheck, creativeTim, queuePath }) {
  const parts = [CORE, testGate(queuePath), UI]
  if (gitWorkflow?.state === "on") {
    parts.push(GIT_ON, gitWorkflow.agent_merge === true ? MERGE_ON : MERGE_OFF,
      gitWorkflow.worktree_cleanup === true ? CLEANUP_ON : CLEANUP_OFF)
  }
  if (shipCheck === true) parts.push(SHIP)
  if (creativeTim === true) parts.push(CREATIVE_TIM_REVIEW)
  parts.push(OVERRIDE)
  return parts.join(" ")
}

// The ordered notes for one AGY session. Every AGY session gets the frontend context; the rest depends on its role
// (`topLevel`) and on the settings passed in. Pure: the same arguments always give the same strings.
export function agyWorkflowNotes({ topLevel = false, onboarded = false, gitWorkflow = null, shipCheck = false,
  creativeTim = false, queuePath = QUEUE } = {}) {
  const notes = [FRONTEND_CONTEXT]
  if (creativeTim === true) notes.push(CREATIVE_TIM_LOAD + CREATIVE_TIM_FOUNDATION)
  if (onboarded === true) notes.push(TEST_RULE)
  if (topLevel === true && onboarded === true) {
    notes.push(projectPolicy({ gitWorkflow, shipCheck, creativeTim, queuePath }))
  }
  return notes
}

// `notesFor({ sessionID, agentID, canEdit, topLevel, directory, parentID })` resolves the note strings for a session.
// `topLevel` is true only for a session the host reports with no parent. Nothing here throws into the host. `close()`
// stops all later writes. `refresh(sessionID)` runs one prompt's work without a prompt object.
export function createAgyNotes(ctx, { notesFor, deadlineMs = DEADLINE_MS }) {
  // sessionID -> the text last put, or null once removed. A session not listed is unknown and is written again.
  const remembered = new Map()
  // True once the plugin closes: no prompt reaches the host after that.
  let closed = false
  // This copy's own folder, resolved once and kept; the raw path when it cannot be resolved.
  let ownFolder = null
  const resolvedOwnFolder = () => {
    ownFolder ??= realpath(ctx.location.directory).catch(() => ctx.location.directory)
    return ownFolder
  }
  const remember = (sessionID, text) => {
    remembered.delete(sessionID)
    remembered.set(sessionID, text)
    if (remembered.size > MAX_SESSIONS) remembered.delete(remembered.keys().next().value)
  }

  async function sessionInfo(sessionID) {
    try { return (await ctx.session.get({ sessionID })) ?? null } catch { return null }
  }

  async function agentInfo(agentID) {
    try { return (await ctx.agent.get({ agentID })) ?? null } catch { return null }
  }

  async function notesOf(input) {
    try {
      const notes = await notesFor(input)
      return Array.isArray(notes) ? notes.filter((note) => typeof note === "string" && note !== "") : []
    } catch { return [] }
  }

  // `live()` turns false once this prompt's deadline has passed: no write starts after that, and a write that
  // resolves late changes nothing remembered.
  async function removeEntry(sessionID, live) {
    if (remembered.get(sessionID) === null || !live()) return
    try {
      await ctx.session.instructions.entry.remove({ sessionID, key: ENTRY_KEY })
      if (live()) remember(sessionID, null)
    } catch {}
  }

  async function putEntry(sessionID, text, live) {
    if (remembered.get(sessionID) === text || !live()) return
    try {
      await ctx.session.instructions.entry.put({ sessionID, key: ENTRY_KEY, value: text })
      if (live()) remember(sessionID, text)
    } catch {}
  }

  async function apply(input, live) {
    const sessionID = input?.sessionID
    if (typeof sessionID !== "string") return
    const session = await sessionInfo(sessionID)
    if (!live()) return
    // A session the host places in another location copy belongs to that copy: this one neither writes nor removes it.
    const folder = session?.location?.directory
    if (typeof ctx.location?.directory === "string" && typeof folder === "string") {
      const [own, theirs] = await Promise.all([resolvedOwnFolder(), realpath(folder).catch(() => folder)])
      if (!live()) return
      if (own !== theirs) return
    }
    // The prompt's model wins when it names one, then the session's model. A known non-CLI model decides at once, and a
    // missing session never falls back to the default model.
    const direct = input?.prompt?.model?.providerID ?? session?.model?.providerID
    if ((typeof direct === "string" && !cliProvider(direct)) || (!session && !cliProvider(direct))) return removeEntry(sessionID, live)
    const agentID = typeof session?.agent === "string" && session.agent ? session.agent : undefined
    const agent = agentID === undefined ? null : await agentInfo(agentID)
    if (!live()) return
    // OpenCode 2.6.3 leaves session.model unset on the configured default model, so the agent or the default names it.
    const providerID = typeof direct === "string" ? direct
      : await sessionProvider(ctx, session, { promptModel: input?.prompt?.model, agent })
    if (!live()) return
    const cli = cliProvider(providerID)
    if (!cli) return removeEntry(sessionID, live)
    // The agent's rules come first, so the session's rules are the later ones and win.
    const editable = canEdit([...rulesOf(agent), ...rulesOf(session)])
    // A missing session is not top-level: only a session the host reports, with no parent, gets the top-level notes.
    const topLevel = session !== null && typeof session.parentID !== "string"
    const notes = await notesOf({ sessionID, agentID, canEdit: editable, topLevel, cli,
      directory: typeof folder === "string" ? folder : null,
      parentID: typeof session?.parentID === "string" ? session.parentID : null })
    if (!live()) return
    if (notes.length === 0) return removeEntry(sessionID, live)
    return putEntry(sessionID, notes.join("\n\n"), live)
  }

  const onPrompt = async (input) => {
    if (closed) return
    let open = true
    const live = () => open && !closed
    let timer
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, deadlineMs) })
    const work = apply(input, live).catch(() => {})
    try { await Promise.race([work, deadline]) }
    finally {
      clearTimeout(timer)
      open = false
    }
  }

  return {
    onPrompt,
    refresh: (sessionID) => onPrompt({ sessionID }),
    forget(sessionID) {
      remembered.delete(sessionID)
    },
    close() {
      closed = true
      remembered.clear()
    },
  }
}
