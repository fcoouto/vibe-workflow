import { PROVIDER } from "./agy-client.js"

// agy-client clears input.system in its own context hook, so notes for its sessions travel through one per-session
// instruction entry, written on each prompt and removed when the session stops running AGY or has nothing to say.
export const ENTRY_KEY = "vibe-workflow.notes"
const MAX_SESSIONS = 256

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

// `notesFor({ sessionID, agentID, canEdit })` resolves the note strings for a session. Nothing here throws into the host.
export function createAgyNotes(ctx, { notesFor }) {
  // sessionID -> the text last put, or null once removed. A session not listed is unknown and is written again.
  const remembered = new Map()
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

  async function removeEntry(sessionID) {
    if (remembered.get(sessionID) === null) return
    try {
      await ctx.session.instructions.entry.remove({ sessionID, key: ENTRY_KEY })
      remember(sessionID, null)
    } catch {}
  }

  async function putEntry(sessionID, text) {
    if (remembered.get(sessionID) === text) return
    try {
      await ctx.session.instructions.entry.put({ sessionID, key: ENTRY_KEY, value: text })
      remember(sessionID, text)
    } catch {}
  }

  return {
    async onPrompt(input) {
      try {
        const sessionID = input?.sessionID
        if (typeof sessionID !== "string") return
        const session = await sessionInfo(sessionID)
        // The prompt's model wins when it names one; OpenCode 2.6 prompts carry none, so the session's model decides.
        const providerID = input?.prompt?.model?.providerID ?? session?.model?.providerID
        if (providerID !== PROVIDER) return await removeEntry(sessionID)
        const agentID = typeof session.agent === "string" ? session.agent : undefined
        const agent = agentID === undefined ? null : await agentInfo(agentID)
        // The agent's rules come first, so the session's rules are the later ones and win.
        const editable = canEdit([...rulesOf(agent), ...rulesOf(session)])
        const notes = await notesOf({ sessionID, agentID, canEdit: editable })
        if (notes.length === 0) return await removeEntry(sessionID)
        await putEntry(sessionID, notes.join("\n\n"))
      } catch {}
    },
    forget(sessionID) {
      remembered.delete(sessionID)
    },
  }
}
