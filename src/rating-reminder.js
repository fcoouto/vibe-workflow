export const REMINDER_PREFIX = "vibe-workflow: ready to rate: "
const SHOWN = 3
const MAX_LINKS = 64
const MAX_SESSIONS = 128
const MAX_EARLY = 256
const MAX_SEEN = 256
const MAX_VOTES = 5000
const CHILD = /sessionID: (ses_[A-Za-z0-9_-]+)/
const MODEL_REF = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,199}$/
const canName = (modelRef) => typeof modelRef === "string" && MODEL_REF.test(modelRef)

// Match runtime/selection/feedback.py's vote identity, including its normalization of the lab prefix.
export const ratingVoteKey = (sessionID, { creator, key }, workKind, area = null) =>
  JSON.stringify([sessionID, creator.replace(/^~/, ""), key, workKind, area])

// The first child session named in a string, or in a tool result's `content`: a string or text parts, the shapes
// `src/advice.js` writes to. Null when none is named.
export function childSession(result) {
  const content = typeof result === "string" ? result : result?.content
  if (typeof content === "string") return CHILD.exec(content)?.[1] ?? null
  if (!Array.isArray(content)) return null
  for (const part of content) {
    const found = typeof part?.text === "string" ? CHILD.exec(part.text) : null
    if (found) return found[1]
  }
  return null
}

// The reminder text for the first three picks, newest first as given. Null when nothing is ready. The line is read as
// an instruction, and a host catalog may hold a model ID with spaces and punctuation, so a pick whose model reference
// is not a plain identifier is left out: it stays rateable, it is only never named here.
export function reminderLine(items) {
  if (!Array.isArray(items)) return null
  const shown = items.filter(({ modelRef }) => canName(modelRef)).slice(0, SHOWN)
    .map(({ pickID, modelRef, workKind }) => `${pickID} (${modelRef}, ${workKind})`)
  if (shown.length === 0) return null
  return `${REMINDER_PREFIX}${shown.join("; ")}. Rate each finished subagent's work once with smart_router_feedback.`
}

// Ready order is the order in which finishes were observed, not wall-clock time, so a clock change cannot reorder it.
let finishes = 0

// Links each dispatched subagent child to a Smart Router pick and marks the pick ready when the child's run ends.
// Memory only: a restart forgets links, ready marks, and observed votes.
export function createRatingReminder({ open }) {
  const sessions = new Map() // sessionID -> Map<pickID, link>, oldest first
  const links = new Map() // childID -> the link made by the child's latest dispatch
  const early = new Map() // childID -> finish order, for children that finished before their first dispatch
  const seen = new Set() // children with a dispatch already observed, oldest first
  const votes = new Set() // vote keys confirmed by the ledger, oldest first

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
  const markReady = (link, order) => {
    if (link.ready) return
    link.ready = true
    link.order = order
  }

  // Forgets a pick whose run never finished, so a later dispatch can link it again.
  const release = (link) => {
    const picks = sessions.get(link.parent)
    if (picks?.get(link.pickID) !== link) return
    picks.delete(link.pickID)
    if (picks.size === 0) sessions.delete(link.parent)
  }

  // Every dispatch of a child counts, with or without a pick: a child can be sent new work, and each finish belongs
  // to the child's latest dispatch only. `resumed` is true when the caller named an existing child to send work to.
  function dispatched(sessionID, modelRef, childID, candidates, resumed = false) {
    // Only a newly created child can hold a finish for this run: a synchronous run ends before its link. A resumed
    // child's earlier finish is another run's, even when the child is no longer in `seen`.
    const finishedAt = resumed ? undefined : early.get(childID)
    early.delete(childID)
    seen.delete(childID)
    seen.add(childID)
    if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value)
    // This dispatch replaces the child's earlier link. A ready pick stays pending; an unfinished one is released.
    const previous = links.get(childID)
    if (previous) {
      links.delete(childID)
      if (!previous.ready) release(previous)
    }
    if (!Array.isArray(candidates)) return
    const picks = sessions.get(sessionID) ?? new Map()
    // Candidates arrive oldest first, in the order the picks were made; creation times can tie, so they do not decide.
    const pick = candidates.findLast((item) => !picks.has(item.pickID))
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
    const link = { pickID: pick.pickID, modelRef: pick.modelRef, workKind: pick.workKind, voteKey: pick.voteKey, parent: sessionID,
      child: childID, ready: false, order: 0 }
    picks.set(link.pickID, link)
    links.set(childID, link)
    if (finishedAt !== undefined) markReady(link, finishedAt)
  }

  function finished(childID) {
    const link = links.get(childID)
    if (link) return markReady(link, ++finishes)
    // A known child with no link ran without a pick: its finish must not wait for a later dispatch.
    if (seen.has(childID) || early.has(childID)) return
    early.set(childID, ++finishes)
    if (early.size > MAX_EARLY) early.delete(early.keys().next().value)
  }

  function pending(sessionID) {
    const picks = sessions.get(sessionID)
    if (!picks) return []
    const shown = new Set()
    // Keep hidden links claimed so a later dispatch cannot reuse them as candidates for new work.
    return [...picks.values()]
      .filter((link) => link.ready && !votes.has(link.voteKey) && canName(link.modelRef) && isOpen(sessionID, link.pickID))
      .sort((a, b) => b.order - a.order)
      .filter(({ voteKey }) => {
        if (shown.has(voteKey)) return false
        shown.add(voteKey)
        return true
      })
      .map(({ pickID, modelRef, workKind }) => ({ pickID, modelRef, workKind }))
  }

  function rated(voteKey) {
    votes.add(voteKey)
    if (votes.size > MAX_VOTES) votes.delete(votes.values().next().value)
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
    seen.clear()
    votes.clear()
  }

  return { dispatched, finished, pending, rated, settled, forgetSession, clear }
}
