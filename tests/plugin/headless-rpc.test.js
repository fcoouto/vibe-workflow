import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { HEADLESS_DEADLINE_MS, HEADLESS_RPC, registerHeadlessRpc } from "../../src/headless-rpc.js"
import { createHeadlessPicks } from "../../src/headless-picks.js"
import { makeRoutable } from "../../src/routes.js"
import { checkRequest } from "../../src/request-check.js"

const hash = (id) => createHash("sha256").update(id).digest("hex").slice(0, 32)
const HEADLESS = hash("headless")
const MAX_BYTES = 65536
const routable = {
  subscription: makeRoutable([{ provider: "openai" }, { provider: "opencode-go" }]),
  api: makeRoutable([{ provider: "anthropic" }, { provider: "openai" }, { provider: "google" }]),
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

// Small stand-ins for the endpoint's schemas: the handler only runs them through checkRequest.
const schemas = {
  select: { type: "object", required: ["work_kind"], properties: { work_kind: { type: "string" },
    constraints: { type: "object" } } },
  rate: { type: "object", required: ["pick_id", "model_ref", "rating"], properties: {
    pick_id: { type: "string", minLength: 1, maxLength: 256 }, model_ref: { type: "string", maxLength: 256 },
    rating: { type: "integer" }, comment: { type: "string" } } },
}

function memoryStore() {
  const map = new Map()
  return { map, set: async (key, value) => { map.set(key, value) }, get: async (key) => map.get(key),
    remove: async (key) => { map.delete(key) },
    scan: async ({ prefix }) => ({ entries: [...map].filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, value })), next: null }) }
}

async function fixture(t, { gate = { v: 1, enabled: true, paid_tiers: false }, list = MODELS, answers = [],
  run, deadlineMs, sessions = [], feedback, ttlMs = 1000 * 3600, now, agySettled = async () => true } = {}) {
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
    remove: (id) => real.remove(id),
    clear: () => { log.clears += 1; return real.clear() } }
  const queue = [...answers]
  const votes = new Set()
  let captured
  const ctx = { rpc: { register: async (def, handlers) => { captured = { def, handlers } } } }
  const deps = {
    stateDir, picks, routable, deadlineMs, schemas, checkRequest, agySettled,
    models: async (options) => { log.models.push(options); return typeof list === "function" ? list(log.models.length) : list },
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
    // No pattern: OpenCode 2.6.7 refuses one in an RPC schema; the handlers check session_id themselves.
    assert.deepEqual(method.input.properties.session_id, { type: "string", minLength: 4, maxLength: 256 })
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
  const titled = { select: { type: "object", title: "select" }, rate: { type: "object", title: "rate" } }
  let seen
  const ctx = { rpc: { register: async (def) => { seen = def } } }
  const registration = await registerHeadlessRpc(ctx, { schemas: titled, checkRequest })
  assert.equal(typeof registration.close, "function")
  assert.equal(seen.methods.select.input.properties.request.title, "select")
  assert.equal(seen.methods.rate.input.properties.request.title, "rate")
})

test("the registered request schemas drop pattern but keep a property named pattern", async () => {
  const patterned = { type: "object", properties: {
    pattern: { type: "string", pattern: "^a$" },
    nested: { anyOf: [{ type: "null" }, { type: "string", pattern: "^b$", maxLength: 9 }] } } }
  let seen
  const ctx = { rpc: { register: async (def) => { seen = def } } }
  await registerHeadlessRpc(ctx, { schemas: { select: patterned, rate: patterned }, checkRequest })
  assert.deepEqual(seen.methods.select.input.properties.request, { type: "object", properties: {
    pattern: { type: "string" }, nested: { anyOf: [{ type: "null" }, { type: "string", maxLength: 9 }] } } })
  // The caller's schemas, which the handlers check with, keep their patterns.
  assert.equal(patterned.properties.pattern.pattern, "^a$")
})

test("without the endpoint schemas or the request check nothing is registered", async () => {
  let registered = 0
  const ctx = { rpc: { register: async () => { registered += 1 } } }
  assert.equal(await registerHeadlessRpc(ctx, { checkRequest }), null)
  assert.equal(await registerHeadlessRpc(ctx, { schemas: {}, checkRequest }), null)
  assert.equal(await registerHeadlessRpc(ctx, { schemas: { select: schemas.select, rate: schemas.rate } }), null)
  assert.equal(registered, 0)
})

test("gate off answers headless_disabled, clears picks and never runs", async (t) => {
  for (const gate of [null, { v: 1, enabled: false, paid_tiers: false }]) {
    const f = await fixture(t, { gate })
    assert.deepEqual(await select(f), { state: "no_selection", reason: "headless_disabled" })
    assert.equal(f.runs.length, 0)
    assert.equal(f.log.clears, 1)
    assert.deepEqual(await rate(f, "0123456789abcdef"), { state: "ignored", reason: "headless_disabled" })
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
  const first = await fixture(t, { gate: paid, answers: [none({ paid_eligible: true }), none({ paid_eligible: true }),
    selected("anthropic", "claude-y", { billing: "metered", paid_tier: "api" })] })
  const answer = await select(first)
  assert.deepEqual(first.runs.map((entry) => entry.flags), [["--headless"], ["--headless"],
    ["--headless", "--metered", "api"]])
  assert.deepEqual(first.runs[2].body.models.map((entry) => entry.provider), ["openai", "anthropic"])
  assert.equal(answer.billing, "metered")
  assert.ok(first.store.map.has(`headless-pick/${answer.pick_id}`))

  const second = await fixture(t, { gate: paid, answers: [none({ paid_eligible: true }), none({ paid_eligible: true }),
    none(), selected("openrouter", "vendor/z", { billing: "metered", paid_tier: "aggregator" })] })
  const viaAggregator = await select(second)
  assert.deepEqual(second.runs.map((entry) => entry.flags), [["--headless"], ["--headless"],
    ["--headless", "--metered", "api"], ["--headless", "--metered", "aggregator"]])
  assert.deepEqual(second.runs[3].body.models.map((entry) => entry.provider), ["openrouter"])
  assert.equal(viaAggregator.paid_tier, "aggregator")
})

test("paid_tiers only goes straight to the paid passes and never sends a subscription model", async (t) => {
  const only = { v: 1, enabled: true, paid_tiers: "only" }
  const f = await fixture(t, { gate: only, list: [model("opencode-go", "glm-x"), ...MODELS], answers: [none(), selected("openrouter", "vendor/z")] })
  const answer = await select(f)
  assert.deepEqual(f.runs.map((entry) => entry.flags), [["--headless", "--metered", "api", "--paid-only"],
    ["--headless", "--metered", "aggregator", "--paid-only"]])
  assert.deepEqual(f.runs.map((entry) => entry.body.models.map((item) => item.provider)), [["openai", "anthropic"], ["openrouter"]])
  assert.equal(answer.state, "selected")
  assert.equal(f.models.length, 1)
  assert.equal(f.models[0].routable("opencode-go", "glm-x"), false)

  const refused = await fixture(t, { gate: only, list: [MODELS[1]], answers: [none({ reason: "no_recommendation" })] })
  assert.equal((await select(refused)).reason, "no_recommendation")
  const unscored = await fixture(t, { gate: only, list: MODELS, answers: [none({ reason: "model_not_found" }), none({ reason: "unscored" })] })
  assert.equal((await select(unscored)).reason, "unscored")
  const google = model("google", "gemini-x")
  const alone = await fixture(t, { gate: only, list: [google], answers: [selected("google", "gemini-x")] })
  assert.equal((await select(alone)).state, "selected")
  const beside = await fixture(t, { gate: { v: 1, enabled: true, paid_tiers: true }, list: [google, MODELS[1]], answers: [none({ paid_eligible: true })] })
  await select(beside)
  assert.ok(beside.runs.every((entry) => entry.body.models.every((item) => item.provider !== "google")))
  const empty = await fixture(t, { gate: only, list: [] })
  assert.equal((await select(empty)).reason, "no_models")
  assert.equal(empty.runs.length, 0)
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
    answers: [none({ paid_eligible: true }), none({ paid_eligible: true }), none(), none()] })
  await select(f)
  const body = f.runs[3].body
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= MAX_BYTES)
  assert.ok(body.models.length > 0 && body.models.length < 600)
  assert.equal(body.models[0].id, many[0].id)
})

const PAID = { v: 1, enabled: true, paid_tiers: true }
const eligible = (extra = {}) => none({ paid_eligible: true, ...extra })

test("a pass 1 list trimmed to fit opens no paid pass", async (t) => {
  const many = Array.from({ length: 600 }, (_, index) => model("openai", `gpt-${index}-${"x".repeat(200)}`))
  const f = await fixture(t, { gate: PAID, list: [...many, MODELS[1], MODELS[2]],
    answers: [eligible(), eligible(), selected("anthropic", "claude-y")] })
  const answer = await select(f)
  assert.ok(f.runs[0].body.models.length < 600)
  assert.deepEqual(f.runs.map((entry) => entry.flags), [["--headless"]])
  assert.equal(answer.state, "no_selection")
})

test("a paid pass re-lists with the bounded wait and re-runs pass 1 on that list", async (t) => {
  const agy = model("opencode-go", "agy-model")
  const f = await fixture(t, { gate: PAID, list: (call) => call === 1 ? MODELS : [...MODELS, agy],
    agySettled: async (list) => list.some((entry) => entry.provider === "opencode-go"),
    answers: [eligible(), selected("opencode-go", "agy-model")] })
  const answer = await select(f)
  assert.equal(answer.state, "selected")
  assert.equal(answer.route.provider, "opencode-go")
  assert.deepEqual(f.runs.map((entry) => entry.flags), [["--headless"], ["--headless"]])
  assert.equal(f.log.models[0].wait, false)
  assert.notEqual(f.log.models[1].wait, false)
  assert.ok(f.runs[1].body.models.some((entry) => entry.provider === "opencode-go"))
  assert.ok(!f.runs[0].body.models.some((entry) => entry.provider === "opencode-go"))
})

test("a re-run that is no longer paid eligible opens no paid pass", async (t) => {
  const f = await fixture(t, { gate: PAID, answers: [eligible(), none({ paid_eligible: false })] })
  assert.equal((await select(f)).state, "no_selection")
  assert.deepEqual(f.runs.map((entry) => entry.flags), [["--headless"], ["--headless"]])
})

test("an AGY status that is not settled keeps the paid gate shut, and the re-run answer is returned", async (t) => {
  const seen = []
  const f = await fixture(t, { gate: PAID, agySettled: async (list) => { seen.push(list); return false },
    answers: [eligible(), eligible({ excluded: [{ route: "r", reason: "quota_exhausted" }] })] })
  const answer = await select(f)
  assert.deepEqual(f.runs.map((entry) => entry.flags), [["--headless"], ["--headless"]])
  assert.equal(seen.length, 1)
  assert.equal(answer.state, "no_selection")
  assert.deepEqual(answer.excluded, [{ route: "r", reason: "quota_exhausted" }])
})

test("a status check that throws keeps the paid gate shut", async (t) => {
  const f = await fixture(t, { gate: PAID, agySettled: async () => { throw new Error("no") },
    answers: [eligible(), eligible()] })
  assert.equal((await select(f)).state, "no_selection")
  assert.equal(f.runs.length, 2)
})

test("a re-list that fails or loses the subscription models opens no paid pass", async (t) => {
  const f = await fixture(t, { gate: PAID, list: (call) => call === 1 ? MODELS : [], answers: [eligible()] })
  const answer = await select(f)
  assert.equal(f.runs.length, 1)
  assert.equal(answer.state, "no_selection")
  assert.equal(answer.reason, "no_eligible_route")
})

test("no paid pass runs after the deadline passed during the re-list", async (t) => {
  const f = await fixture(t, { gate: PAID, deadlineMs: 40, answers: [eligible(), eligible(), selected("anthropic", "claude-y")] })
  const list = f.deps.models
  f.deps.models = async (options) => { if (options.wait !== false) await new Promise((resolve) => setTimeout(resolve, 100)); return list(options) }
  assert.deepEqual(await select(f), { state: "failed", reason: "timeout" })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.deepEqual(f.runs.map((entry) => entry.flags), [["--headless"]])
})

test("a failed paid pass keeps the subscription answer with its excluded list and retry time", async (t) => {
  const first = eligible({ excluded: [{ route: "openai/gpt-x", reason: "quota_exhausted" }], retry_at: 1234 })
  const f = await fixture(t, { gate: PAID, answers: [first, first, { state: "failed", reason: "boom" },
    { state: "no_selection", reason: "no_models", route: null }] })
  const answer = await select(f)
  assert.deepEqual(f.runs.map((entry) => entry.flags), [["--headless"], ["--headless"],
    ["--headless", "--metered", "api"], ["--headless", "--metered", "aggregator"]])
  assert.equal(answer.state, "no_selection")
  assert.equal(answer.reason, "no_eligible_route")
  assert.deepEqual(answer.excluded, first.excluded)
  assert.equal(answer.retry_at, 1234)
})

test("a paid pass that selects still replaces the subscription answer", async (t) => {
  const f = await fixture(t, { gate: PAID, answers: [eligible(), eligible(), { state: "failed" },
    selected("openrouter", "vendor/z", { billing: "metered", paid_tier: "aggregator" })] })
  const answer = await select(f)
  assert.equal(answer.state, "selected")
  assert.equal(answer.paid_tier, "aggregator")
})

test("one bucket pick gets one vote: a second confirmed session finds it consumed", async (t) => {
  const f = await fixture(t, { answers: [selected()], sessions: ["sesAAA", "sesBBB"] })
  const { pick_id } = await select(f)
  assert.deepEqual(await rate(f, pick_id, { session_id: "sesAAA" }), { state: "recorded" })
  assert.deepEqual(await rate(f, pick_id, { session_id: "sesBBB" }), { state: "ignored", reason: "unknown_pick" })
  assert.deepEqual(await rate(f, pick_id), { state: "ignored", reason: "unknown_pick" })
  assert.equal(f.log.cards.length, 1)
  assert.equal(f.store.map.has(`headless-pick/${pick_id}`), false)
})

test("a bucket pick rated with no session is consumed too, and a refused rating keeps it", async (t) => {
  const f = await fixture(t, { answers: [selected(), selected()] })
  const one = await select(f)
  const two = await select(f)
  assert.deepEqual(await rate(f, one.pick_id, {}, "openai/other"), { state: "refused", reason: "not_offered" })
  assert.equal(f.store.map.has(`headless-pick/${one.pick_id}`), true)
  assert.deepEqual(await rate(f, one.pick_id), { state: "recorded" })
  assert.deepEqual(await rate(f, one.pick_id), { state: "ignored", reason: "unknown_pick" })
  assert.equal(f.store.map.has(`headless-pick/${two.pick_id}`), true)
})

test("two concurrent ratings of one bucket pick record once", async (t) => {
  const f = await fixture(t, { answers: [selected()], sessions: ["sesAAA", "sesBBB"] })
  const { pick_id } = await select(f)
  const answers = await Promise.all([rate(f, pick_id, { session_id: "sesAAA" }), rate(f, pick_id, { session_id: "sesBBB" })])
  assert.deepEqual(answers.map((answer) => answer.state).sort(), ["ignored", "recorded"])
  assert.equal(f.log.cards.length, 1)
})

test("a pick stored under a session is not consumed by its own rating", async (t) => {
  const f = await fixture(t, { answers: [selected()], sessions: ["sesAAA"] })
  const { pick_id } = await select(f, { session_id: "sesAAA" })
  assert.equal((await rate(f, pick_id, { session_id: "sesAAA" })).state, "recorded")
  assert.equal(f.store.map.has(`headless-pick/${pick_id}`), true)
})

test("select refuses an invalid request, session id or schema miss before any work", async (t) => {
  const f = await fixture(t, { answers: [selected()], sessions: ["sesAAA"] })
  const refused = { state: "refused", reason: "invalid_request" }
  let looked = 0
  f.deps.sessionExists = async () => { looked += 1; return true }
  for (const input of [{ request: { ...request, work_kind: 7 } }, { request: null }, { request: "x" },
    { request, session_id: 42 }, { request, session_id: "nope" }, { request, session_id: `ses${"a".repeat(300)}` },
    { request, session_id: null }]) {
    assert.deepEqual(await f.call("select", input), refused, JSON.stringify(input))
  }
  assert.deepEqual(await f.call("select", undefined), refused)
  assert.equal(f.runs.length, 0)
  assert.equal(f.log.models.length, 0)
  assert.equal(looked, 0)
})

test("rate refuses an invalid request, session id or pick id before any storage or session lookup", async (t) => {
  const f = await fixture(t, { answers: [selected()], sessions: ["sesAAA"] })
  const refused = { state: "refused", reason: "invalid_request" }
  let looked = 0
  f.deps.sessionExists = async () => { looked += 1; return true }
  const gets = []
  f.deps.picks.get = async (id) => { gets.push(id); return null }
  const good = { pick_id: "0123456789abcdef", model_ref: "openai/gpt-x", rating: 4 }
  for (const input of [{ request: { ...good, pick_id: "0".repeat(300) } }, { request: { ...good, pick_id: "ABCDEF0123456789" } },
    { request: { ...good, pick_id: "0123456789abcde" } }, { request: { ...good, pick_id: 5 } },
    { request: { ...good, rating: "5" } }, { request: { model_ref: "x" } }, { request: null },
    { request: good, session_id: 42 }, { request: good, session_id: "bad id" }]) {
    assert.deepEqual(await f.call("rate", input), refused, JSON.stringify(input))
  }
  assert.deepEqual(await f.call("rate", undefined), refused)
  assert.equal(looked, 0)
  assert.deepEqual(gets, [])
})

test("an interactive pick/ record is never rateable through headless rate", async (t) => {
  const f = await fixture(t, { sessions: ["sesAAA"] })
  const id = "fedcba9876543210"
  f.store.map.set(`pick/${id}`, { v: 1, s: HEADLESS, t: Date.now(), work_kind: "implementation", size_group: "short",
    rateable: true, refs: [["openai/gpt-x", selected().route]] })
  assert.deepEqual(await rate(f, id), { state: "ignored", reason: "unknown_pick" })
  assert.deepEqual(await rate(f, id, { session_id: "sesAAA" }), { state: "ignored", reason: "unknown_pick" })
  assert.equal(f.log.cards.length, 0)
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
    rater_model: null, work_kind: "implementation", size_group: "short", rating: 5, session: hash(`headless/${pick_id}`),
    comment: "ok" })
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

test("with no session every pick is a job of its own: the same model and work kind can be rated once per pick", async (t) => {
  const f = await fixture(t, { answers: [selected(), selected()] })
  const one = await select(f)
  const two = await select(f)
  assert.deepEqual(await rate(f, one.pick_id), { state: "recorded" })
  assert.deepEqual(await rate(f, two.pick_id), { state: "recorded" })
  assert.deepEqual(f.log.cards.map((card) => card.session),
    [hash(`headless/${one.pick_id}`), hash(`headless/${two.pick_id}`)])
  assert.deepEqual(await rate(f, one.pick_id), { state: "ignored", reason: "unknown_pick" })
})

test("a program's own area reaches the selector and the card; a request without one sends none", async (t) => {
  const f = await fixture(t, { answers: [selected(), selected()] })
  const { pick_id } = await select(f, { request: { ...request, area: "page-build" } })
  await rate(f, pick_id)
  const plain = await select(f)
  await rate(f, plain.pick_id)
  assert.equal(f.runs[0].body.area, "page-build")
  assert.equal(f.log.cards[0].area, "page-build")
  assert.ok(!("area" in f.runs[1].body) && !("area" in f.log.cards[1]))
})

test("needs_images asks for models that read images and never reaches the selector", async (t) => {
  const f = await fixture(t, { answers: [selected(), selected()] })
  await select(f, { request: { ...request, needs_images: true } })
  await select(f)
  assert.deepEqual(f.log.models.map((options) => options.images), [true, false])
  assert.ok(!("needs_images" in f.runs[0].body))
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
