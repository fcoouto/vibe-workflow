// OpenCode V2's structural server-plugin contract; no SDK dependency is needed.
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createRoster, recheckAdvice, registerCouncil } from "./src/council.js"
import { registerOnboarding, registerSkill, registerSkillCommand } from "./src/onboarding.js"
import { appendNote, registerAdvice } from "./src/advice.js"
import { createDispatchNotes } from "./src/dispatch-note.js"
import { makeRoutable } from "./src/routes.js"
import { createHeadlessPicks } from "./src/headless-picks.js"
import { registerHeadlessRpc } from "./src/headless-rpc.js"
import { checkRequest } from "./src/request-check.js"
import { ensureLauncher } from "./src/launcher.js"
import { defaultCheckout } from "./src/pr-advice.js"
import { createPrimaryCheckoutNote, hasEditTools, noteEditTools } from "./src/primary-checkout-note.js"
import { noteLayoutAwareness, registerLayoutWatcher } from "./src/layout-watcher.js"
import { noteFrontendSkills, registerFrontendSkillGuidance } from "./src/skill-advice.js"
import { createAgyClient, isOrchestrator, NOTICES as AGY_NOTICES, PROVIDER as AGY_PROVIDER, sessionModel, sessionProvider } from "./src/agy-client.js"
import { hasCliPlugin } from "./src/cli-providers.js"
import { createProjectSettings, createTitleSettings } from "./src/project.js"
import { checkSecurityPartners } from "./src/security-partners.js"
import { busyDirectories, createSweep } from "./src/merged-worktrees.js"
import { registerSessionTitles, serverStart } from "./src/session-titles.js"
import { createAgyLimitHandler } from "./src/agy-limit-events.js"
import { agyWorkflowNotes, bridgeNote, createAgyNotes, SUBAGENT_GUARD } from "./src/agy-notes.js"
import { createAgySessionMove } from "./src/agy-session-move.js"
import { startEndpoint } from "./src/orchestrator-endpoint.js"
import { createChatgptLimitHandler, isChatgptUsageLimit } from "./src/chatgpt-limit-events.js"
import { createClaudeLimitHandler } from "./src/claude-limit-events.js"
import { createGoogleLimitHandler } from "./src/google-limit-events.js"
import { childSession, createRatingReminder, ratingVoteKey, REMINDER_PREFIX, reminderLine } from "./src/rating-reminder.js"

const ROOT = dirname(fileURLToPath(import.meta.url))
const MAX_BYTES = 65536
const MAX_NOTICE_SESSIONS = 128
const MAX_PICKS = 64
// The most picks an endpoint answer lists as owed a rating: the newest ones, since the caller rates as it goes.
const PENDING_MAX = 8
const PICK_TTL_MS = 48 * 3600 * 1000
const MAX_STORED_PICKS = 2000
const STORAGE_OP_TIMEOUT_MS = 5000
// A cold start with AGY signed in but no AGY model listed yet re-lists every poll, for at most the wait.
const AGY_POLL_MS = 2000
const AGY_WAIT_MS = 20000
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
  ["no_image_input", "None of the models left reads images."],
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
  "Pass route.model_ref to `subagent`. " +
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
  // Pending ratings come newest first: the oldest go first, from the end, until the answer fits.
  while (answer.pending_ratings?.length && Buffer.byteLength(content) > MAX_BYTES) {
    answer = { ...answer, pending_ratings: answer.pending_ratings.slice(0, -1) }
    content = JSON.stringify(answer)
  }
  return content
}
const noModels = () => ({ ...blocked(), state: "no_selection", reason: "no_models" })
// Resolves after `ms`, or at once when the signal aborts; the timer is cleared either way.
function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve() }
    signal?.addEventListener("abort", done, { once: true })
  })
}
// Resolves to the promise's value, or to undefined as soon as the signal aborts; the caller's own signal only.
function unlessAborted(promise, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(undefined)
    const stop = () => resolve(undefined)
    signal?.addEventListener("abort", stop, { once: true })
    promise.then((value) => { signal?.removeEventListener("abort", stop); resolve(value) })
  })
}
const hasAgy = (rows) => rows.some((m) => m?.providerID === AGY_PROVIDER)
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
  if (value.area !== undefined && !(typeof value.area === "string" && AREA.test(value.area))) return null
  return { s: value.s, t: value.t, work_kind: value.work_kind, size_group: value.size_group,
    rateable: value.rateable, refs, ...(value.area !== undefined && { area: value.area }) }
}
// A program's own area name; runtime/selection/routing.py checks the same pattern before it names a file.
const AREA = /^[a-z][a-z0-9-]{0,31}$/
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
    const extra = recheckAdvice(cooldown)
    return [`${cause}_chatgpt_cooldown${extra.keySuffix}`,
      `${message} ChatGPT cooldown is estimated to end at ${until.toISOString()}. OpenCode has not verified quota recovery.${extra.note}`]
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
const modelRef = (pick) => {
  if (!pick || typeof pick !== "object") return pick
  const { provider, model, effort } = pick
  if (typeof provider !== "string" || !provider || typeof model !== "string" || !model) return pick
  const variant = typeof effort === "string" && effort ? `#${effort}` : ""
  return { ...pick, model_ref: `${provider}/${model}${variant}` }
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
    area: { type: "string", enum: ["frontend", "backend", "data", "infra"],
      description: "Optional. The part of the code the work is mostly in, so ratings for it guide the pick. " +
        "Leave it out when the work is mixed or fits none." },
    needs_images: { type: "boolean", description: "True when the agent must look at an image, such as a screenshot or a design." },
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
  "card per session, model, kind of work and area. Ratings adjust later picks on this machine; Smart Router sends nothing."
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
const description = "When Smart Router is on, call smart_router_select before ordinary delegation and wait for its result. " +
  "For user- or skill-named models pass constraints.included_models, even if a native route is known. " +
  "The recommendation is advisory and does not launch or authorize execution. " +
  "Describe the task by its observable facts, levels in order: " +
  Object.entries(rubric).map(([key, values]) => `${key}: ${values.join(" | ")}`).join("; ") + ". " + definitions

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
    const agy = createAgyClient(ctx)
    async function agyState() { return agy.status() }
    async function agyAvailable() { return (await agyState()).state === "available" }
    // The open picks a run's model may be linked to, oldest first, as the rating reminder reads them.
    const candidatesFor = (sessionID, ref) => ref === null ? [] : [...(picks.get(sessionID)?.entries() ?? [])]
      .filter(([pickID, pick]) => pick.refs.has(ref) && openPick(sessionID, pickID))
      .map(([pickID, pick]) => ({ pickID, modelRef: ref, workKind: pick.work_kind,
        voteKey: ratingVoteKey(sessionID, pick.refs.get(ref).catalog_id, pick.work_kind, pick.area) }))
    // Notes for agy-client sessions, read on each prompt after setup defines the readers below. Every read has its own
    // guard, so one that fails leaves the others. Only a top-level prompt starts the orchestrator endpoint. Its
    // launcher is null until the endpoint has started, and when it cannot start at all.
    let endpoint = null
    let endpointStart = null
    let layoutWatcher = null
    const agyNotes = createAgyNotes(ctx, { notesFor: async ({ sessionID, canEdit, topLevel, cli, directory: sessionDir, parentID }) => {
      const [editText, router, gitState, isOnboarded, hasShipCheck, hasCreativeTim, started] = await Promise.all([
        canEdit ? editNote.note(sessionID, { directory: sessionDir, parentID }).catch(() => null) : null,
        inspectRouter().catch(() => ({ state: "blocked" })),
        gitWorkflow.inspect().catch(() => null),
        onboarded().catch(() => false),
        shipCheck().catch(() => false),
        creativeTimOn().catch(() => false),
        topLevel ? ensureEndpoint().catch(() => null) : null,
      ])
      const notes = editText ? [editText] : []
      if (isOnboarded) {
        const layoutText = await layoutWatcher?.pendingCliNote(sessionID).catch(() => null)
        if (layoutText) notes.push(layoutText)
      }
      notes.push(...agyWorkflowNotes({ topLevel, onboarded: isOnboarded, gitWorkflow: gitState, shipCheck: hasShipCheck,
        creativeTim: hasCreativeTim, questionTool: cli?.questionTool }))
      // Top-level sessions get the bridge/launcher line; child sessions get only the negative guard against built-in subagents.
      if (topLevel) notes.push(bridgeNote(started?.launcher ?? null, { routerOn: router.state === "on" && !closed, onboarded: isOnboarded }))
      else notes.push(SUBAGENT_GUARD)
      return notes
    } })
    // A deleted session's picks stay rateable but lose `local`, so a subagent call still outstanding at deletion cannot
    // link one when it completes afterwards.
    const forgetSession = (sessionID) => {
      for (const pick of picks.get(sessionID)?.values() ?? []) pick.local = false
      dispatchNotes.forget(sessionID)
      reminder.forgetSession(sessionID)
      agyNotes.forget(sessionID)
      layoutWatcher?.forget(sessionID)
    }
    let closed = false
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
    // The headless path alone reads the metered rules: one predicate per paid tier.
    let meteredRules = []
    try {
      meteredRules = JSON.parse(await readFile(join(ROOT, "config", "metered-routes.json"), "utf8")).paths
      if (!Array.isArray(meteredRules)) meteredRules = []
    } catch {}
    const headlessRoutable = { subscription: routable,
      api: makeRoutable(meteredRules.filter((rule) => rule?.paid_tier === "api")),
      aggregator: makeRoutable(meteredRules.filter((rule) => rule?.paid_tier === "aggregator")) }
    // Every account gets the launcher, whatever plugins are installed. The RPC it calls needs no endpoint.
    try { ensureLauncher(state, await readFile(join(ROOT, "scripts", "vibe-select.py"), "utf8")) } catch {}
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
    async function usageLater(wanted, signal) {
      if (!Array.isArray(wanted) || readingUsage || closed || signal?.aborted) return
      const candidates = ["antigravity", "chatgpt"].filter((name) => wanted.includes(name))
      if (!candidates.length) return
      readingUsage = true
      try {
        const plans = candidates.includes("antigravity") && !(await agyAvailable())
          ? candidates.filter((name) => name !== "antigravity") : candidates
        if (!plans.length || closed || signal?.aborted) return
        await runRouter({ plans }, { directory, stateDir: state, operation: "usage_refresh" })
      } catch {} finally { readingUsage = false }
    }
    // Host fields are coerced, not trusted: one odd model must not fail the whole request.
    const text = (value) => typeof value === "string" && value.length > 0 && value.length <= 256
      && !/[\p{C}\p{Z}]/u.test(value.replaceAll(" ", ""))
    const amount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null
    // The cold-start wait of this instance: AGY available but no agy-client model listed, re-read every AGY_POLL_MS.
    // Its polls are budgeted across every run of the wait: AGY_WAIT_MS / AGY_POLL_MS polls in all, or no poll at all once
    // models appear. Picks waiting at the same time share one run, which no single caller's signal controls: a caller
    // leaves its own wait through unlessAborted, and the run stops only when the plugin unloads or its last waiter leaves.
    // A run stopped that way spends only the polls it started, so a later pick waits for the rest of the budget.
    const COLD_POLLS = AGY_WAIT_MS / AGY_POLL_MS
    let coldRun = null // AbortController that stops the running shared wait
    let coldStart = null // promise of the running shared wait, or null
    let coldStartEnded = false // the budget is spent, or models appeared
    let coldPolls = 0
    let coldWaiters = 0
    function startColdRun(read) {
      const run = new AbortController()
      coldRun = run
      coldStart = (async () => {
        let list = null
        try {
          while (coldPolls < COLD_POLLS && !closed && !run.signal.aborted) {
            coldPolls += 1
            await pause(AGY_POLL_MS, run.signal)
            if (closed || run.signal.aborted) break
            list = await read()
            if (hasAgy(list)) { coldStartEnded = true; break }
          }
        } catch { list = null } finally {
          coldStart = null
          if (coldPolls >= COLD_POLLS) coldStartEnded = true
        }
        return list
      })()
    }
    // Joins the running shared wait, or starts it; resolves to its newest list, or undefined when this caller's signal aborts.
    async function awaitCold(read, signal) {
      coldWaiters += 1
      if (!coldStart) startColdRun(read)
      try {
        return await unlessAborted(coldStart, signal)
      } finally {
        coldWaiters -= 1
        if (coldWaiters === 0) coldRun?.abort()
      }
    }
    // agy-client models are offered only while AGY is available. Rating passes wait: false and council rosters keep the
    // default, so they may share the one cold-start wait. The wait ends early when the caller's own signal aborts.
    // `accepts` replaces the fixed predicate for the headless call, which lists every tier's models at once.
    // `images` marks a model that reads no images (false), or whose host entry does not say (null). It stays in the
    // list, after the others: the selector leaves it out, and still needs it to know a review's author and whether every
    // plan's catalog has loaded.
    async function models({ signal, wait = true, routable: accepts = routable, images = false } = {}) {
      if (!ctx.model) return []
      try {
        // OpenCode 2.2.6 answers { location, data }; a bare array is still accepted.
        const read = async () => {
          const raw = await ctx.model.list()
          return Array.isArray(raw) ? raw : raw?.data
        }
        let list = await read()
        const agyOn = await agyAvailable()
        if (agyOn && wait && !closed && !coldStartEnded && !signal?.aborted && !hasAgy(list)) {
          const waited = await awaitCold(read, signal)
          if (waited) list = waited
        }
        const kept = list.filter((m) => m?.enabled && m.status !== "deprecated" && m.capabilities?.tools !== false
          && (agyOn || m.providerID !== AGY_PROVIDER) && !(m.providerID === AGY_PROVIDER && isOrchestrator(m.id))
          && text(m.id) && !m.id.includes("#")
          && accepts(m.providerID, m.id))
        // The headless call lists every tier: subscription first, then api, then aggregator, so the cap never cuts an
        // earlier tier for a long later one. A model in two tiers sorts with the first; the sort is stable.
        const tiers = [routable, headlessRoutable.api, headlessRoutable.aggregator]
        const rank = (m) => { const at = tiers.findIndex((tier) => tier(m.providerID, m.id)); return at === -1 ? tiers.length : at }
        const input = (m) => Array.isArray(m.capabilities?.input) ? m.capabilities.input.includes("image") : null
        const blind = (m) => Number(images && input(m) !== true)
        const ordered = accepts === routable && !images ? kept
          : [...kept].sort((a, b) => rank(a) - rank(b) || blind(a) - blind(b))
        return ordered.slice(0, 512).map((m) => ({ provider: m.providerID, id: m.id,
          ...(blind(m) === 1 && { images: input(m) }),
          model: text(m.modelID) ? m.modelID : null, name: text(m.name) ? m.name : null, family: text(m.family) ? m.family : null,
          variants: (Array.isArray(m.variants) ? m.variants : []).map((v) => v?.id)
            .filter((id) => text(id) && !/[#/]/.test(id)).slice(0, 32),
          // The host's release time is in milliseconds; OpenRouter's, used beside it, is in seconds.
          context: amount(m.limit?.context), released: amount(m.time?.released) === null ? null
            : Math.floor(m.time.released / 1000) }))
      } catch { return [] }
    }
    async function runRouter(request, { directory, stateDir, signal, operation, allowFetch, flags = [] }) {
      const setup = operation === "check_setup", council = operation === "council", pick = operation === "council_pick"
      const refresh = operation === "refresh", mark = operation === "mark", rate = operation === "feedback"
      const claude = operation === "claude_limit", usage = operation === "usage_refresh"
      const googleMark = operation === "google_limit", googleClear = operation === "google_limit_clear"
      const agyLimit = operation === "agy_limit"
      const fallback = () => council || pick || rate || claude || usage || agyLimit ?
        { state: "failed" } : setup ? { state: "setup_needed", reason: "selector_unavailable" } : blocked()
      let raw
      try { raw = setup ? "" : JSON.stringify(request) } catch { return fallback() }
      if (closed || signal?.aborted || typeof directory !== "string" || !isAbsolute(directory)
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
          if (council) args.push("--council-roster")
          if (pick) args.push("--council-pick")
          if (rate) args.push("--feedback")
          if (usage) args.push("--usage-refresh")
          args.push(...flags)
          child = spawn("python3", args, { cwd: directory, stdio: ["pipe", "pipe", "ignore"] })
        } catch { resolve(fallback()); return }
        active.add(stop)
        signal?.addEventListener("abort", stop, { once: true })
        timer = setTimeout(stop, refresh || claude || usage ? 15000 : mark || rate || googleMark || googleClear || agyLimit ? 10000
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
    const chatgptLimit = createChatgptLimitHandler(ctx, { location: ctx.location, signal: subscription.signal,
      enabled: async () => (await inspectRouter()).state === "on", mark: markLimit })
    const claudeLimit = createClaudeLimitHandler(ctx, { location: ctx.location, signal: subscription.signal,
      enabled: async () => (await inspectRouter()).state === "on",
      probe: (request) => runRouter(request, { directory, stateDir: state, signal: subscription.signal, operation: "claude_limit" }) })
    // agy-client quota errors, marked in the AGY cooldown; the same stop signal as the probe above.
    const agyLimit = createAgyLimitHandler(ctx, { location: ctx.location, signal: subscription.signal,
      enabled: async () => (await inspectRouter()).state === "on" && await agyAvailable(),
      mark: (request) => runRouter(request, { directory, stateDir: state, signal: subscription.signal, operation: "agy_limit" }) })
    // Google AI plan pauses and recoveries; the worker's stop signal is the handler's own.
    const googleLimit = createGoogleLimitHandler({ stateDir: state, enabled: async () => (await inspectRouter()).state === "on",
      run: (operation, payload, signal) => runRouter(payload, { directory, stateDir: state, signal, operation }) })
    // OpenCode 2.2.6 ignores session.error with a warning; the step failure carries the error in data.
    if (ctx.event?.subscribe) (async () => {
      for await (const event of await ctx.event.subscribe({ types: ["session.step.failed"], signal: subscription.signal })) {
        chatgptLimit(event)
        claudeLimit(event)
        agyLimit(event)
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
    // The notes readers are declared further down, after the subscription below starts. A notes refresh that an early
    // move triggers waits until setup has declared them all, so it never reads one before its declaration.
    let markSetupReady
    const setupReady = new Promise((resolve) => { markSetupReady = resolve })
    // The AGY session-move resume. Declared before the subscription below, so an event that arrives at once finds it.
    const agyMove = createAgySessionMove(ctx, { refreshNotes: async (id) => {
      await setupReady
      if (!closed) await agyNotes.refresh(id)
    }, started: serverStart() })
    if (ctx.event?.subscribe) (async () => {
      for await (const event of await ctx.event.subscribe({
        types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed",
          "session.execution.interrupted", "session.moved", "session.deleted"], signal: subscription.signal,
      })) {
        // Each event is read on its own: one the host garbles must not end the stream for later finishes.
        try { agyMove.onEvent(event) } catch {}
        try {
          const sessionID = event?.data?.sessionID
          if (typeof sessionID !== "string") continue
          if (event.type === "session.execution.started") layoutWatcher?.onTurnStart(sessionID)
          else if (event.type === "session.execution.succeeded") layoutWatcher?.ingestCliTurn(sessionID)
          else if (event.type === "session.execution.failed" || event.type === "session.execution.interrupted") layoutWatcher?.onTurnAbort(sessionID)
          else if (event.type === "session.moved") layoutWatcher?.forget(sessionID)
          if (event.type === "session.deleted") forgetSession(sessionID)
          // A moved session's notes are written again on its next prompt, in whichever copy it now sits.
          else if (event.type === "session.moved") agyNotes.forget(sessionID)
          else if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") {
            reminder.finished(sessionID)
          }
        } catch {}
      }
    })().catch(() => {})
    // This session's picks the caller still owes a rating: open ones only, newest first, at most PENDING_MAX.
    function pendingRatings(sessionID) {
      const book = picks.get(sessionID)
      if (!book) return []
      return [...book.keys()].reverse().filter((pickID) => openPick(sessionID, pickID)).slice(0, PENDING_MAX)
        .map((pickID) => ({ pick_id: pickID, model_refs: [...book.get(pickID).refs.keys()],
          work_kind: book.get(pickID).work_kind }))
    }
    // The select answer's text, shared by the tool and the orchestrator endpoint. Only the endpoint passes `pending`,
    // which adds the picks its caller still owes a rating.
    async function selectAnswer(request, { signal, sessionID }, { pending = false } = {}) {
      const started = generation
      const preference = await inspectRouter()
      if (preference.state !== "on") {
        const reason = preference.state === "off" ? "project_disabled" :
          preference.state === "not_onboarded" ? "project_not_onboarded" : "project_settings_invalid"
        const refusal = { ...blocked(), state: "no_selection", reason, notice: null }
        // Tool answers keep their exact bytes; only the endpoint's carries the pending list, bounded like the rest.
        if (!pending) return JSON.stringify(refusal)
        return boundedAnswer({ ...refusal, pending_ratings: pendingRatings(sessionID) })
      }
      const { models: _ignored, needs_images: needsImages, ...own } = request ?? {}
      const included = own.constraints?.included_models
      const list = await models({ signal, images: needsImages === true })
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
        void usageLater(usageRefresh, signal)
      }
      const after = answer.state === "selected" ? await inspectRouter() : null
      const hasAgyRoute = answer.route?.provider === AGY_PROVIDER
      const hasAgyAlt = Array.isArray(answer.alternatives) && answer.alternatives.some((r) => r?.provider === AGY_PROVIDER)
      const namedAgy = Array.isArray(included) && included.some((name) => typeof name === "string" && name.startsWith(`${AGY_PROVIDER}/`))
      const agyStatus = hasAgyRoute || hasAgyAlt || namedAgy ? (await agyState()).state : "available"
      if ((hasAgyRoute || hasAgyAlt) && agyStatus !== "available") {
        if (hasAgyRoute) answer = noModels()
        else answer.alternatives = answer.alternatives.filter((r) => r?.provider !== AGY_PROVIDER)
      }
      // A named AGY model with AGY off cannot be selected: the answer names the AGY state instead of "no model".
      const agyNamedOff = namedAgy && agyStatus !== "available" && answer.state !== "selected" ? agyStatus : null
      if (agyNamedOff !== null) answer = { ...noModels(), reason: `agy_${agyNamedOff}` }
      let notice = null
      const identified = typeof sessionID === "string" && sessionID.length > 0 && sessionID.length <= 256
      const belowLevel = answer.state === "selected" && answer.below_level === true && Number.isSafeInteger(answer.level)
      // The below-level notice wins; a same-lab review gets its own notice only when no below-level one applies.
      const sameLab = answer.state === "selected" && !belowLevel && answer.reviewer_independent === false
      if (answer.state === "selected" && !belowLevel) forgetFailures(notices, sessionID)
      if ((answer.state !== "selected" || belowLevel || sameLab) && !closed && !signal?.aborted) {
        const [cause, message] = belowLevel ? belowLevelAdvice(answer.level) : sameLab ? sameLabAdvice(answer.reviewer_basis)
          : agyNamedOff !== null ? [`agy_${agyNamedOff}`, AGY_NOTICES[agyNamedOff]] : failureAdvice(answer)
        const seen = identified ? notices.get(sessionID) ?? new Set() : new Set()
        if (!seen.has(cause)) notice = message
        if (identified) {
          seen.add(cause)
          notices.delete(sessionID)
          notices.set(sessionID, seen)
          if (notices.size > MAX_NOTICE_SESSIONS) notices.delete(notices.keys().next().value)
        }
      }
      // Read before this answer's own pick is remembered, so the answer never lists it.
      const pendingList = pending ? pendingRatings(sessionID) : null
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
            rateable: sized && answer.below_level !== true && refs.size > 0, refs,
            ...(own.area !== undefined && { area: own.area }) }
          remember(sessionID, pickID, pick)
          storePick(pickID, { v: 1, ...pick, refs: [...refs] })
          dispatchNotes.offered(sessionID, offeredRefs(answer))
          // In memory only, after the stored record was built: a reloaded pick never carries it.
          pick.local = true
        }
      }
      return boundedAnswer({ ...withModelRef(answer), ...pickFields, notice,
        ...(pendingList && { pending_ratings: pendingList }) })
    }
    await ctx.tool.transform((editor) => editor.add({
      name: "smart_router_select",
      description,
      input,
      execute: async (request, context) => ({ content: await selectAnswer(request, context) }),
    }))
    // The session's model, or null when the host cannot name it; never throws.
    async function ratedModel(sessionID) {
      try {
        const model = await sessionModel(ctx, await ctx.session.get({ sessionID }))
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
        const found = (await models({ wait: false })).find((m) => m.provider === rater.providerID && m.id === rater.id)
        if (found) { const { name: _name, ...entry } = found; rater_entry = entry }
      }
      // Turning the router off while the lookups ran forgot the pick; a card for it must not be written.
      if (closed || picks.get(sessionID)?.get(pickID) !== pick) return ignored("router_off")
      const { key, creator, family } = ref.catalog_id
      const card = { v: 1, rated: { key, creator, family }, rater_entry,
        rater_model: rater ? { provider: rater.providerID, id: rater.id } : null, work_kind: pick.work_kind,
        size_group: pick.size_group, rating: request.rating, ...(pick.area !== undefined && { area: pick.area }),
        session: hash,
        ...(typeof request.comment === "string" && { comment: request.comment }) }
      const answer = await runRouter(card, { directory, stateDir: state, signal, operation: "feedback" })
      if (!closed && generation === started &&
          (answer.state === "recorded" || (answer.state === "refused" && answer.reason === "already_rated"))) {
        reminder.rated(ratingVoteKey(sessionID, ref.catalog_id, pick.work_kind, pick.area))
        // A card in an area is the session's vote in general too, so a pick without an area is not owed one more.
        if (pick.area !== undefined) reminder.rated(ratingVoteKey(sessionID, ref.catalog_id, pick.work_kind))
      }
      return answer
    }
    // The rating card's text, shared by the tool and the orchestrator endpoint.
    async function feedbackAnswer(request, context) {
      const answer = await rateCard(request, context ?? {})
      const pickID = typeof request?.pick_id === "string" ? request.pick_id : null
      const sessionID = context?.sessionID
      // A failed card keeps its pick in the reminder; every other answer settles it.
      if (typeof sessionID === "string" && pickID !== null && ["recorded", "refused", "ignored"].includes(answer.state)) {
        settle(sessionID, pickID)
      }
      return JSON.stringify(answer)
    }
    await ctx.tool.transform((editor) => editor.add({
      name: "smart_router_feedback",
      description: feedbackDescription,
      input: feedbackInput,
      execute: async (request, context) => ({ content: await feedbackAnswer(request, context) }),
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
    const onboarded = async () => (await Promise.all([inspectRouter(), gitWorkflow.inspect(), sessionTitles.inspect(),
      securityReview.inspect()])).some(({ state }) => state === "on" || state === "off")
    layoutWatcher = await registerLayoutWatcher(ctx, { onboarded, directory })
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
    const onboarding = await registerOnboarding(ctx, { smart_router: { ...savingRouter, inspect: inspectRouter,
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
    securityGate)
    await registerSkill(ctx, "vibe-prepare-my-workspace")
    await registerFrontendSkillGuidance(ctx)
    await registerSkill(ctx, "vibe-pull-requests")
    const council = await registerCouncil(ctx, { roster: createRoster({ models, routable, agyAvailable,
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
    await registerSkillCommand(ctx, {
      name: "vibe-project-layout",
      description: "Audit this project's layout, oversized files and reusable structure.",
      line: "Use the vibe-project-layout skill for a full project layout and Agent Harness audit.",
    })
    await registerSkill(ctx, "vibe-security-review")
    await registerSkillCommand(ctx, {
      name: "vibe-security-review",
      description: "Run a full security review of this project.",
      line: "Use the vibe-security-review skill for a full review.",
    })
    await registerSkill(ctx, "smart-router")
    // The endpoint's schemas: the tools' own, with the bounds only the endpoint enforces.
    const endpointSchemas = (() => {
      const select = structuredClone(input)
      select.properties.reviewing.maxLength = 256
      Object.assign(select.properties.constraints.properties.excluded_models,
        { maxItems: 256, items: { type: "string", minLength: 1, maxLength: 256 } })
      const rate = structuredClone(feedbackInput)
      Object.assign(rate.properties.pick_id, { minLength: 1, maxLength: 256 })
      Object.assign(rate.properties.model_ref, { minLength: 1, maxLength: 256 })
      return { select, rate, onboard: structuredClone(onboarding.input), council: structuredClone(council.input) }
    })()
    // A program may name an area of its own; an agent chooses from the list.
    const headlessSchemas = structuredClone(endpointSchemas)
    headlessSchemas.select.properties.area = { type: "string", pattern: AREA.source, maxLength: 32 }
    // The session the endpoint checks: its folder and model provider, or null when the host cannot say or the session is
    // a child (it has a parent), so the endpoint refuses it.
    async function endpointSession(sessionID) {
      try {
        const info = await ctx.session.get({ sessionID })
        const folder = info?.location?.directory
        if (typeof info?.parentID === "string" || typeof folder !== "string") return null
        const providerID = await sessionProvider(ctx, info)
        return typeof providerID === "string" ? { directory: folder, providerID } : null
      } catch { return null }
    }
    // Started on first need, never at setup: OpenCode lists no plugins until setup has finished, so an earlier check
    // reads none. Concurrent callers share one start; a start that found nothing is not kept, so the next call tries
    // again. Closing the plugin closes the endpoint, including one that starts after it; after close, nothing starts.
    function ensureEndpoint() {
      if (closed) return Promise.resolve(null)
      if (endpoint) return Promise.resolve(endpoint)
      endpointStart ??= startOnce().then((started) => {
        endpointStart = null
        if (closed) {
          started?.close()
          return null
        }
        endpoint = started
        return started
      })
      return endpointStart
    }
    // Any installed registered CLI provider plugin starts the endpoint, at any version or sign-in state.
    async function anyCliPlugin() {
      try {
        const raw = await ctx.plugin.list()
        return hasCliPlugin(Array.isArray(raw) ? raw : raw?.data)
      } catch { return false }
    }
    async function startOnce() {
      try {
        if (!(await anyCliPlugin())) return null
        const launcherSource = await readFile(join(ROOT, "scripts", "vibe-select.py"), "utf8")
        if (closed) return null
        return await startEndpoint({ stateDir: state, directory, launcherSource, schemas: endpointSchemas,
          session: endpointSession,
          handlers: { select: (request, context) => selectAnswer(request, context, { pending: true }), rate: feedbackAnswer,
            onboard: (request, context) => onboarding.answer(request, { ...context, fromEndpoint: true }), council: council.answer } })
      } catch {
        return null
      }
    }
    // The headless RPC: picks of its own, no session needed. A host without rpc.register skips it.
    const headless = await registerHeadlessRpc(ctx, { stateDir: state, schemas: headlessSchemas, routable: headlessRoutable,
      picks: createHeadlessPicks({ store, enqueue, ttlMs: PICK_TTL_MS, parse: pickFromRecord }),
      models,
      run: (request, { signal, flags }) => runRouter(request, { directory, stateDir: state, signal, operation: "select", flags }),
      finish: (answer, fields) => boundedAnswer({ ...withModelRef(answer), ...fields }),
      noModels, pickRefs, SIZE_GROUPS, sessionHash, checkRequest,
      // A paid pass may follow only when AGY's answer is settled for the list it is judged on: a status read that failed
      // is not one, and neither is an available AGY whose models are still missing from the list.
      agySettled: async (list) => {
        const { state } = await agy.status({ strict: true })
        if (state === "unknown") return false
        return state !== "available" || hasAgy(list.map((m) => ({ providerID: m.provider })))
      },
      sessionExists: async (sessionID) => Boolean(await ctx.session.get({ sessionID })),
      feedback: (card, { signal }) => runRouter(card, { directory, stateDir: state, signal, operation: "feedback" }),
      settle: (signal) => googleLimit.settle(signal),
      background: (refresh, usageRefresh, signal) => { refreshLater(refresh); void usageLater(usageRefresh, signal) } })
    // Every reader the notes use is declared by now, so a waiting notes refresh may run.
    markSetupReady()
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
      let layoutOnboarded = null
      try { if (!closed && hasEditTools(event?.tools)) editDecision = editNote.note(event.sessionID) } catch {}
      try { if (!closed && hasEditTools(event?.tools)) layoutOnboarded = onboarded().catch(() => false) } catch {}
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
      let note = null
      let hasEditNote = false
      let isOnboarded = false
      try {
        if (editDecision) {
          note = await editDecision
          hasEditNote = true
        }
      } catch {}
      try {
        if (layoutOnboarded !== null) isOnboarded = await layoutOnboarded
      } catch {}
      if (!closed) {
        try { if (hasEditNote) noteEditTools(event.tools, note) } catch {}
        try { if (layoutOnboarded !== null) noteLayoutAwareness(event.tools, isOnboarded) } catch {}
      }
    })
    // agy-client clears input.system in its own context hook, so AGY sessions get their notes through the session's
    // instruction entry, written on each prompt. Other sessions keep the context hook above.
    // A host without this hook keeps the plugin loaded; only the AGY notes on each prompt are lost.
    try {
      await ctx.session.hook("prompt", agyNotes.onPrompt)
    } catch {}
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
        const text = Buffer.concat(parts).subarray(0, MAX_BYTES).toString("utf8")
        if (isChatgptUsageLimit(text, event.response.status, { legacy: provider === "openai" })) markLimit()
      } catch {} finally { reader.cancel().catch(() => {}) }
    }, { providerID: "openai" })
    await ctx.session.hook("http.response", googleLimit.handle, { providerID: "google-ai-plan" })
    // The startup prune is queued behind any storage call; setup never waits for it.
    enqueue((op) => pruneStoredPicks(op, writes))
    return () => {
      if (closed) return
      closed = true
      subscription.abort()
      coldRun?.abort()
      googleLimit.close()
      advice.close()
      titles.close()
      layoutWatcher?.close()
      notices.clear()
      picks.clear()
      reminder.clear()
      agyNotes.close()
      agyMove.close()
      // A refresh still waiting for setup stops at its closed check, instead of waiting forever on a setup that ends early.
      markSetupReady()
      for (const stop of active) stop()
      endpoint?.close()
      endpoint = null
      headless?.close()
    }
  },
}
