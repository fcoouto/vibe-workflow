import assert from "node:assert/strict"
import { test } from "node:test"
import { createChatgptLimitHandler, isChatgptUsageLimit } from "../../src/chatgpt-limit-events.js"

const directory = "/project"
const assistant = (id = "msg_1", model = { providerID: "openai", id: "gpt-6-2-sol" }) => ({ type: "assistant", id, model })
const rows = [assistant()]
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)) }
const event = ({ id = "evt_1", location = { directory }, error, sessionID = "ses_1",
  assistantMessageID = "msg_1" } = {}) => ({ id, type: "session.step.failed", durable: true, location,
  data: { sessionID, assistantMessageID, error } })

function harness({ context = async () => rows, enabled = async () => true, mark = () => {},
  location = { directory }, signal = new AbortController().signal } = {}) {
  const calls = { context: [], marks: 0, enabled: 0 }
  const ctx = { session: { context: async (input, options) => {
    calls.context.push({ input, options })
    return context(input, options)
  } } }
  const handler = createChatgptLimitHandler(ctx, { location, signal,
    enabled: async () => { calls.enabled += 1; return enabled(calls.enabled) },
    mark: () => { calls.marks += 1; return mark() } })
  return { handler, calls }
}

test("isChatgptUsageLimit recognizes token-sharing and legacy Codex HTTP/WebSocket usage limits", () => {
  assert.equal(isChatgptUsageLimit("subscription_sharing_usage_limit_exceeded", 429), true)
  assert.equal(isChatgptUsageLimit('{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}', 429), true)
  assert.equal(isChatgptUsageLimit('{"error":{"type":"usage_limit_reached","resets_at":1793390439}}', 429), true)
  assert.equal(isChatgptUsageLimit('{"error":{"code":"usage_limit_reached"}}', 429), true)
  assert.equal(isChatgptUsageLimit('{"type":"error","status":429,"error":{"type":"usage_limit_reached"}}'), true)
  assert.equal(isChatgptUsageLimit('{"type":"error","status_code":429,"error":{"code":"usage_limit_reached"}}'), true)
  assert.equal(isChatgptUsageLimit('{"type":"response.failed","response":{"error":{"type":"usage_limit_reached"}}}'), true)
  assert.equal(isChatgptUsageLimit('{"type":"response.failed","response":{"status":"failed","error":{"type":"usage_limit_reached"}}}'), true)
  assert.equal(isChatgptUsageLimit('{"type":"response.failed","response":{"status":429,"error":{"code":"usage_limit_reached"}}}'), true)
})

test("isChatgptUsageLimit rejects non-429 statuses, unrelated errors, non-JSON usage_limit_reached, and oversized bodies", () => {
  assert.equal(isChatgptUsageLimit("subscription_sharing_usage_limit_exceeded"), false)
  assert.equal(isChatgptUsageLimit('{"status":400,"error":{"message":"subscription_sharing_usage_limit_exceeded"}}'), false)
  assert.equal(isChatgptUsageLimit("subscription_sharing_usage_limit_exceeded", 500), false)
  assert.equal(isChatgptUsageLimit('{"error":{"type":"usage_limit_reached"}}', 429, { legacy: false }), false)
  assert.equal(isChatgptUsageLimit('{"error":{"type":"usage_limit_reached"}}', 500), false)
  assert.equal(isChatgptUsageLimit('{"type":"error","status":500,"error":{"type":"usage_limit_reached"}}'), false)
  assert.equal(isChatgptUsageLimit('{"type":"error","status_code":400,"error":{"type":"usage_limit_reached"}}'), false)
  assert.equal(isChatgptUsageLimit('{"type":"response.failed","response":{"status":500,"error":{"type":"usage_limit_reached"}}}'), false)
  assert.equal(isChatgptUsageLimit('{"error":{"code":"rate_limit_exceeded"}}', 429), false)
  assert.equal(isChatgptUsageLimit('{"error":{"code":"insufficient_quota"}}', 429), false)
  assert.equal(isChatgptUsageLimit("usage_limit_reached", 429), false)
  assert.equal(isChatgptUsageLimit("{not json", 429), false)
  assert.equal(isChatgptUsageLimit("", 429), false)
  assert.equal(isChatgptUsageLimit(null, 429), false)
  assert.equal(isChatgptUsageLimit(`{"error":{"type":"usage_limit_reached","pad":"${"x".repeat(65536)}"}}`, 429), false)
})

test("provider.chatgpt-limit marks across all event envelopes without context lookup", async () => {
  const limit = { type: "provider.chatgpt-limit", message: "limit" }
  for (const envelope of [{ data: { error: limit } }, { error: limit }, { properties: { error: limit } }]) {
    const h = harness()
    h.handler({ type: "session.step.failed", ...envelope })
    await flush()
    assert.equal(h.calls.marks, 1)
    assert.equal(h.calls.context.length, 0)
  }
})

test("legacy WebSocket usage_limit_reached without error.status marks on an openai step regardless of error.type", async () => {
  for (const [errType, body] of [
    ["provider.rate-limit", '{"type":"error","status":429,"error":{"type":"usage_limit_reached"}}'],
    ["provider.quota", '{"type":"response.failed","response":{"error":{"type":"usage_limit_reached"}}}'],
    ["provider.unknown", '{"error":{"code":"usage_limit_reached"}}'],
  ]) {
    const h = harness()
    h.handler(event({ error: { type: errType, message: "limit", response: { body } } }))
    await flush()
    assert.equal(h.calls.marks, 1, errType)
    assert.deepEqual(h.calls.context.map((c) => c.input), [{ sessionID: "ses_1" }])
  }
})

test("legacy HTTP 429 usage_limit_reached marks on an openai step", async () => {
  const h = harness()
  h.handler(event({ error: { type: "provider.quota", status: 429, response: { body: '{"error":{"type":"usage_limit_reached"}}' } } }))
  await flush()
  assert.equal(h.calls.marks, 1)
})

test("non-openai provider, non-429 status, rate_limit_exceeded, and insufficient_quota never mark", async () => {
  const hOther = harness({ context: async () => [assistant("msg_1", { providerID: "anthropic", id: "claude-sonnet-5" })] })
  hOther.handler(event({ error: { type: "provider.quota", status: 429, response: { body: '{"error":{"type":"usage_limit_reached"}}' } } }))
  await flush()
  assert.equal(hOther.calls.marks, 0)

  const h = harness()
  h.handler(event({ id: "e1", error: { type: "provider.quota", status: 500, response: { body: '{"error":{"type":"usage_limit_reached"}}' } } }))
  h.handler(event({ id: "e2", error: { type: "provider.rate-limit", status: 429, response: { body: '{"error":{"code":"rate_limit_exceeded"}}' } } }))
  h.handler(event({ id: "e3", error: { type: "provider.quota", status: 429, response: { body: '{"error":{"code":"insufficient_quota"}}' } } }))
  await flush()
  assert.equal(h.calls.marks, 0)
  assert.equal(h.calls.context.length, 0)
})

test("location, dedupe, enabled, signal, and busy guards work without throwing", async () => {
  const hLoc = harness({ location: { directory: "/project", workspaceID: "ws_1" } })
  hLoc.handler(event({ location: { directory: "/other", workspaceID: "ws_1" },
    error: { type: "provider.quota", response: { body: '{"error":{"type":"usage_limit_reached"}}' } } }))
  hLoc.handler(event({ id: "evt_2", location: { directory: "/project", workspaceID: "ws_2" },
    error: { type: "provider.quota", response: { body: '{"error":{"type":"usage_limit_reached"}}' } } }))
  await flush()
  assert.equal(hLoc.calls.marks, 0)

  const hDup = harness()
  const err = { type: "provider.quota", response: { body: '{"error":{"type":"usage_limit_reached"}}' } }
  hDup.handler(event({ id: "same_id", error: err }))
  await flush()
  hDup.handler(event({ id: "same_id", error: err }))
  await flush()
  assert.equal(hDup.calls.marks, 1)

  const hOff = harness({ enabled: async () => false })
  hOff.handler(event({ error: err }))
  await flush()
  assert.equal(hOff.calls.marks, 0)

  const ac = new AbortController()
  ac.abort()
  const hAborted = harness({ signal: ac.signal })
  hAborted.handler(event({ error: err }))
  await flush()
  assert.equal(hAborted.calls.marks, 0)

  let release
  const gate = new Promise((resolve) => { release = resolve })
  const hBusy = harness({ context: async () => { await gate; return rows } })
  hBusy.handler(event({ id: "busy_1", error: err }))
  hBusy.handler(event({ id: "busy_2", error: err }))
  release()
  await flush()
  assert.equal(hBusy.calls.marks, 1)
  assert.equal(hBusy.calls.context.length, 1)

  const hDupRows = harness({ context: async () => [assistant("msg_1"), assistant("msg_1")] })
  hDupRows.handler(event({ id: "dup_row", error: err }))
  await flush()
  assert.equal(hDupRows.calls.marks, 0)

  const hMissingRow = harness({ context: async () => [] })
  hMissingRow.handler(event({ id: "missing_row", error: err }))
  await flush()
  assert.equal(hMissingRow.calls.marks, 0)
})
