import assert from "node:assert/strict"
import { test } from "node:test"
import { createAgyLimitHandler, groupOf, MAX_PAUSE_SECONDS, RATE_LIMIT_DEFAULT_SECONDS } from "../../src/agy-limit-events.js"

const directory = "/project"
const frozen = Date.parse("2030-01-01T00:00:00.000Z")
const body = (code = "insufficient_quota", message = "quota exceeded") => JSON.stringify({ error: { message, code } })
const assistant = (id = "msg_1", model = { providerID: "agy-client", id: "gemini-4-neon" }) => ({ type: "assistant", id, model })
const rows = [assistant()]
// The mark's event_id is a fresh 32-hex value: checked here, then masked so the rest of the request compares exactly.
const masked = (mark) => { assert.match(mark.event_id, /^[0-9a-f]{32}$/); return { ...mark, event_id: "<hex>" } }
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)) }
const limitError = (over = {}) => ({ type: "provider.rate-limit", message: "quota exceeded", status: 429,
  response: { body: body() }, retryAfterMs: 90000, ...over })
const event = ({ id = "evt_1", location = { directory }, error = limitError(), sessionID = "ses_1",
  assistantMessageID = "msg_1" } = {}) => ({ id, type: "session.step.failed", durable: true, location,
  data: { sessionID, assistantMessageID, error } })

function harness({ context = async () => rows, enabled = async () => true, mark = async () => {},
  location = { directory }, signal = new AbortController().signal, clock = () => frozen } = {}) {
  const calls = { context: [], marks: [], enabled: 0 }
  const ctx = { session: { context: async (input, options) => {
    calls.context.push({ input, options })
    return context(input, options)
  } } }
  const handler = createAgyLimitHandler(ctx, { location, signal, now: clock,
    enabled: async () => { calls.enabled += 1; return enabled(calls.enabled) },
    mark: async (request) => { calls.marks.push(request); return mark(request) } })
  return { handler, calls }
}

test("the pause ceiling is the runtime's eight-day MAX_PAUSE", () => {
  assert.equal(MAX_PAUSE_SECONDS, 691200)
})

test("groups follow the route's quota groups: claude and gpt to claude, gemini to gemini-pro", () => {
  assert.equal(groupOf("claude-sonnet-5-5"), "claude")
  assert.equal(groupOf("gpt-oss-120b"), "claude")
  assert.equal(groupOf("gemini-4-neon"), "gemini-pro")
  assert.equal(groupOf("gemma-3"), null)
  assert.equal(groupOf("mystery-1"), null)
  assert.equal(groupOf(""), null)
  assert.equal(groupOf(undefined), null)
})

test("a 429 insufficient_quota on an agy-client gemini model marks the gemini-pro group", async () => {
  const h = harness()
  assert.equal(h.handler(event()), undefined)
  await flush()
  assert.deepEqual(h.calls.marks.map(masked), [{ observed_at_ms: frozen, event_id: "<hex>", group: "gemini-pro", retry_after_seconds: 90 }])
  assert.deepEqual(h.calls.context.map((call) => call.input), [{ sessionID: "ses_1" }])
})

test("rate_limit_exceeded on a claude model marks the claude group", async () => {
  const h = harness({ context: async () => [assistant("msg_1", { providerID: "agy-client", id: "claude-sonnet-5-5" })] })
  h.handler(event({ error: limitError({ response: { body: body("rate_limit_exceeded", "slow down") } }) }))
  await flush()
  assert.deepEqual(h.calls.marks.map(masked), [{ observed_at_ms: frozen, event_id: "<hex>", group: "claude", retry_after_seconds: 90 }])
})

test("gpt models on agy-client mark the claude group", async () => {
  const h = harness({ context: async () => [assistant("msg_1", { providerID: "agy-client", id: "gpt-oss-120b" })] })
  h.handler(event())
  await flush()
  assert.deepEqual(h.calls.marks.map((mark) => mark.group), ["claude"])
})

test("retryAfterMs rounds up to whole seconds", async () => {
  for (const [ms, seconds] of [[1500, 2], [1000, 1], [1, 1]]) {
    const h = harness()
    h.handler(event({ error: limitError({ retryAfterMs: ms }) }))
    await flush()
    assert.equal(h.calls.marks[0].retry_after_seconds, seconds, String(ms))
  }
})

test("retry_after_seconds is omitted when retryAfterMs is missing, zero, negative, non-numeric or above MAX_PAUSE_SECONDS", async () => {
  const cases = [undefined, 0, -1000, "90000", Number.NaN, Number.POSITIVE_INFINITY, (MAX_PAUSE_SECONDS + 1) * 1000]
  for (const retryAfterMs of cases) {
    const h = harness()
    const error = limitError({ retryAfterMs })
    if (retryAfterMs === undefined) delete error.retryAfterMs
    h.handler(event({ error }))
    await flush()
    assert.deepEqual(h.calls.marks.map(masked), [{ observed_at_ms: frozen, event_id: "<hex>", group: "gemini-pro" }], String(retryAfterMs))
  }
})

test("a rate_limit_exceeded with no usable retry sends the short default burst pause", async () => {
  assert.equal(RATE_LIMIT_DEFAULT_SECONDS, 60)
  const rateLimit = (over = {}) => limitError({ response: { body: body("rate_limit_exceeded", "slow down") }, ...over })
  const cases = [undefined, 0, -1000, "90000", Number.NaN, (MAX_PAUSE_SECONDS + 1) * 1000]
  for (const retryAfterMs of cases) {
    const h = harness({ context: async () => [assistant("msg_1", { providerID: "agy-client", id: "claude-sonnet-5-5" })] })
    const error = rateLimit({ retryAfterMs })
    if (retryAfterMs === undefined) delete error.retryAfterMs
    h.handler(event({ error }))
    await flush()
    assert.deepEqual(h.calls.marks.map(masked), [{ observed_at_ms: frozen, event_id: "<hex>", group: "claude",
      retry_after_seconds: 60 }], String(retryAfterMs))
  }
})

test("a rate_limit_exceeded with a usable retry keeps the host's value", async () => {
  const h = harness({ context: async () => [assistant("msg_1", { providerID: "agy-client", id: "claude-sonnet-5-5" })] })
  h.handler(event({ error: limitError({ response: { body: body("rate_limit_exceeded") }, retryAfterMs: 90000 }) }))
  await flush()
  assert.equal(h.calls.marks[0].retry_after_seconds, 90)
})

test("an insufficient_quota with no usable retry still sends no retry, so the runtime fallback applies", async () => {
  const h = harness()
  const error = limitError({ retryAfterMs: 0 })
  h.handler(event({ error }))
  await flush()
  assert.ok(!("retry_after_seconds" in h.calls.marks[0]))
})

test("a retryAfterMs of exactly MAX_PAUSE_SECONDS is kept", async () => {
  const h = harness()
  h.handler(event({ error: limitError({ retryAfterMs: MAX_PAUSE_SECONDS * 1000 }) }))
  await flush()
  assert.equal(h.calls.marks[0].retry_after_seconds, MAX_PAUSE_SECONDS)
})

test("other providers, other statuses, other locations and other models never mark", async () => {
  const cases = [
    ["other provider", harness({ context: async () => [assistant("msg_1", { providerID: "claude-agent", id: "gemini-4-neon" })] }), event()],
    ["claude-agent model", harness({ context: async () => [assistant("msg_1", { providerID: "claude-agent", id: "claude-haiku-5-5" })] }), event()],
    ["no model id", harness({ context: async () => [assistant("msg_1", { providerID: "agy-client", id: "" })] }), event()],
    ["status 500", harness(), event({ error: limitError({ status: 500 }) })],
    ["status missing", harness(), event({ error: limitError({ status: undefined }) })],
    ["status as string", harness(), event({ error: limitError({ status: "429" }) })],
    ["other directory", harness(), event({ location: { directory: "/other" } })],
    ["relative directory", harness(), event({ location: { directory: "project" } })],
    ["no location", harness(), { ...event(), location: undefined }],
    ["non-JSON body", harness(), event({ error: limitError({ response: { body: "not json" } }) })],
    ["body without code", harness(), event({ error: limitError({ response: { body: JSON.stringify({ error: { message: "x" } }) } }) })],
    ["unknown code", harness(), event({ error: limitError({ response: { body: body("server_error") } }) })],
    ["body not a string", harness(), event({ error: limitError({ response: { body: { error: { code: "insufficient_quota" } } } }) })],
    ["no response", harness(), event({ error: limitError({ response: undefined }) })],
    ["oversized body", harness(), event({ error: limitError({ response: { body: body("insufficient_quota", "x".repeat(70000)) } }) })],
    ["unknown group", harness({ context: async () => [assistant("msg_1", { providerID: "agy-client", id: "mystery-1" })] }), event()],
    ["missing error", harness(), event({ error: null })],
  ]
  for (const [name, h, failed] of cases) {
    h.handler(failed)
    await flush()
    assert.deepEqual(h.calls.marks, [], name)
  }
})

test("a missing context API never marks", async () => {
  const handler = createAgyLimitHandler({ session: {} }, { location: { directory }, signal: new AbortController().signal,
    enabled: async () => true, mark: async () => { throw Error("must not run") } })
  handler(event())
  await flush()
})

test("event_id is 32 lowercase hex, not the OpenCode event id", async () => {
  const h = harness()
  h.handler(event({ id: "evt_1" }))
  await flush()
  assert.equal(h.calls.marks.length, 1)
  assert.match(h.calls.marks[0].event_id, /^[0-9a-f]{32}$/)
  assert.notEqual(h.calls.marks[0].event_id, "evt_1")
})

test("a duplicate event ID marks once", async () => {
  const h = harness()
  h.handler(event())
  await flush()
  h.handler(event())
  await flush()
  assert.equal(h.calls.marks.length, 1)
})

test("a disabled project never marks, including when it is switched off during the lookup", async () => {
  const off = harness({ enabled: async () => false })
  off.handler(event())
  await flush()
  assert.deepEqual([off.calls.context.length, off.calls.marks.length], [0, 0])

  const late = harness({ enabled: (count) => count === 1 })
  late.handler(event())
  await flush()
  assert.deepEqual([late.calls.context.length, late.calls.marks.length], [1, 0])
})

test("a failed or slow context lookup marks nothing and never throws", async () => {
  const failing = harness({ context: async () => { throw Error("PRIVATE-SENTINEL") } })
  assert.doesNotThrow(() => failing.handler(event()))
  await flush()
  assert.deepEqual(failing.calls.marks, [])

  const slow = harness({ context: () => new Promise(() => {}) })
  slow.handler(event())
  await flush()
  assert.deepEqual(slow.calls.marks, [])
})

test("the handler never throws on malformed events", () => {
  const h = harness()
  for (const failed of [null, undefined, {}, { data: null }, { id: "evt_9", data: { error: null } }, "text"]) {
    assert.doesNotThrow(() => h.handler(failed))
  }
})
