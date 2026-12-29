import { isAbsolute } from "node:path"

const PROVIDER = "openai"
const TOKEN_SHARING_CODE = "subscription_sharing_usage_limit_exceeded"
const LEGACY_USAGE_CODE = "usage_limit_reached"
const MAX_BODY = 65536
const MAX_ID = 256
const MAX_SEEN = 256
const LOOKUP_MS = 2000

const eventStatusMismatch = (value) => value !== undefined && value !== null && value !== 429
const numericStatusMismatch = (value) => typeof value === "number" && value !== 429

// True when `body` carries a ChatGPT subscription usage-limit error (token sharing or legacy Codex HTTP/WebSocket).
// Explicit HTTP/event statuses must be 429; WebSocket frames often omit `error.status` and may carry string
// `response.status: "failed"`, so only numeric frame statuses reject non-429 values.
export function isChatgptUsageLimit(body, status, { legacy = true } = {}) {
  if (typeof body !== "string" || !body || body.length > MAX_BODY || eventStatusMismatch(status)) return false
  if (status === 429 && body.includes(TOKEN_SHARING_CODE)) return true
  if (!legacy) return false
  let parsed
  try { parsed = JSON.parse(body) } catch { return false }
  if (!parsed || typeof parsed !== "object") return false
  if (numericStatusMismatch(parsed.status) || numericStatusMismatch(parsed.status_code)) return false
  const response = parsed.response && typeof parsed.response === "object" ? parsed.response : null
  if (response && (numericStatusMismatch(response.status) || numericStatusMismatch(response.status_code))) return false
  for (const candidate of [parsed.error, response?.error]) {
    if (candidate && typeof candidate === "object"
        && (candidate.type === LEGACY_USAGE_CODE || candidate.code === LEGACY_USAGE_CODE)) {
      return true
    }
  }
  return false
}

// Watches the one session.step.failed stream for OpenCode's `provider.chatgpt-limit` or a legacy Codex
// `usage_limit_reached` error on an `openai` step, then marks Smart Router's ChatGPT limit pause.
export function createChatgptLimitHandler(ctx, { location, signal, enabled, mark }) {
  const seen = new Set()
  let busy = false
  const sameLocation = (other) => typeof other?.directory === "string" && isAbsolute(other.directory)
    && other.directory === location.directory && other.workspaceID === location.workspaceID
  const remember = (id) => {
    seen.add(id)
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value)
  }
  async function lookupAndMark(sessionID, assistantMessageID) {
    if (!(await enabled()) || signal.aborted) return
    const lookup = AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_MS)])
    const rows = await ctx.session.context({ sessionID }, { signal: lookup })
    if (lookup.aborted) return
    const list = Array.isArray(rows) ? rows : rows?.data
    const found = Array.isArray(list) ? list.filter((row) => row?.type === "assistant" && row.id === assistantMessageID) : []
    const model = found.length === 1 ? found[0].model : null
    if (model?.providerID !== PROVIDER) return
    if (!(await enabled()) || signal.aborted) return
    mark()
  }
  return (event) => {
    try {
      const error = event?.data?.error ?? event?.error ?? event?.properties?.error
      if (error?.type === "provider.chatgpt-limit") {
        mark()
        return
      }
      const id = event?.id
      const data = event?.data
      if (typeof id !== "string" || !id || id.length > MAX_ID || busy || seen.has(id)) return
      if (typeof data?.sessionID !== "string" || !data.sessionID) return
      if (typeof data.assistantMessageID !== "string" || !data.assistantMessageID) return
      if (!sameLocation(event.location) || signal.aborted) return
      if (typeof ctx?.session?.context !== "function") return
      if (!isChatgptUsageLimit(data.error?.response?.body, data.error?.status)) return
      remember(id)
      busy = true
      lookupAndMark(data.sessionID, data.assistantMessageID).catch(() => {}).finally(() => { busy = false })
    } catch {}
  }
}
