// Whether Antigravity (AGY) can run through the third-party opencode-agy-client plugin. Read on every call, never cached,
// so a sign-in made mid-session is seen by the next pick.
export const PROVIDER = "agy-client"
export const MIN_VERSION = "0.9.0"
const PLUGIN_ID = "opencode-agy-client"
const SUBSCRIPTION_METHODS = new Set(["oauth-personal", "oauth-business"])
const AUTH_METHOD_ENV = "ANTIGRAVITY_ACP_AUTH_METHOD"

export const NOTICES = {
  missing: "Install the opencode-agy-client plugin to use Antigravity (AGY) models.",
  signed_out: "Sign in to opencode-agy-client with `/connect` and Google login to use Antigravity (AGY) models.",
  metered: "Sign in to opencode-agy-client with a Google subscription; the current sign-in bills per use, so AGY is skipped.",
  too_old: `Update opencode-agy-client to ${MIN_VERSION} or later to use Antigravity (AGY) models.`,
}

export const isOrchestrator = (id) => /orchestrator/i.test(id)

// A model reference as `{ providerID, id }` (`id` is null when only the provider is known), or null. A string is
// "provider/id" with an optional "#variant"; an object may use OpenCode 2.6.3's `{ location, data }` envelope.
function parseModel(model) {
  if (typeof model === "string") {
    const text = model.trim().split("#")[0]
    const at = text.indexOf("/")
    if (at <= 0) return null
    const providerID = text.slice(0, at).trim()
    const id = text.slice(at + 1).trim()
    return providerID ? { providerID, id: id || null } : null
  }
  if (model && typeof model === "object") {
    const m = model.data && typeof model.data === "object" ? model.data : model
    if (typeof m.providerID !== "string" || !m.providerID.trim()) return null
    const raw = m.id ?? m.modelID
    return { providerID: m.providerID.trim(), id: typeof raw === "string" && raw.trim() ? raw.trim() : null }
  }
  return null
}

// The model a session runs, or null. OpenCode 2.6.3 leaves `session.model` unset when the session runs the configured
// default, so the prompt's model, then the agent's model, then the default model for the session's folder answer instead.
// A missing session never falls back to the default. `agent` is the agent already read by the caller (null when it has
// none); when it is undefined, the agent is read here.
export async function sessionModel(ctx, session, { promptModel, agent } = {}) {
  const direct = parseModel(promptModel) ?? parseModel(session?.model)
  if (direct) return direct
  if (!session) return null
  const agentID = typeof session.agent === "string" && session.agent.trim() ? session.agent.trim() : null
  if (agentID !== null) {
    let info = agent
    if (info === undefined) {
      try { info = await ctx?.agent?.get?.({ agentID }) } catch { info = null }
    }
    const fromAgent = parseModel((info?.data ?? info)?.model)
    if (fromAgent) return fromAgent
  }
  const directory = typeof session?.location?.directory === "string" && session.location.directory
    ? session.location.directory : ctx?.location?.directory
  try {
    const def = await ctx?.model?.default?.(typeof directory === "string" ? { location: { directory } } : undefined)
    return parseModel(def)
  } catch { return null }
}

// The provider of the model a session runs, or null. See sessionModel.
export async function sessionProvider(ctx, session, options) {
  return (await sessionModel(ctx, session, options))?.providerID ?? null
}

// True when `version` is a dotted number at or above `floor`. A version that is not dotted numbers is not trusted.
function atLeast(version, floor) {
  if (!/^\d+(\.\d+)*$/.test(version)) return false
  const a = version.split(".").map(Number)
  const b = floor.split(".").map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) return x > y
  }
  return true
}

export function createAgyClient(ctx, { env = process.env } = {}) {
  // The installed opencode-agy-client entry, or null when absent or when the list cannot be read.
  async function installed() {
    try {
      const raw = await ctx.plugin.list()
      const list = Array.isArray(raw) ? raw : raw?.data
      return Array.isArray(list) ? list.find((entry) => entry?.id === PLUGIN_ID) ?? null : null
    } catch {
      return null
    }
  }

  // Sign-in state. A connection wins over the environment; only a Google subscription is available.
  async function signIn() {
    const connection = await ctx.integration.connection.active(PROVIDER)
    if (!connection) {
      const method = env[AUTH_METHOD_ENV]
      if (!method) return "signed_out"
      return SUBSCRIPTION_METHODS.has(method) ? "available" : "metered"
    }
    // Only an external sign-in can be a subscription. Keys, OAuth tokens, env values and unknown kinds are never resolved
    // here; the metered state is the safe answer for anything that is not known to be a subscription.
    if (connection.type !== "credential" || connection.method !== "external") return "metered"
    const resolved = await ctx.integration.connection.resolve(connection)
    const methodID = (resolved?.credential ?? resolved)?.methodID
    return SUBSCRIPTION_METHODS.has(methodID) ? "available" : "metered"
  }

  return {
    installed,
    // `strict` reads a failing sign-in as "unknown" instead of "signed_out", so a caller can tell a read that failed
    // from a real sign-out. The default answer is what every interactive caller sees.
    async status({ strict = false } = {}) {
      const entry = await installed()
      if (!entry) return { state: "missing", version: null }
      // OpenCode 2.6.3 lists an npm plugin's version on its source; a top-level version is accepted as well.
      const raw = entry.source?.version ?? entry.version
      const version = typeof raw === "string" ? raw : null
      if (version === null || !atLeast(version, MIN_VERSION)) return { state: "too_old", version }
      let state
      try {
        state = await signIn()
      } catch {
        state = strict ? "unknown" : "signed_out"
      }
      return { state, version }
    },
  }
}
