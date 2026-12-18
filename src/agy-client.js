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
    async status() {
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
        state = "signed_out"
      }
      return { state, version }
    },
  }
}
