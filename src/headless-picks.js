// Stores headless picks in the plugin storage, apart from the interactive `pick/` records. Writes, removals and
// scans go through the caller's queue (`enqueue`), so nothing here blocks an answer. A missing or failing store
// reads as null and never throws.
export const HEADLESS_PREFIX = "headless-pick/"
export const HEADLESS_MAX_PICKS = 500

// Accepts a stored value only if it has the record shape written today; the caller may pass a stricter parser.
const defaultParse = (value) => value?.v === 1 && typeof value.s === "string" && Number.isSafeInteger(value.t)
  ? value
  : null

export function createHeadlessPicks({ store, enqueue, ttlMs, now = Date.now, parse = defaultParse }) {
  const live = typeof store?.set === "function"
  const keyOf = (pickID) => `${HEADLESS_PREFIX}${pickID}`

  // Every stored headless pick, one page at a time. A cancelled operation stops before each page and each entry.
  async function scan(op, visit) {
    let after
    for (;;) {
      if (op.cancelled) return
      const page = await store.scan({ prefix: HEADLESS_PREFIX, limit: 100, ...(after !== undefined && { after }) })
      for (const { key, value } of page.entries) {
        if (op.cancelled) return
        await visit(key, value)
      }
      if (!page.next || !page.entries.length) return
      after = page.next
    }
  }

  // Drops expired and malformed records, then the oldest live ones beyond HEADLESS_MAX_PICKS.
  async function prune(op) {
    const survivors = []
    await scan(op, async (key, value) => {
      const record = parse(value)
      if (record && now() - record.t <= ttlMs) survivors.push({ key, t: record.t })
      else await store.remove(key)
    })
    survivors.sort((a, b) => a.t - b.t)
    for (const { key } of survivors.slice(0, Math.max(0, survivors.length - HEADLESS_MAX_PICKS))) {
      if (op.cancelled) return
      await store.remove(key)
    }
  }

  return {
    // Queues the write, then queues a prune. The returned promise settles once the prune has run.
    put(pickID, record) {
      if (!live) return Promise.resolve(false)
      enqueue(() => store.set(keyOf(pickID), record))
      return enqueue((op) => prune(op))
    },
    // A missing, malformed or expired record reads as null.
    async get(pickID) {
      if (!live) return null
      try {
        const record = parse(await store.get(keyOf(pickID)))
        if (!record || !(now() - record.t <= ttlMs)) return null
        return record
      } catch {
        return null
      }
    },
    // Queues the removal of one pick, so it cannot be read again. Settles once the removal has run.
    remove(pickID) {
      if (!live) return Promise.resolve(false)
      return enqueue(() => store.remove(keyOf(pickID)))
    },
    // Queues the removal of every headless pick key and leaves other keys alone.
    clear() {
      if (!live) return Promise.resolve(false)
      return enqueue((op) => scan(op, (key) => store.remove(key)))
    },
  }
}
