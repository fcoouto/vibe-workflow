import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { sessionProvider } from "./agy-client.js"
import { cliProvider } from "./cli-providers.js"
import { isRunning, serverStart } from "./session-titles.js"

export const DESCRIPTION = "vibe-workflow session move continue"
export const SETTLE_MS = 250
export const RETRY_MS = 500
export const MAX_MOVES_PER_USER = 2

const CONTROL = /[\u0000-\u001f\u007f]/
const FAILED = new Set(["session.execution.failed", "session.execution.interrupted", "session.deleted"])
const LIMITS = { moves: 128, claims: 256, generations: 256 }
// Shared by every location copy in the process, so a move and its claim are seen once across copies.
const SHARED = Symbol.for("vibe-workflow.agy-move.v1")
globalThis[SHARED] ??= { recentMoves: new Map(), claimed: new Set() }
const shared = globalThis[SHARED]

// The real folder behind a path, so a symlinked checkout matches its target. Null unless the path is absolute.
function canonical(dir) {
  if (typeof dir !== "string" || !isAbsolute(dir)) return null
  try { return realpathSync(dir) } catch { return dir }
}

// Stores `value` as the newest entry for `key`, dropping the oldest entry past `limit`.
function keep(map, key, value, limit) {
  map.delete(key)
  map.set(key, value)
  if (map.size > limit) map.delete(map.keys().next().value)
}

function rowsOf(raw) {
  const list = Array.isArray(raw) ? raw : raw?.messages ?? raw?.data
  return Array.isArray(list) ? list : null
}

// The turn that ends the list: its assistant rows after the last user or synthetic row, each with the folder it ran in.
// A location-switched row names the folder of the rows before it. An idle row keeps the turn only when it succeeded
// (OpenCode 2.6.3's outcome is "succeeded"; "completed" is a tool state, not a turn outcome) and carries no error.
// Null unless every other row is an assistant row on the AGY provider with no error.
function turnOf(list, here, providerID) {
  const entries = []
  let folder = here
  for (let i = list.length - 1; i >= 0 && list[i]?.type !== "user" && list[i]?.type !== "synthetic"; i--) {
    const row = list[i]
    if (row?.type === "location-switched") {
      const from = row.previous?.location?.directory
      if (typeof from === "string" && isAbsolute(from)) folder = from
    } else if (row?.type === "idle") {
      if ((row.outcome !== undefined && row.outcome !== "succeeded") || row.error != null) return null
    } else if (row?.type === "assistant" && row.model?.providerID === providerID && row.error == null) {
      entries.push({ row, folder })
    } else return null
  }
  return entries.length === 0 ? null : entries.reverse()
}

// The turn's completed `executed: true` session move call whose target is `here`. A relative target resolves against
// the folder its row ran in, and a leading ~ expands to the home folder. Any other target matches nothing.
// OpenCode 2.6.3 keeps an assistant row's tool calls in `content`; older rows used `parts`.
function movePartOf(entries, here, moveTool) {
  for (const { row, folder } of entries) {
    const parts = Array.isArray(row.content) ? row.content : Array.isArray(row.parts) ? row.parts : []
    for (const part of parts) {
      if (part?.type !== "tool" || part.name !== moveTool || part.executed !== true || part.state?.status !== "completed") continue
      const dir = part.state?.input?.directory
      if (typeof dir !== "string" || dir.trim() === "") continue
      const expanded = dir === "~" ? homedir() : dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir
      if (canonical(resolve(folder, expanded)) === here) return part
    }
  }
  return undefined
}

// One copy's resume logic. A move's resume runs on the destination copy only, once per turn (claimed in `shared`).
export function createAgySessionMove(ctx, { refreshNotes = async () => {}, started = serverStart(), settleMs = SETTLE_MS,
  retryMs = RETRY_MS, lookupMs = 2000, ttlMs = 10000, now = Date.now, providers } = {}) {
  const here = canonical(ctx.location?.directory)
  const generations = new Map()
  const timers = new Set()
  let tick = 0
  let closed = false

  // Waits `ms` unless stop() runs first. stop() resolves the wait; the caller's live() check decides what follows.
  function pause(sessionID, ms) {
    return new Promise((resolve) => {
      const entry = { sessionID, stop: () => { clearTimeout(handle); timers.delete(entry); resolve() } }
      const handle = setTimeout(entry.stop, ms)
      handle.unref()
      timers.add(entry)
    })
  }

  // Settles a session lookup with its result, or rejects after lookupMs or when stop() runs.
  function bounded(sessionID, lookup) {
    return new Promise((resolve, reject) => {
      const finish = () => { clearTimeout(handle); timers.delete(entry) }
      const entry = { sessionID, stop: () => { finish(); reject(new Error("stopped")) } }
      const handle = setTimeout(() => { finish(); reject(new Error("lookup timed out")) }, lookupMs)
      handle.unref()
      timers.add(entry)
      lookup.then((value) => { finish(); resolve(value) }, (error) => { finish(); reject(error) })
    })
  }

  function cancel(sessionID) {
    for (const entry of [...timers]) if (entry.sessionID === sessionID) entry.stop()
  }

  // A new generation for the session: every step begun under an older one stops at its next live() check.
  function bump(sessionID) {
    keep(generations, sessionID, ++tick, LIMITS.generations)
    cancel(sessionID)
  }

  // One resume attempt. Each await is followed by live(), so a started, failed, deleted or closed session stops it.
  async function resume(sessionID) {
    if (closed || here === null || CONTROL.test(here) || typeof ctx.session?.synthetic !== "function"
      || typeof ctx.session?.context !== "function") return
    const gen = generations.get(sessionID) ?? 0
    const live = () => !closed && (generations.get(sessionID) ?? 0) === gen
    // The provider is resolved inside the same bounded read, so the one deadline covers the default-model lookup too.
    const read = () => bounded(sessionID, Promise.all([ctx.session.get({ sessionID }), ctx.session.context({ sessionID })])
      .then(async ([info, raw]) => [info, raw, await sessionProvider(ctx, info)]))

    const [info, raw, providerID] = await read()
    if (!live()) return
    const list = rowsOf(raw)
    const cli = cliProvider(providerID, providers)
    if (typeof info?.parentID === "string" || !cli || typeof cli.moveTool !== "string" || !cli.moveTool
      || canonical(info?.location?.directory) !== here
      || info?.outcome === "failed" || info?.outcome === "interrupted" || isRunning(info?.time, started) || !list) return
    const entries = turnOf(list, here, cli.providerID)
    const lastAssistant = entries?.at(-1)?.row
    if (!entries || typeof lastAssistant?.id !== "string" || lastAssistant.id === "") return
    const part = movePartOf(entries, here, cli.moveTool)
    if (!part) return
    const lastUser = list.findLastIndex((row) => row?.type === "user")
    const resumes = list.slice(lastUser + 1).filter((row) => row?.type === "synthetic" && row?.description === DESCRIPTION).length
    if (resumes >= MAX_MOVES_PER_USER) return
    // Never undefined: lastAssistant.id is a non-empty string, checked above.
    const token = (typeof part.id === "string" && part.id) || lastAssistant.id
    const claimKey = `${sessionID}:${token}`
    if (shared.claimed.has(claimKey)) return
    shared.claimed.add(claimKey)
    if (shared.claimed.size > LIMITS.claims) shared.claimed.delete(shared.claimed.values().next().value)

    await pause(sessionID, settleMs)
    if (!live()) return
    try { await refreshNotes(sessionID) } catch {}
    // Re-reads the session: still idle, here, on AGY and not failed, with no row added after the turn's last assistant row.
    const confirm = async () => {
      const [fresh, next, freshProvider] = await read()
      const nextList = rowsOf(next)
      if (!live() || !nextList || isRunning(fresh?.time, started) || canonical(fresh?.location?.directory) !== here
        || freshProvider !== cli.providerID || fresh?.outcome === "failed" || fresh?.outcome === "interrupted") return false
      const at = nextList.findIndex((row) => row?.id === lastAssistant.id)
      return at !== -1 && !nextList.slice(at + 1).some((row) => row?.type === "user" || row?.type === "synthetic" || row?.type === "assistant")
    }
    if (!live() || !(await confirm())) return

    const send = () => ctx.session.synthetic({
      sessionID, text: `[Session moved to ${here}. Continue from where you left off.]`,
      description: DESCRIPTION, delivery: "queue", resume: true,
    })
    // A sent resume ends this move: a later turn in the same window then finds nothing to look up.
    try { await send(); shared.recentMoves.delete(sessionID); return } catch {}
    if (!live()) return
    await pause(sessionID, retryMs)
    if (!live() || !(await confirm())) return
    try { await send(); shared.recentMoves.delete(sessionID) } catch {}
  }

  const schedule = (sessionID) => { resume(sessionID).catch(() => {}) }

  function onEvent(event) {
    if (closed) return
    const sessionID = event?.data?.sessionID
    if (typeof sessionID !== "string") return
    if (event.type === "session.moved") {
      const destination = canonical(event.data?.location?.directory)
      if (destination === null) return
      keep(shared.recentMoves, sessionID, { destination, at: now() }, LIMITS.moves)
      if (destination === here) schedule(sessionID)
    } else if (event.type === "session.execution.succeeded") {
      const move = shared.recentMoves.get(sessionID)
      if (move?.destination === here && now() - move.at <= ttlMs) schedule(sessionID)
    } else if (event.type === "session.execution.started") bump(sessionID)
    else if (FAILED.has(event.type)) {
      bump(sessionID)
      shared.recentMoves.delete(sessionID)
    }
  }

  function close() {
    closed = true
    for (const entry of [...timers]) entry.stop()
    generations.clear()
  }

  return { onEvent, close }
}
