export const REMINDER_PREFIX = "vibe-workflow: ready to rate: "
const SHOWN = 3
const MAX_LINKS = 64
const MAX_SESSIONS = 128
const MAX_EARLY = 256
const CHILD = /sessionID: (ses_[A-Za-z0-9_-]+)/

// The first child session named in a string, or in the text parts of a tool result. Null when none is named.
export function childSession(text) {
  if (typeof text === "string") return CHILD.exec(text)?.[1] ?? null
  if (!Array.isArray(text?.content)) return null
  for (const part of text.content) {
    const found = typeof part?.text === "string" ? CHILD.exec(part.text) : null
    if (found) return found[1]
  }
  return null
}

// The reminder text for the first three picks, newest first as given. Null when nothing is ready.
export function reminderLine(items) {
  if (!Array.isArray(items) || items.length === 0) return null
  const shown = items.slice(0, SHOWN).map(({ pickID, modelRef, workKind }) => `${pickID} (${modelRef}, ${workKind})`)
  return `${REMINDER_PREFIX}${shown.join("; ")}. Rate each finished subagent's work once with smart_router_feedback.`
}

// Links each dispatched subagent child to a Smart Router pick and marks the pick ready when the child's run ends.
// Memory only: a restart forgets links and ready marks.
export function createRatingReminder({ open, now = Date.now }) {
  const sessions = new Map() // sessionID -> Map<pickID, link>, oldest first
  const links = new Map() // childID -> link
  const early = new Map() // childID -> true, for children that finished before their dispatch
  let seq = 0

  const isOpen = (sessionID, pickID) => {
    try {
      return Boolean(open(sessionID, pickID))
    } catch {
      return false
    }
  }
  const unlink = (link) => {
    if (links.get(link.child) === link) links.delete(link.child)
  }
  const markReady = (link) => {
    if (link.ready) return
    link.ready = true
    link.readyAt = now()
    link.seq = ++seq
  }

  function dispatched(sessionID, modelRef, childID, candidates) {
    if (!Array.isArray(candidates) || links.has(childID)) return
    const picks = sessions.get(sessionID) ?? new Map()
    const pick = [...candidates].sort((a, b) => b.t - a.t).find((item) => !picks.has(item.pickID))
    if (!pick) return
    if (!sessions.has(sessionID)) {
      sessions.set(sessionID, picks)
      if (sessions.size > MAX_SESSIONS) forgetSession(sessions.keys().next().value)
    }
    if (picks.size >= MAX_LINKS) {
      const oldest = picks.keys().next().value
      unlink(picks.get(oldest))
      picks.delete(oldest)
    }
    const link = { pickID: pick.pickID, modelRef: pick.modelRef, workKind: pick.workKind, child: childID,
      ready: false, readyAt: 0, seq: 0 }
    picks.set(link.pickID, link)
    links.set(childID, link)
    if (early.delete(childID)) markReady(link)
  }

  function finished(childID) {
    const link = links.get(childID)
    if (link) return markReady(link)
    early.set(childID, true)
    if (early.size > MAX_EARLY) early.delete(early.keys().next().value)
  }

  function pending(sessionID) {
    const picks = sessions.get(sessionID)
    if (!picks) return []
    return [...picks.values()]
      .filter((link) => link.ready && isOpen(sessionID, link.pickID))
      .sort((a, b) => b.readyAt - a.readyAt || b.seq - a.seq)
      .map(({ pickID, modelRef, workKind }) => ({ pickID, modelRef, workKind }))
  }

  function settled(sessionID, pickID) {
    const picks = sessions.get(sessionID)
    const link = picks?.get(pickID)
    if (!link) return
    unlink(link)
    picks.delete(pickID)
    if (picks.size === 0) sessions.delete(sessionID)
  }

  function forgetSession(sessionID) {
    const picks = sessions.get(sessionID)
    if (picks) for (const link of picks.values()) unlink(link)
    sessions.delete(sessionID)
  }

  function clear() {
    sessions.clear()
    links.clear()
    early.clear()
  }

  return { dispatched, finished, pending, settled, forgetSession, clear }
}
