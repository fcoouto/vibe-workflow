import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { join } from "node:path"

const PROVIDER = "google-ai-plan"
const FILE = "google-limit.json"
const MAX_BODY = 65536
const MIN_RESET = 300
const FALLBACK = 4 * 3600
// The same window as runtime/plans/google/limit.py: 31 days plus CLOCK_MARGIN.
const MAX_PAUSE = 31 * 86400 + 60
const EXPIRED = Symbol("expired")
const UNIT = { d: 86400, h: 3600, m: 60, s: 1 }
// OpenCode's rewritten 402 and Google's raw 429 wording for the monthly and daily allowances.
const MONTHLY = /reached (?:your monthly|today's) .{0,200}?(?:allowance|limit)/i
const RATE_MONTHLY = /rate limit exceeded(?: for model \S+)? \((?:limit: \d+ )?(?:tokens|requests|usage|allowance) per (?:month|day)\)/i
const INELIGIBLE = /doesn['’]t have an eligible Google AI/i
const QUOTA_ID = /Month|Per30Days|Week|PerDay/
const COUNTDOWN = /(?:resets|retry) in ((?:\d+\s*[dhms]\s*)+)/i
const ZERO_LIMIT = /limit:\s*0(?!\d)/i
const NO_RETRY_TIER = /please upgrade your tier/i

const inRange = (seconds) => Number.isInteger(seconds) && seconds >= MIN_RESET && seconds <= MAX_PAUSE ? seconds : null
// "2d 3h", "2h30m" or "45m" as seconds; null when the text names no unit.
function durationOf(text) {
  const parts = [...text.matchAll(/(\d+)\s*([dhms])/gi)]
  return parts.length ? parts.reduce((sum, [, count, unit]) => sum + Number(count) * UNIT[unit.toLowerCase()], 0) : null
}
const countdownOf = (message) => {
  const match = COUNTDOWN.exec(message)
  return match ? durationOf(match[1]) : null
}
// A RetryInfo delay such as "3600s", or null.
const retryDelayOf = (value) => typeof value === "string" && /^\d+(?:\.\d+)?s$/.test(value) ? Math.ceil(parseFloat(value)) : null
// Retry-After as seconds, numeric or HTTP-date, measured from the moment the response was observed.
function headerSeconds(value, observed) {
  if (typeof value !== "string") return null
  if (/^\d+$/.test(value.trim())) return Number(value)
  const when = Date.parse(value)
  return Number.isFinite(when) ? Math.ceil((when - observed) / 1000) : null
}

function limitOf402(message) {
  if (INELIGIBLE.test(message)) return { kind: "ineligible", retry_after_seconds: null }
  if (MONTHLY.test(message)) return { kind: "quota", retry_after_seconds: inRange(countdownOf(message)) }
  return null
}

// A raw 429 pauses only with explicit monthly or daily evidence; a bare Retry-After is a transient rate limit.
function limitOf429(error, message, retryAfter, observed) {
  const details = Array.isArray(error.details) ? error.details.filter((d) => d && typeof d === "object") : []
  const typeOf = (detail) => typeof detail["@type"] === "string" ? detail["@type"] : ""
  const violations = details.filter((d) => typeOf(d).endsWith("QuotaFailure"))
    .flatMap((d) => Array.isArray(d.violations) ? d.violations : [])
  const info = details.find((d) => typeOf(d).endsWith("RetryInfo"))
  const zero = violations.some((v) => String(v?.quotaValue) === "0") || ZERO_LIMIT.test(message)
  const monthly = MONTHLY.test(message) || RATE_MONTHLY.test(message)
    || violations.some((v) => QUOTA_ID.test(String(v?.quotaId ?? "")))
  if (zero || !monthly) return null
  const retry = inRange(retryDelayOf(info?.retryDelay)) ?? inRange(headerSeconds(retryAfter, observed))
    ?? inRange(countdownOf(message))
  if (retry === null && NO_RETRY_TIER.test(message)) return null
  return { kind: "quota", retry_after_seconds: retry }
}

function classify(status, text, retryAfter, observed) {
  let parsed
  try { parsed = JSON.parse(text) } catch { return null }
  const error = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed
  if (!error || typeof error !== "object") return null
  const message = typeof error.message === "string" ? error.message : ""
  return status === 402 ? limitOf402(message) : limitOf429(error, message, retryAfter, observed)
}

// The body's first MAX_BODY bytes as text. A stalled stream never resolves, so the caller's deadline ends it.
async function readBody(reader) {
  const parts = []
  let size = 0
  while (size < MAX_BODY) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = Buffer.from(value)
    parts.push(chunk)
    size += chunk.length
  }
  return Buffer.concat(parts).subarray(0, MAX_BODY).toString("utf8")
}

function deadline(ms) {
  let timer
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(EXPIRED), ms) })
  return { expired, clear: () => clearTimeout(timer) }
}

function cancel(stream) {
  try { stream.cancel()?.catch?.(() => {}) } catch {}
}

// Watches `http.response` for Google AI plan limits: 402 and raw 429 pause the plan, a 200 clears any pause. Work
// runs through `run(operation, payload, signal)` one job at a time. Nothing here throws into the host.
export function createGoogleLimitHandler({ stateDir, enabled, run, now = Date.now, inlineBudgetMs = 2000,
  settleBudgetMs = 2000 }) {
  let closed = false
  let latestRecoveryMs = 0
  // The job running now, and the one waiting behind it. A job's `settled` resolves once its run ends or a later event replaces it.
  let current = null
  let queued = null
  const abort = new AbortController()
  const clock = () => Math.trunc(now())
  const eventId = () => randomBytes(16).toString("hex")
  const endOf = (payload) => payload.observed_at_ms + (payload.retry_after_seconds ?? FALLBACK) * 1000

  function job(operation, payload) {
    let finish
    const settled = new Promise((resolve) => { finish = resolve })
    return { operation, payload, settled, finish }
  }

  function schedule() {
    if (closed || current || !queued) return
    const active = current = queued
    queued = null
    const work = (async () => {
      try {
        if (!abort.signal.aborted && await enabled()) await run(active.operation, active.payload, abort.signal)
      } catch {}
    })()
    work.finally(() => { active.finish(); current = null; schedule() })
  }

  // A pending mark of the same kind merges into the newer event and keeps the longer deadline. Otherwise an older
  // event is dropped, and a newer one replaces the pending job, which then finishes without running.
  function offer(operation, payload) {
    if (closed) return Promise.resolve()
    if (queued?.operation === "google_limit" && operation === "google_limit" && queued.payload.kind === payload.kind) {
      const base = payload.observed_at_ms >= queued.payload.observed_at_ms ? payload : queued.payload
      const end = Math.max(endOf(queued.payload), endOf(payload))
      const seconds = Math.min(MAX_PAUSE, Math.ceil((end - base.observed_at_ms) / 1000))
      const fallback = seconds === FALLBACK && base.retry_after_seconds === null
      queued.payload = { ...base, retry_after_seconds: payload.kind === "ineligible" || fallback ? null : seconds }
      return queued.settled
    }
    if (queued && queued.payload.observed_at_ms > payload.observed_at_ms) return queued.settled
    queued?.finish()
    queued = job(operation, payload)
    const waiting = queued
    schedule()
    return waiting.settled
  }

  // Whether a pause is active in the store. Symlinks, non-files, oversize, malformed and expired stores all read as none.
  // One handle for check and read, so the path cannot be swapped between them. O_NONBLOCK keeps a FIFO from hanging.
  async function paused(observed) {
    let handle
    try {
      handle = await open(join(stateDir, FILE),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAX_BODY) return false
      const buffer = Buffer.alloc(info.size)
      const { bytesRead } = await handle.read(buffer, 0, info.size, 0)
      const record = JSON.parse(buffer.toString("utf8", 0, bytesRead))
      return Boolean(record && typeof record === "object" && record.cleared !== true
        && Number.isFinite(record.until) && record.until > Math.floor(observed / 1000))
    } catch {
      return false
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  async function recovered(observed) {
    latestRecoveryMs = Math.max(latestRecoveryMs, observed)
    if (!current && !queued && !(await paused(observed))) return
    offer("google_limit_clear", { observed_at_ms: observed, event_id: eventId() })
  }

  // The 402 or 429 is cloned before the first await: the host may read the original body as soon as this hook yields.
  async function limited(response, status) {
    const observed = clock()
    const retryAfter = response.headers?.get?.("retry-after") ?? null
    let body
    try { body = response.clone().body } catch {}
    if (!body) return
    const budget = deadline(inlineBudgetMs)
    let reader = null
    try {
      const on = await Promise.race([enabled(), budget.expired])
      if (on === EXPIRED || !on || closed) return
      reader = body.getReader()
      const text = await Promise.race([readBody(reader), budget.expired])
      if (text === EXPIRED || observed <= latestRecoveryMs) return
      const limit = classify(status, text, retryAfter, observed)
      if (!limit || closed) return
      await Promise.race([offer("google_limit", { ...limit, observed_at_ms: observed, event_id: eventId() }), budget.expired])
    } catch {} finally {
      budget.clear()
      cancel(reader ?? body)
    }
  }

  async function handle(event) {
    try {
      const provider = event?.providerID ?? event?.model?.providerID
      if (closed || (provider != null && provider !== PROVIDER)) return
      const status = event?.response?.status
      if (status === 200) await recovered(clock())
      else if (status === 402 || status === 429) await limited(event.response, status)
    } catch {}
  }

  // Waits for the newest queued or running job, bounded by settleBudgetMs and the caller's signal.
  async function settle(signal) {
    const waiting = queued ?? current
    if (closed || !waiting || signal?.aborted) return
    const stop = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(settleBudgetMs)])
    if (stop.aborted) return
    await Promise.race([waiting.settled, new Promise((resolve) => stop.addEventListener("abort", resolve, { once: true }))])
  }

  function close() {
    closed = true
    const waiting = queued
    queued = null
    waiting?.finish()
    abort.abort()
  }

  return { handle, settle, close }
}
