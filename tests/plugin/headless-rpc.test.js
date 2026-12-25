import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { HEADLESS_DEADLINE_MS, HEADLESS_RPC, registerHeadlessRpc } from "../../src/headless-rpc.js"
import { createHeadlessPicks } from "../../src/headless-picks.js"
import { makeRoutable } from "../../src/routes.js"

const hash = (id) => createHash("sha256").update(id).digest("hex").slice(0, 32)
const HEADLESS = hash("headless")
const MAX_BYTES = 65536
const routable = {
  subscription: makeRoutable([{ provider: "openai" }, { provider: "opencode-go" }]),
  api: makeRoutable([{ provider: "anthropic" }, { provider: "openai" }]),
  aggregator: makeRoutable([{ provider: "openrouter" }]),
}
const model = (provider, id, extra = {}) => ({ provider, id, model: id, name: id, family: null, variants: ["high"],
  context: null, released: 1, ...extra })
const MODELS = [model("openai", "gpt-x"), model("anthropic", "claude-y"), model("openrouter", "vendor/z"),
  model("mistral", "mistral-large")]
const request = { v: 2, work_kind: "implementation",
  task: { files: "1-2", spec: "exact", risk: "reversible" } }
const selected = (provider = "openai", name = "gpt-x", extra = {}) => ({ state: "selected",
  route: { provider, model: name, effort: "high", catalog_id: { key: name, creator: provider, family: "f" } },
  alternatives: [], size_group: "short", admission: false, reservation: false, spend_permit: false, ...extra })
const none = (extra = {}) => ({ state: "no_selection", reason: "no_eligible_route", route: null, ...extra })
const refsOf = (answer) => new Map([[`${answer.route.provider}/${answer.route.model}`, answer.route]])
const parse = (value) => value?.v === 1 && typeof value.s === "string"
  ? { ...value, refs: new Map(value.refs) } : null

function memoryStore() {
  const map = new Map()
  return { map, set: async (key, value) => { map.set(key, value) }, get: async (key) => map.get(key),
    remove: async (key) => { map.delete(key) },
    scan: async ({ prefix }) => ({ entries: [...map].filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value })), next: null }) }
}

async function fixture(t, { gate = { v: 1, enabled: true, paid_tiers: false }, list = MODELS, answers = [],
  run, deadlineMs, sessions = [], feedback, ttlMs = 1000 * 3600, now } = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), "headless-rpc-"))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  if (gate) {
    await writeFile(join(stateDir, "headless.json"), JSON.stringify(gate))
    await chmod(join(stateDir, "headless.json"), 0o600)
  }
  const store = memoryStore()
  const enqueue = (action) => Promise.resolve().then(() => action({ cancelled: false })).then(() => true, () => false)
  const real = createHeadlessPicks({ store, enqueue, ttlMs, parse, ...(now && { now }) })
  const log = { runs: [], models: [], clears: 0, puts: 0, cards: [] }
  const picks = { put: (id, record) => { log.puts += 1; return real.put(id, record) }, get: (id) => real.get(id),
    clear: () => { log.clears += 1; return real.clear() } }
  const queue = [...answers]
  const votes = new Set()
  let captured
  const ctx = { rpc: { register: async (def, handlers) => { captured = { def, handlers } } } }
  const deps = {
    stateDir, picks, routable, deadlineMs,
    models: async (options) => { log.models.push(options); return list },
    run: run ?? (async (body, options) => { log.runs.push({ body, flags: options.flags }); return queue.shift() ?? none() }),
    finish: (answer, fields) => JSON.stringify({ ...answer, ...fields }),
    noModels: () => ({ state: "no_selection", reason: "no_models", route: null }),
    pickRefs: refsOf, SIZE_GROUPS: ["short", "long"], sessionHash: hash,
    sessionExists: async (id) => sessions.includes(id),
    settle: async () => {},
    feedback: feedback ?? (async (card) => {
      log.cards.push(card)
      const vote = `${card.rated.key}|${card.work_kind}|${card.session}`
      if (votes.has(vote)) return { state: "refused", reason: "already_rated" }
      votes.add(vote)
      return { state: "recorded" }
    }),
  }
  const registration = await registerHeadlessRpc(ctx, deps)
  const call = async (method, input) => JSON.parse((await captured.handlers[method](input,
    { signal: new AbortController().signal })).answer)
  return { ...log, log, store, call, registration, captured, deps, stateDir }
}

const select = (f, extra = {}) => f.call("select", { request, ...extra })
const rate = (f, pick_id, extra = {}, model_ref = "openai/gpt-x#high") =>
  f.call("rate", { request: { pick_id, model_ref, rating: 4 }, ...extra })

test("the definition has the two methods and the fixed deadline", () => {
  assert.equal(HEADLESS_DEADLINE_MS, 20000)
  assert.equal(HEADLESS_RPC.id, "vibe-workflow")
  assert.deepEqual(Object.keys(HEADLESS_RPC.methods), ["select", "rate"])
  assert.deepEqual(HEADLESS_RPC.events, {})
  for (const method of Object.values(HEADLESS_RPC.methods)) {
    assert.equal(method.input.required[0], "request")
    assert.equal(method.input.additionalProperties, false)
    assert.equal(method.input.properties.session_id.pattern, "^ses[A-Za-z0-9_]{1,253}$")
    assert.deepEqual(method.output, { type: "object", properties: { answer: { type: "string" } },
      required: ["answer"], additionalProperties: false })
    assert.deepEqual(method.errors, {})
  }
})

test("a host without rpc.register skips registration", async () => {
  assert.equal(await registerHeadlessRpc({}, {}), null)
  assert.equal(await registerHeadlessRpc({ rpc: {} }, {}), null)
  assert.equal(await registerHeadlessRpc({ rpc: { register: async () => { throw new Error("no") } } }, {}), null)
})

test("registers the definition with the endpoint schemas when given", async (t) => {
  const schemas = { select: { type: "object", title: "select" }, rate: { type: "object", title: "rate" } }
  let seen
  const ctx = { rpc: { register: async (def) => { seen = def } } }
  const registration = await registerHeadlessRpc(ctx, { schemas })
  assert.equal(typeof registration.close, "function")
  assert.equal(seen.methods.select.input.properties.request.title, "select")
  assert.equal(seen.methods.rate.input.properties.request.title, "rate")
})

test("gate off answers headless_disabled, clears picks and never runs", async (t) => {
  for (const gate of [null, { v: 1, enabled: false, paid_tiers: false }]) {
    const f = await fixture(t, { gate })
    assert.deepEqual(await select(f), { state: "no_selection", reason: "headless_disabled" })
    assert.equal(f.runs.length, 0)
    assert.equal(f.log.clears, 1)
    assert.deepEqual(await rate(f, "abc"), { state: "ignored", reason: "headless_disabled" })
    assert.equal(f.log.clears, 2)
  }
})

test("models is called once with wait false and an any-rule predicate", async (t) => {
  const f = await fixture(t, { answers: [selected()] })
  await select(f)
  assert.equal(f.log.models.length, 1)
  assert.equal(f.log.models[0].wait, false)
  const accepts = f.log.models[0].routable
  assert.ok(accepts("openai", "x") && accepts("anthropic", "x") && accepts("openrouter", "x"))
  assert.ok(!accepts("mistral", "x"))
})

test("the pick's bucket is the headless hash with no session or an unconfirmed one, else the session's hash", async (t) => {
  const f = await fixture(t, { answers: [selected(), selected(), selected()], sessions: ["sesAAA"] })
  const none_ = await select(f)
  const unconfirmed = await select(f, { session_id: "sesBBB" })
  const confirmed = await select(f, { session_id: "sesAAA" })
  assert.equal(f.store.map.get(`headless-pick/${none_.pick_id}`).s, HEADLESS)
  assert.equal(f.store.map.get(`headless-pick/${unconfirmed.pick_id}`).s, HEADLESS)
  assert.equal(f.store.map.get(`headless-pick/${confirmed.pick_id}`).s, hash("sesAAA"))
  const record = f.store.map.get(`headless-pick/${confirmed.pick_id}`)
  assert.equal(record.work_kind, "implementation")
  assert.equal(record.size_group, "short")
  assert.equal(record.rateable, true)
  assert.equal(record.v, 1)
  assert.deepEqual(record.refs.map(([key]) => key), ["openai/gpt-x"])
})

test("a signed-in provider in no rule never reaches run", async (t) => {
  const f = await fixture(t, { answers: [selected()] })
  await select(f)
  const sent = f.runs[0].body.models.map((entry) => entry.provider)
  assert.ok(!sent.includes("mistral"))
  assert.ok(!sent.includes("anthropic") && !sent.includes("openrouter"))
  assert.deepEqual(f.runs[0].flags, ["--headless"])
})

test("paid_tiers false runs exactly once whatever paid_eligible says", async (t) => {
  const f = await fixture(t, { answers: [none({ paid_eligible: true })] })
  const answer = await select(f)
  assert.equal(f.runs.length, 1)
  assert.equal(answer.state, "no_selection")
  assert.ok(!("paid_eligible" in answer))
})

test("paid_tiers true with paid_eligible false runs once", async (t) => {
  const f = await fixture(t, { gate: { v: 1, enabled: true, paid_tiers: true }, answers: [none({ paid_eligible: false })] })
  await select(f)
  assert.equal(f.runs.length, 1)
})

test("paid_tiers true and paid_eligible runs the api pass, then aggregator only if api is not selected", async (t) => {
  const paid = { v: 1, enabled: true, paid_tiers: true }
  const first = await fixture(t, { gate: paid, answers: [none({ paid_eligible: true }),
    selected("anthropic", "claude-y", { billing: "metered", paid_tier: "api" })] })
  const answer = await select(first)
  assert.deepEqual(first.runs.map((entry) => entry.flags), [["--headless"], ["--headless", "--metered", "api"]])
  assert.deepEqual(first.runs[1].body.models.map((entry) => entry.provider), ["openai", "anthropic"])
  assert.equal(answer.billing, "metered")
  assert.ok(first.store.map.has(`headless-pick/${answer.pick_id}`))

  const second = await fixture(t, { gate: paid, answers: [none({ paid_eligible: true }), none(),
    selected("openrouter", "vendor/z", { billing: "metered", paid_tier: "aggregator" })] })
  const viaAggregator = await select(second)
  assert.deepEqual(second.runs.map((entry) => entry.flags), [["--headless"], ["--headless", "--metered", "api"],
    ["--headless", "--metered", "aggregator"]])
  assert.deepEqual(second.runs[2].body.models.map((entry) => entry.provider), ["openrouter"])
  assert.equal(viaAggregator.paid_tier, "aggregator")
})

test("a selected below_level subscription answer opens no paid pass", async (t) => {
  const f = await fixture(t, { gate: { v: 1, enabled: true, paid_tiers: true },
    answers: [selected("openai", "gpt-x", { below_level: true, paid_eligible: true })] })
  const answer = await select(f)
  assert.equal(f.runs.length, 1)
  assert.equal(answer.state, "selected")
  assert.equal(f.store.map.get(`headless-pick/${answer.pick_id}`).rateable, false)
})

test("an aggregator list over MAX_BYTES is trimmed from the end and the request fits", async (t) => {
  const many = Array.from({ length: 600 }, (_, index) => model("openrouter", `vendor/model-${index}-${"x".repeat(200)}`))
  const f = await fixture(t, { gate: { v: 1, enabled: true, paid_tiers: true }, list: [MODELS[0], ...many],
    answers: [none({ paid_eligible: true }), none(), none()] })
  await select(f)
  const body = f.runs[2].body
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= MAX_BYTES)
  assert.ok(body.models.length > 0 && body.models.length < 600)
  assert.equal(body.models[0].id, many[0].id)
})

test("models returning nothing answers no-models and never runs a pass", async (t) => {
  const f = await fixture(t, { gate: { v: 1, enabled: true, paid_tiers: true }, list: [] })
  const answer = await select(f)
  assert.equal(answer.reason, "no_models")
  assert.equal(f.runs.length, 0)
  const onlyPaid = await fixture(t, { gate: { v: 1, enabled: true, paid_tiers: true }, list: [MODELS[1], MODELS[2]] })
  assert.equal((await select(onlyPaid)).reason, "no_models")
  assert.equal(onlyPaid.runs.length, 0)
})

test("a run that never resolves answers timeout at the deadline", async (t) => {
  const f = await fixture(t, { deadlineMs: 30, run: () => new Promise(() => {}) })
  assert.deepEqual(await select(f), { state: "failed", reason: "timeout" })
})

test("a deadline between pass 1 and pass 2 answers once, runs no second pass and stores nothing", async (t) => {
  const runs = []
  const f = await fixture(t, { gate: { v: 1, enabled: true, paid_tiers: true }, deadlineMs: 30,
    run: async (body, options) => {
      runs.push(options.flags)
      await new Promise((resolve) => setTimeout(resolve, 80))
      return none({ paid_eligible: true })
    } })
  assert.deepEqual(await select(f), { state: "failed", reason: "timeout" })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(runs.length, 1)
  assert.equal(f.log.puts, 0)
})

test("a deadline before the pick is stored stores nothing", async (t) => {
  const f = await fixture(t, { deadlineMs: 30, answers: [selected()], sessions: ["sesAAA"] })
  f.deps.sessionExists = async () => { await new Promise((resolve) => setTimeout(resolve, 80)); return true }
  assert.deepEqual(await select(f, { session_id: "sesAAA" }), { state: "failed", reason: "timeout" })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(f.log.puts, 0)
})

test("two concurrent selects give distinct pick ids, both retrievable and rateable", async (t) => {
  const f = await fixture(t, { answers: [selected(), selected("openai", "gpt-x", { size_group: "long" })] })
  const [one, two] = await Promise.all([select(f), select(f)])
  assert.notEqual(one.pick_id, two.pick_id)
  for (const answer of [one, two]) assert.equal((await f.deps.picks.get(answer.pick_id)).s, HEADLESS)
  assert.equal((await rate(f, one.pick_id)).state, "recorded")
})

test("rating an interactive pick/ id is unknown_pick", async (t) => {
  const f = await fixture(t, { answers: [selected()] })
  const answer = await select(f)
  f.store.map.set(`pick/${answer.pick_id}`, { v: 1 })
  assert.deepEqual(await rate(f, `pick/${answer.pick_id}`), { state: "ignored", reason: "unknown_pick" })
  assert.deepEqual(await rate(f, "0000000000000000"), { state: "ignored", reason: "unknown_pick" })
})

test("included_models naming a metered model with paid_tiers false never reaches run", async (t) => {
  const f = await fixture(t, { answers: [none()] })
  await f.call("select", { request: { ...request, constraints: { included_models: ["openrouter/vendor/z", "openai/gpt-x"] } } })
  assert.equal(f.runs.length, 1)
  assert.ok(f.runs[0].body.models.every((entry) => entry.provider !== "openrouter"))
  assert.deepEqual(f.runs[0].body.constraints.included_models, ["openrouter/vendor/z", "openai/gpt-x"])
})

test("rate round trip calls feedback once with the right card and a null rater", async (t) => {
  const f = await fixture(t, { answers: [selected()] })
  const { pick_id } = await select(f)
  const answer = await f.call("rate", { request: { pick_id, model_ref: "openai/gpt-x#high", rating: 5, comment: "ok" } })
  assert.deepEqual(answer, { state: "recorded" })
  assert.equal(f.log.cards.length, 1)
  assert.deepEqual(f.log.cards[0], { v: 1, rated: { key: "gpt-x", creator: "openai", family: "f" }, rater_entry: null,
    rater_model: null, work_kind: "implementation", size_group: "short", rating: 5, session: HEADLESS, comment: "ok" })
})

test("rate refuses not_offered and ignores not_rateable", async (t) => {
  const f = await fixture(t, { answers: [selected(), selected("openai", "gpt-x", { below_level: true })] })
  const one = await select(f)
  const two = await select(f)
  assert.deepEqual(await rate(f, one.pick_id, {}, "openai/other"), { state: "refused", reason: "not_offered" })
  assert.deepEqual(await rate(f, two.pick_id), { state: "ignored", reason: "not_rateable" })
  assert.equal(f.log.cards.length, 0)
})

test("a pick rated past its TTL is unknown_pick and feedback is never called", async (t) => {
  let skew = 0
  const f = await fixture(t, { answers: [selected()], ttlMs: 1000, now: () => Date.now() + skew })
  const { pick_id } = await select(f)
  assert.equal((await f.deps.picks.get(pick_id)).s, HEADLESS)
  skew = 5000
  assert.deepEqual(await rate(f, pick_id), { state: "ignored", reason: "unknown_pick" })
  assert.equal(f.log.cards.length, 0)
})

test("a clear that becomes pending during a select stores nothing and answers headless_disabled", async (t) => {
  let f
  const gatePath = () => join(f.stateDir, "headless.json")
  f = await fixture(t, { run: async () => {
    // Another call observes the gate off while this select runs; its clear stays queued.
    f.deps.picks.clear = () => new Promise(() => {})
    await writeFile(gatePath(), JSON.stringify({ v: 1, enabled: false, paid_tiers: false }))
    await chmod(gatePath(), 0o600)
    await rate(f, "0000000000000000")
    return selected()
  } })
  assert.deepEqual(await select(f), { state: "no_selection", reason: "headless_disabled" })
  assert.equal(f.log.puts, 0)
})

test("a clear that becomes pending while the pick is stored answers headless_disabled", async (t) => {
  let f
  f = await fixture(t, { answers: [selected()] })
  const put = f.deps.picks.put
  f.deps.picks.put = async (id, record) => {
    f.deps.picks.clear = () => new Promise(() => {})
    await writeFile(join(f.stateDir, "headless.json"), JSON.stringify({ v: 1, enabled: false, paid_tiers: false }))
    await chmod(join(f.stateDir, "headless.json"), 0o600)
    await rate(f, "0000000000000000")
    return put(id, record)
  }
  assert.deepEqual(await select(f), { state: "no_selection", reason: "headless_disabled" })
})

test("a headless-bucket pick rated with a confirmed session is accepted under that session's hash", async (t) => {
  const f = await fixture(t, { answers: [selected()], sessions: ["sesAAA"] })
  const { pick_id } = await select(f)
  assert.equal((await rate(f, pick_id, { session_id: "sesAAA" })).state, "recorded")
  assert.equal(f.log.cards[0].session, hash("sesAAA"))
})

test("a pick stored under session A rated with confirmed session B is unknown_pick", async (t) => {
  const f = await fixture(t, { answers: [selected()], sessions: ["sesAAA", "sesBBB"] })
  const { pick_id } = await select(f, { session_id: "sesAAA" })
  assert.deepEqual(await rate(f, pick_id, { session_id: "sesBBB" }), { state: "ignored", reason: "unknown_pick" })
  assert.deepEqual(await rate(f, pick_id), { state: "ignored", reason: "unknown_pick" })
  assert.equal((await rate(f, pick_id, { session_id: "sesAAA" })).state, "recorded")
  assert.equal(f.log.cards.length, 1)
})

test("two ratings of the same model and work kind with no session answer already_rated the second time", async (t) => {
  const f = await fixture(t, { answers: [selected(), selected()] })
  const one = await select(f)
  const two = await select(f)
  assert.deepEqual(await rate(f, one.pick_id), { state: "recorded" })
  assert.deepEqual(await rate(f, two.pick_id), { state: "refused", reason: "already_rated" })
})

test("a rate during a queued headless clear is unknown_pick and a select waits for the clear", async (t) => {
  const f = await fixture(t, { answers: [selected(), selected()] })
  const { pick_id } = await select(f)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  f.deps.picks.clear = () => gate.then(() => true)
  // A clear is queued by observing the gate off.
  await writeFile(join(f.stateDir, "headless.json"), JSON.stringify({ v: 1, enabled: false, paid_tiers: false }))
  await chmod(join(f.stateDir, "headless.json"), 0o600)
  await select(f)
  await writeFile(join(f.stateDir, "headless.json"), JSON.stringify({ v: 1, enabled: true, paid_tiers: false }))
  await chmod(join(f.stateDir, "headless.json"), 0o600)
  assert.deepEqual(await rate(f, pick_id), { state: "ignored", reason: "unknown_pick" })
  let finished = false
  const waiting = select(f).then((answer) => { finished = true; return answer })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(finished, false)
  release()
  assert.equal((await waiting).state, "selected")
})

test("close stops answering and aborts in-flight work", async (t) => {
  const f = await fixture(t, { run: () => new Promise(() => {}) })
  const pending = select(f)
  await new Promise((resolve) => setTimeout(resolve, 20))
  f.registration.close()
  const answer = await pending
  assert.equal(answer.state, "failed")
  assert.equal((await select(f)).state, "failed")
})
