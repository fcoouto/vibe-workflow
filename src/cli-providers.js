// Declarative registry of external CLI/ACP provider plugins whose tool loops bypass OpenCode's native tool schemas
// and execute.after hooks. Adding a future CLI connection is one descriptor entry here (plus any provider-specific
// sign-in or quota module of its own); notes delivery, Title Sync ingestion, session-move resume, and the loopback
// orchestrator endpoint all read this map.
export const CLI_PROVIDERS = new Map([
  ["agy-client", Object.freeze({
    providerID: "agy-client",
    pluginID: "opencode-agy-client",
    questionTool: "ask_question",
    moveTool: "session move",
    notesBudget: 6200,
    noCreativeTimBudget: 4500,
  })],
])

export const cliProvider = (providerID) => typeof providerID === "string" ? CLI_PROVIDERS.get(providerID) ?? null : null
export const isCliProvider = (providerID) => cliProvider(providerID) !== null
export const hasCliPlugin = (plugins) => Array.isArray(plugins) &&
  plugins.some((entry) => typeof entry?.id === "string" && [...CLI_PROVIDERS.values()].some((p) => p.pluginID === entry.id))
