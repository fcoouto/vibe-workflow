import { randomUUID } from "node:crypto"
import { contract, snapshotMarker } from "./agent-desktop.cjs"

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

export async function createAgentSessions(ctx) {
  const active = new Set()
  const pending = new Map()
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

  async function offer(turn, result, started) {
    const { parent } = turn
    // The public import API only accepts a directory, not a workspace ID.
    if (!registration || pending.size >= 64 || !parent.projectID || parent.location.workspaceID || ctx.location.workspaceID ||
        !result.model?.id ||
        !result.model.providerID || !result.reply || parent.location.directory !== ctx.location.directory) return
    if (!(await bridged()) || !registration || pending.size >= 64) return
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
    start(turn) {
      const started = Date.now()
      const { parent, label, resumed } = turn
      const dispatch = { parentID: parent.id }
      active.add(dispatch)
      async function notice(text, description, metadata) {
        try {
          await ctx.session.synthetic?.({ sessionID: parent.id, resume: false, text, description, metadata },
            { signal: AbortSignal.timeout(3000) })
        } catch {}
      }
      const action = resumed ? "Updated" : "Started"
      const sent = turn.nativeLaunch ? undefined : notice(`${action} Vibe Agent`, `${action} Vibe Agent · ${label}`)
      return async result => {
        const state = ["completed", "cancelled"].includes(result.status) ? result.status : "error"
        // OpenCode treats every subagent notice as an outcome, even without a state.
        const metadata = { source: "subagent", agent: "Vibe", state }
        if (active.delete(dispatch) && state === "completed") {
          try {
            const offered = offer(turn, result, started)
            const childID = offered && await offered
            if (childID) metadata.childID = childID
          } catch {}
        }
        await sent
        const delivery = notice(`Vibe task ${state}`, label, metadata)
        // The direct tool needs the verified child, but never waits for the notice.
        if (turn.nativeLaunch) return { childID: metadata.childID, delivery }
        await delivery
      }
    },
    forget(sessionID) {
      for (const dispatch of active) if (dispatch.parentID === sessionID) active.delete(dispatch)
      for (const entry of pending.values()) if (entry.info.parentID === sessionID) entry.settle()
    },
    close() {
      active.clear()
      for (const entry of pending.values()) entry.settle()
      try { void registration?.dispose?.().catch(() => {}) } catch {}
      registration = undefined
    },
  }
}
