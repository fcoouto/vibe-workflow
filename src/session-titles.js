import { randomUUID } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import { basename, isAbsolute, relative, resolve } from "node:path"
import { classify, titleActions } from "./pr-advice.js"
import { artifact, branchOf, choosePR, commonDir, defaultRun, deliveryHead, lookupPRs, matchesWork, pinnedPR, placeOf, readFacts, readPlanPaths, validProof } from "./session-facts.js"
import { addHint, applyPR, combine, needsRead, restoreItems } from "./session-prs.js"
import { createEvidence, workPaths } from "./session-evidence.js"
import { createTitleSettings } from "./project.js"
import { sessionProvider } from "./agy-client.js"
import { isCliProvider } from "./cli-providers.js"

// The meter is five medium circles, each followed by U+FE0E so macOS draws it as text, not as a color emoji.
// The desktop's UI font (Inter) lacks them; macOS supplies them aligned and between Inter's two circle sizes.
// Earlier versions wrote `▰▱` cells behind an invisible U+FFFB marker; those titles still count as this
// plugin's meter, so their sessions move to the circles.
const FULL = "\u26AB\uFE0E", EMPTY = "\u26AA\uFE0E"
const cellsOf = (cells) => FULL.repeat(cells) + EMPTY.repeat(5 - cells)
const markedOf = (cells) => `\uFFFB${"▰".repeat(cells)}${"▱".repeat(5 - cells)}`
export const PREFIX = /^(?:\uFFFB?[▰▱]{5}|(?:[\u26AB\u26AA]\uFE0E){5}) (?:WAITING · )?/
const OURS = /^(?:\uFFFB[▰▱]{5}|(?:[\u26AB\u26AA]\uFE0E){5}) /
export const DEFAULT_TITLE = /^New session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

export const strip = (title) => title.replace(PREFIX, "")
const ours = (title) => OURS.test(title)
const finished = (title) => title.startsWith(`${cellsOf(5)} `) || title.startsWith(`${markedOf(5)} `)

const finite = (value) => typeof value === "number" && Number.isFinite(value)

// Busy since `started` (this server process) and not idle since.
export const isRunning = (time, started) => finite(time?.busy) && time.busy >= started && !(finite(time.idle) && time.idle >= time.busy)

// When this server process started; every run it starts is busy from a later time.
export const serverStart = () => Date.now() - process.uptime() * 1000

export const compose = (topic, cells, waiting) =>
  `${cellsOf(cells)} ${waiting ? "WAITING · " : ""}${topic}`

export function cellsFor({ changed, declared, pr, exists, gone = !exists, cleanupOn, primary }) {
  const superseded = pr?.state === "CLOSED" && pr.title.startsWith("[SUPERSEDED]")
  const cleaned = !cleanupOn || primary || gone || superseded
  if ((pr?.state === "MERGED" || superseded) && cleaned) return 5
  const done = declared.filter((path) => changed.includes(path)).length
  if (pr || (declared.length > 0 && done === declared.length)) return 4
  if (declared.length > 0 && done >= Math.ceil(declared.length / 2)) return 3
  if (changed.some((path) => !path.startsWith("docs/"))) return 2
  return 1
}

const MAX_SESSIONS = 128
const MAX_HOPS = 5
const MAX_CHILDREN = 50
const MAX_PAGES = 4
const KEY = "session-titles/"
const ARTIFACT = /(?:^|\/)docs\/superpowers\/(?:specs|plans)\/[^/]+\.md$/
const SHELLS = new Set(["bash", "shell"])
const RECORDING = new Set(["push", "pr_create", "pr_merge"])
const TURNS = ["session.execution.started", "session.execution.succeeded", "session.execution.failed",
  "session.execution.interrupted"]
// A request the agent waits on mid-turn: [session id, request id, asked (true) or answered (false)].
const REQUESTS = {
  "permission.asked": (data) => [data?.sessionID, data?.id, true],
  "form.created": (data) => [data?.form?.sessionID, data?.form?.id, true],
  "permission.replied": (data) => [data?.sessionID, data?.requestID, false],
  "form.replied": (data) => [data?.sessionID, data?.id, false],
  "form.cancelled": (data) => [data?.sessionID, data?.id, false],
}
const MAX_PENDING = 16
const MAX_SHELLS = 64
const SHELL_EXIT_GRACE_MS = 200
const JOB = "experimental.job.updated"
const STEP = "session.step.ended"
const TOOL_STARTED = "session.tool.input.started"
const TOOL_CALLED = "session.tool.called"
const TOOL_SUCCESS = "session.tool.success"
const TOOL_FAILED = "session.tool.failed"
const TOOL_EVENTS = new Set([TOOL_STARTED, TOOL_CALLED, TOOL_SUCCESS, TOOL_FAILED])
const TYPES = [...TURNS, "session.moved", ...Object.keys(REQUESTS), "shell.exited", STEP, JOB, ...TOOL_EVENTS, "session.deleted"]
const MAX_GENERATIONS = 256
const MAX_PARENTS = 1024
const MAX_MESSAGES = 256
const MAX_LIVE_TOOLS = 16
const MAX_TOOLS = 1024
const MAX_TOOL_ID = 128
const MAX_COMMAND = 65536
const MAX_PATH = 4096
const AGY_ENVELOPE = ["stdout", "stderr", "output", "exitCode", "exit_code"]
// OpenCode evaluates plugin modules separately per location in the same server realm.
const PREFERENCES = Symbol.for("vibe-workflow.session-titles.preferences.v1")
const OWNERS = Symbol.for("vibe-workflow.session-titles.owners.v1")

function createdPull(result) {
  const content = result?.content
  const output = Array.isArray(content) ? content.filter(part => part?.type === "text").map(part => part.text).join("\n")
    : content || result?.output
  if (typeof output !== "string" || output.length > 65536) return
  // Only PR links count: a chained push prints GitHub's `pull/new/<branch>` link, which names no PR.
  const pulls = (output.match(/https?:\/\/\S+/gi) ?? []).filter(url => /\/pull\/[1-9]\d*$/i.test(url))
  if (pulls.length !== 1) return
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/i.exec(pulls[0])
  if (match && Number.isSafeInteger(+match[2])) return { repo: match[1].toLowerCase(), number: +match[2] }
}

// Adds `value` as the newest member of a bounded set, dropping the oldest past `limit`.
const addBounded = (set, value, limit = MAX_MESSAGES) => {
  set.delete(value)
  set.add(value)
  if (set.size > limit) set.delete(set.values().next().value)
}

// The text of an AGY shell result, unwrapped from its JSON envelope when it has one, or null unless the call ran in the
// foreground and exited 0. Every exit code present must be 0, so a failed or backgrounded call fails closed.
function shellResult(part) {
  const { state } = part, input = state.input ?? {}
  const content = state.content
  const raw = Array.isArray(content) ? content.filter(block => block?.type === "text").map(block => block.text).join("\n") : content
  let parsed = raw
  if (typeof raw === "string") { try { parsed = JSON.parse(raw) } catch {} }
  const envelope = parsed && typeof parsed === "object" && !Array.isArray(parsed) && AGY_ENVELOPE.some(key => key in parsed) ? parsed : null
  const text = envelope ? (typeof envelope.output === "string" ? envelope.output
    : [envelope.stdout, envelope.stderr].filter(value => typeof value === "string").join("\n")) : typeof raw === "string" ? raw : ""
  const codes = [envelope?.exitCode, envelope?.exit_code, state.metadata?.exit, state.metadata?.exitCode]
  if (codes.some(code => code !== undefined && code !== null && code !== 0)) return null
  const header = /^Command exited with code (-?\d+)\./.exec(text.trimStart()), trailer = /\[exit code:\s*(-?\d+)\]\s*$/.exec(text)
  if ((header && header[1] !== "0") || (trailer && trailer[1] !== "0")) return null
  if (input.background || text.trimStart().startsWith("Tool is running as a background task")) return null
  return text
}

export async function registerSessionTitles(ctx, { settings, gitWorkflow, run = defaultRun, deadline = 3000, started = serverStart(), providers: cliProviders }) {
  const sessions = new Map(), chains = new Map(), checked = new Set(), saved = new Map(), controller = new AbortController()
  const generations = new Map(), parents = new Map(), reals = new Map(), pending = new Map(), shells = new Map()
  const exited = new Set(), deleted = new Set(), endedShellOwners = new WeakMap()
  const shellGraces = new Map(), shellRoots = new Map(), shellStarts = new Map(), taskRevisions = new WeakMap()
  let taskRevision = 0
  const progress = new WeakMap(), planVersions = new WeakMap(), sentTitles = new WeakMap()
  const evidence = createEvidence(), attempts = new Map(), retired = new Set()
  // Each session's provider as its last read saw it (null when it has none), and the AGY and native messages seen so far.
  const providers = new Map(), nativeMessages = new Set(), seenAgyMessages = new Set()
  const liveTools = new Map(), seenAgyTools = new Set()
  const where = ctx.location?.directory ?? null, storage = where ? ctx.storage : undefined
  const project = typeof ctx.location?.project?.id === "string" ? ctx.location.project.id : null
  let preference = { revision: 0, copies: 0 }, leave = () => {}, source
  const registry = globalThis[PREFERENCES] ??= new Map()
  const owners = globalThis[OWNERS] ??= new Map()
  const ownerKey = dir => JSON.stringify([project, dir])
  const boundaries = new Map()
  let sequence = 0
  function boundary(id) {
    boundaries.delete(id)
    boundaries.set(id, ++sequence)
    if (boundaries.size > MAX_PARENTS) boundaries.delete(boundaries.keys().next().value)
  }
  const revisionOf = () => `${preference.revision}:${registry.get(source)?.revision ?? 0}:${source ?? ""}`
  const close = () => {
    controller.abort()
    if (owners.get(ownerKey(here)) === receiver) owners.delete(ownerKey(here))
    evidence.clear(); attempts.clear(); retired.clear()
    providers.clear(); nativeMessages.clear(); seenAgyMessages.clear(); liveTools.clear(); seenAgyTools.clear()
    for (const id of shellGraces.keys()) cancelShellGrace(id)
    leave(); sessions.clear(); checked.clear(); saved.clear(); pending.clear(); shells.clear()
    shellStarts.clear(); shellRoots.clear(); exited.clear(); deleted.clear()
  }
  const unavailable = { registered: false, close, preferenceSaved: () => {} }
  // Resolves when the copy's queue for the session is idle. The yield lets sibling copies queue their own turn first.
  const receiver = { receive, settled: async (id) => { await Promise.resolve(); return chains.get(id) ?? Promise.resolve() }, settings }
  const here = where ? await realpath(where).catch(() => where) : null
  if (typeof ctx.tool?.hook !== "function" || typeof ctx.event?.subscribe !== "function") return unavailable
  const on = async () => {
    if (controller.signal.aborted) return false
    const choice = await settings.inspect()
    source = choice.source
    return choice.state === "on"
  }

  // One plugin copy runs per folder and every copy receives every session's events, so only the copy for a session's
  // current folder owns it: it alone loads, writes and saves. A move makes every copy forget the session; a job whose
  // session was forgotten after it was queued (its generation changed) publishes and writes nothing.
  const generation = (sessionID) => generations.get(sessionID) ?? 0
  const admit = (sessionID, revision = revisionOf()) => ({ generation: generation(sessionID), revision, sequence })
  const current = (sessionID, admitted) => !controller.signal.aborted && !deleted.has(sessionID) &&
    generation(sessionID) === admitted.generation &&
    revisionOf() === admitted.revision && (!admitted.live || admitted.live())
  const enqueue = (sessionID, job, admitted = admit(sessionID)) => {
    const grace = shellGraces.get(sessionID)
    if (grace) grace.queued++
    const next = (chains.get(sessionID) ?? Promise.resolve()).then(() => {
      if (current(sessionID, admitted)) return job(admitted)
    }).catch(() => {})
    chains.set(sessionID, next)
    next.then(() => { if (chains.get(sessionID) === next) chains.delete(sessionID) })
    return next
  }
  function forget(sessionID) {
    boundary(sessionID)
    evidence.forget(sessionID)
    attempts.delete(sessionID)
    providers.delete(sessionID)
    liveTools.delete(sessionID)
    cancelShellGrace(sessionID)
    sessions.delete(sessionID)
    checked.delete(sessionID)
    saved.delete(sessionID)
    pending.delete(sessionID)
    const next = generation(sessionID) + 1
    generations.delete(sessionID)
    generations.set(sessionID, next)
    if (generations.size > MAX_GENERATIONS) generations.delete(generations.keys().next().value)
  }
  // A session read that also remembers the session's parent (or that it has none), so later walks need no read. It also
  // remembers the session's provider, so a turn end can skip non-AGY sessions without a read.
  async function read(sessionID) {
    const info = await ctx.session.get({ sessionID })
    parents.delete(sessionID)
    parents.set(sessionID, typeof info?.parentID === "string" ? info.parentID : null)
    if (parents.size > MAX_PARENTS) parents.delete(parents.keys().next().value)
    // Resolved before the cache is written: a session on the default model is cached under its real provider.
    const provider = info ? await sessionProvider(ctx, info) : null
    providers.delete(sessionID)
    providers.set(sessionID, provider)
    if (providers.size > MAX_PARENTS) providers.delete(providers.keys().next().value)
    return info
  }
  // true or false, or undefined when the folder cannot be resolved (the caller then does nothing and retries later).
  // Only successful resolutions are cached; this copy's own folder still matches by name once it is gone.
  async function owns(info) {
    if (!where) return true
    const dir = info?.location?.directory
    if (typeof dir !== "string") return undefined
    if (!reals.has(dir)) {
      const real = await realpath(dir).catch(() => null)
      if (real === null) return dir === where ? true : undefined
      if (reals.size > 256) reals.delete(reals.keys().next().value)
      reals.set(dir, real)
    }
    return reals.get(dir) === here
  }

  // The binding is kept in plugin storage so a server restart does not freeze the meter. The owner reads a record once
  // per server lifetime; it accepts one saved by any folder of its project (a record without a project, saved before
  // projects were recorded, only from its own folder). Any storage error leaves memory only.
  function keep(sessionID, entry) {
    for (const shell of shells.values()) if (shell.root === sessionID && !shell.entry) shell.entry = entry
    sessions.delete(sessionID)
    sessions.set(sessionID, entry)
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      cancelShellGrace(oldest)
      sessions.delete(oldest)
      checked.delete(oldest)
      saved.delete(oldest)
      pending.delete(oldest)
    }
  }

  const text = (value) => value === null || typeof value === "string"
  const running = (time) => isRunning(time, started)
  const instance = randomUUID().slice(0, 8)
  const STEPS = ["status", "diff", "plan", "pr"]
  const PR_STATES = ["OPEN", "MERGED", "CLOSED"]
  const short = (value) => value === null || (typeof value === "string" && value.length <= 200)
  const count = (value) => Number.isInteger(value) && value >= 0
  const KEYS = ["instance", "exists", "branch", "upstream", "head", "pr", "declared", "done", "errors"]
  // Only these fields, within these bounds, are kept: a stored record can never smuggle anything else into the next save.
  function diagOf(value) {
    if (!value || typeof value !== "object" || Object.keys(value).some((key) => !KEYS.includes(key))) return null
    const { instance: id, exists, branch, upstream, head, pr, declared, done, errors } = value
    if (typeof id !== "string" || !/^[a-z0-9]{1,16}$/.test(id) || typeof exists !== "boolean" || typeof upstream !== "boolean" ||
      ![branch, head].every(short) || !(pr === null || PR_STATES.includes(pr)) || !count(declared) || !count(done) || !Array.isArray(errors) || errors.length > 5 ||
      !errors.every((error) => error && Object.keys(error).length === 2 && STEPS.includes(error.step) &&
        typeof error.code === "string" && /^[\w:]{1,40}$/.test(error.code))) return null
    return { instance: id, exists, branch, upstream, head, pr, declared, done, errors: errors.map(({ step, code }) => ({ step, code })) }
  }
  function restore(task) {
    const work = task?.kind === "work"
    if (!task || typeof task.top !== "string" || !Number.isInteger(task.cells) || task.cells < 1 || task.cells > 5 ||
      typeof task.slug !== "string" || typeof task.fresh !== "boolean" || ![task.spec, task.plan, task.remembered].every(text) ||
      (!work && !(task.spec || task.plan)) || !(task.seen === undefined || short(task.seen)) ||
      (work && (!isAbsolute(task.top) || !finite(task.bound) || (task.cells < 2 && task.moved !== true) ||
        (!task.plan && task.cells === 3))) ||
      !(task.at === undefined || task.at === null || (typeof task.at === "string" && isAbsolute(task.at) && task.at.length <= MAX_PATH)) ||
      ![task.finishing, task.moved].every((flag) => flag === undefined || typeof flag === "boolean") ||
      !(task.placeholder === undefined || task.placeholder === true || (typeof task.placeholder === "string" && task.placeholder.length <= 200)) ||
      !(task.bound === undefined || task.bound === null || finite(task.bound)) ||
      !(task.resetFrom === undefined || text(task.resetFrom))) return null
    const { top, spec, plan, remembered, cells, slug, fresh } = task
    return { top, spec, plan, remembered, cells, slug, fresh, ...(work && { kind: "work" }), seen: task.seen ?? null, bound: task.bound ?? null,
      ...(work && validProof(task.proof) && { proof: task.proof }),
      ...(work && task.placeholder !== undefined && { placeholder: task.placeholder === true ? "Development" : task.placeholder }),
      at: task.at ?? null, finishing: task.finishing === true, moved: task.moved === true,
      ...(task.resetFrom != null && { resetFrom: task.resetFrom }) }
  }

  // `known` is a session read the caller already made, so loading costs no second read.
  async function load(sessionID, admitted, known) {
    if (sessions.has(sessionID) || checked.has(sessionID)) return
    let mine
    try { mine = await owns(known ?? await read(sessionID)) } catch { return }
    if (mine === undefined || !current(sessionID, admitted)) return
    let record
    try { if (mine) record = await storage?.get(KEY + sessionID) } catch {}
    if (!current(sessionID, admitted)) return
    checked.add(sessionID)
    if (checked.size > MAX_SESSIONS * 8) checked.delete(checked.values().next().value)
    try {
      if (!record || (typeof record.project === "string" ? record.project !== project : record.location !== where)) return
      const entry = { task: restore(record.task), last: typeof record.last === "string" ? record.last : null,
        silenced: record.silenced === true, diag: diagOf(record.diag), items: restoreItems(record.items),
        shown: Number.isInteger(record.shown) && record.shown >= 1 && record.shown <= 5 ? record.shown : null }
      if (!entry.task && record.task === null && typeof record.creation?.top === "string" && isAbsolute(record.creation.top) &&
          validProof(record.creation.proof) && record.creation.proof.createdNumber)
        entry.creation = { top: record.creation.top, proof: record.creation.proof }
      if ((!entry.task && !entry.creation) || !current(sessionID, admitted)) return
      keep(sessionID, entry)
      saved.set(sessionID, JSON.stringify(entry))
    } catch {}
  }

  // A failed remove can leave a finished task behind; it is only read again after the session leaves memory, and a
  // finished task then shows its last meter again until the next spec write. The 128-record cap is shared by projects.
  // Every caller saves only an entry that is still this copy's memory of the session; a move or close removes it, so no
  // save starts for a forgotten session.
  async function save(sessionID, entry, admitted) {
    const live = () => current(sessionID, admitted) && sessions.get(sessionID) === entry
    try {
      if (!storage || !live()) return
      const snapshot = JSON.stringify(entry), known = saved.has(sessionID)
      if (saved.get(sessionID) === snapshot) return
      if (source && (!await on() || !live())) return
      if (!entry.task && !entry.creation) {
        await storage.remove(KEY + sessionID)
        if (live()) saved.delete(sessionID)
        return
      }
      await storage.set(KEY + sessionID, { location: where, project, at: Date.now(), task: entry.task, last: entry.last,
        silenced: entry.silenced, diag: entry.diag ?? null, ...(entry.creation && { creation: entry.creation }),
        ...(entry.items?.length && { items: entry.items, shown: entry.shown ?? null }) })
      if (!live()) return
      saved.set(sessionID, snapshot)
      if (known) return
      const entries = []
      let page = await storage.scan({ prefix: KEY })
      while (page) {
        if (!live()) return
        entries.push(...(page.entries ?? []))
        page = page.next ? await storage.scan({ prefix: KEY, after: page.next }) : null
      }
      entries.sort((a, b) => (a.value?.at ?? 0) - (b.value?.at ?? 0))
      for (const { key } of entries.slice(0, Math.max(0, entries.length - MAX_SESSIONS))) {
        if (!live()) return
        await storage.remove(key)
      }
    } catch {}
  }

  async function retire(sessionID, entry, admitted) {
    cancelShellGrace(sessionID)
    retired.add(sessionID)
    boundary(sessionID)
    if (retired.size > MAX_SESSIONS) retired.delete(retired.values().next().value)
    evidence.forget(sessionID)
    attempts.delete(sessionID)
    entry.task = null
    await save(sessionID, entry, admitted)
    if (sessions.get(sessionID) === entry) {
      sessions.delete(sessionID)
      saved.delete(sessionID)
      pending.delete(sessionID)
    }
  }

  // A sent write can settle after a preference change. Only its exact visible title can acknowledge it later.
  async function updateTitle(sessionID, entry, title, cells, admitted) {
    const task = entry.task
    if (source && (!await on() || !current(sessionID, admitted))) return false
    await ctx.session.update({ sessionID, title })
    if (sessions.get(sessionID) === entry && entry.task === task) sentTitles.set(task, { title, cells })
    return true
  }

  function reconcileTitle(entry, title) {
    const task = entry.task, sent = sentTitles.get(task)
    if (!sent) return
    sentTitles.delete(task)
    if (title !== sent.title) return
    task.cells = Math.max(task.cells, sent.cells)
    task.fresh = false
    delete task.resetFrom
    entry.last = title
  }

  function patchArtifacts(files) {
    if (!Array.isArray(files)) return
    let spec
    const plans = []
    for (const item of files) {
      const file = item?.file
      if (item?.status !== "added" || typeof file !== "string" || !ARTIFACT.test(file) || !filePath(file)) continue
      // Classify relative paths before doing any session or checkout reads.
      const found = artifact(`/${file}`)
      if (found.kind === "spec") spec = { file, ...found }
      else plans.push({ file, ...found })
    }
    if (!spec) return plans.at(-1)
    const plan = plans.findLast((p) => p.top === spec.top && p.slug === spec.slug)
    return { file: spec.file, plan: plan?.file }
  }

  // A spec or plan write. A child's write binds its root; the bind runs on the root's queue so it cannot race the root's
  // own evaluation. `directory` is the folder of the session that wrote, which a relative path resolves against.
  async function route(sessionID, path, admitted, plan) {
    if (!await on() || !current(sessionID, admitted)) return
    const info = await read(sessionID)
    const directory = info?.location?.directory
    if (typeof directory !== "string") return
    if (typeof info.parentID !== "string") {
      if (await owns(info) === true) await bind(sessionID, path, directory, admitted, info, plan)
      return
    }
    const root = await rootOf(sessionID)
    if (!root || root === sessionID) return
    // The root's generation before its read: a move during the read or while the bind waits on the root's queue
    // makes the bind do nothing, so stale root information can never write the old folder's record.
    const before = admit(root, admitted.revision)
    const rootInfo = await read(root)
    if (project && await owns(rootInfo) === false) return forward(sessionID, here, { path, plan }, admitted)
    if (await owns(rootInfo) !== true || !current(root, before)) return
    // The root's title is read again on its own queue: a job ahead of this one may have changed it.
    await enqueue(root, async () => {
      if (!current(sessionID, admitted)) return
      const fresh = await read(root)
      if (await owns(fresh) === true && current(sessionID, admitted) && current(root, before)) {
        return bind(root, path, directory, before, fresh, plan)
      }
    }, before)
  }

  function workEntry(top, info, branch) {
    const title = info.title ?? "", topic = strip(title)
    const stable = topic.trim() && !DEFAULT_TITLE.test(topic) && (finite(info.time?.idle) || finished(title))
    const task = { kind: "work", top, spec: null, plan: null, cells: 2, fresh: true,
      slug: topic.trim() && !DEFAULT_TITLE.test(topic) ? topic : "Development", remembered: null, seen: branch,
      bound: Date.now(), ...(stable && { resetFrom: title }) }
    return { task, last: null, silenced: false, diag: null, items: [], shown: null }
  }

  async function acceptWork(id, top, paths, admitted, final = false) {
    if (retired.has(id) || sessions.get(id)?.task || !await on()) return
    const info = await read(id)
    if (info.parentID || await owns(info) !== true) return
    await load(id, admitted, info)
    if (!current(id, admitted) || sessions.get(id)?.task) return
    const batch = attempts.get(id)
    if (batch && !final) {
      if (batch.top !== top) batch.mixed = true
      else for (const path of paths) if (batch.paths.size < 128) batch.paths.add(path)
      return
    }
    if (!batch && attempts.size >= MAX_SESSIONS) return
    const attempt = batch ?? { top, paths: new Set(), admitted }
    attempts.set(id, attempt)
    const facts = await readFacts({ top, run, localOnly: true })
    if (!matchesWork(facts, paths) || !current(id, admitted) || attempts.get(id) !== attempt) return
    const branch = facts.branch === facts.base.replace(/^origin\//, "") ? null : facts.branch
    const entry = workEntry(top, info, branch)
    entry.items = sessions.get(id)?.items ?? []
    const carried = sessions.get(id)?.creation
    const proof = attempt.proof ?? (carried?.top === top ? carried.proof : null)
    if (proof?.branch === branch) entry.task.proof = proof
    attempt.task = entry.task
    keep(id, entry)
    await save(id, entry, admitted)
    if (!final && entry.task.resetFrom) enqueue(id, () => firstMeter(id, entry, admitted), admitted)
  }

  async function bind(sessionID, path, directory, admitted, known, plan) {
    const absolute = resolve(directory, path), found = artifact(absolute)
    if (!found) return
    const top = await realpath(found.top).catch(() => found.top)
    const canonical = (absolutePath) => top + absolutePath.slice(found.top.length)
    const file = canonical(absolute)
    await load(sessionID, admitted, known)
    const held = sessions.get(sessionID)?.task
    // The task's first plan, with the spec's topic, written in another checkout of the same repository, moves the task
    // there (its spec may sit in the main checkout while the work happens in a worktree). Branch evidence from the old
    // checkout does not belong to the new one.
    const adopt = found.kind === "plan" && held && held.top !== top && !held.plan && found.slug === held.slug &&
      await sameRepository(held.top, top)
    if (!current(sessionID, admitted)) return
    let entry = sessions.get(sessionID), early = false
    const bare = held?.kind === "work" && !held.spec && !held.plan
    // A task a move bound to this worktree takes its spec or plan without the edit-evidence checks.
    const upgrade = bare && !entry.silenced && held.top === top && (held.moved || (held.seen
      ? held.seen === await branchOf({ top, run }) : attempts.get(sessionID)?.task === held))
    if (!current(sessionID, admitted)) return
    if (upgrade) {
      held[found.kind] = file
      held.slug = found.slug
    } else if (bare && found.kind === "plan") return
    else if (!held || (found.kind === "spec" && held.spec !== file)) {
      cancelShellGrace(sessionID)
      const title = known.title ?? ""
      const meter = ours(title)
      const reused = held || finite(known.time?.idle) || meter
      const task = { top, spec: found.kind === "spec" ? file : null, plan: found.kind === "plan" ? file : null,
        remembered: null, cells: 1, slug: found.slug, fresh: true, seen: null, bound: Date.now(),
        ...(reused && { resetFrom: title }) }
      // Followed PRs outlive the task that delivered them; hints that never matched a PR leave with it.
      entry = { task, last: null, silenced: false, diag: null, items: (entry?.items ?? []).filter(item => item.cells > 0), shown: null }
      if (held) taskRevisions.set(entry, ++taskRevision)
      // The old title is still this plugin's meter, so OpenCode's own first-turn title cannot race an early write.
      // Without a known previous task, only a finished meter qualifies: a live one may be a task whose record was lost.
      early = meter && (Boolean(held) || finished(title))
    } else if (found.kind === "plan" && entry.task.top === top) entry.task.plan = file
    else if (adopt && entry.task === held) entry.task = { ...held, top, plan: file, remembered: null, seen: null }
    if (plan && entry.task.top === top) entry.task.plan = canonical(resolve(directory, plan))
    keep(sessionID, entry)
    await save(sessionID, entry, admitted)
    // Queued, not awaited: this runs on the session's own queue, which is busy with this bind.
    if (early) enqueue(sessionID, () => firstMeter(sessionID, entry, admitted), admitted)
  }

  // A replacement task's first meter, written when it binds instead of at the turn end, so a long turn (approval
  // questions answered with the question tool) does not keep showing the previous task. Skipped after a rename.
  async function firstMeter(sessionID, entry, admitted) {
    const task = entry.task
    if (!task?.fresh || entry.silenced || !await on()) return
    const info = await read(sessionID)
    const live = () => current(sessionID, admitted) && sessions.get(sessionID) === entry && entry.task === task
    if (await owns(info) !== true || !live() || !task.fresh || sentTitles.has(task) ||
        (info.title ?? "") !== task.resetFrom) return
    const next = compose(task.slug, shownCells(entry), pending.get(sessionID)?.size > 0)
    if (next !== info.title && !await updateTitle(sessionID, entry, next, task.cells, admitted)) return
    if (!live()) return
    sentTitles.delete(task)
    task.fresh = false
    delete task.resetFrom
    entry.last = next
    await save(sessionID, entry, admitted)
  }

  // A first meter written for this task whose bookkeeping was lost (a move or restart right after the write),
  // also in the marked `▰▱` form an earlier version wrote before an upgrade restart.
  const firstMeterOf = (task, title) => [false, true].some((waiting) => {
    const rest = ` ${waiting ? "WAITING · " : ""}${task.slug}`
    return title === `${cellsOf(task.cells)}${rest}` || title === `${markedOf(task.cells)}${rest}`
  })

  async function sameRepository(a, b) {
    const [left, right] = await Promise.all([commonDir({ top: a, run }), commonDir({ top: b, run })])
    return left !== null && left === right
  }

  // The top of a session's parent chain; itself when it has no parent, null when a read fails or the chain is too long.
  async function rootOf(sessionID, cachedOnly = false) {
    try {
      let id = sessionID
      for (let hops = 0; hops <= MAX_HOPS; hops++) {
        if (cachedOnly && !parents.has(id)) return null
        const parentID = parents.has(id) ? parents.get(id) : (await read(id), parents.get(id))
        if (typeof parentID !== "string") return id
        id = parentID
      }
    } catch {}
    return null
  }

  // Whether a child of the root, or with `withSelf` the root itself, is running now: busy since this server process
  // started and not idle since. A run killed by a restart keeps an old busy time and reads as not running; a long tool
  // call, which moves no timestamp, still reads as running. `ended` ({ id, at }) is a session whose end event arrived
  // at `at`: that run counts as idle whatever the host still says, but a run that began after `at` does not. The two
  // reads are independent and share one deadline of `deadline` ms; what has not answered by then, or failed, counts as
  // "nothing runs", so a stuck host call cannot hold the session's queue.
  async function activity(rootID, { ended = null, withSelf = false } = {}) {
    const childRuns = async () => {
      let page = await ctx.session.list({ parentID: rootID, limit: MAX_CHILDREN, order: "desc" })
      for (let pages = 1; ; pages++) {
        const items = Array.isArray(page) ? page : page?.data
        if (Array.isArray(items) && items.some((info) => typeof info?.id === "string" && !deleted.has(info.id) && running(info?.time) &&
          !(ended && info.id === ended.id && info.time.busy <= ended.at))) return true
        const next = page?.cursor?.next
        if (typeof next !== "string" || pages >= MAX_PAGES) return false
        page = await ctx.session.list({ cursor: next, limit: MAX_CHILDREN })
      }
    }
    const rootRuns = async () => withSelf && running((await ctx.session.get({ sessionID: rootID })).time)
    const result = { children: false, self: false }
    let timer
    await Promise.race([
      Promise.all([childRuns().then((value) => { result.children = value }, () => {}),
        rootRuns().then((value) => { result.self = value }, () => {})]),
      new Promise((done) => { timer = setTimeout(done, deadline) }),
    ])
    clearTimeout(timer)
    return { ...result }
  }

  // Only the source hook sees a completed tool. Hand off to the copy owning the
  // root, never to the copy that merely happens to own the working checkout.
  async function forward(id, cwd, evidence, admitted) {
    if (!here || !await on() || !current(id, admitted)) return
    const info = await read(id)
    if (await owns(info) !== true) return
    const root = info.parentID ? await rootOf(id) : id
    if (!root || (boundaries.get(root) ?? 0) > admitted.sequence) return
    const rootInfo = root === id ? info : await read(root)
    const directory = rootInfo?.location?.directory
    if (!directory || rootInfo.parentID) return
    const owner = await owns(rootInfo) === true ? receiver : project && owners.get(ownerKey(await realpath(directory)))
    if (!owner) return
    const target = cwd === here ? here : await realpath(cwd)
    const reader = target === here ? settings : owners.get(ownerKey(target))?.settings ?? createTitleSettings(target)
    const choice = await reader.inspect()
    if (choice.state !== "on") return
    const top = choice.root ?? target
    const revision = () => [registry.get(top)?.revision, registry.get(choice.source)?.revision].join(":")
    const initial = revision()
    const live = () => current(id, admitted) && (boundaries.get(root) ?? 0) <= admitted.sequence && revision() === initial
    if (!live()) return
    const check = async () => {
      if (!live() || !await on() || await owns(await read(id)) !== true || await rootOf(id) !== root) return false
      if (reader !== settings) {
        const fresh = await reader.inspect()
        if (fresh.state !== "on" || fresh.source !== choice.source) return false
      }
      return live()
    }
    return owner.receive(root, top, target, evidence, live, check, id === root, here)
  }

  async function receive(root, top, cwd, evidence, live, check, direct, origin) {
    const admitted = { ...admit(root), live }
    const job = async () => {
      if (!current(root, admitted) || !await on() || !await check()) return
      const info = await read(root)
      if (info.parentID || await owns(info) !== true || !current(root, admitted)) return
      await load(root, admitted, info)
      const task = sessions.get(root)?.task
      if (!evidence.path && !evidence.action && (task?.top && task.top !== top || task && task.kind !== "work")) return
      if (evidence.paths && task) return
      if (top !== here && !await sameRepository(here, top)) return
      if (origin !== here && origin !== top && !await sameRepository(here, origin)) return
      if (!current(root, admitted)) return
      if (evidence.path) return bind(root, evidence.path, cwd, admitted, info, evidence.plan)
      if (evidence.action) return recordDelivery(root, top, evidence.action, admitted, info)
      const selected = await workPaths(top, cwd, evidence.paths)
      if (selected.size) await acceptWork(root, top, selected, admitted)
    }
    return direct ? job() : enqueue(root, job, admitted)
  }

  function beginRun({ sessionID, cwd, readOnly }) {
    if (readOnly !== false || !sessionID || !here || typeof cwd !== "string" || !isAbsolute(cwd)) return
    const admitted = admit(sessionID), calls = new Set(), paths = new Set()
    let finished = false, tail
    const take = id => {
      if (finished || !current(sessionID, admitted) || typeof id !== "string" || !id || calls.size >= 128 || calls.has(id)) return false
      calls.add(id)
      return true
    }
    const send = evidence => enqueue(sessionID, () => forward(sessionID, cwd, evidence, admitted), admitted)
    return {
      edit(id, files) {
        if (!take(id) || !Array.isArray(files)) return
        for (const file of files.slice(0, 128)) if (paths.size < 128 && typeof file === "string") paths.add(file)
      },
      delivery(id, action, exit) {
        if (!take(id) || exit !== 0 || !["push", "pr_create", "pr_ready", "pr_merge"].includes(action?.kind)) return
        const { kind, head, number, created, remote, dest, skipsHead } = action
        return tail = send({ action: { kind, head, number, remote, dest, skipsHead, created: kind === "pr_create" && created } })
      },
      finish() {
        if (!finished && paths.size) tail = send({ paths: [...paths] })
        finished = true
        return tail
      },
    }
  }

  async function recordDelivery(id, top, action, admitted, info) {
    const entry = sessions.get(id), task = entry?.task, batch = attempts.get(id)
    const target = task ?? entry?.creation ?? batch
    // After retirement the title still shows a full meter: a later delivery starts a new list under that topic. A
    // session Title Sync never followed still needs a PR URL its own `gh pr create` printed.
    const late = !entry && !batch && !action.created && finished(info?.title ?? "")
    if (entry?.silenced || retired.has(id) || (!target && !action.created && !late)) return
    const head = await deliveryHead({ top, run })
    if (!head || !current(id, admitted) || (action.head && action.head !== head.branch &&
        !(action.kind === "push" && action.head === "HEAD"))) return
    const { branch, repo, oid } = head
    if (target && target.top !== top) {
      // Another checkout of the same repository, such as a subagent's worktree: a hint only. The task's own cells,
      // branch and proof belong to its checkout.
      if (!entry || sessions.get(id) !== entry) return
      // Its own `bound` starts at this delivery: the root task's earlier start says nothing about that checkout.
      const hinted = withHint(entry, { repo, branch, top, oid, bound: null, action })
      if (hinted) entry.items = hinted
      return save(id, entry, admitted)
    }
    if (late) {
      if (sessions.has(id) || attempts.has(id)) return
      const fresh = workEntry(top, info, branch)
      const hinted = withHint(fresh, { repo, branch, top, oid, bound: null, action })
      if (!hinted) return
      fresh.items = hinted
      keep(id, fresh)
      return save(id, fresh, admitted)
    }
    const old = target?.proof
    const proof = old?.repo === repo && old.branch === branch ? { ...old } : { branch, repo }
    if (action.kind === "push" && action.head) proof.pushedOid = oid
    if (action.kind === "pr_merge" && action.number) proof.mergedNumber = action.number
    if (action.created?.repo === repo) proof.createdNumber = action.created.number
    if (!validProof(proof)) return
    const hinted = entry ? withHint(entry, { repo, branch, top, oid, bound: target?.bound, action }) : null
    if (!task) {
      if (batch) batch.proof = proof
      if (!proof.createdNumber) {
        if (entry?.creation && hinted) { entry.items = hinted; await save(id, entry, admitted) }
        return
      }
      const pending = { creation: { top, proof }, task: null, silenced: false, last: null, diag: null, items: entry?.items ?? [], shown: null }
      keep(id, pending)
      return save(id, pending, admitted)
    }
    if (task.kind === "work") Object.assign(task, { remembered: branch, proof })
    if (hinted) entry.items = hinted
    await save(id, entry, admitted)
  }

  // A delivery that succeeded marks its branch for the next turn-end read; GitHub's answer decides. A push of the head
  // to its own branch on origin, or a `gh pr create` that printed a PR URL for this repository (it fails when the
  // branch already has an open PR), shows the session delivered that head. Null when the list is full of open PRs.
  function withHint(entry, { repo, branch, top, oid, bound, action }) {
    const pushed = (action.kind === "push" && !action.remote && !action.skipsHead && (!action.dest || action.dest === branch)) ||
      (action.kind === "pr_create" && action.created?.repo === repo)
    const result = addHint(entry.items ?? [], { repo, branch, top, oid, at: Date.now(), bound: finite(bound) ? bound : null, pushed })
    if (result.refused) { entry.capped = true; return null }
    return result.items
  }

  const withError = (diag, code) => diag ? { ...diag, errors: [...diag.errors, { step: "pr", code }].slice(-5) } : diag

  // One GitHub read per repository for the items that need one. A failed read changes nothing; the next turn end retries.
  async function refreshItems(items, { project = null, state, worktree_cleanup }) {
    const cleanupOn = state === "on" && worktree_cleanup === true
    // Only a missing folder counts as cleaned up; any other failure is unknown and never finishes an item. A stored
    // folder is used as a working directory only while it is a checkout of the project's own repository, so a record
    // can never point git or gh at another repository's configuration.
    // The project folder comes from the plugin's own location, never from storage. Without it, or without its git
    // folder, nothing is read: the items wait for a later turn end.
    const homeDir = project ? await commonDir({ top: project, run }) : null
    if (!homeDir) return { items, joined: false, errors: ["project"] }
    const exists = new Map(), gone = new Map(), home = project
    for (const item of items) {
      if (exists.has(item.top)) continue
      const where = await stat(item.top).then(info => ({ exists: info.isDirectory(), gone: false }),
        error => ({ exists: false, gone: error?.code === "ENOENT" }))
      const dir = where.exists && item.top !== home ? await commonDir({ top: item.top, run }) : where.exists ? homeDir : null
      exists.set(item.top, where.exists && dir === homeDir)
      gone.set(item.top, where.gone)
    }
    const next = [...items], errors = []
    let joined = false
    for (const repo of new Set(items.filter(needsRead).map(item => item.repo))) {
      const due = next.map((item, index) => [item, index]).filter(([item]) => item.repo === repo && needsRead(item)).slice(0, 8)
      const cwd = home
      let found
      try {
        found = await lookupPRs({ repo, run, cwd, branches: due.filter(([item]) => item.number === null).map(([item]) => item.branch),
          numbers: due.filter(([item]) => item.number !== null).map(([item]) => item.number) })
      } catch { errors.push("lookup"); continue }
      for (const [item, index] of due) {
        let pr
        if (item.number !== null) pr = pinnedPR(found.byNumber.get(item.number), item)
        else {
          // The checkout's current head counts only while it is still this item's repository and branch.
          const now = exists.get(item.top) ? await deliveryHead({ top: item.top, run }) : null
          const oids = now?.repo === item.repo && now.branch === item.branch ? [...item.oids, now.oid] : item.oids
          const chosen = choosePR(found.byBranch.get(item.branch), { ...item, oids })
          pr = chosen.pr
          if (chosen.reason) errors.push(chosen.reason)
        }
        const updated = applyPR(item, pr, { gone: gone.get(item.top), primary: item.top === project, cleanupOn })
        if (item.cells === 0 && updated.cells > 0) joined = true
        next[index] = updated
      }
    }
    return { items: next, joined, errors }
  }

  // The meter the title shows: the combined value while PRs are followed, otherwise the task's own.
  const shownCells = (entry) => entry.shown ?? entry.task?.cells ?? 1

  // At a push, PR create or PR merge the checkout still has its branch; after cleanup only this record can find the PR.
  async function record(sessionID, admitted, action, legacy) {
    if (!await on()) return
    const info = await read(sessionID)
    if (await owns(info) !== true) return
    if (info.parentID) return action && forward(sessionID, action.cwd, { action }, admitted)
    await load(sessionID, admitted, info)
    const entry = sessions.get(sessionID), task = entry?.task
    if (!current(sessionID, admitted) || entry?.silenced) return
    // Every delivery is a hint for the followed PRs, whatever the task kind.
    if (action) await forward(sessionID, action.cwd, { action }, admitted)
    if (!task || task.kind === "work" || !legacy) return
    const branch = await branchOf({ top: task.top, run })
    if (!branch || task.remembered === branch || !current(sessionID, admitted) || sessions.get(sessionID) !== entry || entry.task !== task) return
    task.remembered = branch
    await save(sessionID, entry, admitted)
  }

  // AGY runs its own tools, so no native hook sees them. Its completed `executed: true` calls sit on the turn's assistant
  // rows instead, and feed the same paths the native hooks feed, in the same order. Runs on the session's own queue, so
  // the turn's evaluation sees the result. A session that is not on AGY costs at most one read.
  async function ingestAgyTurn(sessionID, admitted) {
    try {
      if (here === null || typeof ctx.session?.context !== "function" || !await on() || !current(sessionID, admitted)) return
      const cached = providers.get(sessionID)
      if (cached === null || (typeof cached === "string" && !isCliProvider(cached, cliProviders))) return
      const info = await read(sessionID)
      if (!isCliProvider(providers.get(sessionID), cliProviders) || await owns(info) !== true || !current(sessionID, admitted)) return
      let timer
      const raw = await Promise.race([ctx.session.context({ sessionID }),
        new Promise((done) => { timer = setTimeout(done, deadline) })]).finally(() => clearTimeout(timer))
      if (!current(sessionID, admitted)) return
      const list = Array.isArray(raw) ? raw : raw?.messages ?? raw?.data
      if (!Array.isArray(list)) return
      const turn = list.slice(list.findLastIndex((row) => row?.type === "user" || row?.type === "synthetic") + 1)
      // A row belongs to the folder it was written in: a location switch says where the rows before it were written.
      const folders = new Array(turn.length)
      let folder = here
      for (let i = turn.length - 1; i >= 0; i--) {
        const from = turn[i]?.type === "location-switched" ? turn[i].previous?.location?.directory : undefined
        if (typeof from === "string" && isAbsolute(from)) folder = from
        folders[i] = folder
      }
      for (let i = 0; i < turn.length; i++) {
        const row = turn[i]
        if (row?.type !== "assistant" || typeof row.id !== "string" || !isCliProvider(row.model?.providerID, cliProviders) ||
            nativeMessages.has(row.id) || seenAgyMessages.has(row.id)) continue
        addBounded(seenAgyMessages, row.id)
        // OpenCode 2.6.3 keeps an assistant row's tool calls in `content`; older rows used `parts`.
        const parts = (Array.isArray(row.content) ? row.content : Array.isArray(row.parts) ? row.parts : []).filter((part) =>
          part?.type === "tool" && part.executed === true && part.state?.status === "completed" &&
          !(typeof part.id === "string" && seenAgyTools.has(`${sessionID}\0${part.id}`)))
        // Specs and plans first: a turn that writes a spec and edits code binds the spec, not a work task.
        for (const part of parts) {
          const path = part.name === "write" ? part.state.input?.path : undefined
          if (typeof path === "string" && ARTIFACT.test(path)) await route(sessionID, resolve(folders[i], path), admitted)
        }
        const edits = parts.filter((part) => (part.name === "write" || part.name === "edit") && typeof part.state.input?.path === "string")
          .map((part) => part.state.input.path)
        if (!sessions.get(sessionID)?.task && !retired.has(sessionID) && edits.length) await forward(sessionID, folders[i], { paths: edits }, admitted)
        for (const part of parts) {
          if (part.name === "shell" && typeof part.state.input?.command === "string") await ingestShell(sessionID, admitted, part, folders[i])
        }
      }
    } catch {}
  }

  // Pre-parses a shell tool input into bounded delivery fields so live tracking retains no raw command or body text.
  function parseShellInput(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null
    const command = input.command
    if (typeof command !== "string" || command.length > MAX_COMMAND) return null
    const legacy = classify(command).some(({ kind }) => RECORDING.has(kind))
    const actions = titleActions(command) ?? []
    if (!actions.length && !legacy) return null
    const workdir = typeof input.workdir === "string" && input.workdir.length <= MAX_PATH ? input.workdir : undefined
    const cwd = typeof input.cwd === "string" && input.cwd.length <= MAX_PATH ? input.cwd : undefined
    const badDir = Boolean((input.workdir !== undefined && workdir === undefined) ||
      (input.cwd !== undefined && cwd === undefined) ||
      (input.workdir && input.cwd && input.workdir !== input.cwd))
    return { actions, legacy, dir: workdir ?? cwd, badDir, background: Boolean(input.background) }
  }

  // One AGY shell call: a verified foreground exit-0 call records its push, PR create and PR merge in order, as the native
  // shell hook does. A call that is not verified records nothing, but still refreshes the branch like the native hook.
  async function recordShell(sessionID, admitted, parsed, ok, created, folder) {
    const dir = parsed.dir ?? folder
    const actions = ok && !parsed.badDir && typeof dir === "string" && dir
      ? parsed.actions.map((action) => ({
          ...action,
          cwd: resolve(folder, dir, action.dir ?? "."),
          ...(action.kind === "pr_create" && { created }),
        }))
      : []
    for (const action of actions) await record(sessionID, admitted, action, parsed.legacy)
    if (!actions.length && parsed.legacy) await record(sessionID, admitted, null, parsed.legacy)
  }

  async function ingestShell(sessionID, admitted, part, folder) {
    const parsed = parseShellInput(part.state.input)
    if (!parsed) return
    const result = shellResult({ state: { input: { background: parsed.background }, content: part.state.content, metadata: part.state.metadata } })
    const created = result !== null && parsed.actions.some((action) => action.kind === "pr_create") ? createdPull({ content: result }) : undefined
    await recordShell(sessionID, admitted, parsed, result !== null, created, folder)
  }

  // One completed AGY (`executed: true`) shell delivery call observed live over the event stream, before same-turn
  // cleanup can detach the branch or move the session. Writes and edits stay in `ingestAgyTurn` so spec-first binding
  // and edit batching are unchanged.
  async function ingestAgyShell(sessionID, id, parsed, ok, created, messageID, admitted) {
    try {
      if (here === null || !await on() || !current(sessionID, admitted)) return
      if (messageID && nativeMessages.has(messageID)) return
      const key = `${sessionID}\0${id}`
      if (seenAgyTools.has(key)) return
      const cached = providers.get(sessionID)
      if (cached === null || (typeof cached === "string" && !isCliProvider(cached, cliProviders))) return
      const info = await read(sessionID)
      if (!isCliProvider(providers.get(sessionID), cliProviders) || await owns(info) !== true || !current(sessionID, admitted)) return
      addBounded(seenAgyTools, key, MAX_TOOLS)
      await recordShell(sessionID, admitted, parsed, ok, created, here)
    } catch {}
  }

  // OpenCode 2.6.5 splits a live ACP tool call across `input.started` (name), `called` (input, executed) and `success`
  // (content, metadata, executed). Only bounded delivery `shell` fields are kept, and raw tool output is parsed
  // synchronously before queueing so stalled queues never retain large payloads.
  function liveToolEvent(event, sessionID) {
    try {
      const data = event.data, id = data?.id
      if (typeof id !== "string" || !id || id.length > MAX_TOOL_ID) return
      if (event.type === TOOL_STARTED) {
        if (data.name !== "shell") return
        let calls = liveTools.get(sessionID)
        if (!calls) {
          if (liveTools.size >= MAX_PARENTS) liveTools.delete(liveTools.keys().next().value)
          liveTools.set(sessionID, calls = new Map())
        }
        calls.delete(id)
        calls.set(id, null)
        if (calls.size > MAX_LIVE_TOOLS) calls.delete(calls.keys().next().value)
      } else if (event.type === TOOL_CALLED) {
        const calls = liveTools.get(sessionID)
        if (!calls?.has(id)) return
        const parsed = data.executed === true ? parseShellInput(data.input) : null
        if (!parsed) {
          calls.delete(id)
          if (!calls.size) liveTools.delete(sessionID)
          return
        }
        calls.set(id, parsed)
      } else if (event.type === TOOL_FAILED) {
        const calls = liveTools.get(sessionID)
        calls?.delete(id)
        if (calls && !calls.size) liveTools.delete(sessionID)
      } else if (event.type === TOOL_SUCCESS) {
        const calls = liveTools.get(sessionID), parsed = calls?.get(id)
        calls?.delete(id)
        if (calls && !calls.size) liveTools.delete(sessionID)
        if (here === null || data.executed !== true || !parsed) return
        const result = shellResult({ state: { input: { background: parsed.background }, content: data.content, metadata: data.metadata } })
        if (result === null && !parsed.legacy) return
        const created = result !== null && parsed.actions.some((action) => action.kind === "pr_create") ? createdPull({ content: result }) : undefined
        const rawMsg = data.assistantMessageID
        const messageID = typeof rawMsg === "string" && rawMsg && rawMsg.length <= MAX_TOOL_ID ? rawMsg : null
        enqueue(sessionID, (admitted) => ingestAgyShell(sessionID, id, parsed, result !== null, created, messageID, admitted))
      }
    } catch {}
  }

  // A subagent in another checkout ingests its turn on that checkout's copy. Waits for that copy's queue for the session,
  // so the root evaluates after the child's bind or delivery; bounded by `deadline`, so a stuck copy cannot hold the root.
  async function settledOwner(sessionID) {
    if (!project) return
    const info = await read(sessionID).catch(() => null)
    const dir = info?.location?.directory
    const real = typeof dir === "string" ? await realpath(dir).catch(() => null) : null
    const other = real === null ? undefined : owners.get(ownerKey(real))
    if (!other || other === receiver) return
    let timer
    await Promise.race([other.settled?.(sessionID), new Promise((done) => { timer = setTimeout(done, deadline) })])
    clearTimeout(timer)
  }

  // A session below a bound root ended: the root may now be idle with nothing running, so it re-evaluates its label.
  // `created` is the end event's own time: a late delivery must not push the cutoff past a run that restarted since.
  // It is used only when it is within 5 minutes of now, so a different unit or clock can never hide the label.
  async function wakeRoot(sessionID, created) {
    const source = admit(sessionID)
    const received = Date.now()
    const at = typeof created === "number" && Math.abs(created - received) <= 5 * 60 * 1000 ? created : received
    if (parents.get(sessionID) === null || !await on()) return
    const root = await rootOf(sessionID)
    if (root && root !== sessionID && current(sessionID, source)) {
      await settledOwner(sessionID)
      await enqueue(root, (admitted) => {
        if (current(sessionID, source)) return evaluate(root, true, { id: sessionID, at }, admitted)
      }, admit(root, source.revision))
    }
  }

  // Requests are tracked only for roots bound in this copy's memory, so other sessions cost nothing. A reply removes only
  // an id it knows; the label clears when none is left and the session is still running, so a stray reply never
  // removes an idle session's WAITING.
  function request(sessionID, id, asked) {
    if (typeof sessionID !== "string" || typeof id !== "string" || !sessions.get(sessionID)?.task) return
    const open = pending.get(sessionID) ?? new Set()
    if (asked) {
      if (open.has(id) || open.size >= MAX_PENDING) return
      pending.set(sessionID, open.add(id))
      enqueue(sessionID, (admitted) => relabel(sessionID, true, admitted, { still: () => pending.get(sessionID)?.size > 0 }))
    } else if (open.delete(id) && !open.size) {
      pending.delete(sessionID)
      enqueue(sessionID, (admitted) => relabel(sessionID, false, admitted, {
        running: !hasShell(sessionID) && !activeShellGrace(sessionID), still: () => !pending.get(sessionID)?.size,
      }))
    }
  }

  // Sets or clears WAITING on the meter as it stands, with no git or gh read. Never while the task is fresh: before its
  // first meter (OpenCode titles a new session during its first turn) or when it was bound in the current turn.
  // `known` reuses the shell idle check's session read. `still()` rechecks state before the write.
  async function relabel(sessionID, waiting, admitted, { running: whileRunning = false, known, still = () => true } = {}) {
    if (!await on()) return
    const entry = sessions.get(sessionID), task = entry?.task
    if (!task || entry.silenced || (task.fresh && !sentTitles.has(task))) return
    const info = known ?? await read(sessionID)
    if (await owns(info) !== true || !current(sessionID, admitted) || sessions.get(sessionID) !== entry ||
        (whileRunning && !running(info.time)) || !still()) return
    const title = info.title ?? ""
    reconcileTitle(entry, title)
    if (shownCells(entry) === 5 && !task.finishing) {
      // A full meter kept for a running subagent waits for the turn end that finds no child running.
      if (!(await activity(sessionID)).children && current(sessionID, admitted) && sessions.get(sessionID) === entry)
        await retire(sessionID, entry, admitted)
      return
    }
    if (task.fresh) return
    if (!PREFIX.test(title)) { entry.silenced = true; await save(sessionID, entry, admitted); return }
    const next = compose(strip(title) || task.slug, shownCells(entry), waiting)
    if (next !== title && !await updateTitle(sessionID, entry, next, task.cells, admitted)) return
    if (!current(sessionID, admitted) || sessions.get(sessionID) !== entry || entry.task !== task) return
    sentTitles.delete(task)
    entry.last = next
    await save(sessionID, entry, admitted)
  }

  // Background work belongs to the root's current task, even when the shell runs in a different checkout.
  // An id that already exited is never tracked (a fast command can exit before the tool hook runs).
  function hasShell(root) {
    const entry = sessions.get(root)
    for (const shell of shells.values()) if (shell.root === root && (!shell.entry || shell.entry === entry)) return true
    return false
  }

  function track(shellID, root, owner = root) {
    if (exited.has(shellID) || deleted.has(root) || controller.signal.aborted) return false
    const entry = sessions.get(root), previous = shells.get(shellID)
    // A local tool result may arrive before the broadcast resolves its owning root.
    if (previous && (previous.entry || (!entry && previous.root === root))) return false
    const first = !hasShell(root)
    cancelShellGrace(root)
    shells.set(shellID, { root, entry, owner })
    if (shells.size > MAX_SHELLS) {
      // Unrelated broadcasts must not displace a bound task's shells.
      const unbound = [...shells].find(([, shell]) => !shell.entry || sessions.get(shell.root) !== shell.entry)
      shells.delete(unbound?.[0] ?? shells.keys().next().value)
    }
    return first
  }

  function cancelShellGrace(root) {
    clearTimeout(shellGraces.get(root)?.timer)
    shellGraces.delete(root)
  }

  function activeShellGrace(root) {
    const grace = shellGraces.get(root)
    return Boolean(grace && current(root, grace.admission))
  }

  async function shellRoot(sessionID) {
    if (sessions.has(sessionID)) return sessionID
    if (parents.get(sessionID) === null) return null
    // Before a bind, use cached ancestry only; a later idle snapshot can supply any missing shells.
    if (!sessions.size) return rootOf(sessionID, true)
    if (shellRoots.has(sessionID)) return shellRoots.get(sessionID)
    if (shellRoots.size >= MAX_SHELLS) return null
    const lookup = (async () => {
      const cached = await rootOf(sessionID, true)
      if (cached || !await on()) return cached
      return rootOf(sessionID)
    })().finally(() => shellRoots.delete(sessionID))
    shellRoots.set(sessionID, lookup)
    return lookup
  }

  function shellJob(info) {
    if (info?.kind !== "shell" || typeof info.shellID !== "string") return
    const { sessionID, shellID, status } = info
    if (status === "completed" || status === "error" || status === "cancelled") return shellExited(shellID)
    if (status !== "running" || typeof sessionID !== "string" || deleted.has(sessionID) || controller.signal.aborted ||
        exited.has(shellID) || shells.get(shellID)?.entry ||
        shellStarts.has(shellID) || shellStarts.size >= MAX_SHELLS) return
    const source = admit(sessionID)
    const revision = taskRevision
    const start = shellRoot(sessionID).then((root) => {
      const entry = sessions.get(root)
      if (!root || !current(sessionID, source) || entry?.silenced || (taskRevisions.get(entry) ?? 0) > revision ||
          !track(shellID, root, sessionID) || !entry?.task) return
      void enqueue(root, (admitted) => relabel(root, false, admitted, {
        still: () => sessions.get(root) === entry && hasShell(root) && !pending.get(root)?.size,
      }), admit(root, source.revision))
    }).catch(() => {}).finally(() => shellStarts.delete(shellID))
    // Record the start before ancestry resolves so it can veto a competing idle write.
    shellStarts.set(shellID, start)
  }

  async function shellTurnStarted(sessionID) {
    if (shellGraces.has(sessionID)) return cancelShellGrace(sessionID)
    if (!shellGraces.size || sessions.has(sessionID)) return
    const before = new Map(shellGraces)
    const root = await shellRoot(sessionID)
    if (!deleted.has(sessionID) && before.has(root) && before.get(root) === shellGraces.get(root)) cancelShellGrace(root)
  }

  // Wait outside the title queue. Retry the read if a competing title operation or an unresolved shell start
  // arrives before the write. Cold starts share one deadline so an unrelated lookup cannot strand the title.
  async function finishShellGrace(root, grace, still) {
    let timer, cutoff
    let expired = false
    const unresolved = () => expired ? [] : [...shellStarts].flatMap(([id, start]) => exited.has(id) ? [] : [start])
    try {
      while (still()) {
        const queued = chains.get(root)
        if (queued) {
          await queued
          continue
        }
        const starts = unresolved()
        if (starts.length) {
          cutoff ??= new Promise((done) => { timer = setTimeout(done, deadline, false) })
          expired = !await Promise.race([Promise.all(starts).then(() => true), cutoff])
          continue
        }
        const revision = grace.queued
        const info = await read(root)
        if (running(info.time) || !still()) return
        if (grace.queued !== revision || unresolved().length) continue
        let retry = false
        await enqueue(root, (admitted) => relabel(root, true, admitted, {
          known: info,
          still: () => {
            retry = grace.queued !== revision + 1 || unresolved().length > 0
            return !retry && still()
          },
        }), grace.admission)
        if (!retry) return
      }
    } finally { clearTimeout(timer) }
  }

  function shellExited(shellID) {
    if (typeof shellID !== "string") return
    exited.add(shellID)
    if (exited.size > MAX_SHELLS) exited.delete(exited.values().next().value)
    const shell = shells.get(shellID)
    if (!shells.delete(shellID)) return
    const { root, owner } = shell, entry = sessions.get(root)
    if (!entry?.task || (shell.entry && shell.entry !== entry)) return
    if (owner !== root && !deleted.has(owner)) {
      const owners = endedShellOwners.get(entry) ?? new Set()
      owners.delete(owner)
      owners.add(owner)
      if (owners.size > MAX_SHELLS) owners.delete(owners.values().next().value)
      endedShellOwners.set(entry, owners)
    }
    scheduleShellGrace(root, entry)
  }

  function sessionDeleted(sessionID) {
    if (deleted.has(sessionID)) return
    deleted.add(sessionID)
    if (deleted.size > MAX_GENERATIONS) deleted.delete(deleted.values().next().value)
    forget(sessionID)
    // A cancelled shell can start a turn just before deletion, and an in-flight idle check may still see it.
    for (const [root, entry] of sessions) {
      if (!endedShellOwners.get(entry)?.delete(sessionID) || hasShell(root)) continue
      cancelShellGrace(root)
      scheduleShellGrace(root, entry)
    }
  }

  function scheduleShellGrace(root, entry) {
    if (!entry.task || entry.silenced || hasShell(root) || activeShellGrace(root)) return
    const grace = { admission: admit(root), timer: null, queued: 0 }
    const sameGrace = () => shellGraces.get(root) === grace
    const still = () => sameGrace() && activeShellGrace(root) && sessions.get(root) === entry &&
      !hasShell(root) && !pending.get(root)?.size
    // Give OpenCode time to resume a turn with the shell result before showing an idle WAITING.
    grace.timer = setTimeout(async () => {
      try {
        if (!still() || !await on()) return
        const now = await activity(root)
        if (!now.children) await finishShellGrace(root, grace, still)
      } catch {} finally {
        if (sameGrace()) cancelShellGrace(root)
      }
    }, SHELL_EXIT_GRACE_MS)
    shellGraces.set(root, grace)
  }

  const validLocal = (facts) => facts.exists && !facts.errors.some(({ step }) => step === "status" || step === "diff")
  const nonDoc = (path) => !path.startsWith("docs/")
  const filePath = (path) => typeof path === "string" && !/[\0\\]/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  const planVersion = (task) => planVersions.get(task) ?? 0
  const progressState = (task, declared = null, confirmed = new Set()) => ({
    plan: task.plan, declared, confirmed, hints: new Set(), work: false, attempted: 1, queued: false,
    events: 0, reread: false, reload: false,
  })

  function rememberLocal(state, facts) {
    state.declared = facts.errors.some(({ step }) => step === "plan") ? null : new Set(facts.declared)
    state.confirmed = new Set(validLocal(facts) ? facts.changed.filter((path) => state.declared?.has(path)) : [])
    for (const path of state.hints) if (!state.declared?.has(path)) state.hints.delete(path)
  }

  function milestone(state) {
    const count = state.declared?.size ?? 0
    let done = state.confirmed.size
    for (const path of state.hints) if (!state.confirmed.has(path)) done++
    if (count && done === count) return 4
    if (count && done >= Math.ceil(count / 2)) return 3
    return state.work ? 2 : 1
  }

  // A snapshot is only a hint. Verify with the real checkout and the current plan, then preserve the actual label.
  function scheduleProgress(sessionID, entry, state, admitted) {
    const task = entry.task
    const live = () => current(sessionID, admitted) && sessions.get(sessionID) === entry && entry.task === task &&
      progress.get(task) === state && state.plan === task.plan && task.cells < 4 && !entry.silenced && !task.finishing
    const wanted = () => milestone(state) > Math.max(task.cells, state.attempted)
    if (state.queued || !live() || (!state.reload && !wanted())) return
    state.queued = true
    let observed
    enqueue(sessionID, async () => {
      if (!live() || !await on() || !live()) return
      observed = state.events
      if (state.reload) {
        const version = planVersion(task)
        state.reload = false
        const paths = await readPlanPaths(task.plan).catch(() => null)
        if (!live()) return
        if (planVersion(task) === version && paths) state.declared = new Set(paths)
      }
      if (!wanted()) return
      state.attempted = milestone(state)
      const version = planVersion(task)
      const facts = await readFacts({ top: task.top, localOnly: true, run })
      if (!live() || !validLocal(facts)) return
      const info = await read(sessionID)
      if (await owns(info) !== true || !live()) return
      const title = info.title ?? "", prefix = title.match(PREFIX)?.[0]
      if (!ours(title) || !prefix) return
      reconcileTitle(entry, title)
      const declared = planVersion(task) === version && state.declared ? [...state.declared] : []
      const cells = cellsFor({ ...facts, declared })
      if (cells <= task.cells) return
      const followed = (entry.items ?? []).some(item => item.cells > 0)
      const shown = followed ? Math.max(shownCells(entry), combine({ cells, branch: task.remembered ?? task.seen ?? null,
        counted: entry.counted ?? true }, entry.items)) : cells
      const next = compose(strip(title) || task.slug, shown, prefix.endsWith("WAITING · "))
      if (next !== title && !await updateTitle(sessionID, entry, next, cells, admitted)) return
      if (!live()) return
      sentTitles.delete(task)
      task.cells = cells
      if (followed) entry.shown = shown
      entry.last = next
      await save(sessionID, entry, admitted)
    }, admitted).then(() => {
      state.queued = false
      if (observed !== undefined && state.events !== observed && live() && (state.reload || wanted())) {
        scheduleProgress(sessionID, entry, state, admitted)
      }
    })
  }

  function stepProgress(event, sessionID) {
    const { files } = event.data, directory = event.location?.directory
    if (!Array.isArray(files) || !files.length || typeof directory !== "string") return
    const top = reals.get(directory) ?? directory
    const source = admit(sessionID)
    const candidate = (entry) => {
      const task = entry?.task
      if (!task || entry.silenced || task.finishing || task.cells >= 4 || task.top !== top) return null
      const planPath = task.plan && relative(top, task.plan)
      const edited = planPath && files.includes(planPath)
      const state = progress.get(task)
      if (!edited && (task.fresh || !state || state.plan !== task.plan)) return null
      return { task, state, plan: task.plan, planPath, edited }
    }
    const accept = (root, entry, match, admitted) => {
      const { task, state, plan, planPath, edited } = match
      if (!current(sessionID, source) || !current(root, admitted) || sessions.get(root) !== entry ||
          entry.task !== task || task.plan !== plan) return
      if (edited) planVersions.set(task, planVersion(task) + 1)
      if (!state || task.fresh || progress.get(task) !== state || state.plan !== plan) return
      state.events++
      if (edited) {
        state.declared = null
        state.confirmed = new Set()
        state.hints.clear()
        state.reload = !state.reread
        state.reread = true
      }
      for (const path of files) {
        if (!filePath(path) || path === planPath) continue
        if (nonDoc(path)) state.work = true
        if (state.declared?.has(path)) state.hints.add(path)
      }
      scheduleProgress(root, entry, state, admitted)
    }
    const own = sessions.get(sessionID)
    if (own) {
      const match = candidate(own)
      if (match) accept(sessionID, own, match, source)
      return
    }
    if (parents.get(sessionID) === null) return
    const candidates = new Map()
    for (const [root, entry] of sessions) {
      const match = candidate(entry)
      if (match) candidates.set(root, [entry, match, admit(root, source.revision)])
    }
    if (candidates.size) void rootOf(sessionID).then((root) => {
      const match = candidates.get(root)
      if (match) accept(root, ...match)
    }).catch(() => {})
  }

  function resetProgress(sessionID) {
    const task = sessions.get(sessionID)?.task, state = progress.get(task)
    if (state) progress.set(task, progressState(task, state.declared, state.confirmed))
  }

  // Where a folder sits, for the main checkout `gitWorkflow` names. Only checkouts of that repository are cached.
  const places = new Map()
  async function placeFor(dir) {
    if (typeof dir !== "string") return { kind: "other", top: null, home: null }
    let main = null
    try { main = (await gitWorkflow.inspect())?.project ?? null } catch {}
    if (typeof main !== "string") return { kind: "other", top: null, home: null }
    const key = JSON.stringify([main, dir])
    if (places.has(key)) return places.get(key)
    const [place, home] = await Promise.all([placeOf({ dir, main, run }), realpath(main).catch(() => null)])
    const found = { ...place, home }
    if (place.kind !== "other") {
      places.set(key, found)
      if (places.size > 256) places.delete(places.keys().next().value)
    }
    return found
  }

  // The topic a move-bound task starts with: the title's own text, or the worktree folder's name as a placeholder a
  // later spec or plan slug replaces.
  function moveTopic(title, top) {
    const kept = strip(title)
    if (kept.trim() && !DEFAULT_TITLE.test(kept)) return { slug: kept }
    const name = basename(top).slice(0, 200) || "Development"
    return { slug: name, placeholder: name }
  }

  // Compares the root session's checkout with the one its task last saw (`task.at`) and applies the move rules. A move
  // event passes `event` (and the folder it left, for a task saved before `at` existed); turn boundaries call it only
  // for a session with a task, so a session that merely starts in a worktree is not bound.
  async function locate(sessionID, admitted, { from = null, event = false } = {}) {
    if (!event && (sessions.has(sessionID) ? !sessions.get(sessionID).task : checked.has(sessionID))) return
    if (!await on() || !current(sessionID, admitted)) return
    const info = await read(sessionID)
    if (!current(sessionID, admitted)) return
    // On a move every copy reads once; only the owner loads, so the others keep no cached answer that would hide a
    // later move into their folder. A turn boundary loads either way, as `evaluate` would.
    if (event && await owns(info) !== true) return
    await load(sessionID, admitted, info)
    if (!current(sessionID, admitted) || typeof info?.parentID === "string" || await owns(info) !== true) return
    let entry = sessions.get(sessionID)
    const task = entry?.task ?? null
    if (!task && !event) return
    const live = () => current(sessionID, admitted) && sessions.get(sessionID) === entry && (entry?.task ?? null) === task
    const place = await placeFor(info.location?.directory)
    if (!live() || place.kind === "other") return
    let previous = task?.at ?? null
    if (task && previous === null && typeof from === "string") previous = (await placeFor(from)).top
    if (!live()) return
    const moved = event ? previous !== place.top : previous !== null && previous !== place.top
    if (place.kind === "worktree" && moved && task?.top !== place.top) {
      const title = info.title ?? ""
      const rebase = (path) => typeof path === "string" && path.startsWith(`${task.top}/`) ? place.top + path.slice(task.top.length) : null
      const carry = task && task.top === place.home && (task.spec || task.plan)
      const common = { top: place.top, cells: 1, fresh: true, moved: true, at: place.top, finishing: false, remembered: null,
        seen: null, bound: Date.now() }
      const next = carry
        ? { ...(task.kind === "work" && { kind: "work" }), spec: rebase(task.spec), plan: rebase(task.plan), slug: task.slug, ...common }
        : { kind: "work", spec: null, plan: null, ...moveTopic(title, place.top), ...common }
      cancelShellGrace(sessionID)
      retired.delete(sessionID)
      attempts.delete(sessionID)
      const replaced = entry
      entry = { task: next, last: null, silenced: false, diag: null, items: [], shown: null }
      if (replaced) taskRevisions.set(entry, ++taskRevision)
      keep(sessionID, entry)
      await save(sessionID, entry, admitted)
      if (DEFAULT_TITLE.test(title)) return
      const fresh = () => current(sessionID, admitted) && sessions.get(sessionID) === entry && entry.task === next
      const text = compose(strip(title) || next.slug, 1, pending.get(sessionID)?.size > 0 || !running(info.time))
      if (!fresh() || (text !== title && !await updateTitle(sessionID, entry, text, 1, admitted)) || !fresh()) return
      sentTitles.delete(next)
      next.fresh = false
      entry.last = text
      return save(sessionID, entry, admitted)
    }
    if (!task) return
    // Back in the main checkout from the task's worktree: the task finishes once that worktree is gone.
    if (place.kind === "main" && moved && task.top !== place.home && !task.finishing) {
      task.finishing = true
      task.at = place.top
      await save(sessionID, entry, admitted)
      if (live()) await finish(sessionID, entry, admitted)
      return
    }
    const resumed = place.kind === "worktree" && task.top === place.top && task.finishing
    if (task.at === place.top && !resumed) return
    task.at = place.top
    task.finishing &&= !resumed
    // At a turn boundary the evaluation that follows saves it; a move event has no such save.
    if (event || resumed) await save(sessionID, entry, admitted)
  }

  // A finishing task whose worktree is gone (only ENOENT counts) shows 5/5 and retires; a title that is silenced or
  // lost the meter is left as it is. Makes no git or gh read. True when it retired the session.
  async function finish(sessionID, entry, admitted) {
    const task = entry?.task
    if (!task?.finishing || !await on()) return false
    const live = () => current(sessionID, admitted) && sessions.get(sessionID) === entry && entry.task === task
    const gone = await stat(task.top).then(() => false, (error) => error?.code === "ENOENT")
    if (!gone || !live()) return false
    const info = await read(sessionID)
    if (typeof info?.parentID === "string" || await owns(info) !== true || !live()) return false
    const title = info.title ?? ""
    reconcileTitle(entry, title)
    if (!entry.silenced && !(entry.last !== null && !PREFIX.test(title))) {
      const next = compose(strip(title) || task.slug, 5, false)
      if (next !== title && !await updateTitle(sessionID, entry, next, 5, admitted)) return false
      if (!live()) return false
    }
    await retire(sessionID, entry, admitted)
    return true
  }

  async function evaluate(sessionID, ended, fromChild, admitted) {
    if (!sessions.has(sessionID)) {
      if (checked.has(sessionID) || !await on()) return
      await load(sessionID, admitted)
    }
    const entry = sessions.get(sessionID)
    let task = entry?.task
    if (!task && !(ended && entry?.creation) || entry.silenced || (!ended && task.fresh && !sentTitles.has(task)) || !await on()) return
    if (fromChild) {
      const now = await activity(sessionID, { ended: fromChild, withSelf: true })
      if (now.children || now.self) return
    }
    const state = progress.get(task), version = planVersion(task)
    let diag = entry.diag, facts, proof, workflow = null
    const updates = {}
    const items = () => entry.items ?? []
    if (ended && !task?.finishing && (task?.kind !== "work" || task.plan || task.proof || items().some(needsRead))) {
      workflow = await gitWorkflow.inspect()
      const { state, project = null, worktree_cleanup } = workflow
      const target = task ?? entry.creation
      // A delivery from this checkout is verified through the items below. A spec or plan task's older branch lookup
      // checks neither the head nor the repository, so it stays only for branches with no item. A work task's proof
      // check verifies both, so it still runs while its item has found no PR.
      const followed = task ? items().filter(item => item.top === target.top &&
        (task.kind !== "work" || item.number !== null || item.pending)).map(item => item.branch) : []
      facts = await readFacts({ top: target.top, plan: target.plan, remembered: target.remembered, seen: target.seen,
        bound: target.bound, fallback: project ?? target.top, proof: task && task.kind !== "work" ? undefined : target.proof ?? null,
        followed, run })
      if (!task) {
        if (!current(sessionID, admitted) || sessions.get(sessionID) !== entry) return
        if (!facts.pr) {
          if (!facts.errors.some(error => ["status", "pr"].includes(error.step))) {
            delete entry.creation
            await save(sessionID, entry, admitted)
            if (sessions.get(sessionID) === entry) sessions.delete(sessionID)
          }
          return
        }
        task = workEntry(target.top, {}, target.proof.branch).task
        task.proof = target.proof
        entry.task = task
        delete entry.creation
      }
      if (task.kind === "work") {
        if (facts.pr) updates.proof = { ...task.proof, pinnedNumber: facts.pr.number }
        else if (facts.branch && task.proof && facts.branch !== task.proof.branch)
          Object.assign(updates, { proof: undefined, remembered: null, seen: null })
      }
      const clip = (value) => typeof value === "string" ? value.slice(0, 200) : null
      if (facts.head && facts.head === facts.branch) updates.remembered = facts.head
      // The branch seen here lets the PR be found once the checkout is removed or detached, even if it was never pushed
      // from this session; it is looked up only then, so an unpushed checkout still makes no gh call.
      if (facts.branch && facts.branch !== facts.base.replace(/^origin\//, "")) updates.seen = clip(facts.branch)
      diag = { instance, exists: facts.exists, branch: clip(facts.branch), upstream: facts.upstream, head: clip(facts.head),
        pr: PR_STATES.includes(facts.pr?.state) ? facts.pr.state : null, declared: facts.declared.length,
        done: facts.declared.filter((path) => facts.changed.includes(path)).length, errors: facts.errors }
      const pr = facts.pr && { state: facts.pr.state, title: typeof facts.pr.title === "string" ? facts.pr.title : "" }
      proof = { ...facts, pr, cleanupOn: state === "on" && worktree_cleanup === true, primary: task.top === project }
    }
    if (ended && !task?.finishing && items().some(needsRead)) {
      workflow ??= await gitWorkflow.inspect()
      const result = await refreshItems(items(), workflow)
      if (!current(sessionID, admitted) || sessions.get(sessionID) !== entry) return
      entry.items = result.items
      // A newly joined PR may lower the meter; clearing the shown value now keeps that even if this evaluation stops.
      if (result.joined) entry.shown = null
      for (const code of result.errors) diag = withError(diag, code)
    }
    if (entry.capped && diag) { diag = withError(diag, "cap"); delete entry.capped }
    const busy = ended ? await activity(sessionID, { ended: fromChild, withSelf: Boolean(fromChild) }) : null
    const info = await read(sessionID)
    if ((fromChild && busy.self) || await owns(info) !== true || !current(sessionID, admitted) ||
        sessions.get(sessionID) !== entry || entry.task !== task) return
    const title = info.title ?? ""
    reconcileTitle(entry, title)
    if (!ended && task.fresh) return
    const samePlan = planVersion(task) === version
    const own = proof ? Math.max(task.cells, cellsFor({ ...proof, declared: samePlan ? proof.declared : [] })) : task.cells
    // One meter for every PR this session follows. The task's own checkout stops counting once a PR is followed
    // elsewhere and the checkout holds no code of its own (planning in the primary checkout, or docs only).
    const branch = facts?.branch ?? task.remembered ?? task.seen ?? task.proof?.branch ?? null
    const followed = items().filter(item => item.cells > 0)
    // A checkout with its own verified PR (an older record's check) always counts; a failed read keeps the last answer.
    const readable = facts && facts.exists && !facts.errors.some(error => ["status", "diff"].includes(error.step))
    if (facts && (facts.pr || readable || task.top === (workflow?.project ?? null)))
      entry.counted = !(!facts.pr && followed.length && !followed.some(item => item.branch === branch) &&
        (task.top === (workflow?.project ?? null) || !facts.changed.some(path => !path.startsWith("docs/"))))
    const combined = followed.length ? combine({ cells: own, branch, counted: entry.counted ?? true }, items()) : own
    // The shown meter only drops when a PR joins (which clears `shown`), never when one closes.
    const cells = entry.shown == null ? combined : Math.max(entry.shown, combined)
    // A running subagent may still deliver: a full meter keeps its record until a check finds no child running.
    const hold = cells === 5 && (busy ?? await activity(sessionID)).children
    if (!current(sessionID, admitted) || sessions.get(sessionID) !== entry || entry.task !== task) return
    const reset = task.fresh && typeof task.resetFrom === "string"
    const renamed = reset && title !== task.resetFrom && !firstMeterOf(task, title)
    if (renamed || (entry.last !== null && !PREFIX.test(title))) {
      if (cells === 5 && task.kind !== "work" && !hold) await retire(sessionID, entry, admitted)
      else {
        Object.assign(task, updates)
        entry.diag = diag
        entry.silenced = true
        await save(sessionID, entry, admitted)
      }
      return
    }
    const kept = strip(title)
    const fallback = !kept.trim() || DEFAULT_TITLE.test(kept)
    const placeholder = typeof task.placeholder === "string" && kept === task.placeholder
    const topic = fallback || placeholder || (reset && task.kind !== "work") ? task.slug : kept
    if (task.kind === "work") {
      if ((fallback || placeholder) && !task.spec && !task.plan) task.placeholder = topic
      else delete task.placeholder
    }
    const waiting = pending.get(sessionID)?.size > 0 ||
      (ended && !busy.children && !hasShell(sessionID) && !activeShellGrace(sessionID))
    const next = compose(topic, cells, cells < 5 && waiting)
    if (next !== title && !await updateTitle(sessionID, entry, next, own, admitted)) return
    if (!current(sessionID, admitted) || sessions.get(sessionID) !== entry || entry.task !== task) return
    sentTitles.delete(task)
    if (cells === 5 && !hold) { await retire(sessionID, entry, admitted); return }
    Object.assign(task, updates, { cells: own, fresh: false })
    entry.shown = followed.length || entry.shown != null ? cells : null
    entry.diag = diag
    delete task.resetFrom
    entry.last = next
    if (facts && own < 4 && progress.get(task) === state && samePlan && planVersion(task) === version) {
      const nextState = state ?? progressState(task)
      rememberLocal(nextState, facts)
      progress.set(task, nextState)
    }
    await save(sessionID, entry, admitted)
  }

  try {
    const stream = await ctx.event.subscribe({ types: TYPES, signal: controller.signal })
    await ctx.tool.hook("execute.after", async (event) => {
      try {
        // A message the native hooks see is never ingested again from the session's rows.
        for (const id of [event.messageID, event.assistantMessageID]) if (typeof id === "string" && id) addBounded(nativeMessages, id)
        if (event.status !== "completed" || typeof event.sessionID !== "string") return
        const input = event.input, metadata = event.result?.metadata
        if (SHELLS.has(event.tool) && typeof metadata?.shellID === "string" && metadata.status === "running" &&
            !shells.has(metadata.shellID)) track(metadata.shellID, event.sessionID)
        if (!sessions.has(event.sessionID) && !retired.has(event.sessionID) && ["write", "patch", "edit"].includes(event.tool))
          evidence.after(event, where, admit(event.sessionID))
        if (event.tool === "write") {
          if (typeof input?.path === "string" && ARTIFACT.test(input.path)) await enqueue(event.sessionID, (admitted) => route(event.sessionID, input.path, admitted))
        } else if (event.tool === "patch") {
          const added = patchArtifacts(metadata?.files)
          if (added) await enqueue(event.sessionID, (admitted) => route(event.sessionID, added.file, admitted, added.plan))
        } else if (SHELLS.has(event.tool) && typeof input?.command === "string") {
          const legacy = classify(input.command).some(({ kind }) => RECORDING.has(kind))
          const exits = [metadata?.exit, metadata?.exitCode, event.exitCode, event.metadata?.exit].filter(code => code !== undefined)
          const dir = input.workdir ?? input.cwd ?? where
          const actions = (exits.length && exits.every(code => code === 0) && !input.background && !metadata?.shellID &&
            metadata?.status !== "running" && typeof dir === "string" && dir && !(input.workdir && input.cwd && input.workdir !== input.cwd) &&
            titleActions(input.command)) || []
          for (const action of actions) {
            action.cwd = resolve(where, dir, action.dir ?? ".")
            if (action.kind === "pr_create") action.created = createdPull(event.result)
          }
          // In order: a chained push and create must be recorded before its merge.
          for (const action of actions) await enqueue(event.sessionID, admitted => record(event.sessionID, admitted, action, legacy))
          if (!actions.length && legacy) await enqueue(event.sessionID, admitted => record(event.sessionID, admitted, null, legacy))
        }
      } catch {}
    })
    // Older hosts may lack job broadcasts. Their idle snapshot already lists the root's descendant shells.
    try {
      await ctx.session.hook?.("experimental.idle", ({ sessionID, background }) => {
        if (!sessions.get(sessionID)?.task || !Array.isArray(background)) return
        for (const job of background) {
          if (job?.kind === "shell" && typeof job.shellID === "string") track(job.shellID, sessionID, job.sessionID)
        }
      })
    } catch {}
    // Settings are saved at the checkout root, which several location copies may share.
    let preferenceRoot
    try { if (where) ({ root: preferenceRoot, source } = await settings.inspect()) } catch {}
    if (typeof preferenceRoot === "string" && isAbsolute(preferenceRoot)) {
      if (!registry.has(preferenceRoot)) registry.set(preferenceRoot, preference)
      preference = registry.get(preferenceRoot)
      preference.copies++
      leave = () => {
        leave = () => {}
        if (--preference.copies === 0) registry.delete(preferenceRoot)
      }
    }
    if (project && here) owners.set(ownerKey(here), receiver)
    ;(async () => {
      try {
        for await (const event of stream) {
          if (REQUESTS[event?.type]) { request(...REQUESTS[event.type](event.data)); continue }
          if (event?.type === JOB) { shellJob(event.data?.info); continue }
          if (event?.type === "shell.exited") { shellExited(event.data?.id); continue }
          const sessionID = event?.data?.sessionID
          if (typeof sessionID !== "string") continue
          if (event.type === "session.deleted") { sessionDeleted(sessionID); continue }
          if (deleted.has(sessionID)) continue
          if (event.type === STEP) {
            stepProgress(event, sessionID)
            evidence.take(event, (paths, admitted) => enqueue(sessionID, () => forward(sessionID, here, { paths }, admitted), admitted))
          }
          else if (TOOL_EVENTS.has(event.type)) liveToolEvent(event, sessionID)
          else if (event.type === "session.moved") {
            forget(sessionID)
            const from = event.location?.directory
            enqueue(sessionID, (admitted) => locate(sessionID, admitted, { from: typeof from === "string" ? from : null, event: true }))
          }
          else if (TURNS.includes(event.type)) {
            if (event.type === TURNS[0]) {
              boundary(sessionID)
              // A session can switch between native and AGY models between turns, so its provider is read again.
              providers.delete(sessionID)
              shellTurnStarted(sessionID).catch(() => {})
            }
            // A blocking request cannot outlive its session's own turn boundary; this also drops a missed reply.
            pending.delete(sessionID)
            liveTools.delete(sessionID)
            resetProgress(sessionID)
            evidence.forget(sessionID)
            const turnJob = enqueue(sessionID, async admitted => {
              const ended = event.type !== TURNS[0]
              if (!ended) retired.delete(sessionID)
              if (ended) await ingestAgyTurn(sessionID, admitted)
              const batch = attempts.get(sessionID)
              if (ended && batch?.paths.size && !batch.mixed && current(sessionID, batch.admitted))
                await acceptWork(sessionID, batch.top, batch.paths, batch.admitted, true)
              attempts.delete(sessionID)
              await locate(sessionID, admitted)
              if (await finish(sessionID, sessions.get(sessionID), admitted)) return
              await evaluate(sessionID, ended, null, admitted)
            })
            // After the turn's own job, so a same-folder subagent's ingestion has finished before the root is evaluated.
            if (event.type !== TURNS[0]) {
              turnJob.then(() => { if (!sessions.has(sessionID)) return wakeRoot(sessionID, event.created) }).catch(() => {})
            }
          }
        }
      } catch {}
    })()
  } catch { close(); return unavailable }
  return { registered: true, close, beginRun, preferenceSaved(enabled) {
    if (typeof enabled === "boolean" && !controller.signal.aborted) {
      preference.revision++
      evidence.clear(); attempts.clear()
      if (!enabled) for (const id of shellGraces.keys()) cancelShellGrace(id)
    }
  } }
}
