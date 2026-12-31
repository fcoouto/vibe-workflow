// The `vibe-workflow` RPC: `select` and `rate` for a worker with no session. The service registers it once per
// location; each registration is independent. Shape verified on OpenCode 2.6.7: `ctx.rpc.register(def, handlers)`
// takes a plain object { id, methods: { name: { input, output, errors } }, events }, and a handler gets
// (input, context) with `context.signal` and returns an object matching `output`.
import { randomBytes } from "node:crypto"
import { readGate } from "./headless-gate.js"

export const HEADLESS_DEADLINE_MS = 20000
// The runner's request limit, as in index.js.
const MAX_BYTES = 65536
const BUCKET = "headless"
const PAID = ["api", "aggregator"]

// OpenCode 2.6.7 imports a plain JSON Schema with `pattern` refused, and a plugin cannot change that, so the schemas
// the host sees carry no pattern; the handlers check session_id, pick_id and the request (with its patterns) themselves.
const SESSION_ID = { type: "string", minLength: 4, maxLength: 256 }
const SESSION_ID_RE = /^ses[A-Za-z0-9_]{1,253}$/
const PICK_ID_RE = /^[0-9a-f]{16}$/
const OUTPUT = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"],
  additionalProperties: false }
// A copy of the schema without `pattern`, so the host can import it.
const withoutPatterns = (node) => Array.isArray(node) ? node.map(withoutPatterns)
  : node !== null && typeof node === "object"
    ? Object.fromEntries(Object.entries(node).filter(([key]) => key !== "pattern")
      .map(([key, value]) => [key, key === "properties" ? Object.fromEntries(Object.entries(value)
        .map(([name, schema]) => [name, withoutPatterns(schema)])) : withoutPatterns(value)]))
    : node
const method = (request) => ({
  input: { type: "object", properties: { request: withoutPatterns(request), session_id: SESSION_ID }, required: ["request"],
    additionalProperties: false },
  output: OUTPUT, errors: {},
})
// `schemas` carries the endpoint's request schemas; without them any object passes the host's check.
export const rpcDefinition = (schemas = {}) => ({ id: "vibe-workflow", methods: {
  select: method(schemas.select ?? { type: "object" }), rate: method(schemas.rate ?? { type: "object" }) }, events: {} })
export const HEADLESS_RPC = rpcDefinition()

const reply = (answer) => ({ answer: JSON.stringify(answer) })
// The caller's finish() already made the text.
const text = (answer) => ({ answer })
const DISABLED = { state: "no_selection", reason: "headless_disabled" }
const TIMEOUT = { state: "failed", reason: "timeout" }
const UNAVAILABLE = { state: "failed", reason: "service_unavailable" }
const ignored = (reason) => ({ state: "ignored", reason })
// The loopback endpoint and the launcher answer an invalid request this way.
const INVALID = { state: "refused", reason: "invalid_request" }
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

export async function registerHeadlessRpc(ctx, deps) {
  if (typeof ctx?.rpc?.register !== "function") return null
  // Without the endpoint's schemas and its request check the handlers cannot vet input: register nothing.
  if (!isObject(deps?.schemas) || !isObject(deps.schemas.select) || !isObject(deps.schemas.rate)
    || typeof deps.checkRequest !== "function") return null
  const deadlineMs = deps.deadlineMs ?? HEADLESS_DEADLINE_MS
  const active = new Set()
  let closed = false
  // Clears queued and not yet finished: nothing is returned or rated from the store meanwhile.
  const clearing = new Set()
  const clear = () => {
    const pending = Promise.resolve().then(() => deps.picks.clear()).catch(() => false)
    clearing.add(pending)
    pending.finally(() => clearing.delete(pending))
  }
  const settled = () => Promise.all([...clearing])
  // Bucket picks being rated now or already rated: one vote each, even for two ratings that run together.
  const claimed = new Set()
  const hashOf = (sessionID) => deps.sessionHash(sessionID)
  // The confirmed session's ID, or null when none was given or the host does not know it.
  async function confirmed(sessionID) {
    if (typeof sessionID !== "string") return null
    try { return (await deps.sessionExists(sessionID)) ? sessionID : null } catch { return null }
  }

  // Runs `work(signal)` under the handler deadline; the signal aborts at the deadline, on close and on the host's own.
  async function guarded(context, work) {
    if (closed) return reply(UNAVAILABLE)
    const control = new AbortController()
    active.add(control)
    let timer, onAbort
    const expired = new Promise((resolve) => {
      const stop = () => { control.abort(); resolve(reply(closed ? UNAVAILABLE : TIMEOUT)) }
      timer = setTimeout(stop, deadlineMs)
      onAbort = stop
      // close() aborts the control, which ends this wait too.
      control.signal.addEventListener("abort", stop, { once: true })
      if (context?.signal?.aborted) stop()
      else context?.signal?.addEventListener("abort", stop, { once: true })
    })
    try {
      return await Promise.race([work(control.signal).catch(() => reply(UNAVAILABLE)), expired])
    } finally {
      clearTimeout(timer)
      context?.signal?.removeEventListener("abort", onAbort)
      active.delete(control)
    }
  }

  const fits = (body, entries) => {
    const size = (count) => Buffer.byteLength(JSON.stringify(body(entries.slice(0, count))))
    if (size(entries.length) <= MAX_BYTES) return entries
    if (size(0) > MAX_BYTES) return []
    let low = 0, high = entries.length - 1
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (size(middle) <= MAX_BYTES) low = middle
      else high = middle - 1
    }
    return entries.slice(0, low)
  }
  // Request, session ID and (for rate) pick ID all pass before any storage or session lookup.
  const valid = (route, input) => isObject(input) && deps.checkRequest(deps.schemas[route], input.request)
    && (input.session_id === undefined || (typeof input.session_id === "string" && SESSION_ID_RE.test(input.session_id)))
    && (route !== "rate" || (typeof input.request.pick_id === "string" && PICK_ID_RE.test(input.request.pick_id)))

  async function select({ request, session_id: sessionID }, signal) {
    const gate = await readGate(deps.stateDir)
    if (!gate.enabled) { clear(); return reply(DISABLED) }
    await settled()
    if (signal.aborted) return reply(TIMEOUT)
    const paidOnly = gate.paid_tiers === "only"
    // Google's API counts only where every sign-in is pay per use, as in runtime/selection/headless.py.
    const routes = (tier, provider, id) => (paidOnly || tier === "subscription" || provider !== "google") && deps.routable[tier](provider, id)
    const accepts = (provider, id) => (paidOnly ? PAID : ["subscription", ...PAID]).some((tier) => routes(tier, provider, id))
    const { models: _ignored, needs_images: needsImages, ...own } = request ?? {}
    const images = needsImages === true
    let list = await deps.models({ signal, wait: false, routable: accepts, images })
    if (signal.aborted) return reply(TIMEOUT)
    const part = (tier) => list.filter((entry) => routes(tier, entry.provider, entry.id))
    let subscription = paidOnly ? [] : part("subscription")
    // A failed or empty list never opens a paid pass.
    if (!(paidOnly ? list : subscription).length) return text(await deps.finish(deps.noModels(), null))
    const included = own.constraints?.included_models
    const body = (entries) => ({ ...own, models: included ? entries : entries.map(({ name, ...entry }) => entry) })
    await deps.settle?.(signal)
    // Resolves to { answer, trimmed }, null at an abort, or undefined with nothing to send.
    const pass = async (flags, entries) => {
      if (signal.aborted) return null
      const sent = fits(body, entries)
      if (!sent.length) return undefined
      const answer = await deps.run(body(sent), { signal, flags })
      return signal.aborted ? null : { answer, trimmed: sent.length < entries.length }
    }
    // Resolves to the first paid answer that is selected, else `answer` as it was; null at an abort.
    const paid = async (answer, flags = []) => {
      for (const tier of PAID) {
        const next = await pass(["--headless", "--metered", tier, ...flags], part(tier))
        if (next === null) return null
        if (next === undefined) continue
        deps.background?.(next.answer.refresh, next.answer.usage_refresh, signal)
        if (next.answer.state === "selected") return next.answer
        // "Not on this list" says less than a reason about the model itself.
        if (!answer || paidOnly && ["model_not_found", "no_models"].includes(answer.reason)) answer = next.answer
      }
      return answer ?? deps.noModels()
    }
    // Only an untrimmed subscription pass may open a paid one: what was cut off could still hold a live route.
    const first = await pass(["--headless"], subscription) // nothing to send when every sign-in is pay per use
    if (first === null) return reply(TIMEOUT)
    let answer = first?.answer ?? deps.noModels()
    let eligible = answer.paid_eligible === true && first?.trimmed !== true
    if (first) deps.background?.(answer.refresh, answer.usage_refresh, signal)
    if (!paidOnly && answer.state === "no_selection" && gate.paid_tiers && eligible) {
      // The first list did not wait for the AGY models. Before any paid pass, list again with the bounded wait and
      // run pass 1 on that list; the gate stays shut when AGY's status is not a settled answer for that list.
      const again = await deps.models({ signal, routable: accepts, images })
      if (signal.aborted) return reply(TIMEOUT)
      const second = again.length ? again.filter((entry) => deps.routable.subscription(entry.provider, entry.id)) : []
      eligible = false
      if (second.length) {
        list = again
        subscription = second
        const rerun = await pass(["--headless"], subscription)
        if (rerun === null) return reply(TIMEOUT)
        if (rerun) {
          answer = rerun.answer
          deps.background?.(answer.refresh, answer.usage_refresh, signal)
          let settled = false
          try { settled = (await deps.agySettled?.(list, signal)) === true } catch {}
          if (signal.aborted) return reply(TIMEOUT)
          eligible = settled && rerun.trimmed !== true && answer.state === "no_selection" && answer.paid_eligible === true
        }
      }
    }
    // A failed or empty paid pass leaves the subscription answer, with its excluded list and retry time.
    if (paidOnly) answer = await paid(null, ["--paid-only"])
    else if (answer.state === "no_selection" && gate.paid_tiers && eligible) answer = await paid(answer)
    if (answer === null) return reply(TIMEOUT)
    const { refresh: _refresh, usage_refresh: _usage, paid_eligible: _eligible, ...rest } = answer
    let fields = null
    if (rest.state === "selected") {
      const pickID = randomBytes(8).toString("hex")
      const session = await confirmed(sessionID)
      // A clear queued while this select ran forgets what it would store: the gate has read as off.
      if (signal.aborted) return reply(TIMEOUT)
      if (clearing.size) return reply(DISABLED)
      const refs = deps.pickRefs(rest)
      const sized = deps.SIZE_GROUPS.includes(rest.size_group)
      try { await deps.picks.put(pickID, { v: 1, s: hashOf(session ?? BUCKET), t: Date.now(), work_kind: own.work_kind,
        size_group: sized ? rest.size_group : null, rateable: sized && rest.below_level !== true && refs.size > 0,
        refs: [...refs], ...(own.area !== undefined && { area: own.area }) }) } catch {}
      if (clearing.size) return reply(DISABLED)
      fields = { pick_id: pickID }
    }
    return text(await deps.finish(rest, fields))
  }

  async function rate({ request, session_id: sessionID }, signal) {
    const gate = await readGate(deps.stateDir)
    if (!gate.enabled) { clear(); return reply(ignored("headless_disabled")) }
    const pickID = request.pick_id
    const unknown = () => reply(ignored("unknown_pick"))
    if (clearing.size) return unknown()
    const session = await confirmed(sessionID)
    const pick = await deps.picks.get(pickID)
    // A clear queued during the lookup forgets this pick.
    if (clearing.size || signal.aborted) return unknown()
    if (!pick || (pick.s !== hashOf(BUCKET) && pick.s !== (session === null ? null : hashOf(session)))) return unknown()
    // An expired pick never gets here: the store reads it as missing, so it answers unknown_pick above.
    if (!pick.rateable) return reply(ignored("not_rateable"))
    const ref = typeof request.model_ref === "string" ? pick.refs.get(request.model_ref.split("#")[0]) : undefined
    if (!ref) return reply({ state: "refused", reason: "not_offered" })
    const bucket = pick.s === hashOf(BUCKET)
    // One vote per bucket pick: a second rating, even from another session, finds it taken.
    if (bucket && claimed.has(pickID)) return unknown()
    const { key, creator, family } = ref.catalog_id
    // The worker rates as a program, and the session it passes is the rated model's own run: no rater.
    const card = { v: 1, rated: { key, creator, family }, rater_entry: null, rater_model: null,
      work_kind: pick.work_kind, size_group: pick.size_group, rating: request.rating,
      ...(pick.area !== undefined && { area: pick.area }),
      // With no session, each pick is a job of its own; one shared session would let a program rate a model only once.
      session: hashOf(session ?? `${BUCKET}/${pickID}`),
      ...(typeof request.comment === "string" && { comment: request.comment }) }
    if (bucket) claimed.add(pickID)
    let result
    try {
      result = await deps.feedback(card, { signal })
    } catch (error) {
      claimed.delete(pickID)
      throw error
    }
    if (bucket && result?.state === "recorded") {
      // Consumed: remove it so no other session can rate it again.
      try { await deps.picks.remove(pickID) } catch {}
    }
    if (bucket) claimed.delete(pickID)
    return reply(result)
  }

  const handlers = {
    select: (input, context) => valid("select", input) ? guarded(context, (signal) => select(input, signal))
      : Promise.resolve(reply(INVALID)),
    rate: (input, context) => valid("rate", input) ? guarded(context, (signal) => rate(input, signal))
      : Promise.resolve(reply(INVALID)),
  }
  try {
    await ctx.rpc.register(rpcDefinition(deps.schemas), handlers)
  } catch {
    return null
  }
  return { close() {
    if (closed) return
    closed = true
    for (const control of active) control.abort()
  } }
}
