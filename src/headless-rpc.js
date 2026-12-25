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

const SESSION_ID = { type: "string", pattern: "^ses[A-Za-z0-9_]{1,253}$" }
const OUTPUT = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"],
  additionalProperties: false }
const method = (request) => ({
  input: { type: "object", properties: { request, session_id: SESSION_ID }, required: ["request"],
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

export async function registerHeadlessRpc(ctx, deps) {
  if (typeof ctx?.rpc?.register !== "function") return null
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

  async function select({ request, session_id: sessionID }, signal) {
    const gate = await readGate(deps.stateDir)
    if (!gate.enabled) { clear(); return reply(DISABLED) }
    await settled()
    if (signal.aborted) return reply(TIMEOUT)
    const list = await deps.models({ signal, wait: false,
      routable: (provider, id) => ["subscription", "api", "aggregator"].some((tier) => deps.routable[tier](provider, id)) })
    if (signal.aborted) return reply(TIMEOUT)
    const part = (tier) => list.filter((entry) => deps.routable[tier](entry.provider, entry.id))
    const subscription = part("subscription")
    // A failed or empty list never opens a paid pass.
    if (!subscription.length) return text(await deps.finish(deps.noModels(), null))
    const { models: _ignored, ...own } = request ?? {}
    const included = own.constraints?.included_models
    const body = (entries) => ({ ...own, models: included ? entries : entries.map(({ name, ...entry }) => entry) })
    await deps.settle?.(signal)
    const pass = async (flags, entries) => {
      if (signal.aborted) return null
      const sent = fits(body, entries)
      if (!sent.length) return undefined
      const answer = await deps.run(body(sent), { signal, flags })
      return signal.aborted ? null : answer
    }
    let answer = await pass(["--headless"], subscription)
    if (answer === null) return reply(TIMEOUT)
    answer ??= deps.noModels()
    const eligible = answer.paid_eligible === true
    deps.background?.(answer.refresh, answer.usage_refresh, signal)
    if (answer.state === "no_selection" && gate.paid_tiers && eligible) {
      for (const tier of ["api", "aggregator"]) {
        const next = await pass(["--headless", "--metered", tier], part(tier))
        if (next === null) return reply(TIMEOUT)
        if (next === undefined) continue
        deps.background?.(next.refresh, next.usage_refresh, signal)
        answer = next
        if (answer.state === "selected") break
      }
    }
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
        refs: [...refs] }) } catch {}
      if (clearing.size) return reply(DISABLED)
      fields = { pick_id: pickID }
    }
    return text(await deps.finish(rest, fields))
  }

  async function rate({ request, session_id: sessionID }, signal) {
    const gate = await readGate(deps.stateDir)
    if (!gate.enabled) { clear(); return reply(ignored("headless_disabled")) }
    const pickID = typeof request?.pick_id === "string" ? request.pick_id : null
    const unknown = () => reply(ignored("unknown_pick"))
    if (pickID === null || clearing.size) return unknown()
    const session = await confirmed(sessionID)
    const pick = await deps.picks.get(pickID)
    // A clear queued during the lookup forgets this pick.
    if (clearing.size || signal.aborted) return unknown()
    if (!pick || (pick.s !== hashOf(BUCKET) && pick.s !== (session === null ? null : hashOf(session)))) return unknown()
    // An expired pick never gets here: the store reads it as missing, so it answers unknown_pick above.
    if (!pick.rateable) return reply(ignored("not_rateable"))
    const ref = typeof request.model_ref === "string" ? pick.refs.get(request.model_ref.split("#")[0]) : undefined
    if (!ref) return reply({ state: "refused", reason: "not_offered" })
    const { key, creator, family } = ref.catalog_id
    // The worker rates as a program, and the session it passes is the rated model's own run: no rater.
    const card = { v: 1, rated: { key, creator, family }, rater_entry: null, rater_model: null,
      work_kind: pick.work_kind, size_group: pick.size_group, rating: request.rating,
      session: session === null ? hashOf(BUCKET) : hashOf(session),
      ...(typeof request.comment === "string" && { comment: request.comment }) }
    return reply(await deps.feedback(card, { signal }))
  }

  const handlers = {
    select: (input, context) => guarded(context, (signal) => select(input ?? {}, signal)),
    rate: (input, context) => guarded(context, (signal) => rate(input ?? {}, signal)),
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
