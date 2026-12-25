import assert from "node:assert/strict"
import { test } from "node:test"
import { HEADLESS_MAX_PICKS, HEADLESS_PREFIX, createHeadlessPicks } from "../../src/headless-picks.js"

const TTL_MS = 48 * 3600 * 1000
const NOW = 1_800_000_000_000

// A Map-backed store like the host's: JSON values, scan by prefix with an `after` cursor and a `limit`.
function memoryStore(entries = new Map()) {
  return {
    entries,
    get: async (key) => entries.has(key) ? JSON.parse(entries.get(key)) : undefined,
    set: async (key, value) => { entries.set(key, JSON.stringify(value)) },
    remove: async (key) => { entries.delete(key) },
    scan: async ({ prefix = "", after, limit = 100 } = {}) => {
      const keys = [...entries.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
      const page = keys.slice(0, limit)
      return { entries: page.map((key) => ({ key, value: JSON.parse(entries.get(key)) })),
        ...(keys.length > limit && { next: page.at(-1) }) }
    },
  }
}

// A sequential queue like index.js's enqueue: actions run one at a time, in order, and never reject.
function sequentialEnqueue() {
  let queue = Promise.resolve()
  return (action) => {
    const run = queue.then(() => action({ cancelled: false })).then(() => true, () => false)
    queue = run
    return run
  }
}

const record = (t, over = {}) => ({ v: 1, s: "a".repeat(32), t, work_kind: "review", size_group: "short",
  rateable: true, refs: [["openai/gpt-x", { provider: "openai", model: "gpt-x" }]], ...over })
const keysWithPrefix = (entries, prefix) => [...entries.keys()].filter((key) => key.startsWith(prefix)).sort()

function harness({ entries = new Map(), now = () => NOW, parse } = {}) {
  const store = memoryStore(entries)
  const picks = createHeadlessPicks({ store, enqueue: sequentialEnqueue(), ttlMs: TTL_MS, now, ...(parse && { parse }) })
  return { store, entries, picks }
}

test("the prefix and cap are the shipped constants", () => {
  assert.equal(HEADLESS_PREFIX, "headless-pick/")
  assert.equal(HEADLESS_MAX_PICKS, 500)
})

test("put then get round-trips the record", async () => {
  const { picks } = harness()
  const value = record(NOW)
  await picks.put("p1", value)
  assert.deepEqual(await picks.get("p1"), value)
})

test("remove drops one pick and leaves the others and the interactive keys", async () => {
  const { picks, entries } = harness()
  await picks.put("p1", record(NOW))
  await picks.put("p2", record(NOW))
  entries.set("pick/p1", JSON.stringify(record(NOW)))
  assert.equal(await picks.remove("p1"), true)
  assert.equal(await picks.get("p1"), null)
  assert.notEqual(await picks.get("p2"), null)
  assert.ok(entries.has("pick/p1"))
})

test("remove with no writable store answers false", async () => {
  const picks = createHeadlessPicks({ store: { get: async () => undefined }, enqueue: async () => true, ttlMs: TTL_MS })
  assert.equal(await picks.remove("p1"), false)
})

test("get returns null for a missing pick", async () => {
  const { picks } = harness()
  assert.equal(await picks.get("nope"), null)
})

test("the 501st put evicts the oldest record and keeps the newest 500", async () => {
  const { picks, entries } = harness()
  for (let i = 0; i <= HEADLESS_MAX_PICKS; i += 1) {
    await picks.put(`p${i}`, record(NOW - (HEADLESS_MAX_PICKS + 1 - i)))
  }
  assert.equal(keysWithPrefix(entries, HEADLESS_PREFIX).length, HEADLESS_MAX_PICKS)
  assert.equal(await picks.get("p0"), null)
  assert.notEqual(await picks.get("p1"), null)
  assert.notEqual(await picks.get(`p${HEADLESS_MAX_PICKS}`), null)
})

test("an expired record reads as null and a put removes it", async () => {
  const { picks, entries } = harness()
  await picks.put("old", record(NOW - TTL_MS - 1))
  assert.equal(await picks.get("old"), null)
  assert.deepEqual(keysWithPrefix(entries, HEADLESS_PREFIX), [])
})

test("a record exactly at the ttl is still live", async () => {
  const { picks } = harness()
  await picks.put("edge", record(NOW - TTL_MS))
  assert.notEqual(await picks.get("edge"), null)
})

test("an expired record seeded directly reads as null", async () => {
  const entries = new Map([[`${HEADLESS_PREFIX}old`, JSON.stringify(record(NOW - TTL_MS - 1))]])
  const { picks } = harness({ entries })
  assert.equal(await picks.get("old"), null)
})

test("a malformed record reads as null, and a put drops it", async () => {
  const entries = new Map([[`${HEADLESS_PREFIX}bad`, JSON.stringify({ v: 1 })]])
  const { picks } = harness({ entries })
  assert.equal(await picks.get("bad"), null)
  await picks.put("good", record(NOW))
  assert.deepEqual(keysWithPrefix(entries, HEADLESS_PREFIX), [`${HEADLESS_PREFIX}good`])
})

test("clear removes only headless-pick keys and leaves interactive pick keys", async () => {
  const entries = new Map([["pick/x", JSON.stringify(record(NOW))]])
  const { picks } = harness({ entries })
  await picks.put("a", record(NOW))
  await picks.put("b", record(NOW))
  await picks.clear()
  assert.deepEqual([...entries.keys()], ["pick/x"])
})

test("a store whose get throws reads as null", async () => {
  const picks = createHeadlessPicks({
    store: { set: async () => {}, get: async () => { throw new Error("host down") } },
    enqueue: sequentialEnqueue(), ttlMs: TTL_MS, now: () => NOW,
  })
  assert.equal(await picks.get("p1"), null)
})

test("get returns the parse result, and null when parse refuses", async () => {
  const entries = new Map([[`${HEADLESS_PREFIX}p1`, JSON.stringify(record(NOW))]])
  const parsed = harness({ entries, parse: (value) => ({ ...value, parsed: true }) })
  assert.equal((await parsed.picks.get("p1")).parsed, true)
  const refused = harness({ entries, parse: () => null })
  assert.equal(await refused.picks.get("p1"), null)
})

test("a store with no set makes every call a no-op that returns null", async () => {
  const picks = createHeadlessPicks({ store: { get: async () => record(NOW) }, enqueue: sequentialEnqueue(),
    ttlMs: TTL_MS, now: () => NOW })
  await picks.put("p1", record(NOW))
  assert.equal(await picks.get("p1"), null)
  await picks.clear()
})

test("a missing store makes every call a no-op that returns null", async () => {
  const picks = createHeadlessPicks({ store: undefined, enqueue: sequentialEnqueue(), ttlMs: TTL_MS, now: () => NOW })
  await picks.put("p1", record(NOW))
  assert.equal(await picks.get("p1"), null)
  await picks.clear()
})
