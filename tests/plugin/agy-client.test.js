import assert from "node:assert/strict"
import { test } from "node:test"
import { MIN_VERSION, NOTICES, PROVIDER, createAgyClient, isOrchestrator } from "../../src/agy-client.js"

// The entry OpenCode 2.6.3 lists for an npm plugin: the version sits on its source.
const plugin = (version = "0.9.0") => [{ id: "opencode-agy-client",
  source: { type: "package", target: "opencode-agy-client", version }, state: { status: "active" } }]
// An external sign-in: the connection names only its kind, the resolved credential names the method.
const external = (methodID) => ({
  connection: { type: "credential", id: "conn_1", label: "Google", method: "external" },
  resolved: { type: "external", methodID },
})

// `connection` is what connection.active returns; `resolved` is what connection.resolve returns.
function harness({ plugins = plugin(), connection, resolved, env = {} } = {}) {
  const calls = { active: [], resolve: [] }
  const ctx = {
    plugin: { list: async () => plugins },
    integration: {
      connection: {
        active: async (id) => { calls.active.push(id); return connection },
        resolve: async (value) => { calls.resolve.push(value); return resolved },
      },
    },
  }
  return { client: createAgyClient(ctx, { env }), calls }
}

test("the provider id and the tested floor are pinned", () => {
  assert.equal(PROVIDER, "agy-client")
  assert.equal(MIN_VERSION, "0.9.0")
})

test("missing when the plugin list has no opencode-agy-client", async () => {
  const { client } = harness({ plugins: [{ id: "other-plugin", version: "9.0.0" }] })
  assert.deepEqual(await client.status(), { state: "missing", version: null })
})

test("missing when the plugin list cannot be read", async () => {
  const ctx = { plugin: { list: async () => { throw new Error("list failed") } } }
  assert.deepEqual(await createAgyClient(ctx, { env: {} }).status(), { state: "missing", version: null })
})

test("reads the plugin list as a bare array or as { data }", async () => {
  for (const plugins of [plugin(), { data: plugin() }]) {
    const { client } = harness({ plugins, ...external("oauth-personal") })
    assert.deepEqual(await client.status(), { state: "available", version: "0.9.0" })
  }
})

test("too_old below 0.9.0, without checking sign-in", async () => {
  const { client, calls } = harness({ plugins: plugin("0.8.0"), ...external("oauth-personal") })
  assert.deepEqual(await client.status(), { state: "too_old", version: "0.8.0" })
  assert.deepEqual(calls.active, [])
})

test("0.10.0 counts as newer than 0.9.0", async () => {
  const { client } = harness({ plugins: plugin("0.10.0"), ...external("oauth-personal") })
  assert.deepEqual(await client.status(), { state: "available", version: "0.10.0" })
})

test("available with an external oauth-personal or oauth-business connection", async () => {
  for (const methodID of ["oauth-personal", "oauth-business"]) {
    const { client, calls } = harness({ ...external(methodID) })
    assert.deepEqual(await client.status(), { state: "available", version: "0.9.0" }, methodID)
    assert.deepEqual(calls.active, [PROVIDER])
    assert.equal(calls.resolve.length, 1)
  }
})

test("accepts a resolved credential wrapped as { credential }", async () => {
  const { client } = harness({
    connection: { type: "credential", id: "conn_1", label: "Google", method: "external" },
    resolved: { credential: { type: "external", methodID: "oauth-personal" } },
  })
  assert.deepEqual(await client.status(), { state: "available", version: "0.9.0" })
})

test("metered for an external agent-platform connection", async () => {
  const { client } = harness({ ...external("agent-platform") })
  assert.deepEqual(await client.status(), { state: "metered", version: "0.9.0" })
})

test("metered for an external method that is not known to be a subscription", async () => {
  const { client } = harness({ ...external("some-future-method") })
  assert.deepEqual(await client.status(), { state: "metered", version: "0.9.0" })
})

test("metered for a key connection, and the credential is never resolved", async () => {
  const { client, calls } = harness({
    connection: { type: "credential", id: "conn_2", label: "Key", method: "key" },
  })
  assert.deepEqual(await client.status(), { state: "metered", version: "0.9.0" })
  assert.deepEqual(calls.resolve, [])
})

test("metered for an oauth connection and for an env connection", async () => {
  const oauth = harness({ connection: { type: "credential", id: "conn_3", label: "Oauth", method: "oauth" } })
  assert.deepEqual(await oauth.client.status(), { state: "metered", version: "0.9.0" })
  assert.deepEqual(oauth.calls.resolve, [])

  const env = harness({ connection: { type: "env", name: "GOOGLE_API_KEY" } })
  assert.deepEqual(await env.client.status(), { state: "metered", version: "0.9.0" })
  assert.deepEqual(env.calls.resolve, [])
})

test("without a connection, ANTIGRAVITY_ACP_AUTH_METHOD decides", async () => {
  const subscription = harness({ env: { ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal" } })
  assert.deepEqual(await subscription.client.status(), { state: "available", version: "0.9.0" })

  const metered = harness({ env: { ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key" } })
  assert.deepEqual(await metered.client.status(), { state: "metered", version: "0.9.0" })

  const unset = harness({ env: {} })
  assert.deepEqual(await unset.client.status(), { state: "signed_out", version: "0.9.0" })
})

test("status reflects a sign-in made after the client was created", async () => {
  let connection
  let resolved
  const ctx = {
    plugin: { list: async () => plugin() },
    integration: { connection: {
      active: async () => connection,
      resolve: async () => resolved,
    } },
  }
  const client = createAgyClient(ctx, { env: {} })
  assert.deepEqual(await client.status(), { state: "signed_out", version: "0.9.0" })

  connection = { type: "credential", id: "conn_1", label: "Google", method: "external" }
  resolved = { type: "external", methodID: "oauth-personal" }
  assert.deepEqual(await client.status(), { state: "available", version: "0.9.0" })
})

test("a failing connection lookup or resolve reads as signed_out", async () => {
  const throwingActive = {
    plugin: { list: async () => plugin() },
    integration: { connection: { active: async () => { throw new Error("boom") } } },
  }
  assert.deepEqual(await createAgyClient(throwingActive, { env: {} }).status(),
    { state: "signed_out", version: "0.9.0" })

  const throwingResolve = {
    plugin: { list: async () => plugin() },
    integration: { connection: {
      active: async () => ({ type: "credential", id: "conn_1", label: "Google", method: "external" }),
      resolve: async () => { throw new Error("boom") },
    } },
  }
  assert.deepEqual(await createAgyClient(throwingResolve, { env: {} }).status(),
    { state: "signed_out", version: "0.9.0" })
})

test("a strict status reads a failing sign-in as unknown, and the default status is unchanged", async () => {
  const throwingActive = {
    plugin: { list: async () => plugin() },
    integration: { connection: { active: async () => { throw new Error("boom") } } },
  }
  const client = createAgyClient(throwingActive, { env: {} })
  assert.deepEqual(await client.status({ strict: true }), { state: "unknown", version: "0.9.0" })
  assert.deepEqual(await client.status(), { state: "signed_out", version: "0.9.0" })
  const throwingResolve = {
    plugin: { list: async () => plugin() },
    integration: { connection: {
      active: async () => ({ type: "credential", id: "conn_1", label: "Google", method: "external" }),
      resolve: async () => { throw new Error("boom") },
    } },
  }
  assert.deepEqual(await createAgyClient(throwingResolve, { env: {} }).status({ strict: true }),
    { state: "unknown", version: "0.9.0" })
  // A real sign-out is a settled answer even when strict.
  assert.deepEqual(await harness({ env: {} }).client.status({ strict: true }), { state: "signed_out", version: "0.9.0" })
  assert.deepEqual(await harness({ env: { ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal" } }).client.status({ strict: true }),
    { state: "available", version: "0.9.0" })
})

test("orchestrator models are recognised case-insensitively", () => {
  assert.equal(isOrchestrator("agy/Orchestrator-pro"), true)
  assert.equal(isOrchestrator("agy/gemini-2.5-pro"), false)
})

test("every state has a notice", () => {
  assert.deepEqual(Object.keys(NOTICES).sort(), ["metered", "missing", "signed_out", "too_old"])
  for (const notice of Object.values(NOTICES)) assert.equal(typeof notice, "string")
})

test("reads the version from the entry's package source, as OpenCode 2.6.3 lists it", async () => {
  const ctx = {
    plugin: { list: async () => ({ data: [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client", version: "0.9.1" } }] }) },
    integration: { connection: { active: async () => undefined, resolve: async () => undefined } },
  }
  assert.deepEqual(await createAgyClient(ctx, { env: { ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal" } }).status(),
    { state: "available", version: "0.9.1" })
})

test("an entry with no package version is too old", async () => {
  const ctx = {
    plugin: { list: async () => [{ id: "opencode-agy-client", source: { type: "local", path: "/x" } }] },
    integration: { connection: { active: async () => undefined, resolve: async () => undefined } },
  }
  assert.deepEqual(await createAgyClient(ctx, { env: { ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal" } }).status(),
    { state: "too_old", version: null })
})
