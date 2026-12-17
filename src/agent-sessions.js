import { randomUUID } from "node:crypto"
import { contract, snapshotMarker } from "./agent-desktop.cjs"
import { answerBody, renderResult } from "./agy-runs.js"

const id = prefix => prefix + randomUUID().replaceAll("-", "")

function snapshot({ parent, role, label, prompt }, { reply, model }, started) {
  const ended = Date.now()
  const location = { directory: parent.location.directory }
  const variant = model.variant ? { variant: model.variant } : {}
  const providerID = model.lab ? `${model.lab} (${model.cli})` : model.cli
  return {
    location,
    info: {
      id: id("ses_"), parentID: parent.id, projectID: parent.projectID, location, title: label, agent: role,
      // Desktop uses the session ref as the footer and the message ref as the historical model.
      model: { providerID, id: model.name || model.id, ...variant },
      outcome: "succeeded", time: { created: started, updated: ended, idle: ended },
      metadata: { [snapshotMarker]: true },
      cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    messages: [
      { type: "user", id: id("msg_"), time: { created: started }, text: prompt },
      { type: "assistant", id: id("msg_"), time: { created: started, completed: ended }, agent: role,
        model: { providerID: model.providerID, id: model.id, ...variant }, content: [{ type: "text", text: reply }] },
    ],
  }
}

// The plugin id in index.js. A renamed copy finds no entry and keeps the handoff.
const PLUGIN_ID = "vibe-workflow"
const MAX_FORGOTTEN = 256
// OpenCode reports an admitted-already synthetic by its error name, tag or message.
const conflict = error => error?.name === "SyntheticConflictError" || error?._tag === "SyntheticConflictError" ||
  String(error?.message ?? "").includes("SyntheticConflict")

export async function createAgentSessions(ctx) {
  const pending = new Map()
  // Parents deleted since their launch; their transcripts are never offered.
  const forgotten = new Set()
  let registration
  // Whether OpenCode loaded this plugin's Desktop bundle. OpenCode 2.6.0 skips legacy .cjs GUI bundles, so no window
  // can claim a ticket and the handoff would only wait out its deadline. Unknown keeps the handoff. Read once.
  let bridge
  function bridged() {
    if (typeof ctx.plugin?.list !== "function") return true
    return bridge ??= (async () => {
      let timer
      try {
        const listing = Promise.resolve().then(() => ctx.plugin.list()).catch(() => undefined)
        const raw = await Promise.race([listing, new Promise(resolve => {
          timer = setTimeout(resolve, 3000)
          timer.unref?.()
        })])
        const list = Array.isArray(raw) ? raw : raw?.data
        const own = Array.isArray(list) ? list.filter(entry => entry?.id === PLUGIN_ID) : []
        // An entry without a features object comes from a host that does not report them: unknown.
        return !own.length || own.some(entry => !entry.features || typeof entry.features !== "object" || entry.features.gui === true)
      } catch { return true } finally { clearTimeout(timer) }
    })()
  }
  try {
    registration = await ctx.rpc?.register(contract, {
      async claim({ ticket, directory }) {
        const entry = pending.get(ticket)
        if (!entry?.snapshot || directory !== entry.info.location.directory) return {}
        const snapshot = entry.snapshot
        entry.snapshot = null
        // Only the claiming window can acknowledge the broadcast ticket.
        entry.receipt = randomUUID()
        return { snapshot, receipt: entry.receipt }
      },
      async finish({ ticket, directory, receipt, ok }) {
        const entry = pending.get(ticket)
        if (!entry?.receipt || entry.receipt !== receipt || entry.info.location.directory !== directory) return {}
        entry.receipt = null
        const { info } = entry
        let childID
        try {
          if (ok) {
            const child = await ctx.session.get({ sessionID: info.id }, { signal: AbortSignal.timeout(3000) })
            if (child.id === info.id && child.parentID === info.parentID && child.projectID === info.projectID &&
                child.location?.directory === info.location.directory && !child.location.workspaceID) {
              childID = info.id
            }
          }
        } catch {}
        entry.settle(childID)
        return {}
      },
    })
  } catch {}

  // A notice never blocks or fails the run it describes.
  async function notice(parent, text, description) {
    try {
      await ctx.session.synthetic?.({ sessionID: parent.id, resume: false, text, description }, { signal: AbortSignal.timeout(3000) })
    } catch {}
  }

  async function offer(turn, result, started) {
    const { parent } = turn
    // The public import API only accepts a directory, not a workspace ID.
    if (!registration || pending.size >= 64 || forgotten.has(parent.id) || !parent.projectID || parent.location.workspaceID || ctx.location.workspaceID ||
        !result.model?.id ||
        !result.model.providerID || !result.reply || parent.location.directory !== ctx.location.directory) return
    // A parent deleted while the bridge was being read gets no import either.
    if (!(await bridged()) || !registration || pending.size >= 64 || forgotten.has(parent.id)) return
    const data = snapshot(turn, result, started)
    const ticket = randomUUID()
    return new Promise(resolve => {
      const settle = childID => {
        clearTimeout(timer)
        pending.delete(ticket)
        resolve(childID)
      }
      const timer = setTimeout(settle, 3000)
      pending.set(ticket, { snapshot: data, info: data.info, settle })
      try { void registration.events.emit("ready", { ticket }).catch(() => settle()) } catch { settle() }
    })
  }

  return {
    // Sends the Started or Updated notice for a launch the caller will not wait on. The result follows in `deliver`.
    start(turn) {
      if (turn.nativeLaunch) return
      const action = turn.resumed ? "Updated" : "Started"
      void notice(turn.parent, `${action} Vibe Agent`, `${action} Vibe Agent · ${turn.label}`)
    },
    // Admits one background result for a finished run. Resolves true when the host admitted it, or already had it;
    // false when the host refused it, so the caller keeps its record for the next start. `offer` carries the turn of a
    // native launch: its completed transcript is handed to Desktop, and `link` receives the child Desktop verified (or
    // undefined), so `task` can resume it.
    async deliver({ parent, label, deliveryID, sessionId, answer, model, offer: turn, cancelled }) {
      const state = ["completed", "cancelled"].includes(answer.status) ? answer.status : "error"
      const metadata = { source: "subagent", agent: "Vibe", state }
      if (turn) {
        let childID
        if (state === "completed") {
          try {
            childID = await offer({ parent, role: turn.role, label, prompt: turn.prompt },
              { reply: answer.reply, model }, turn.started)
          } catch {}
        }
        if (childID) metadata.childID = childID
        try { turn.link?.(childID) } catch {}
      }
      // A parent deleted, or a turn cancelled, during the handoff gets nothing; the result is done, so the caller can release it.
      if (forgotten.has(parent.id) || cancelled?.()) return true
      if (typeof ctx.session?.synthetic !== "function") return false
      try {
        await ctx.session.synthetic({ sessionID: parent.id, id: deliveryID, description: label,
          text: renderResult({ state, label, sessionId, body: answerBody(answer) }), metadata },
        { signal: AbortSignal.timeout(3000) })
        return true
      } catch (error) {
        return conflict(error)
      }
    },
    isForgotten(sessionID) {
      return forgotten.has(sessionID)
    },
    forget(sessionID) {
      forgotten.add(sessionID)
      if (forgotten.size > MAX_FORGOTTEN) forgotten.delete(forgotten.values().next().value)
      for (const entry of pending.values()) if (entry.info.parentID === sessionID) entry.settle()
    },
    close() {
      for (const entry of pending.values()) entry.settle()
      try { void registration?.dispose?.().catch(() => {}) } catch {}
      registration = undefined
    },
  }
}
