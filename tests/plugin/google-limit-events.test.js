import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGoogleLimitHandler } from "../../src/google-limit-events.js"

const DAY = 86400
const T = Date.parse("2030-01-01T00:00:00.000Z")
const NOW_SECONDS = T / 1000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (predicate) => { for (let i = 0; i < 200 && !predicate(); i++) await sleep(5) }
const monthly = (countdown) => `You've reached your monthly Google AI Ultra allowance in third-party apps.${countdown ? ` It resets in ${countdown}.` : ""}`
const body = (message) => JSON.stringify({ error: { message } })
const reply = (status, text, headers = {}) => new Response(text, { status, headers })
const ok = () => reply(200, "{}")
const event402 = (message) => ({ providerID: "google-ai-plan", response: reply(402, body(message)) })

// A response whose clone is counted, so a test can prove the hook never copied a body it should not have.
function probe(status, text = "", headers = {}) {
  const seen = { cloned: 0 }
  const response = reply(status, text, headers)
  const clone = response.clone.bind(response)
  response.clone = () => { seen.cloned += 1; return clone() }
  return { response, seen }
}

// A body whose reads are answered in order by `reads`; each read function may delay its answer.
function stream(...reads) {
  const seen = { cancelled: 0 }
  const reader = {
    read: () => (reads.length ? reads.shift()() : new Promise(() => {})),
    cancel: () => { seen.cancelled += 1; return Promise.resolve() },
  }
  return { body: { getReader: () => reader }, seen }
}

// A body the test feeds by hand, one read at a time.
function gated() {
  const waiting = []
  const reader = { read: () => new Promise((resolve) => waiting.push(resolve)), cancel: () => Promise.resolve() }
  return {
    body: { getReader: () => reader },
    async send(text) { await sleep(5); waiting.shift()({ done: false, value: Buffer.from(text) }) },
    async end() { await sleep(5); waiting.shift()({ done: true }) },
  }
}

function harness({ enabled = async () => true, run, stateDir = "/state", ...options } = {}) {
  const calls = []
  let clock = T
  const handler = createGoogleLimitHandler({ stateDir, enabled, now: () => clock, ...options,
    run: async (operation, payload, signal) => {
      calls.push({ operation, payload })
      return run ? run(calls.length, operation, payload, signal) : { state: "marked" }
    } })
  return { handler, calls, set(value) { clock = value } }
}

test("402 monthly exhaustion parses Xd Yh, Xh Ym, Xm, and missing countdown", async () => {
  const cases = [["2d 3h", 2 * DAY + 3 * 3600], ["2h 30m", 9000], ["45m", 2700], [null, null], ["4m", null], ["32d", null]]
  for (const [countdown, expected] of cases) {
    const h = harness()
    await h.handler.handle(event402(monthly(countdown)))
    assert.equal(h.calls.length, 1, `countdown ${countdown}`)
    const { operation, payload } = h.calls[0]
    assert.equal(operation, "google_limit")
    assert.equal(payload.kind, "quota")
    assert.equal(payload.retry_after_seconds, expected, `countdown ${countdown}`)
    assert.equal(payload.observed_at_ms, T)
    assert.match(payload.event_id, /^[0-9a-f]{32}$/)
    h.handler.close()
  }
})

test("402 ineligible account records kind ineligible; unsupported feature 402 is ignored", async () => {
  const h = harness()
  await h.handler.handle(event402("Your Google account doesn't have an eligible Google AI Ultra plan. Check your plan."))
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].payload.kind, "ineligible")
  assert.equal(h.calls[0].payload.retry_after_seconds, null)
  await h.handler.handle(event402("This model or feature isn't available on the Google AI Ultra plan."))
  assert.equal(h.calls.length, 1)
})

test("raw 429 requires explicit monthly/daily evidence and parses QuotaFailure, message wording, HTTP-date Retry-After, and message countdowns", async () => {
  const quotaFailure = (quotaId, quotaValue, retryDelay) => ({ error: { message: "Quota exceeded for this account.", details: [
    { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId, ...(quotaValue !== undefined && { quotaValue }) }] },
    ...(retryDelay ? [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }] : []),
  ] } })
  const cases = [
    { name: "bare long Retry-After is a transient rate limit", text: body("Too many requests, slow down."), headers: { "retry-after": "600" }, expected: null },
    { name: "burst Retry-After is ignored", text: body("Too many requests, slow down."), headers: { "retry-after": "30" }, expected: null },
    { name: "QuotaFailure with RetryInfo", text: JSON.stringify(quotaFailure("GenerateContentPer30Days", undefined, "3600s")), headers: {}, expected: 3600 },
    { name: "message countdown", text: body("You've reached your monthly allowance. Please retry in 2h30m"), headers: {}, expected: 9000 },
    { name: "HTTP-date Retry-After", text: body("rate limit exceeded (tokens per day)"), headers: { "retry-after": new Date(T + 4000_000).toUTCString() }, expected: 4000 },
    { name: "zero quota value", text: JSON.stringify(quotaFailure("GenerateContentPer30Days", "0")), headers: {}, expected: null },
    { name: "upgrade tier without retry", text: body("You've reached your monthly allowance. Please upgrade your tier."), headers: {}, expected: null },
  ]
  for (const { name, text, headers, expected } of cases) {
    const h = harness()
    await h.handler.handle({ providerID: "google-ai-plan", response: reply(429, text, headers) })
    if (expected === null) assert.deepEqual(h.calls, [], name)
    else {
      assert.equal(h.calls.length, 1, name)
      assert.equal(h.calls[0].payload.kind, "quota", name)
      assert.equal(h.calls[0].payload.retry_after_seconds, expected, name)
    }
    h.handler.close()
  }
})

test("200 skips Python with zero spawns when unpaused, clears when active pause file exists or worker/read is in flight, and never reads body", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "google-limit-events-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const unpaused = harness({ stateDir: dir })
  const got = probe(200)
  await unpaused.handler.handle({ providerID: "google-ai-plan", response: got.response })
  assert.deepEqual(unpaused.calls, [])
  assert.equal(got.seen.cloned, 0)

  const record = (over = {}) => JSON.stringify({ version: 1, cleared: false, kind: "quota", source: "google",
    marked_at: NOW_SECONDS - 60, until: NOW_SECONDS + 3600, observed_at_ms: T - 60000, event_id: "a".repeat(32),
    binding: ["b".repeat(32), "c".repeat(32)], ...over })
  const variants = {
    cleared: record({ cleared: true }),
    expired: record({ until: NOW_SECONDS }),
    malformed: "{not json",
  }
  for (const [name, text] of Object.entries(variants)) {
    const sub = await mkdtemp(join(dir, `${name}-`))
    await writeFile(join(sub, "google-limit.json"), text)
    const h = harness({ stateDir: sub })
    await h.handler.handle({ response: ok() })
    await sleep(10)
    assert.deepEqual(h.calls, [], name)
    h.handler.close()
  }
  const target = join(dir, "target.json")
  await writeFile(target, record())
  const symlinked = await mkdtemp(join(dir, "symlink-"))
  await symlink(target, join(symlinked, "google-limit.json"))
  const link = harness({ stateDir: symlinked })
  await link.handler.handle({ response: ok() })
  await sleep(10)
  assert.deepEqual(link.calls, [], "symlinked store")

  const active = await mkdtemp(join(dir, "active-"))
  await writeFile(join(active, "google-limit.json"), record())
  const h = harness({ stateDir: active, run: (n, operation) => (operation === "google_limit_clear" ? new Promise(() => {}) : undefined) })
  const outcome = await Promise.race([h.handler.handle({ response: ok() }).then(() => "returned"), sleep(200).then(() => "hung")])
  assert.equal(outcome, "returned", "handle must not await the clear")
  await sleep(10)
  assert.deepEqual(h.calls.map((call) => call.operation), ["google_limit_clear"])
  assert.deepEqual(Object.keys(h.calls[0].payload).sort(), ["event_id", "observed_at_ms"])
  h.handler.close()
})

test("200 arriving while a 402 worker is still in flight queues a clear before any file exists", async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = harness({ run: (n) => (n === 1 ? gate : undefined) })
  const first = h.handler.handle(event402(monthly("2h 30m")))
  await until(() => h.calls.length === 1)
  await h.handler.handle({ response: ok() })
  release()
  await first
  await until(() => h.calls.length === 2)
  assert.deepEqual(h.calls.map((call) => call.operation), ["google_limit", "google_limit_clear"])
})

test("200 arriving at t2 suppresses an older 402 still reading its body, which never writes a pause", async () => {
  const body402 = gated()
  const h = harness()
  const response = { status: 402, headers: new Headers(), clone: () => ({ body: body402.body }) }
  const older = h.handler.handle({ providerID: "google-ai-plan", response })
  h.set(T + 1000)
  await h.handler.handle({ providerID: "google-ai-plan", response: ok() })
  await body402.send(body(monthly("2h 30m")))
  await body402.end()
  await older
  assert.deepEqual(h.calls, [])
})

for (const [earlier, later, expected] of [["30d", null, 30 * DAY - 10], ["2h", null, null], [null, "2h", 14400 - 10]]) {
  test(`queued quota marks keep the longer deadline: ${earlier ?? "fallback"} then ${later ?? "fallback"}`, async () => {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const h = harness({ inlineBudgetMs: 10, run: (n) => (n === 1 ? gate : undefined) })
    const first = h.handler.handle(event402(monthly(null)))
    await until(() => h.calls.length === 1)
    await first
    await h.handler.handle(event402(monthly(earlier)))
    h.set(T + 10_000)
    await h.handler.handle(event402(monthly(later)))
    release()
    await until(() => h.calls.length === 2)
    assert.equal(h.calls[1].operation, "google_limit")
    assert.equal(h.calls[1].payload.observed_at_ms, T + 10_000)
    assert.equal(h.calls[1].payload.retry_after_seconds, expected)
  })
}

test("a clear after a pending mark supersedes it, and a mark after a clear supersedes the clear", async () => {
  for (const [later, expected] of [[() => ok(), "google_limit_clear"], [() => reply(402, body(monthly("2h 30m"))), "google_limit"]]) {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const h = harness({ inlineBudgetMs: 10, run: (n) => (n === 1 ? gate : undefined) })
    const busy = h.handler.handle(event402(monthly(null)))
    await until(() => h.calls.length === 1)
    await busy
    await h.handler.handle(event402(monthly("2h 30m")))
    await h.handler.handle({ providerID: "google-ai-plan", response: later() })
    release()
    await until(() => h.calls.length === 2)
    await sleep(10)
    assert.deepEqual(h.calls.map((call) => call.operation), ["google_limit", expected])
    h.handler.close()
  }
})

test("shared inline deadline cancels a stalled 402/429 body stream and subtracts slow body read time from worker wait", async () => {
  const stalled = stream()
  const h = harness({ inlineBudgetMs: 50 })
  const started = Date.now()
  await h.handler.handle({ response: { status: 402, headers: new Headers(), clone: () => ({ body: stalled.body }) } })
  assert.ok(Date.now() - started < 150, "stalled body held the hook")
  assert.equal(stalled.seen.cancelled, 1)
  assert.deepEqual(h.calls, [])

  const json = body(monthly("2h 30m"))
  let finished = false
  const slow = stream(async () => { await sleep(70); return { done: false, value: Buffer.from(json) } }, async () => ({ done: true }))
  const slowHarness = harness({ inlineBudgetMs: 120, run: () => sleep(120).then(() => { finished = true; return { state: "marked" } }) })
  const begun = Date.now()
  await slowHarness.handler.handle({ response: { status: 402, headers: new Headers(), clone: () => ({ body: slow.body }) } })
  const elapsed = Date.now() - begun
  assert.ok(elapsed >= 100 && elapsed < 180, `handle took ${elapsed}ms`)
  assert.equal(finished, false, "the hook waited for the whole worker")
  await sleep(150)
  assert.equal(finished, true, "the worker must still finish in the background")
  assert.equal(slowHarness.calls.length, 1)
})

test("settle awaits an in-flight worker after handle times out, and returns promptly when idle, over budget, or aborted", async () => {
  let done = false
  const h = harness({ inlineBudgetMs: 20, settleBudgetMs: 500, run: () => sleep(80).then(() => { done = true; return {} }) })
  await h.handler.handle(event402(monthly("2h 30m")))
  assert.equal(done, false)
  await h.handler.settle(undefined)
  assert.equal(done, true)

  const idle = harness()
  const idleStart = Date.now()
  await idle.handler.settle(undefined)
  assert.ok(Date.now() - idleStart < 50)

  let slowDone = false
  const over = harness({ inlineBudgetMs: 20, settleBudgetMs: 40, run: () => sleep(200).then(() => { slowDone = true; return {} }) })
  await over.handler.handle(event402(monthly("2h 30m")))
  const overStart = Date.now()
  await over.handler.settle(undefined)
  assert.ok(Date.now() - overStart < 120, "settle waited past its budget")
  assert.equal(slowDone, false)

  const aborted = new AbortController()
  const pending = harness({ inlineBudgetMs: 20, settleBudgetMs: 500, run: () => sleep(200).then(() => ({})) })
  await pending.handler.handle(event402(monthly("2h 30m")))
  aborted.abort()
  const abortStart = Date.now()
  await pending.handler.settle(aborted.signal)
  assert.ok(Date.now() - abortStart < 50, "settle ignored the abort")
  pending.handler.close()
  over.handler.close()
})

test("disabled router, closed handler, or non-google providerID skips all work", async () => {
  const disabled = harness({ enabled: async () => false })
  const off = probe(402, body(monthly("2h 30m")))
  await disabled.handler.handle({ providerID: "google-ai-plan", response: off.response })
  assert.deepEqual(disabled.calls, [])

  const closed = harness()
  closed.handler.close()
  const shut = probe(402, body(monthly("2h 30m")))
  await closed.handler.handle({ providerID: "google-ai-plan", response: shut.response })
  assert.deepEqual(closed.calls, [])
  assert.equal(shut.seen.cloned, 0)

  const other = harness()
  const foreign = probe(402, body(monthly("2h 30m")))
  await other.handler.handle({ providerID: "openai", response: foreign.response })
  const foreignRecovery = probe(200)
  await other.handler.handle({ providerID: "anthropic", response: foreignRecovery.response })
  assert.deepEqual(other.calls, [])
  assert.equal(foreign.seen.cloned, 0)
  assert.equal(foreignRecovery.seen.cloned, 0)
  other.handler.close()
})

const activeRecord = () => JSON.stringify({ version: 1, cleared: false, until: NOW_SECONDS + 3600 })

test("a stalled enabled() check cannot hold a 402 past the inline deadline", async () => {
  let answer
  const h = harness({ inlineBudgetMs: 40, enabled: () => new Promise((resolve) => { answer = resolve }) })
  const outcome = await Promise.race([h.handler.handle(event402(monthly("2h 30m"))).then(() => "returned"),
    sleep(300).then(() => "hung")])
  assert.equal(outcome, "returned")
  answer(true)
  await sleep(10)
  assert.deepEqual(h.calls, [])
  h.handler.close()
})

test("an older 200 whose store read resolves late cannot replace a newer queued mark", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "google-limit-events-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, "google-limit.json"), activeRecord())
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const h = harness({ stateDir: dir, run: (n) => (n === 1 ? gate : undefined) })
  // Fake bodies resolve in microtasks, so both marks are offered before the 200's file read can finish.
  const limited = () => {
    const fake = stream(async () => ({ done: false, value: Buffer.from(body(monthly("2h 30m"))) }), async () => ({ done: true }))
    return { response: { status: 402, headers: new Headers(), clone: () => ({ body: fake.body }) } }
  }
  const stale = h.handler.handle({ response: ok() })
  h.set(T + 1000)
  const first = h.handler.handle(limited())
  h.set(T + 2000)
  const second = h.handler.handle(limited())
  await stale
  release()
  await Promise.all([first, second])
  await h.handler.settle(undefined)
  assert.deepEqual(h.calls.map((call) => [call.operation, call.payload.observed_at_ms]),
    [["google_limit", T + 1000], ["google_limit", T + 2000]])
  h.handler.close()
})

test("monthly wording is matched only across a bounded gap", async () => {
  const h = harness()
  await h.handler.handle(event402(`You've reached your monthly ${"x".repeat(201)} allowance.`))
  assert.deepEqual(h.calls, [])
  h.handler.close()
})

test("a FIFO in place of the store reads as unpaused without blocking", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "google-limit-events-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  execFileSync("mkfifo", [join(dir, "google-limit.json")])
  const h = harness({ stateDir: dir })
  await h.handler.handle({ response: ok() })
  assert.deepEqual(h.calls, [])
  h.handler.close()
})
