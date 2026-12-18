import { PROVIDER } from "./agy-client.js"

// agy-client clears input.system in its own context hook, so notes for its sessions travel through one per-session
// instruction entry, written on each prompt and removed when the session stops running AGY or has nothing to say.
export const ENTRY_KEY = "vibe-workflow.notes"
const MAX_SESSIONS = 256
// The longest one prompt may wait on the host. Past it the prompt returns with nothing remembered, so the next one tries again.
export const DEADLINE_MS = 1500

// False only when a full-scope edit rule denies. A rule with a narrower resource or another action does not decide; the
// last full rule wins, and `ask` counts as can edit.
export function canEdit(rules) {
  let allowed = true
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule?.action !== "edit" && rule?.action !== "*") continue
    if (rule.resource !== "*") continue
    allowed = rule.effect !== "deny"
  }
  return allowed
}

const rulesOf = (owner) => (Array.isArray(owner?.permissions) ? owner.permissions : [])

// The Smart Router note for a top-level AGY session: the skill to load, and the launcher to run.
export function routerNote(launcher) {
  return "vibe-workflow: Smart Router is on. Before you delegate, load the smart-router skill and follow it. " +
    "Launch subagents only with OpenCode's subagent tool, never your built-in subagent. Smart Router command: " + launcher
}

// `notesFor({ sessionID, agentID, canEdit, topLevel })` resolves the note strings for a session. `topLevel` is true only
// for a session the host reports with no parent. Nothing here throws into the host. `close()` stops all later writes.
export function createAgyNotes(ctx, { notesFor, deadlineMs = DEADLINE_MS }) {
  // sessionID -> the text last put, or null once removed. A session not listed is unknown and is written again.
  const remembered = new Map()
  // True once the plugin closes: no prompt reaches the host after that.
  let closed = false
  const remember = (sessionID, text) => {
    remembered.delete(sessionID)
    remembered.set(sessionID, text)
    if (remembered.size > MAX_SESSIONS) remembered.delete(remembered.keys().next().value)
  }

  async function sessionInfo(sessionID) {
    try { return (await ctx.session.get({ sessionID })) ?? null } catch { return null }
  }

  async function agentInfo(agentID) {
    try { return (await ctx.agent.get({ agentID })) ?? null } catch { return null }
  }

  async function notesOf(input) {
    try {
      const notes = await notesFor(input)
      return Array.isArray(notes) ? notes.filter((note) => typeof note === "string" && note !== "") : []
    } catch { return [] }
  }

  // `live()` turns false once this prompt's deadline has passed: no write starts after that, and a write that
  // resolves late changes nothing remembered.
  async function removeEntry(sessionID, live) {
    if (remembered.get(sessionID) === null || !live()) return
    try {
      await ctx.session.instructions.entry.remove({ sessionID, key: ENTRY_KEY })
      if (live()) remember(sessionID, null)
    } catch {}
  }

  async function putEntry(sessionID, text, live) {
    if (remembered.get(sessionID) === text || !live()) return
    try {
      await ctx.session.instructions.entry.put({ sessionID, key: ENTRY_KEY, value: text })
      if (live()) remember(sessionID, text)
    } catch {}
  }

  async function apply(input, live) {
    const sessionID = input?.sessionID
    if (typeof sessionID !== "string") return
    const session = await sessionInfo(sessionID)
    if (!live()) return
    // The prompt's model wins when it names one; OpenCode 2.6 prompts carry none, so the session's model decides.
    const providerID = input?.prompt?.model?.providerID ?? session?.model?.providerID
    if (providerID !== PROVIDER) return removeEntry(sessionID, live)
    const agentID = typeof session?.agent === "string" ? session.agent : undefined
    const agent = agentID === undefined ? null : await agentInfo(agentID)
    if (!live()) return
    // The agent's rules come first, so the session's rules are the later ones and win.
    const editable = canEdit([...rulesOf(agent), ...rulesOf(session)])
    // A missing session is not top-level: only a session the host reports, with no parent, gets the top-level notes.
    const topLevel = session !== null && typeof session.parentID !== "string"
    const notes = await notesOf({ sessionID, agentID, canEdit: editable, topLevel })
    if (!live()) return
    if (notes.length === 0) return removeEntry(sessionID, live)
    return putEntry(sessionID, notes.join("\n\n"), live)
  }

  return {
    async onPrompt(input) {
      if (closed) return
      let open = true
      const live = () => open && !closed
      let timer
      const deadline = new Promise((resolve) => { timer = setTimeout(resolve, deadlineMs) })
      const work = apply(input, live).catch(() => {})
      try { await Promise.race([work, deadline]) }
      finally {
        clearTimeout(timer)
        open = false
      }
    },
    forget(sessionID) {
      remembered.delete(sessionID)
    },
    close() {
      closed = true
      remembered.clear()
    },
  }
}
