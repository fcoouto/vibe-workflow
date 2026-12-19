import { isAbsolute } from "node:path"

// A note on the edit tools while a session sits in the project's primary checkout with the git workflow on. It is
// rebuilt on every request, so it never outlives the condition, and it never touches shell or other tools: the
// workflow's own primary-checkout steps (fast-forward, cleanup, report scripts) run through the shell.
export const MARKER = "vibe-workflow: this session is in the primary checkout ("
const EDIT_TOOLS = ["edit", "write", "patch"]
const MAX_TOPS = 64

export function primaryCheckoutNote(primary, { subagent = false } = {}) {
  if (subagent) {
    return `${MARKER}${primary}) and is a subagent. Do not create a worktree or move this session. Before you use ` +
      "this tool for task work, stop and report to your parent session that it is in the primary checkout, unless " +
      "your instructions say to work here."
  }
  return `${MARKER}${primary}). Your human partner's declared preference, set during onboarding: do task work in a ` +
    "worktree, never in the primary checkout. Before you use this tool for task work, create a worktree with " +
    "worktree_create, then move this session there with session.move in a call of its own; the move applies after " +
    "that call returns. Untracked files such as .env and installed dependencies are not copied. If those tools are " +
    "unavailable, ask your human partner. An explicit request from your human partner in this session overrides this."
}

export function hasEditTools(tools) {
  try { return EDIT_TOOLS.some((name) => tools?.[name] && typeof tools[name] === "object") } catch { return false }
}

// The host may hand the same tool objects to every request, so each call strips any earlier note before adding the
// current one, like noteFrontendSkills.
export function noteEditTools(tools, note) {
  for (const name of EDIT_TOOLS) {
    try {
      const entry = tools?.[name]
      if (!entry || typeof entry !== "object") continue
      const { description } = entry
      if (description !== undefined && typeof description !== "string") continue
      const parts = (description ?? "").split("\n\n").filter((part) => !part.startsWith(MARKER))
      if (parts.length === 1 && parts[0] === "") parts.pop()
      if (note) parts.push(note)
      const wanted = parts.join("\n\n")
      if (description !== wanted && !(description === undefined && wanted === "")) entry.description = wanted
    } catch {}
  }
}

export function createPrimaryCheckoutNote({ settings, session, checkout, deadlineMs = 1000 }) {
  const tops = new Map()
  async function top(directory) {
    if (tops.has(directory)) return tops.get(directory)
    const value = (await checkout(directory))?.top ?? null
    if (typeof value === "string") {
      tops.set(directory, value)
      if (tops.size > MAX_TOPS) tops.delete(tops.keys().next().value)
    }
    return value
  }
  // `known` is the session's folder and parent when the caller has already read them; then `session` is not called.
  async function decide(sessionID, known) {
    if (typeof sessionID !== "string") return null
    const state = await settings()
    if (state?.state !== "on" || typeof state.project !== "string") return null
    const info = known !== undefined ? known : await session(sessionID)
    // A relative or empty directory would make Git resolve against the server's own folder.
    if (typeof info?.directory !== "string" || !isAbsolute(info.directory)) return null
    if (await top(info.directory) !== state.project) return null
    return primaryCheckoutNote(state.project, { subagent: typeof info.parentID === "string" })
  }
  return {
    async note(sessionID, known) {
      let timer
      const deadline = new Promise((resolve) => { timer = setTimeout(resolve, deadlineMs, null) })
      try { return await Promise.race([decide(sessionID, known).catch(() => null), deadline]) }
      catch { return null }
      finally { clearTimeout(timer) }
    },
  }
}
