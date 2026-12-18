import { randomBytes } from "node:crypto"
import { isAbsolute } from "node:path"

const PROVIDER = "agy-client"
// The same ceiling as MAX_PAUSE in runtime/plans/antigravity/agy.py: eight days.
export const MAX_PAUSE_SECONDS = 8 * 86400
// A rate-limit burst without a usable retry pauses this long, not the runtime's four-hour fallback.
export const RATE_LIMIT_DEFAULT_SECONDS = 60
// The quota codes agy-client's 429 bodies carry.
const CODES = new Set(["insufficient_quota", "rate_limit_exceeded"])
// The quota groups of runtime/plans/antigravity/route.py, matched the same way.
const GROUPS = [["claude", "claude"], ["gpt", "claude"], ["gemini", "gemini-pro"]]
const MAX_BODY = 65536
const MAX_ID = 256
const MAX_SEEN = 256
const LOOKUP_MS = 2000

// The `agy usage` quota group of a host model, or null when its id names none.
export function groupOf(modelID) {
  if (typeof modelID !== "string") return null
  const hit = GROUPS.find(([token]) => modelID.includes(token))
  return hit ? hit[1] : null
}

// The quota code of a 429 body, or null unless the body is a JSON error object naming a known code.
function codeOf(body) {
  if (typeof body !== "string" || body.length > MAX_BODY) return null
  let parsed
  try { parsed = JSON.parse(body) } catch { return null }
  const code = parsed?.error?.code
  return CODES.has(code) ? code : null
}

// The retry in whole seconds, rounded up, or undefined when the host gave none usable.
function retryOf(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  const seconds = Math.ceil(ms / 1000)
  return seconds <= MAX_PAUSE_SECONDS ? seconds : undefined
}

// Watches the one session.step.failed stream for an agy-client quota error on the failed step's own model, and marks
// that quota group in Smart Router's AGY cooldown. It never awaits and never queues: a failure that arrives while one
// lookup or mark is open is dropped.
export function createAgyLimitHandler(ctx, { location, signal, enabled, mark, now = Date.now }) {
  const seen = new Set()
  let busy = false
  const sameLocation = (other) => typeof other?.directory === "string" && isAbsolute(other.directory)
    && other.directory === location.directory && other.workspaceID === location.workspaceID
  const remember = (id) => {
    seen.add(id)
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value)
  }
  async function lookupAndMark(sessionID, assistantMessageID, failure) {
    if (!(await enabled()) || signal.aborted) return
    const lookup = AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_MS)])
    const rows = await ctx.session.context({ sessionID }, { signal: lookup })
    if (lookup.aborted) return
    const list = Array.isArray(rows) ? rows : rows?.data
    const found = Array.isArray(list) ? list.filter((row) => row?.type === "assistant" && row.id === assistantMessageID) : []
    const model = found.length === 1 ? found[0].model : null
    if (model?.providerID !== PROVIDER) return
    const group = groupOf(model.id)
    if (!group) return
    if (!(await enabled()) || signal.aborted) return
    // select.py accepts only a 32-hex event_id, so the OpenCode id stays here for dedupe and a fresh one is sent.
    const request = { observed_at_ms: failure.observed, event_id: randomBytes(16).toString("hex"), group }
    if (failure.retry !== undefined) request.retry_after_seconds = failure.retry
    await mark(request)
  }
  return (event) => {
    try {
      const id = event?.id
      const data = event?.data
      if (typeof id !== "string" || !id || id.length > MAX_ID || busy || seen.has(id)) return
      if (typeof data?.sessionID !== "string" || !data.sessionID) return
      if (typeof data.assistantMessageID !== "string" || !data.assistantMessageID) return
      if (!sameLocation(event.location) || signal.aborted) return
      if (typeof ctx?.session?.context !== "function") return
      const error = data.error
      const code = error?.status === 429 ? codeOf(error.response?.body) : null
      if (code === null) return
      remember(id)
      busy = true
      // Only a rate-limit burst falls back to the short pause; insufficient_quota keeps the runtime fallback.
      const retry = retryOf(error.retryAfterMs) ?? (code === "rate_limit_exceeded" ? RATE_LIMIT_DEFAULT_SECONDS : undefined)
      const failure = { id, observed: now(), retry }
      lookupAndMark(data.sessionID, data.assistantMessageID, failure).catch(() => {}).finally(() => { busy = false })
    } catch {}
  }
}
