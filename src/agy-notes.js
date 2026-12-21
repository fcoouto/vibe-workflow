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

// The Smart Router note for a top-level CLI session: the skill to load, model authorization, and the launcher to run.
export function routerNote(launcher) {
  return "vibe-workflow: Smart Router is on. Before you delegate, load the smart-router skill and follow it. " +
    "Your human partner asks you to set `subagent`'s `model` and variant; use the checked Council roster for Council seats. " +
    "Launch subagents only with OpenCode's subagent tool, never your built-in subagent. Smart Router command: " + launcher
}

// Negative-only guard for CLI subagents: child sessions cannot call the loopback endpoint, so never invite delegation.
export const SUBAGENT_GUARD = "vibe-workflow: Never use your built-in subagent."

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
const LAYOUT_RULE = "Layout: keep files small (300 UI/600 code/1000 test; recorded overrides), reuse shared UI/helpers first; " +
  "on oversized files put new code in a domain/role or sibling file with thin wiring and flag split; no silent moves."
const OVERRIDE = "An explicit user request in this session overrides these defaults."
const cleanTool = (value) => typeof value === "string" && value.trim() ? value.trim() : null
const coreOf = (questionTool) => {
  const ask = cleanTool(questionTool)
  return `vibe-workflow: Project policy.${ask ? ` Ask with ${ask} for choices/approvals.` : ""} ` +
    "Brainstorming: builder check on projects or risky small changes (money/credentials/prod/data/irreversible); up to five " +
    "costliest flaws, no rewrites, path only, level 3 (top tier off-router). Writing-plans: vibe-project-layout " +
    "(300/600/1000 caps, reuse first, splits/moves as task); name pre-approved method; unless reversible, fresh level-3 review (spec gaps, order, failure modes/reference checks, " +
    "misreadable steps, task tests), fix without 2nd review."
}
const testGate = (queuePath) => "Tests: task/affected tests per change; full gate once (unmodified, clean tree before/after, " +
  `no pipe/; hiding exit; never edit CI) via \`ci <jobs>\` or python3 -B ${shellQuote(queuePath)} --deadline-minutes <2x|60> -- sh -c '<cmd>' ` +
  "(fail: merge base, git bisect). Shared fixture/config/schema/test-infra tasks use queued full cmd; implementers run only task cmd."
const UI = "UI polish: before Step 1 on changed UI, fresh agent loads impeccable (+ foundation), hardens input/display/network " +
  "first, commits fixes + affected tests, no secrets; non-blocking PR section."
const GIT_ON = "Git workflow: worktree without asking; baseline runs touched-module tests or CI base (no unqueued full run). " +
  "Primary off main: report, touch nothing. Detached worktree_create: git switch -c. After session_move, end turn."
const PARALLEL_ON = "Parallel: ## Execution Strategy (streams, exclusive writes, shared owners, order, cap); copy " +
  "\"Approve the plan with one orchestrator and up to [N] concurrent implementation subagents across [named streams], one per " +
  "stream with review before the next task?\" and require approval (else serialize). Executing-plans: read Execution Strategy " +
  "(not inline override); reconcile on resume; keep workspace until gate passes. Subagent-driven: 1 worktree/writer, disjoint " +
  "writes, reviewers count in cap, reconcile each step."
const FINISH_ON = "Finishing: skip menu; load vibe-pull-requests; push, [BLOCKED] draft, run required independent review " +
  "yourself without asking, mark [READY]; push/base change -> [BLOCKED] (gh pr ready --undo + retitle); git push, gh pr create, " +
  "gh pr ready, gh pr merge plainly (alone/&&)."
const MERGE_ON = "Merge: merge [READY] PRs whose evidence is current yourself without asking; fast-forward clean primary on main (ignoring .vibe-workflow/settings.json)."
const MERGE_OFF = "Merge off. Stop at [READY] and tell the user it awaits their merge."
const CLEANUP_ON = "Cleanup: before [READY], check leftovers via vibe-pull-requests (delete nothing); after a confirmed merge, remove this worktree (session_move out first)."
const CLEANUP_OFF = "Cleanup off. Keep the worktree after merge."
const SHIP = "Security: run vibe-security-review's ship check once/branch (not/task; tier 2 in review); PR Security covers HEAD before [READY]/merge."
const CREATIVE_TIM_POLICY = "Require UI implementers to load creative-tim-ui. " + CREATIVE_TIM_REVIEW

// The coordinator's rules: newline-separated by domain, with git/parallel, security, and Creative Tim strictly gated.
function projectPolicy({ gitWorkflow, shipCheck, creativeTim, queuePath, questionTool }) {
  const parts = [coreOf(questionTool), testGate(queuePath), UI, LAYOUT_RULE]
  if (gitWorkflow?.state === "on") {
    parts.push(GIT_ON, PARALLEL_ON, FINISH_ON, gitWorkflow.agent_merge === true ? MERGE_ON : MERGE_OFF,
      gitWorkflow.worktree_cleanup === true ? CLEANUP_ON : CLEANUP_OFF)
  }
  if (shipCheck === true) parts.push(SHIP)
  if (creativeTim === true) parts.push(CREATIVE_TIM_POLICY)
  parts.push(OVERRIDE)
  return parts.join("\n")
}

// The ordered notes for one CLI-provider session. Every session gets the frontend context; un-onboarded top-level
// sessions still receive their question-tool name so onboarding skills know how to ask. Pure.
export function agyWorkflowNotes({ topLevel = false, onboarded = false, gitWorkflow = null, shipCheck = false,
  creativeTim = false, queuePath = QUEUE, questionTool = "ask_question" } = {}) {
  const notes = [FRONTEND_CONTEXT]
  if (creativeTim === true) notes.push(CREATIVE_TIM_LOAD + CREATIVE_TIM_FOUNDATION)
  if (topLevel === true && onboarded === true) {
    notes.push(projectPolicy({ gitWorkflow, shipCheck, creativeTim, queuePath, questionTool }))
  } else if (topLevel === true) {
    const ask = cleanTool(questionTool)
    if (ask) notes.push(`vibe-workflow: Ask with ${ask} for choices and approvals.`)
  } else if (onboarded === true) {
    notes.push(TEST_RULE + "\n" + LAYOUT_RULE)
  }
  return notes
}

// `notesFor({ sessionID, agentID, canEdit, topLevel, directory, parentID })` resolves the note strings for a session.
// `topLevel` is true only for a session the host reports with no parent. Nothing here throws into the host. `close()`
// stops all later writes. `refresh(sessionID)` runs one prompt's work without a prompt object.
export function createAgyNotes(ctx, { notesFor, deadlineMs = DEADLINE_MS, providers } = {}) {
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
    if ((typeof direct === "string" && !cliProvider(direct, providers)) || (!session && !cliProvider(direct, providers))) return removeEntry(sessionID, live)
    const agentID = typeof session?.agent === "string" && session.agent ? session.agent : undefined
    const agent = agentID === undefined ? null : await agentInfo(agentID)
    if (!live()) return
    // OpenCode 2.6.3 leaves session.model unset on the configured default model, so the agent or the default names it.
    const providerID = typeof direct === "string" ? direct
      : await sessionProvider(ctx, session, { promptModel: input?.prompt?.model, agent })
    if (!live()) return
    const cli = cliProvider(providerID, providers)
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
