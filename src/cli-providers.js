// Immutable declarative registry of external CLI/ACP provider plugins whose tool loops bypass OpenCode's native tool
// schemas and execute.after hooks. Adding a future CLI connection is one entry here (plus any provider-specific sign-in
// or quota module of its own); notes delivery, Title Sync ingestion, session-move resume, and the loopback orchestrator
// endpoint all read this registry (accepting an explicit registry parameter only for tests).
export const CLI_PROVIDERS = Object.freeze(Object.assign(Object.create(null), {
  "agy-client": Object.freeze({
    providerID: "agy-client",
    pluginID: "opencode-agy-client",
    questionTool: "ask_question",
    moveTool: "session move",
    notesBudget: 6200,
    noCreativeTimBudget: 4500,
  }),
}))

export const cliProvider = (providerID, providers = CLI_PROVIDERS) =>
  typeof providerID === "string" && providers && Object.hasOwn(providers, providerID) ? providers[providerID] : null

export const isCliProvider = (providerID, providers = CLI_PROVIDERS) => cliProvider(providerID, providers) !== null

export const hasCliPlugin = (plugins, providers = CLI_PROVIDERS) => Array.isArray(plugins) && providers != null &&
  plugins.some((entry) => typeof entry?.id === "string" &&
    Object.values(providers).some((p) => p?.pluginID === entry.id))
