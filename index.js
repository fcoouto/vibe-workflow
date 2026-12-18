// OpenCode V2's structural server-plugin contract; no SDK dependency is needed.
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { realpathSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createRoster, registerCouncil } from "./src/council.js"
import { registerOnboarding, registerSkill, registerSkillCommand } from "./src/onboarding.js"
import { appendNote, registerAdvice } from "./src/advice.js"
import { createDispatchNotes } from "./src/dispatch-note.js"
import { makeRoutable } from "./src/routes.js"
import { defaultCheckout } from "./src/pr-advice.js"
import { createPrimaryCheckoutNote, hasEditTools, noteEditTools, primaryCheckoutNote } from "./src/primary-checkout-note.js"
import { CREATIVE_TIM_FOUNDATION, noteFrontendSkills, registerFrontendSkillGuidance } from "./src/skill-advice.js"
import { agyLabel, cleanEnv, createAgyModels, createAgySubagent, disabled as agyDisabled, hostChecks, sharedAgySessionMaps, PROVIDER as AGY_PROVIDER, RUNNER as AGY_RUNNER } from "./src/agy-acp.js"
import { agyEnabled, registerAgyCommand } from "./src/agy-consent.js"
import { createAgentSessions } from "./src/agent-sessions.js"
import { createAgyRuns, messageID as newMessageID, ownerAlive, ownerIdentity, sameProcess, sharedBackgroundRuns, sharedLatestRuns } from "./src/agy-runs.js"
import { createProjectSettings, createTitleSettings } from "./src/project.js"
import { checkSecurityPartners } from "./src/security-partners.js"
import { busyDirectories, createSweep } from "./src/merged-worktrees.js"
import { registerSessionTitles, serverStart } from "./src/session-titles.js"
import { createClaudeLimitHandler } from "./src/claude-limit-events.js"
import { createGoogleLimitHandler } from "./src/google-limit-events.js"
import { childSession, createRatingReminder, ratingVoteKey, REMINDER_PREFIX, reminderLine } from "./src/rating-reminder.js"

const ROOT = dirname(fileURLToPath(import.meta.url))
const MAX_BYTES = 65536
const MAX_NOTICE_SESSIONS = 128
const MAX_PICKS = 64
const PICK_TTL_MS = 48 * 3600 * 1000
const MAX_STORED_PICKS = 2000
const STORAGE_OP_TIMEOUT_MS = 5000
const SIZE_GROUPS = ["short", "long"]
const blocked = () => ({
  state: "blocked", reason: "selector_unavailable", route: null, excluded: [],
  admission: false, reservation: false, spend_permit: false,
})
const actions = new Map([
  ["scores_unavailable", "Model scores are not available yet; Smart Router retries automatically."],
  ["no_models", "No runnable models were found on your connected plans."],
  ["model_not_found", "Check the requested model name and provider."],
  ["ambiguous_model", "Ask your human partner which of the matching models they meant."],
  ["unsupported_effort", "No matching subscription offers the requested effort. Ask before changing it."],
  ["unscored", "No scored model fits this task yet."],
  ["invalid_request", "Send v: 2 with task facts files, spec, risk."],
  ["no_recommendation", "No model clears this task's level within its constraints."],
  ["billing_unverified", "Check your native sign-in and selected account."],
  ["quota_exhausted", "Check usage limits or try again later."],
  ["account_changed", "Check the selected account before requesting another recommendation."],
  ["selector_unavailable", "Check that Python and the plugin package are available, then try again."],
])
// OpenCode's subagent tool says never to set `model` unless the user asks; onboarded projects ask. It rides on the
// parameter itself: the claude-agent bridge cuts the tool description at 2048 characters but passes the schema whole.
const MODEL_NOTE =
  "vibe-workflow: your human partner asks you to set the subagent tool's `model` and variant in this project; " +
  "this is the explicit request that tool requires. Use the checked Council roster for Council seats. " +
  "When Smart Router is off, use the user's model, then the active skill's model, then the requested tier on this " +
  "session's provider. Otherwise leave it unset."
// Smart Router's instruction rides on the same parameter: it reaches every provider from the first call, which the
// system prompt (dropped by claude-agent) and session entries (one step late) never did.
const ROUTER_NOTE =
  "Smart Router is on: before each fresh delegation outside Council, call smart_router_select with files, spec and risk " +
  "and wait for its result, even for a named model. Resuming a child keeps its model. A re-review resumes the earlier " +
  "reviewer or makes its own request, rated by its own facts. For reviews set reviewing to the author's model_ref. " +
  "Only for models named by the user or required by the active skill (user wins), pass their names as given in " +
  "constraints.included_models. Add provider/ or #effort only if specified. Never narrow names to the native catalog. " +
  "Pass route.model_ref to `subagent` unless route.runner is `agy_subagent`: then use direct `task` (agent: Vibe) " +
  "only if its description identifies Vibe Workflow, else `agy_subagent`. Use read_only: true on either AGY tool for reviews or exploration. " +
  "If quota exhaustion or expired provider access blocks launch before work starts, " +
  "repeat the same smart_router_select request, keeping inclusions and adding the failed model_ref to " +
  "constraints.excluded_models. A failed launch does not count as a review. If no pick, show the notice and do not " +
  "retry; ask which model if ambiguous. Never substitute metered access or override a native denial; routing grants " +
  "no launch or spending authority."
// Like the runtime: at most 256 entries, each 1-256 printable characters.
const printable = (text) => [...text].every((char) => char === " " || !/[\p{C}\p{Z}]/u.test(char))
const validEntries = (entries) => Array.isArray(entries) && entries.length <= 256 && entries.every((entry) =>
  typeof entry === "string" && [...entry].length > 0 && [...entry].length <= 256 && printable(entry))
const validInclusions = (entries) => validEntries(entries) && entries.length > 0 && entries.every((entry) => {
  const [name, effort, extra] = entry.split("#")
  return name.split("/").every((part) => part.trim()) && extra === undefined &&
    (effort === undefined || (effort.trim() && !effort.includes("/")))
})
// The largest prefix of `unmatched` that keeps the answer under the limit; the rest is counted in unmatched_more.
function boundedAnswer(answer) {
  let content = JSON.stringify(answer)
  for (const field of ["unmatched", "unmatched_included"]) {
    if (Buffer.byteLength(content) <= MAX_BYTES) break
    const entries = answer[field]
    if (!entries?.length) continue
    const more = `${field}_more`
    const cut = (count) => ({ ...answer, [field]: count ? entries.slice(0, count) : undefined,
      [more]: (answer[more] ?? 0) + entries.length - count })
    let low = 0, high = entries.length - 1
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (Buffer.byteLength(JSON.stringify(cut(middle))) <= MAX_BYTES) low = middle
      else high = middle - 1
    }
    answer = cut(low)
    content = JSON.stringify(answer)
  }
  return content
}
const noModels = () => ({ ...blocked(), state: "no_selection", reason: "no_models" })
const sessionHash = (sessionID) => createHash("sha256").update(sessionID).digest("hex").slice(0, 32)
// A route or alternative as a ref, or null when its catalog_id is missing or unusable.
function refOf(entry) {
  const id = entry?.catalog_id
  if (typeof entry?.provider !== "string" || typeof entry?.model !== "string" || !id || typeof id !== "object") return null
  // The family key is empty for a purely numeric model id, which the runtime accepts.
  if (![id.key, id.creator].every((part) => typeof part === "string" && part.length > 0) || typeof id.family !== "string") return null
  return { provider: entry.provider, model: entry.model, catalog_id: { key: id.key, creator: id.creator, family: id.family } }
}
// Every model a pick offers, keyed provider/model: feedback matches a dispatch against these, not against the route text.
function pickRefs(answer) {
  const refs = new Map()
  for (const entry of [answer.route, ...(Array.isArray(answer.alternatives) ? answer.alternatives : [])]) {
    const ref = refOf(entry)
    if (ref) refs.set(`${ref.provider}/${ref.model}`, ref)
  }
  return refs
}
// A stored pick as memory holds it, or null when the record is not one this version wrote.
function pickFromRecord(value) {
  if (value?.v !== 1 || typeof value.s !== "string" || !Number.isSafeInteger(value.t)) return null
  if (!WORK_KINDS.includes(value.work_kind) || typeof value.rateable !== "boolean" || !Array.isArray(value.refs)) return null
  if (!(SIZE_GROUPS.includes(value.size_group) || (!value.rateable && value.size_group === null))) return null
  const refs = new Map()
  for (const entry of value.refs) {
    const ref = Array.isArray(entry) ? refOf(entry[1]) : null
    if (!ref || entry[0] !== `${ref.provider}/${ref.model}`) return null
    refs.set(entry[0], ref)
  }
  if (value.rateable && !refs.size) return null
  return { s: value.s, t: value.t, work_kind: value.work_kind, size_group: value.size_group,
    rateable: value.rateable, refs }
}
const rubric = { files: ["1-2", "3+", "cross-system"], spec: ["exact", "prose", "open"],
  risk: ["reversible", "shared", "critical"] }

const belowLevelAdvice = (level) => [`below_level_${level}`,
  `vibe-workflow: Smart Router could not confirm a level ${level} match for the selected model. Tell your human partner.`]
// One same-lab notice per session, whichever basis comes first: both share the dedup key.
const sameLabAdvice = (basis) => ["same_lab_review", basis === "price"
  ? "vibe-workflow: Smart Router chose a reviewer from the author's lab because reviewers from other labs cost much more at this level. It is not the author model."
  : "vibe-workflow: Smart Router recommended an eligible reviewer without confirming a different lab. Use the pick if authorized; a different lab is a preference."]
// A selected pick without below_level ends the session's failure notices; below-level and same-lab notices last the session.
const forgetFailures = (notices, sessionID) => {
  const seen = notices.get(sessionID)
  if (!seen) return
  for (const cause of seen) if (!cause.startsWith("below_level_") && cause !== "same_lab_review") seen.delete(cause)
  if (!seen.size) notices.delete(sessionID)
}
function failureAdvice(answer) {
  const exclusions = Array.isArray(answer.excluded) ? answer.excluded : []
  const excluded = exclusions[0]?.reason
  const cause = actions.has(answer.reason) ? answer.reason :
    answer.reason === "no_eligible_route" && actions.has(excluded)
      && exclusions.every((entry) => entry?.reason === excluded) ? excluded : "generic"
  const action = actions.get(cause) ?? "Check routing settings or account availability."
  const message = `vibe-workflow: Smart Router found no eligible route. ${action}`
  const cooldown = answer.chatgpt_cooldown
  const estimate = cooldown?.estimated_until
  const until = Number.isSafeInteger(estimate) && estimate > 0 ? new Date(estimate * 1000) : null
  if (answer.state === "no_selection" && cooldown?.recovery === "unverified" && until && Number.isFinite(until.getTime())) {
    return [`${cause}_chatgpt_cooldown`,
      `${message} ChatGPT cooldown is estimated to end at ${until.toISOString()}. OpenCode has not verified quota recovery.`]
  }
  return [cause, message]
}
// Every provider/model a selected answer offers, rateable or not: a fresh dispatch's model is checked against these.
function offeredRefs(answer) {
  return [answer.route, ...(Array.isArray(answer.alternatives) ? answer.alternatives : [])]
    .filter((entry) => typeof entry?.provider === "string" && typeof entry?.model === "string")
    .map((entry) => `${entry.provider}/${entry.model}`)
}
// A subagent's model as provider/model, its #effort dropped; null when there is no model.
const refOfModel = (model) => typeof model === "string" ? model.split("#")[0] || null : null
// The subagent tool's `model` takes provider/model#effort; agents must not rebuild it from the route string.
// Picks on `agy-acp` carry `runner: "agy_subagent"` so callers dispatch them through the local `agy acp` tool.
const modelRef = (pick) => {
  if (!pick || typeof pick !== "object") return pick
  const { provider, model, effort } = pick
  if (typeof provider !== "string" || !provider || typeof model !== "string" || !model) return pick
  const variant = typeof effort === "string" && effort ? `#${effort}` : ""
  return { ...pick, model_ref: `${provider}/${model}${variant}`, ...(provider === AGY_PROVIDER && { runner: AGY_RUNNER }) }
}
function withModelRef(answer) {
  return { ...answer, ...(answer.route !== undefined && { route: modelRef(answer.route) }),
    ...(Array.isArray(answer.alternatives) && { alternatives: answer.alternatives.map(modelRef) }) }
}
const input = {
  type: "object", additionalProperties: false, required: ["v", "work_kind", "task"],
  properties: {
    v: { type: "integer", const: 2 },
    work_kind: { type: "string", enum: ["implementation", "review", "investigation", "planning", "testing", "writing"] },
    task: {
      type: "object", additionalProperties: false, required: Object.keys(rubric),
      properties: { ...Object.fromEntries(Object.entries(rubric).map(([key, values]) => [key, { enum: values }])),
        context_tokens: { type: "integer", minimum: 0 },
        estimate_agentic_effort_hours: { type: "number", minimum: 0, maximum: 100 } },
    },
    constraints: { type: "object", additionalProperties: false, properties: {
      excluded_models: { type: "array", items: { type: "string" },
        description: "Models to leave out for this request only: a pick's model_ref, a catalog key or a model name." },
      included_models: { type: "array", minItems: 1, maxItems: 256, items: { type: "string", minLength: 1, maxLength: 256 },
        description: "Only models the user names or the active skill requires. Pass names as given, not native-only IDs. " +
          "Use provider/name or name#effort only when specified. Exclusions win." } } },
    reviewing: { type: "string",
      description: "For a review, give the author's model_ref (provider/model or provider/creator/model). " +
        "Smart Router excludes the author model and prefers a reviewer from another lab who meets the level, unless that " +
        "reviewer costs more than 15/8 of the cheapest qualifying one. " +
        "Do not exclude models solely because they share the author's lab." },
  },
}
const WORK_KINDS = input.properties.work_kind.enum
const feedbackInput = { type: "object", additionalProperties: false, required: ["pick_id", "model_ref", "rating"],
  properties: { pick_id: { type: "string", description: "The pick_id that smart_router_select returned for this subagent's model." },
    model_ref: { type: "string" },
    rating: { type: "integer", minimum: 0, maximum: 5 }, comment: { type: "string", maxLength: 280 } } }
const feedbackDescription = "Optional. Rate a subagent's finished work for a Smart Router pick: 0 = failed, 3 = met the " +
  "stated checks, 5 = met them with no rework needed. Skip it when the brief was at fault or the provider failed. One " +
  "card per session, model and kind of work. Ratings adjust later picks on this machine; Smart Router sends nothing."
// Read by the agent where it asks for a model; the stakes design's "Texts" section owns the wording.
const definitions = "One request per delegated task unless quota exhaustion or expired provider access prevents launch. " +
  "Rate risk by what a mistake would cost, not by the task's size; " +
  "give the size in estimate_agentic_effort_hours, the hours the delegated agent will work, not a person's. risk: critical = " +
  "a mistake could lose real money, expose credentials, break production or users' data, or cannot be undone by a " +
  "revert, including config, flags, helpers or fixtures that feed such a path; shared = it changes code, data or " +
  "interfaces that other work depends on; reversible = local and undone by a revert. Unsure whether it is critical: " +
  "say critical (shared for a diff review). spec: exact = this request is one task of a written plan that names its files, its expected behavior " +
  "and the checks that tell success from failure, and leaves the builder nothing to decide; several plan tasks in one " +
  "request, or any open choice, is prose. Unsure whether it is exact: say prose. prose = described in words; open = " +
  "approach undecided. files: files changed; cross-system = changes " +
  "in more than one repository or deployed service that must stay compatible with each other. Implementing or testing " +
  "an exact plan stays at level 1 unless cross-system; its reviews carry the risk. To review a design or plan, use " +
  "work_kind planning. To review a diff, give the risk and files of the work reviewed, spec exact if it was built from " +
  "an exact plan, otherwise prose."
const agySubagentInput = {
  type: "object", additionalProperties: false, required: [],
  properties: {
    prompt: { type: "string", minLength: 1, maxLength: 65536, description: "Self-contained task brief for the subagent." },
    description: { type: "string", maxLength: 100, description: "Short public task label for chat notices. Omit on follow-up to reuse it. Never include private details." },
    model: { type: "string", description: "Model ref from Smart Router or Council (agy-acp/<model>#<effort>)." },
    effort: { type: "string", enum: ["low", "medium", "high", "xhigh"], description: "Thinking level when the model ref omits it." },
    read_only: { type: "boolean", description: "True selects OpenCode Explore and AGY sandboxed plan mode for reviews, exploration, and Council seats. Explore may allow shell commands that write files. AGY controls automatic workspace reads." },
    cwd: { type: "string", description: "Absolute working directory within this session's directory; defaults to the session directory." },
    session_id: { type: "string", description: "Optional session_id from a previous agy_subagent call to resume that session." },
    cancel: { type: "boolean", description: "True with session_id stops that run. Its result is not delivered." },
  },
}
const agySubagentDescription = "Run a delegated subagent through the local Antigravity CLI (`agy acp`). " +
  "Use for Smart Router or Council picks with runner `agy_subagent` (provider `agy-acp`). " +
  "Set `read_only: true` for reviews, exploration, and Council seats. Pass `session_id` to resume an earlier run. " +
  "The call returns at once with `session_id`; the result arrives later as a <background-result kind=\"subagent\"> message. " +
  "Pass `session_id` with `cancel: true` to stop a run."
const { prompt, model, effort, read_only, cwd, description: label } = agySubagentInput.properties
const agyTaskInput = {
  ...agySubagentInput, required: ["agent", "description", "prompt", "model"],
  properties: {
    prompt, model: { ...model, minLength: 1 }, effort, read_only, cwd,
    agent: { type: "string", enum: ["Vibe"] },
    description: { ...label, minLength: 1, description: "Short public task label on one line. Use single spaces. Never include private details." },
    sessionID: { type: "string", minLength: 1, description: "Latest sessionID returned by this Vibe task. Omit for a new task." },
  },
}

// The started answer names the way back: the result arrives as a message, and cancel stops the run.
const BACKGROUND_NOTE = "The subagent is working in the background. You will receive a <background-result kind=\"subagent\"> " +
  "message when it finishes. Cancel it with agy_subagent { session_id, cancel: true }."
// Sent to a recovered turn: the continuation of an interrupted one, and the repeat of an answer that was not delivered.
const CONTINUE_PROMPT = "OpenCode restarted and interrupted your previous turn. Continue the task from where you stopped and give your final answer."
const REPEAT_PROMPT = "Your final answer was not delivered. Repeat your final answer exactly. Do no other work."
// The directory a run works in: a requested one as its real path (the launch already checked it), else the session's.
// The permission source a recovered request is asked with: the tool type and only the string identifiers the launch saved.
function savedSource(saved) {
  if (!saved || typeof saved !== "object") return undefined
  const source = { type: "tool" }
  for (const key of ["messageID", "id"]) if (typeof saved[key] === "string") source[key] = saved[key]
  return source
}
function launchCwd(request, dir) {
  if (typeof request?.cwd !== "string" || !request.cwd) return dir
  try { return realpathSync(request.cwd) } catch { return dir }
}
// OpenCode 2.6.0's default `experimental.subagent_depth`. Plugins cannot read a configured override.
const SUBAGENT_DEPTH = 2
// Whether another generation of children would exceed the depth, as native `subagent` decides (SubagentDepth.reached).
// An ancestor that cannot be read throws, so the caller refuses the launch as native `subagent` does.
async function depthReached(ctx, session) {
  let current = session
  for (let depth = 0; depth < SUBAGENT_DEPTH; depth++) {
    if (typeof current?.parentID !== "string" || !current.parentID) return false
    current = await ctx.session.get({ sessionID: current.parentID })
    if (!current) return false
  }
  return true
}

// Inspect only which targets to ask about. OpenCode decides the effect and rule precedence.
async function launchTargets(ctx, agent, session, role) {
  const both = [role, AGY_RUNNER]
  if (!agent || !ctx.agent?.get) return both
  const matches = (pattern, target) => {
    if (typeof pattern !== "string") return true
    const glob = pattern.replace(/ \*$/, "").replace(/\*+/g, "*")
    return /^[a-z_?*]+$/.test(glob) && new RegExp(`^${glob.replaceAll("*", ".*").replaceAll("?", ".")}$`).test(target)
  }
  try {
    const response = await ctx.agent.get({ agentID: agent })
    const rules = (response?.data ?? response)?.permissions
    if (!Array.isArray(rules)) return both
    for (const rule of [...rules, ...(session.permissions ?? [])]) {
      if (rule.resource !== "*" && matches(rule.action, "subagent") && matches(rule.resource, AGY_RUNNER)) return both
    }
    return [role]
  } catch { return both }
}

const description = "When Smart Router is on, call smart_router_select before ordinary delegation and wait for its result. " +
  "For user- or skill-named models pass constraints.included_models, even if a native route is known. " +
  "The recommendation is advisory and does not launch or authorize execution. " +
  "Describe the task by its observable facts, levels in order: " +
  Object.entries(rubric).map(([key, values]) => `${key}: ${values.join(" | ")}`).join("; ") + ". " + definitions +
  " For runner `agy_subagent` use direct `task` (agent: Vibe) only if its description identifies Vibe Workflow, else `agy_subagent`; otherwise use `subagent`."

export default {
  id: "vibe-workflow",
  async setup(ctx) {
    const directory = ctx.location.directory
    const state = ctx.options?.state_dir ?? join(
      process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "vibe-workflow", "smart-router")
    const active = new Set()
    const notices = new Map()
    // session → Map(pick_id → { work_kind, size_group, refs }), bounded like notices.
    const picks = new Map()
    // Models each session was offered by a pick or a council seat, for the fresh-dispatch note. Memory only.
    const dispatchNotes = createDispatchNotes({ ttl: PICK_TTL_MS, maxSessions: MAX_NOTICE_SESSIONS, maxRefs: MAX_PICKS })
    // Picks also live in OpenCode's plugin storage, so they survive a restart. Without a usable set, memory only.
    const store = typeof ctx.storage?.set === "function" ? ctx.storage : null
    const storedKey = (pickID) => `pick/${pickID}`
    // Every storage write, remove and clear runs here, one at a time, in the order issued. Nothing waits on the
    // queue, so a slow or failing call never blocks or fails an answer.
    let queue = Promise.resolve()
    // A call that never settles counts as failed after STORAGE_OP_TIMEOUT_MS, so the queue moves on. Accepted
    // residual: a timed-out write that completes much later could restore one pick that an off-state clear
    // forgot. It can receive at most one card and expires within 48 hours.
    const enqueue = (action) => {
      if (!store) return Promise.resolve(false)
      const run = queue.then(() => {
        // The timeout cancels the operation: it runs no further pages or removals. A host call already in flight
        // cannot be cancelled.
        const op = { cancelled: false }
        let timer
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => { op.cancelled = true; resolve(false) }, STORAGE_OP_TIMEOUT_MS)
        })
        return Promise.race([Promise.resolve().then(() => action(op)).then(() => true), timeout])
          .finally(() => clearTimeout(timer))
      }).then((done) => done, () => false)
      queue = run
      return run
    }
    // Picks may be persisted: true at startup, set by every write, and cleared once a clear or a prune finds none left.
    let storageDirty = true
    let writes = 0
    // Clears queued and not yet finished: a lookup meanwhile must not bring back a pick that was just forgotten.
    let clearsPending = 0
    const storePick = (pickID, record) => {
      storageDirty = true
      writes += 1
      enqueue(() => store.set(storedKey(pickID), record))
    }
    const storedPick = async (pickID) => {
      if (!store || clearsPending) return null
      try { return pickFromRecord(await store.get(storedKey(pickID))) } catch { return null }
    }
    // Every stored pick, one page at a time; a failing page ends the walk. A cancelled operation stops before each
    // page and each entry, so no removal starts after its timeout.
    async function scanPicks(op, visit) {
      let after
      for (;;) {
        if (op.cancelled) return
        const page = await store.scan({ prefix: "pick/", limit: 100, ...(after !== undefined && { after }) })
        for (const { key, value } of page.entries) {
          if (op.cancelled) return
          await visit(key, value)
        }
        if (!page.next || !page.entries.length) return
        after = page.next
      }
    }
    async function clearStoredPicks(op) { await scanPicks(op, (key) => store.remove(key)) }
    // Drops expired and malformed picks, then the oldest rateable ones beyond MAX_STORED_PICKS. Clears storageDirty
    // only when nothing is left and no write was queued since the prune was.
    async function pruneStoredPicks(op, writesWhenQueued) {
      const live = []
      await scanPicks(op, async (key, value) => {
        const pick = pickFromRecord(value)
        if (pick && Date.now() - pick.t <= PICK_TTL_MS) live.push({ key, t: pick.t })
        else await store.remove(key)
      })
      live.sort((a, b) => a.t - b.t)
      for (const { key } of live.slice(0, Math.max(0, live.length - MAX_STORED_PICKS))) {
        if (op.cancelled) return
        await store.remove(key)
      }
      if (!op.cancelled && !live.length && writes === writesWhenQueued) storageDirty = false
    }
    // Every path that observes Smart Router off calls this: notices and picks clear together, and a selection
    // that started before it may not store its pick.
    let generation = 0
    const forgetOff = () => {
      notices.clear(); generation += 1; picks.clear(); reminder.clear(); dispatchNotes.clear()
      // A clear is queued only while stored picks may exist, so repeated observations of off do not rescan storage.
      if (!store || !storageDirty) return
      storageDirty = false
      clearsPending += 1
      enqueue(clearStoredPicks).then((done) => {
        clearsPending -= 1
        if (!done) storageDirty = true
      })
    }
    const remember = (sessionID, pickID, pick) => {
      const book = picks.get(sessionID) ?? new Map()
      picks.delete(sessionID)
      picks.set(sessionID, book)
      book.set(pickID, pick)
      if (book.size > MAX_PICKS) book.delete(book.keys().next().value)
      if (picks.size > MAX_NOTICE_SESSIONS) picks.delete(picks.keys().next().value)
    }
    // A pick is open for the rating reminder only if this process selected it and its session was not deleted since
    // (`local`), and it is rateable, unexpired and not settled. A pick loaded from storage is never open, so eviction,
    // reload or deletion cannot revive a rated pick.
    const openPick = (sessionID, pickID) => {
      const pick = picks.get(sessionID)?.get(pickID)
      return Boolean(pick?.local && pick.rateable && !pick.settled && Date.now() - pick.t <= PICK_TTL_MS)
    }
    // Subagent links and ready marks for the rating reminder; memory only.
    const reminder = createRatingReminder({ open: openPick })
    const agentSessions = await createAgentSessions(ctx)
    // A deleted session's picks stay rateable but lose `local`, so a subagent call still outstanding at deletion cannot
    // link one when it completes afterwards.
    // Turns this process runs and has not finished, by AGY session ID, shared by every plugin instance in the process.
    const background = sharedBackgroundRuns()
    // Launches still in setup, before a session ID exists; a deleted parent cancels them as well.
    const launching = new Set()
    // The delivery ID of each session's newest turn. Only that turn owns the session's durable record and reminder.
    // Shared per process, so a reloaded instance's older turn never owns a newer turn's record.
    const latestRun = sharedLatestRuns()
    const runs = createAgyRuns({ dir: join(state, "agy-runs") })
    // The open picks a run's model may be linked to, oldest first, as the rating reminder reads them.
    const candidatesFor = (sessionID, ref) => ref === null ? [] : [...(picks.get(sessionID)?.entries() ?? [])]
      .filter(([pickID, pick]) => pick.refs.has(ref) && openPick(sessionID, pickID))
      .map(([pickID, pick]) => ({ pickID, modelRef: ref, workKind: pick.work_kind,
        voteKey: ratingVoteKey(sessionID, pick.refs.get(ref).catalog_id, pick.work_kind) }))
    // Stops a run this process runs, or removes a stored run that no process runs here. Only the caller's own runs count.
    const cancelRun = (request, sessionID) => {
      const sessionId = typeof request.session_id === "string" ? request.session_id.trim() : ""
      const invalid = { status: "error", error: "invalid_session" }
      if (!sessionId) return invalid
      const running = background.get(sessionId)
      if (running) {
        if (running.parent !== sessionID) return invalid
        background.delete(sessionId)
        running.cancelled = true
        running.controller.abort()
        running.drop()
        return { status: "cancelled", session_id: sessionId }
      }
      const stored = runs.list().find((record) => record.sessionId === sessionId && record.parent === sessionID)
      if (!stored) return invalid
      // Another live OpenCode process runs this turn: its record is left to that process.
      if (stored.owner.pid !== process.pid && ownerAlive(stored.owner)) {
        return { status: "error", error: "agy_run_elsewhere", session_id: sessionId }
      }
      runs.remove(sessionId)
      return { status: "cancelled", session_id: sessionId }
    }
    // A deleted parent's running turns are cancelled and its records removed: nothing is delivered to it.
    const forgetRuns = (sessionID) => {
      for (const launch of launching) if (launch.parent === sessionID) launch.controller.abort()
      for (const [sessionId, entry] of background) {
        if (entry.parent !== sessionID) continue
        background.delete(sessionId)
        entry.cancelled = true
        entry.controller.abort()
        entry.drop()
      }
      for (const record of runs.list()) if (record.parent === sessionID) runs.remove(record.sessionId)
    }
    const forgetSession = (sessionID) => {
      for (const pick of picks.get(sessionID)?.values() ?? []) pick.local = false
      dispatchNotes.forget(sessionID)
      reminder.forgetSession(sessionID)
      agentSessions.forget(sessionID)
      forgetRuns(sessionID)
    }
    let closed = false
    let agyCalls = 0
    const project = createProjectSettings(directory)
    // The only read of Smart Router's setting: observing off forgets picks here, so no path can skip it.
    const inspectRouter = async () => {
      const result = await project.inspect()
      if (result.state === "off") forgetOff()
      return result
    }
    // Only models on a path the router knows can be routed; this also keeps the request under MAX_BYTES.
    let rules = []
    try {
      rules = JSON.parse(await readFile(join(ROOT, "config", "routes.json"), "utf8")).paths
      if (!Array.isArray(rules)) rules = []
    } catch {}
    const routable = makeRoutable(rules)
    let refreshing = false
    // One background score refresh at a time, never awaited by the answer it came with.
    function refreshLater(refresh) {
      if (!Array.isArray(refresh?.wanted) || refreshing || closed) return
      refreshing = true
      runRouter({ wanted: refresh.wanted }, { directory, stateDir: state, operation: "refresh" })
        .catch(() => {}).finally(() => { refreshing = false })
    }
    // One background usage read at a time, with its own guard so a score refresh in flight never delays it.
    // Only an ordinary pick's list of known plans starts it, as one child for all of them; the pick never waits,
    // and the read's state is not used.
    let readingUsage = false
    function usageLater(wanted, signal) {
      if (!Array.isArray(wanted) || readingUsage || closed || signal?.aborted) return
      const plans = ["antigravity", "chatgpt"].filter((name) => wanted.includes(name) &&
        (name !== "antigravity" || agyEnabled()))
      if (!plans.length) return
      readingUsage = true
      runRouter({ plans }, { directory, stateDir: state, operation: "usage_refresh" })
        .catch(() => {}).finally(() => { readingUsage = false })
    }
    // Host fields are coerced, not trusted: one odd model must not fail the whole request.
    const text = (value) => typeof value === "string" && value.length > 0 && value.length <= 256
      && !/[\p{C}\p{Z}]/u.test(value.replaceAll(" ", ""))
    const amount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null
    const testOptions = Object.hasOwn(process.env, "VCW_TEST_HOME") ? ctx.options : null
    await registerAgyCommand(ctx)
    const agyModels = createAgyModels({ command: testOptions?.agy_models_command })
    async function models() {
      const host = (async () => {
        if (!ctx.model) return []
        try {
          // OpenCode 2.2.6 answers { location, data }; a bare array is still accepted.
          const raw = await ctx.model.list()
          const list = Array.isArray(raw) ? raw : raw?.data
          return list.filter((m) => m?.enabled && m.status !== "deprecated" && m.capabilities?.tools !== false
            && m.providerID !== AGY_PROVIDER && text(m.id) && !m.id.includes("#")
            && routable(m.providerID, m.id)).slice(0, 512).map((m) => ({ provider: m.providerID, id: m.id,
            model: text(m.modelID) ? m.modelID : null, name: text(m.name) ? m.name : null, family: text(m.family) ? m.family : null,
            variants: (Array.isArray(m.variants) ? m.variants : []).map((v) => v?.id)
              .filter((id) => text(id) && !/[#/]/.test(id)).slice(0, 32),
            // The host's release time is in milliseconds; OpenRouter's, used beside it, is in seconds.
            context: amount(m.limit?.context), released: amount(m.time?.released) === null ? null
              : Math.floor(m.time.released / 1000) }))
        } catch { return [] }
      })()
      const localAgy = (async () => {
        try {
          const list = await agyModels.list()
          return list.filter((m) => text(m.id) && routable(m.provider, m.id))
        } catch { return [] }
      })()
      const [fromHost, fromAgy] = await Promise.all([host, localAgy])
      if (fromAgy.length && !agyEnabled()) return fromHost
      return [...fromHost, ...fromAgy].slice(0, 512)
    }
    async function runRouter(request, { directory, stateDir, signal, operation, allowFetch }) {
      const setup = operation === "check_setup", council = operation === "council", pick = operation === "council_pick"
      const refresh = operation === "refresh", mark = operation === "mark", rate = operation === "feedback"
      const claude = operation === "claude_limit", usage = operation === "usage_refresh"
      const googleMark = operation === "google_limit", googleClear = operation === "google_limit_clear"
      const agyLimit = operation === "agy_limit", agySignIn = operation === "agy_sign_in"
      const fallback = () => agySignIn ? { state: "unknown" } : council || pick || rate || claude || usage || agyLimit ?
        { state: "failed" } : setup ? { state: "setup_needed", reason: "selector_unavailable" } : blocked()
      let raw
      try { raw = setup ? "" : JSON.stringify(request) } catch { return fallback() }
      if ((closed && !(agyLimit && agyCalls)) || signal?.aborted || typeof directory !== "string" || !isAbsolute(directory)
        || typeof stateDir !== "string" || !isAbsolute(stateDir) || typeof raw !== "string"
        || Buffer.byteLength(raw) > MAX_BYTES) return fallback()
      return new Promise((resolve) => {
        let child, timer, killTimer, size = 0, chunks = [], failed = false, stopping = false
        // Unloading both aborts the probe's signal and stops every active child: signal it once.
        const stop = () => {
          failed = true
          if (stopping || !child || child.exitCode !== null || child.signalCode !== null) return
          stopping = true
          child.kill("SIGTERM")
          killTimer = setTimeout(() => child.kill("SIGKILL"), 3000)
        }
        try {
          const args = ["-I", "-B", join(ROOT, "scripts", "select.py"), "--state-dir", stateDir]
          if (setup) args.push("--check-setup", ...allowFetch ? ["--allow-fetch"] : [])
          if (refresh) args.push("--refresh")
          if (mark) args.push("--chatgpt-limit")
          if (claude) args.push("--claude-limit")
          if (googleMark) args.push("--google-limit")
          if (googleClear) args.push("--google-limit-clear")
          if (agyLimit) args.push("--agy-limit")
          if (agySignIn) args.push("--agy-sign-in")
          if (council) args.push("--council-roster")
          if (pick) args.push("--council-pick")
          if (rate) args.push("--feedback")
          if (usage) args.push("--usage-refresh")
          child = spawn("python3", args, { cwd: directory, stdio: ["pipe", "pipe", "ignore"],
            ...(agySignIn && { env: { ...cleanEnv(), XDG_STATE_HOME: process.env.XDG_STATE_HOME,
              VCW_TEST_HOME: process.env.VCW_TEST_HOME } }) })
        } catch { resolve(fallback()); return }
        if (!agyLimit) active.add(stop)
        signal?.addEventListener("abort", stop, { once: true })
        timer = setTimeout(stop, refresh || claude || usage ? 15000 : mark || rate || googleMark || googleClear || agyLimit || agySignIn ? 10000
          : setup ? (allowFetch ? 10000 : 5000) : 60000)
        child.stdin.on("error", stop)
        child.stdout.on("data", (chunk) => {
          size += chunk.length
          if (size > MAX_BYTES) stop()
          else chunks.push(chunk)
        })
        child.on("error", () => { failed = true })
        child.on("close", (code) => {
          clearTimeout(timer)
          clearTimeout(killTimer)
          active.delete(stop)
          signal?.removeEventListener("abort", stop)
          try {
            if (failed || code !== 0) throw Error()
            if (refresh || mark || claude || usage || googleMark || googleClear || agyLimit) return resolve(null)
            const value = JSON.parse(Buffer.concat(chunks).toString("utf8"))
            if (agySignIn) {
              if (!["off", "not_found", "signed_in", "signed_out", "unknown"].includes(value?.state)) throw Error()
              return resolve({ state: value.state })
            }
            if (setup) {
              if (value.state === "ready" && value.reason === null) return resolve({ state: "ready", reason: null })
              if (value.state !== "setup_needed" || !["scores_unavailable", "selector_unavailable"].includes(value.reason)) throw Error()
              return resolve({ state: value.state, reason: value.reason })
            }
            if (council || pick) {
              if (value.state !== (pick ? "picked" : "checked") || !Array.isArray(value.seats)
                || ["admission", "reservation", "spend_permit"].some((key) => value[key] !== false)) throw Error()
              return resolve(value)
            }
            if (rate) {
              if (!["recorded", "refused", "failed"].includes(value.state)) throw Error()
              return resolve(value.state === "refused" ? { state: value.state, reason: value.reason } : { state: value.state })
            }
            if (!["selected", "no_selection", "blocked"].includes(value.state)
              || ["admission", "reservation", "spend_permit"].some((key) => value[key] !== false)
              || (value.state === "selected" ? !value.route : value.route !== null)) throw Error()
            resolve(value)
          } catch { resolve(fallback()) }
        })
        // Setup does not consume stdin and may already have closed it.
        child.stdin.end(raw)
        if (signal?.aborted) stop()
      })
    }
    // One mark can run while another reads Codex. Coalesce any further reports to the newest pending mark.
    let activeMarks = 0, pendingMark = null
    async function drainMarks() {
      if (closed || activeMarks >= 2 || pendingMark === null) return
      const request = pendingMark
      pendingMark = null
      activeMarks++
      try {
        if ((await inspectRouter()).state !== "on" || closed) return
        await runRouter(request, { directory, stateDir: state, operation: "mark" })
      } catch {} finally {
        activeMarks--
        drainMarks()
      }
    }
    function markLimit() {
      if (closed) return
      pendingMark = { observed_at_ms: Date.now(), event_id: randomBytes(16).toString("hex") }
      drainMarks()
    }
    const subscription = new AbortController()
    const claudeLimit = createClaudeLimitHandler(ctx, { location: ctx.location, signal: subscription.signal,
      enabled: async () => (await inspectRouter()).state === "on",
      probe: (request) => runRouter(request, { directory, stateDir: state, signal: subscription.signal, operation: "claude_limit" }) })
    // Google AI plan pauses and recoveries; the worker's stop signal is the handler's own.
    const googleLimit = createGoogleLimitHandler({ stateDir: state, enabled: async () => (await inspectRouter()).state === "on",
      run: (operation, payload, signal) => runRouter(payload, { directory, stateDir: state, signal, operation }) })
    // OpenCode 2.2.6 ignores session.error with a warning; the step failure carries the error in data.
    if (ctx.event?.subscribe) (async () => {
      for await (const event of await ctx.event.subscribe({ types: ["session.step.failed"], signal: subscription.signal })) {
        const error = event?.data?.error ?? event?.error ?? event?.properties?.error
        if (error?.type === "provider.chatgpt-limit") markLimit()
        claudeLimit(event)
      }
    })().catch(() => {})
    // The fresh-dispatch note for a model, or null: only while Smart Router is on, and only once per model per session.
    const freshNote = async (sessionID, ref) => {
      if ((await inspectRouter()).state !== "on" || closed) return null
      return dispatchNotes.noteFor(sessionID, ref)
    }
    // A subagent's dispatch links it to the newest open pick, by the book's order; its run's end makes that pick ready.
    try {
      await ctx.tool.hook("execute.after", async (event) => {
        try {
          if (closed || event?.status !== "completed") return
          const sessionID = event.sessionID
          if (typeof sessionID !== "string") return
          if (event.tool === "subagent") {
            const child = childSession(event.result)
            if (child) {
              const model = event.input?.model
              // A dispatch with no model has no candidates, but still counts as the child's latest run.
              const ref = typeof model === "string" ? model.split("#")[0] : null
              // The host puts the child's ID in the tool input only when the caller resumes an existing child.
              reminder.dispatched(sessionID, ref, child, candidatesFor(sessionID, ref), typeof event.input?.sessionID === "string")
            }
            // A resume keeps its model, so only a fresh dispatch can need the note. Read after the reminder, which reads the result.
            if (typeof event.input?.sessionID !== "string") {
              const note = await freshNote(sessionID, refOfModel(event.input?.model))
              if (note) appendNote(event, note)
            }
            return
          }
        } catch {}
      })
    } catch {}
    if (ctx.event?.subscribe) (async () => {
      for await (const event of await ctx.event.subscribe({
        types: ["session.execution.succeeded", "session.execution.failed", "session.deleted"], signal: subscription.signal,
      })) {
        // Each event is read on its own: one the host garbles must not end the stream for later finishes.
        try {
          const sessionID = event?.data?.sessionID
          if (typeof sessionID !== "string") continue
          if (event.type === "session.deleted") forgetSession(sessionID)
          else if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") {
            reminder.finished(sessionID)
          }
        } catch {}
      }
    })().catch(() => {})
    await ctx.tool.transform((editor) => editor.add({
      name: "smart_router_select",
      description,
      input,
      execute: async (request, { signal, sessionID }) => {
        const started = generation
        const preference = await inspectRouter()
        if (preference.state !== "on") {
          const reason = preference.state === "off" ? "project_disabled" :
            preference.state === "not_onboarded" ? "project_not_onboarded" : "project_settings_invalid"
          return { content: JSON.stringify({ ...blocked(), state: "no_selection", reason, notice: null }) }
        }
        const { models: _ignored, ...own } = request ?? {}
        const included = own.constraints?.included_models
        const list = await models()
        let answer = noModels()
        if (!list.length) {
          // No Python runs here: apply the runtime's checks and bounds to what the answer echoes.
          const raw = own.constraints?.excluded_models
          if ((raw !== undefined && !validEntries(raw)) || (included !== undefined && !validInclusions(included))) {
            answer = { ...blocked(), reason: "invalid_request" }
          } else {
            if (typeof own.reviewing === "string") answer.reviewer_independent = false
            if (raw?.length) answer.unmatched = [...new Set(raw)]
            if (included) answer.unmatched_included = [...new Set(included)]
          }
        }
        if (list.length) {
          // A limit this process just observed must be visible to this pick, even when its worker is still running.
          await googleLimit.settle(signal)
          const { refresh, usage_refresh: usageRefresh, ...rest } = await runRouter(
            { ...own, models: included ? list : list.map(({ name, ...entry }) => entry) },
            { directory, stateDir: state, signal, operation: "select" })
          answer = rest
          refreshLater(refresh)
          usageLater(usageRefresh, signal)
        }
        const after = answer.state === "selected" ? await inspectRouter() : null
        if (answer.route?.provider === AGY_PROVIDER && !agyEnabled()) answer = noModels()
        if (Array.isArray(answer.alternatives) && answer.alternatives.some(r => r?.provider === AGY_PROVIDER) && !agyEnabled()) {
          answer.alternatives = answer.alternatives.filter(r => r?.provider !== AGY_PROVIDER)
        }
        let notice = null
        const identified = typeof sessionID === "string" && sessionID.length > 0 && sessionID.length <= 256
        const belowLevel = answer.state === "selected" && answer.below_level === true && Number.isSafeInteger(answer.level)
        // The below-level notice wins; a same-lab review gets its own notice only when no below-level one applies.
        const sameLab = answer.state === "selected" && !belowLevel && answer.reviewer_independent === false
        if (answer.state === "selected" && !belowLevel) forgetFailures(notices, sessionID)
        if ((answer.state !== "selected" || belowLevel || sameLab) && !closed && !signal?.aborted) {
          const [cause, message] = belowLevel ? belowLevelAdvice(answer.level) : sameLab ? sameLabAdvice(answer.reviewer_basis) : failureAdvice(answer)
          const seen = identified ? notices.get(sessionID) ?? new Set() : new Set()
          if (!seen.has(cause)) notice = message
          if (identified) {
            seen.add(cause)
            notices.delete(sessionID)
            notices.set(sessionID, seen)
            if (notices.size > MAX_NOTICE_SESSIONS) notices.delete(notices.keys().next().value)
          }
        }
        // Every selected answer gets a pick_id; one made in this session, while Smart Router stays on, is remembered
        // even when it is not rateable, so its card can say why it is ignored.
        let pickFields = null
        if (answer.state === "selected") {
          const pickID = randomBytes(8).toString("hex")
          pickFields = { pick_id: pickID }
          if (identified && !closed && generation === started && after.state === "on") {
            // A size group the selector does not name is never guessed. A below-level pick is a fallback, not the
            // model's level, so its card would lower the model unfairly. Neither kind is rateable.
            const refs = pickRefs(answer)
            const sized = SIZE_GROUPS.includes(answer.size_group)
            const pick = { s: sessionHash(sessionID), t: Date.now(), work_kind: own.work_kind,
              size_group: sized ? answer.size_group : null,
              rateable: sized && answer.below_level !== true && refs.size > 0, refs }
            remember(sessionID, pickID, pick)
            storePick(pickID, { v: 1, ...pick, refs: [...refs] })
            dispatchNotes.offered(sessionID, offeredRefs(answer))
            // In memory only, after the stored record was built: a reloaded pick never carries it.
            pick.local = true
          }
        }
        return { content: boundedAnswer({ ...withModelRef(answer), ...pickFields, notice }) }
      },
    }))
    // The session's model, or null when the host cannot name it; never throws.
    async function ratedModel(sessionID) {
      try {
        const model = (await ctx.session.get({ sessionID }))?.model
        return typeof model?.providerID === "string" && typeof model?.id === "string"
          ? { providerID: model.providerID, id: model.id } : null
      } catch { return null }
    }
    // Ends the reminder for a pick the book holds, and marks it settled so it is never reminded or linked again.
    const settle = (sessionID, pickID) => {
      const pick = picks.get(sessionID)?.get(pickID)
      if (!pick) return
      pick.settled = true
      reminder.settled(sessionID, pickID)
    }
    async function rateCard(request, { signal, sessionID }) {
      const ignored = (reason) => ({ state: "ignored", reason })
      const refused = (reason) => ({ state: "refused", reason })
      if (closed) return ignored("router_off")
      const started = generation
      if ((await inspectRouter()).state !== "on") return ignored("router_off")
      const pickID = typeof request?.pick_id === "string" ? request.pick_id : null
      const hash = typeof sessionID === "string" ? sessionHash(sessionID) : null
      let pick = pickID !== null && hash !== null ? picks.get(sessionID)?.get(pickID) : undefined
      if (!pick && pickID !== null && hash !== null) {
        const stored = await storedPick(pickID)
        // Turning the router off during the lookup forgot every pick; this one must not come back.
        if (closed || generation !== started) return ignored("router_off")
        // A concurrent lookup of this pick may have finished first: share its memory pick, so neither card loses it.
        pick = picks.get(sessionID)?.get(pickID)
        if (!pick && stored?.s === hash) { pick = stored; remember(sessionID, pickID, pick) }
      }
      if (!pick || pick.s !== hash) return ignored("unknown_pick")
      if (Date.now() - pick.t > PICK_TTL_MS) {
        picks.get(sessionID)?.delete(pickID)
        enqueue(() => store.remove(storedKey(pickID)))
        return ignored("expired")
      }
      if (!pick.rateable) return ignored("not_rateable")
      const ref = typeof request.model_ref === "string" ? pick.refs.get(request.model_ref.split("#")[0]) : undefined
      if (!ref) return refused("not_offered")
      const rater = await ratedModel(sessionID)
      if (rater?.providerID === ref.provider && rater.id === ref.model) return refused("self_rating")
      let rater_entry = null
      if (rater) {
        const found = (await models()).find((m) => m.provider === rater.providerID && m.id === rater.id)
        if (found) { const { name: _name, ...entry } = found; rater_entry = entry }
      }
      // Turning the router off while the lookups ran forgot the pick; a card for it must not be written.
      if (closed || picks.get(sessionID)?.get(pickID) !== pick) return ignored("router_off")
      const { key, creator, family } = ref.catalog_id
      const card = { v: 1, rated: { key, creator, family }, rater_entry,
        rater_model: rater ? { provider: rater.providerID, id: rater.id } : null, work_kind: pick.work_kind,
        size_group: pick.size_group, rating: request.rating,
        session: hash,
        ...(typeof request.comment === "string" && { comment: request.comment }) }
      const answer = await runRouter(card, { directory, stateDir: state, signal, operation: "feedback" })
      if (!closed && generation === started &&
          (answer.state === "recorded" || (answer.state === "refused" && answer.reason === "already_rated"))) {
        reminder.rated(ratingVoteKey(sessionID, ref.catalog_id, pick.work_kind))
      }
      return answer
    }
    await ctx.tool.transform((editor) => editor.add({
      name: "smart_router_feedback",
      description: feedbackDescription,
      input: feedbackInput,
      execute: async (request, context) => {
        const answer = await rateCard(request, context ?? {})
        const pickID = typeof request?.pick_id === "string" ? request.pick_id : null
        const sessionID = context?.sessionID
        // A failed card keeps its pick in the reminder; every other answer settles it.
        if (typeof sessionID === "string" && pickID !== null && ["recorded", "refused", "ignored"].includes(answer.state)) {
          settle(sessionID, pickID)
        }
        return { content: JSON.stringify(answer) }
      },
    }))
    const gitWorkflow = createProjectSettings(directory, "git_workflow", { atProject: true })
    // The session's own folder and parent, read the way session titles read them.
    const editNote = createPrimaryCheckoutNote({ settings: () => gitWorkflow.inspect(), checkout: defaultCheckout,
      session: async (sessionID) => {
        const info = await ctx.session.get({ sessionID })
        const directory = info?.location?.directory
        return typeof directory === "string"
          ? { directory, parentID: typeof info.parentID === "string" ? info.parentID : null } : null
      } })
    const sessionTitles = createProjectSettings(directory, "session_titles")
    // Onboarding saves at this checkout's root, seeded from main's file; the read instances above stay as they are.
    const saving = (feature) => createProjectSettings(directory, feature, { worktree: true })
    const savingRouter = saving("smart_router")
    const savingTitles = saving("session_titles")
    const securityReview = createProjectSettings(directory, "security_review", { atProject: true })
    const creativeTim = createProjectSettings(directory, "creative_tim_ui", { atProject: true })
    const creativeTimOn = async () => (await creativeTim.inspect()).state === "on"
    const agySubagent = createAgySubagent({
      command: testOptions?.agy_acp_command,
      sessionMaps: sharedAgySessionMaps(),
      permission: async ({ toolCall, directory, cwd, assert, active }) => {
        const worktree = ctx.location.directory === directory ? ctx.location.project?.directory : undefined
        const inspect = () => hostChecks(toolCall, directory, cwd, worktree)
        const decision = inspect()
        if (decision.error) return decision.error
        for (const check of decision.checks) {
          if (!active()) return false
          await assert(check)
        }
        return JSON.stringify(inspect()) === JSON.stringify(decision) || "agy_permission_changed"
      },
      onQuotaError: async ({ group, retry_after_seconds }) => {
        if (!agyCalls || (await inspectRouter()).state !== "on") return
        if (group === "claude" || group === "gemini-pro") {
          await runRouter({ observed_at_ms: Date.now(), event_id: randomBytes(16).toString("hex"), group, retry_after_seconds },
            { directory, stateDir: state, operation: "agy_limit" }).catch(() => {})
        }
      },
      primaryNote: async (_sessionID, cwd) => {
        const gw = await gitWorkflow.inspect()
        if (gw?.state !== "on" || typeof gw.project !== "string") return null
        const info = await defaultCheckout(cwd)
        return info?.top === gw.project ? primaryCheckoutNote(gw.project, { subagent: true }) : null
      },
      creativeTimNote: async () => (await creativeTimOn()) ? CREATIVE_TIM_FOUNDATION : null,
    })
    let agyRetiring = false
    const retireAgy = () => {
      if (!closed || agyCalls || agyRetiring) return
      agyRetiring = true
      void agySubagent.drain().finally(() => {
        agentSessions.close()
        agyModels.clear()
      }).catch(() => {})
    }
    const releaseAgyCall = () => {
      agyCalls--
      retireAgy()
    }
    // Delivers a finished background turn, launched or recovered, under its delivery ID, then clears its record. A turn its
    // parent cancelled or deleted delivers nothing. A later turn on the session owns the record and reminder, so this one
    // leaves them alone. Never rejects.
    async function settleRun(run, { answer, error }) {
      const { entry, sessionId, deliveryID, parent, session, label, modelRef, offer } = run
      const owns = () => latestRun.get(sessionId) === deliveryID
      try {
        if (entry.cancelled) return
        const result = answer ?? { status: "error", error: "agy_acp_failed", session_id: sessionId, model_ref: modelRef }
        // Only a finished answer is marked: an error stays running, so a failed delivery continues the turn next start.
        if (owns() && result?.status === "completed") try { runs.mark(sessionId, "delivering") } catch {}
        // The entry stays registered during the handoff, so a cancel that lands in it still reaches this turn.
        const delivered = await agentSessions.deliver({ parent: { ...session, id: parent }, label, deliveryID, sessionId,
          answer: result, model: agyModels.snapshotModel(result.model_ref), offer, cancelled: () => entry.cancelled })
        if (!delivered || !owns()) return
        runs.remove(sessionId)
        reminder.finished(`agy:${sessionId}`)
      } catch {} finally {
        if (background.get(sessionId) === entry) background.delete(sessionId)
        if (owns()) latestRun.delete(sessionId)
      }
    }
    const reloadingAgy = { status: "error", error: "agy_plugin_reloading" }
    await ctx.tool.transform(editor => {
      const executeAgy = nativeLaunch => async (request, context = {}) => {
        const reject = answer => {
          // A direct call rejected before dispatch must not leave a successful Started row.
          if (nativeLaunch) {
            const { status, error, hint, model_ref, work_started, stop_reason } = answer
            throw new Error(JSON.stringify({ status, error, hint, model_ref, work_started, stop_reason }))
          }
          return { content: JSON.stringify(answer) }
        }
        if (closed) return reject(reloadingAgy)
        if (!request || typeof request !== "object") return reject({ status: "error", error: "invalid_request" })
        // Desktop uses the raw input for the launch, so it must match the public outcome label.
        if (nativeLaunch && (request?.agent !== "Vibe" || "session_id" in request ||
            typeof request.model !== "string" || !request.model.trim() ||
            !request.description || request.description !== agyLabel(request.description) ||
            (request.sessionID !== undefined && (typeof request.sessionID !== "string" || !request.sessionID.trim())))) {
          return reject({ status: "error", error: "invalid_request" })
        }
        const { sessionID, agent, messageID, id, signal } = context
        if (typeof sessionID !== "string" || !sessionID) {
          return reject({ status: "error", error: "agy_permission_unavailable" })
        }
        // Stopping a run needs no launch checks: native `cancel` needs none of them either.
        if (!nativeLaunch && request.cancel === true) return reject(cancelRun(request, sessionID))
        if (!agyEnabled()) return reject(agyDisabled())
        if (typeof ctx.permission?.assert !== "function") {
          return reject({ status: "error", error: "agy_permission_unavailable" })
        }
        let session
        try { session = await ctx.session.get({ sessionID }) } catch {}
        if (closed) return reject(reloadingAgy)
        const dir = session?.location?.directory
        if (typeof dir !== "string" || !isAbsolute(dir)) {
          return reject({ status: "error", error: "invalid_session" })
        }
        let deep
        try { deep = await depthReached(ctx, session) } catch {
          return reject(closed ? reloadingAgy : { status: "error", error: "invalid_session" })
        }
        if (deep) return reject({ status: "error", error: "agy_depth_limit" })
        if (closed) return reject(reloadingAgy)
        const role = request.read_only === true ? "explore" : "general"
        const ownerScope = JSON.stringify([session.projectID ?? null, dir, session.location.workspaceID ?? null])
        const source = { type: "tool", messageID, id }
        const resources = await launchTargets(ctx, agent, session, role)
        if (closed) return reject(reloadingAgy)
        if (!agyEnabled()) return reject(agyDisabled())
        await ctx.permission.assert({ sessionID, agent, source, action: "subagent", resources, save: [role] })
        if (closed) return reject(reloadingAgy)
        // The parent can be deleted while the permission is being asked; then nothing starts.
        if (agentSessions.isForgotten(sessionID)) return reject({ status: "error", error: "invalid_session" })
        const assert = (check) => ctx.permission.assert({ sessionID, agent: role, source, ...check })
        let label, resumed, link, startedAt
        const onDispatch = (isResumed, dispatchLabel, linkChild) => {
          resumed = isResumed
          label = dispatchLabel
          link = linkChild
          startedAt = Date.now()
          agentSessions.start({ parent: { ...session, id: sessionID }, role, label, resumed, nativeLaunch, prompt: request.prompt })
        }
        // The tool's signal stops the launch only until the prompt is sent; a started run belongs to the background.
        const controller = new AbortController()
        const stopLaunch = () => controller.abort(signal?.reason)
        signal?.addEventListener("abort", stopLaunch, { once: true })
        if (signal?.aborted) controller.abort(signal.reason)
        const unlinkLaunch = () => signal?.removeEventListener("abort", stopLaunch)
        const deliveryID = newMessageID()
        let begin
        const begun = new Promise(resolve => { begin = resolve })
        agyCalls++
        const launch = { parent: sessionID, controller }
        launching.add(launch)
        const ended = agySubagent.run(request, { signal: controller.signal, sessionID, directory: dir, ownerScope, assert, onDispatch,
          // The tool's signal stops nothing once the turn has started, even before this promise's continuation runs.
          onStarted: info => { unlinkLaunch(); begin({ info }) }, nativeLaunch, childID: nativeLaunch ? request.sessionID : undefined,
          beginEvidence: cwd => titles.beginRun?.({ sessionID, cwd, readOnly: role === "explore" }) })
          .then(answer => ({ answer }), error => ({ error }))
        const first = await Promise.race([begun, ended]).finally(() => launching.delete(launch))
        if (!first.info) {
          // Failed before the prompt was sent, or cancelled first: nothing runs in the background.
          unlinkLaunch()
          releaseAgyCall()
          if (first.error) throw first.error
          return reject(first.answer)
        }
        const { sessionId, modelRef, worker } = first.info
        unlinkLaunch()
        const entry = { controller, parent: sessionID, cancelled: false, drop: () => runs.remove(sessionId) }
        background.set(sessionId, entry)
        // The parent was deleted during setup: the turn is cancelled, and it records and reminds nothing.
        const deleted = agentSessions.isForgotten(sessionID)
        if (deleted) {
          entry.cancelled = true
          controller.abort()
        } else {
          latestRun.set(sessionId, deliveryID)
          try {
            runs.save({ created: startedAt, state: "running", location: ctx.location.directory, parent: sessionID, ownerScope,
              cwd: launchCwd(request, dir), readOnly: role === "explore", role, sessionId, modelRef, label, nativeLaunch,
              deliveryID, source, worker: { pid: worker.pid, start: ownerIdentity(worker.pid) } })
          } catch {}
          const ref = typeof modelRef === "string" ? modelRef.split("#")[0] : null
          reminder.dispatched(sessionID, ref, `agy:${sessionId}`, candidatesFor(sessionID, ref), resumed)
        }
        // Delivery and cleanup run after the launch has returned, through the same path as a recovered turn.
        const complete = outcome => settleRun({ entry, sessionId, deliveryID, parent: sessionID, session, label, modelRef,
          offer: { role, prompt: request.prompt, started: startedAt, link: nativeLaunch ? link : undefined } }, outcome)
          .finally(releaseAgyCall)
        void ended.then(complete)
        if (deleted) return reject({ status: "cancelled", session_id: sessionId, model_ref: modelRef })
        // A fresh launch whose model no pick offered gets the note inside the JSON's note string, so the content stays JSON.
        const dispatchNote = resumed ? null : await freshNote(sessionID, refOfModel(modelRef))
        const launched = { status: "started", session_id: sessionId, model_ref: modelRef,
          note: dispatchNote ? `${BACKGROUND_NOTE} ${dispatchNote}` : BACKGROUND_NOTE }
        return nativeLaunch ? { content: JSON.stringify(launched), metadata: { runner: AGY_RUNNER } }
          : { content: JSON.stringify(launched) }
      }
      editor.add({ name: AGY_RUNNER, description: agySubagentDescription, input: agySubagentInput, execute: executeAgy(false) })
      if (typeof editor.get !== "function" || editor.get("task")) return
      editor.add({
        name: "task", options: { codemode: false }, input: agyTaskInput, execute: executeAgy(true),
        description: "Vibe Workflow's direct task for runner `agy_subagent` only. Use agent Vibe and the selected AGY model. " +
          "Set read_only: true for reviews, exploration and Council. Resume with the latest sessionID and same read_only and cwd. " +
          "If only session_id was returned, resume with agy_subagent instead. " +
          "The call returns at once; the result arrives later as a <background-result kind=\"subagent\"> message. " +
          "Cancel it with agy_subagent { session_id, cancel: true }.",
      })
    })
    const onboarded = async () => (await Promise.all([inspectRouter(), gitWorkflow.inspect(), sessionTitles.inspect(),
      securityReview.inspect()])).some(({ state }) => state === "on" || state === "off")
    // Reads main's settings only, so an older task worktree never overrides a choice saved on main. One read decides
    // both the saved choice and the fallback for projects onboarded before it, so the two never mix file versions.
    const securityGate = async () => {
      try {
        const { state, reason, enabled, others } = await securityReview.inspectWithOthers()
        return { state, reason, enabled: enabled ?? null,
          ship_check: state === "on" || (state === "not_onboarded" && others.some((name) => name !== "creative_tim_ui")) }
      } catch { return { state: "blocked", reason: "project_settings_invalid", enabled: null, ship_check: false } }
    }
    const shipCheck = async () => (await securityGate()).ship_check
    const primary = async () => (await gitWorkflow.inspect()).project ?? null
    const advice = await registerAdvice(ctx, { settings: () => gitWorkflow.inspect(), onboarded, primary, shipCheck, creativeTimOn,
      sweep: createSweep({ primary, busy: busyDirectories(ctx, serverStart()) }) })
    const titles = await registerSessionTitles(ctx, { settings: createTitleSettings(directory, sessionTitles), gitWorkflow })
    await registerOnboarding(ctx, { smart_router: { ...savingRouter, inspect: inspectRouter,
      // A preview reports the saved state as previous_enabled; false means the router was off when it was read.
      async preview(...args) {
        const result = await savingRouter.preview(...args)
        if (result.previous_enabled === false) forgetOff()
        return result
      },
      async apply(...args) {
      const result = await savingRouter.apply(...args)
      if (result.enabled === false) forgetOff()
      return result
    } }, git_workflow: saving("git_workflow"), session_titles: { ...savingTitles,
      async apply(...args) {
        const result = await savingTitles.apply(...args)
        if (result.state === "saved") titles.preferenceSaved(result.enabled)
        return result
      },
    }, security_review: saving("security_review"),
    creative_tim_ui: { ...saving("creative_tim_ui"), inspect: creativeTim.inspect },
    frontend_skills: { inspectCheckout: createProjectSettings(directory, "smart_router").inspectWithOthers,
      inspectProject: securityReview.inspectWithOthers } }, (signal, allowFetch) =>
      runRouter(null, { directory, stateDir: state, signal, operation: "check_setup", allowFetch }),
    () => advice.registered ? { state: "ready", reason: null } : { state: "setup_needed", reason: "guard_unavailable" },
    () => titles.registered ? { state: "ready", reason: null } : { state: "setup_needed", reason: "events_unavailable" },
    () => gitWorkflow.inspect(),
    checkSecurityPartners,
     securityGate,
     (signal) => runRouter({}, { directory: "/", stateDir: "/", signal, operation: "agy_sign_in" }))
    await registerSkill(ctx, "vibe-prepare-my-workspace")
    await registerFrontendSkillGuidance(ctx)
    await registerSkill(ctx, "vibe-pull-requests")
    await registerCouncil(ctx, { roster: createRoster({ models, routable,
      check: async (entries, signal) => {
        await googleLimit.settle(signal)
        return runRouter({ v: 1, models: entries }, { directory, stateDir: state, signal, operation: "council" })
      },
      pick: async (entries, count, signal) => {
        await googleLimit.settle(signal)
        const { refresh, ...rest } = await runRouter({ v: 1, count, models: entries },
          { directory, stateDir: state, signal, operation: "council_pick" })
        refreshLater(refresh)
        return rest
      } }),
      // Seats count only while Smart Router is on; the router's own check forgets them when it is off.
      onRoster: async (sessionID, refs) => {
        if (!closed && typeof sessionID === "string" && (await inspectRouter()).state === "on") dispatchNotes.seats(sessionID, refs)
      } })
    await registerSkill(ctx, "vibe-project-layout")
    await registerSkill(ctx, "vibe-security-review")
    await registerSkillCommand(ctx, {
      name: "vibe-security-review",
      description: "Run a full security review of this project.",
      line: "Use the vibe-security-review skill for a full review.",
    })
    // The ready-to-rate line for the step's session's pending picks, or null. Never throws, so it cannot stop the model
    // note; the session ID is read inside the same guard.
    function readyLine(event) {
      try {
        const sessionID = event.sessionID
        return typeof sessionID === "string" ? reminderLine(reminder.pending(sessionID)) : null
      } catch { return null }
    }
    // The host may hand the same schema object to every step, so the notes and any earlier line are stripped before
    // the description is rebuilt once: bare text, notes, then the ready-to-rate line when a pick is pending.
    async function noteModel(event, routerOn) {
      const model = event?.tools?.subagent?.input?.properties?.model
      if (typeof model?.description !== "string") return
      const at = model.description.indexOf(` ${REMINDER_PREFIX}`)
      const bare = (at === -1 ? model.description : model.description.slice(0, at))
        .replace(` ${ROUTER_NOTE}`, "").replace(` ${MODEL_NOTE}`, "")
      const on = !closed && await onboarded()
      // Cleanup may run while settings are read; after it, the schema is no longer ours to touch.
      if (closed) return
      const line = readyLine(event)
      const wanted = bare + (on && routerOn ? ` ${ROUTER_NOTE}` : "") + (on ? ` ${MODEL_NOTE}` : "") + (line ? ` ${line}` : "")
      try { if (model.description !== wanted) model.description = wanted } catch {}
    }
    // Fail-silent: an event the host garbles costs this step its notes, never the step.
    await ctx.session.hook("context", async (event) => {
      // Started first so it runs beside the reads below, and applied last, after every await, so no other request
      // can touch the shared tool objects in between. A request without edit tools (read-only agents) reads nothing.
      // Every request with them rebuilds the note, even when the decision fails.
      let editDecision = null
      try { if (!closed && hasEditTools(event?.tools)) editDecision = editNote.note(event.sessionID) } catch {}
      try {
        if (!closed && event?.tools?.skill?.input?.properties?.id) {
          const enabled = await creativeTimOn()
          if (!closed) noteFrontendSkills(event, enabled)
        }
      } catch {}
      try {
        if (closed) return
        const { state } = await inspectRouter()
        await noteModel(event, state === "on")
      } catch {}
      try {
        if (editDecision) {
          const note = await editDecision
          if (!closed) noteEditTools(event.tools, note)
        }
      } catch {}
    })
    // HTTP transport fallback; the websocket transport only reports through the event above.
    await ctx.session.hook("http.response", async (event) => {
      const provider = event?.providerID ?? event?.model?.providerID
      if (closed || event?.response?.status !== 429 || (provider && provider !== "openai")) return
      // Clone before any await: the host may read the original body as soon as this hook yields.
      let body, reader
      try { body = event.response.clone().body } catch {}
      if (!body) return
      try {
        if ((await inspectRouter()).state === "on" && !closed) reader = body.getReader()
      } catch {}
      if (!reader) {
        try { body.cancel().catch(() => {}) } catch {}
        return
      }
      try {
        const parts = []
        for (let size = 0; size < MAX_BYTES;) {
          const { done, value } = await reader.read()
          if (done) break
          parts.push(value)
          size += value.length
        }
        if (Buffer.concat(parts).toString("utf8").includes("subscription_sharing_usage_limit_exceeded")) markLimit()
      } catch {} finally { reader.cancel().catch(() => {}) }
    }, { providerID: "openai" })
    await ctx.session.hook("http.response", googleLimit.handle, { providerID: "google-ai-plan" })
    // The startup prune is queued behind any storage call; setup never waits for it.
    enqueue((op) => pruneStoredPicks(op, writes))
    // Continues the turns an earlier process left running, one claimed record at a time, after setup. A claimed record
    // is registered at once, so a cancel or a deleted parent reaches it while it waits its turn.
    async function recoverRuns() {
      // Yields a macrotask, so the folder reads and owner checks run after setup's caller has had its turn, and an
      // unload right after setup returns is seen before any record is claimed.
      await new Promise(resolve => setImmediate(resolve))
      if (closed) return
      const waiting = []
      for (const record of await runs.orphans(directory)) {
        if (background.has(record.sessionId)) continue
        const entry = { controller: new AbortController(), parent: record.parent, cancelled: false,
          drop: () => runs.remove(record.sessionId) }
        background.set(record.sessionId, entry)
        waiting.push({ record, entry })
      }
      const release = ({ record, entry }) => {
        if (background.get(record.sessionId) === entry) background.delete(record.sessionId)
      }
      for (const [index, item] of waiting.entries()) {
        // A closing plugin hands the rest back to their dead owner, so the next start continues them.
        if (closed) {
          for (const left of waiting.slice(index)) {
            release(left)
            if (!left.entry.cancelled) try { runs.release(left.record.sessionId) } catch {}
          }
          break
        }
        agyCalls++
        try {
          await recoverRun(item.record, item.entry)
        } catch {} finally {
          release(item)
          releaseAgyCall()
        }
      }
    }
    // One claimed record: its parent must still exist in the same scope. Its old worker stops, then the turn continues,
    // or its final answer repeats, under the record's own role and permission source.
    async function recoverRun(record, entry) {
      const { sessionId, parent } = record
      const label = record.label === undefined ? undefined : agyLabel(record.label)
      let session = null
      try { session = await ctx.session.get({ sessionID: parent }) } catch {}
      // A cancel or a deleted parent already removed the record. A closing plugin hands an unstarted record back to its
      // dead owner, so the next start claims it.
      if (entry.cancelled) return
      if (closed) return void runs.release(sessionId)
      // A launch or resume registered its own run for this session while the lookup ran: that run keeps its entry and record.
      if (background.get(sessionId) !== entry) return
      const scope = session ? JSON.stringify([session.projectID ?? null, session.location?.directory ?? null,
        session.location?.workspaceID ?? null]) : null
      if (!session || typeof session.location?.directory !== "string" || scope !== record.ownerScope) return runs.remove(sessionId)
      // A newer turn of this process owns the session's record and reminder: this recovery leaves them and gives its claim back.
      if (latestRun.has(sessionId)) return void runs.release(sessionId)
      const run = { entry, sessionId, deliveryID: record.deliveryID, parent, session, label, modelRef: record.modelRef }
      // Nothing else owns the session here (checked above, with no await since), so this recovery owns its delivery.
      if (!agyEnabled()) { latestRun.set(sessionId, record.deliveryID); return settleRun(run, { answer: agyDisabled() }) }
      // The launch refused without a permission service; a recovered turn refuses the same way, with no AGY traffic.
      if (typeof ctx.permission?.assert !== "function") {
        latestRun.set(sessionId, record.deliveryID)
        return settleRun(run, { answer: { status: "error", error: "agy_permission_unavailable" } })
      }
      // A launch without its own cwd ran in the session's directory as given, so it resumes under that same path.
      const sameDirectory = record.cwd === session.location.directory
      let cwd = record.cwd
      try { cwd = realpathSync(record.cwd) } catch {}
      // Registers the session first: a session another owner in this process holds is left to that owner, untouched.
      if (!agySubagent.adopt(sessionId, { parent, ownerScope: record.ownerScope, cwd: sameDirectory ? record.cwd : cwd,
        readOnly: record.readOnly === true })) return
      latestRun.set(sessionId, record.deliveryID)
      // Only a worker provably the recorded process is stopped; an unknown or reused PID never is.
      if (sameProcess(record.worker)) {
        try { process.kill(-record.worker.pid, "SIGTERM") } catch {}
      }
      const delivering = record.state === "delivering"
      const { answer, error } = await agySubagent.run({ session_id: sessionId, prompt: delivering ? REPEAT_PROMPT : CONTINUE_PROMPT,
        model: record.modelRef ?? undefined, read_only: record.readOnly, cwd: sameDirectory ? undefined : record.cwd,
        description: label },
      { signal: entry.controller.signal, sessionID: parent, directory: session.location.directory, ownerScope: record.ownerScope,
        // The saved source is the launch's; it gets the type the launch asserted with, and the role the launch's read-only mode gave.
        assert: check => ctx.permission.assert({ sessionID: parent, agent: record.readOnly === true ? "explore" : "general",
          source: savedSource(record.source), ...check }),
        // Every recovery needs the turn's history: a repeat on an empty session would invent an answer.
        requireHistory: true, planMode: delivering,
        onStarted: ({ worker }) => {
          if (entry.cancelled) return
          try { runs.save({ ...record, worker: { pid: worker.pid, start: ownerIdentity(worker.pid) } }) } catch {}
        } })
        .then(value => ({ answer: value }), reason => ({ error: reason }))
      await settleRun(run, { answer, error })
    }
    void recoverRuns().catch(() => {})
    return () => {
      if (closed) return
      closed = true
      subscription.abort()
      googleLimit.close()
      retireAgy()
      advice.close()
      titles.close()
      notices.clear()
      picks.clear()
      reminder.clear()
      for (const stop of active) stop()
    }
  },
}
