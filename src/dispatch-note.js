// Read by the agent after a fresh subagent dispatch whose model no Smart Router pick in this session offered. The wording
// is user-approved; change it only with the injection check.
export const DISPATCH_NOTE = "vibe-workflow: no Smart Router pick in this session matches this fresh subagent's model. " +
  "Before a fresh delegation, call smart_router_select; for a model the user named, pass it in constraints.included_models. " +
  "Resuming a child keeps its model."

// Memory only: the models a session was offered by Smart Router picks and council seats, and the fresh dispatches already
// noted. `ref` is `provider/model`, or null for a dispatch with no model. Every list is bounded oldest first.
export function createDispatchNotes({ now = Date.now, ttl = 48 * 3600 * 1000, maxSessions = 128, maxRefs = 64 } = {}) {
  // session -> { offered: Map(ref -> time), seats: Map(ref -> time), noted: Set(ref | null) }
  const sessions = new Map()
  const bounded = (list, ref) => {
    list.delete(ref)
    list.set(ref, now())
    if (list.size > maxRefs) list.delete(list.keys().next().value)
  }
  const record = (sessionID) => {
    const entry = sessions.get(sessionID) ?? { offered: new Map(), seats: new Map(), noted: new Set() }
    sessions.delete(sessionID)
    sessions.set(sessionID, entry)
    if (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value)
    return entry
  }
  const live = (list, ref) => list.has(ref) && now() - list.get(ref) <= ttl
  return {
    offered(sessionID, refs) {
      const entry = record(sessionID)
      for (const ref of refs) bounded(entry.offered, ref)
    },
    seats(sessionID, refs) {
      const entry = record(sessionID)
      for (const ref of refs) bounded(entry.seats, ref)
    },
    noteFor(sessionID, ref) {
      const entry = sessions.get(sessionID)
      if (ref !== null && entry && (live(entry.offered, ref) || live(entry.seats, ref))) return null
      const noted = entry?.noted ?? record(sessionID).noted
      if (noted.has(ref)) return null
      noted.add(ref)
      if (noted.size > maxRefs) noted.delete(noted.values().next().value)
      return DISPATCH_NOTE
    },
    forget(sessionID) {
      sessions.delete(sessionID)
    },
    clear() {
      sessions.clear()
    },
  }
}
