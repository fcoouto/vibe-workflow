import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { setImmediate as flush } from "node:timers/promises"
import { runInNewContext } from "node:vm"
import desktop from "../../src/agent-desktop.cjs"
import { createAgentSessions } from "../../src/agent-sessions.js"
import { messageID, renderResult } from "../../src/agy-runs.js"

const location = { directory: "/project" }
const parent = { id: "ses_caller", projectID: "project", location, metadata: { private: true } }
const turn = { parent, role: "general", prompt: "Check input", label: "Review" }
const model = { cli: "Demo", lab: "Example Lab", name: "Example Model", providerID: "demo-cli", id: "example" }
const result = { status: "completed", reply: "Looks good", model }
const bounded = { timeout: 10000 }
// A background result as the host admits it: its label, outcome and reply, with the offer only for native launches.
const deliver = (sessions, { link, t = turn, answer = result, deliveryID = messageID(), sessionId = "agy-test" } = {}) =>
  sessions.deliver({ parent: t.parent, label: t.label, deliveryID, sessionId, answer, model: answer.model,
    offer: { role: t.role, prompt: t.prompt, link } })

async function harness(t, { windows = 1, importing, readback, setupDesktop = desktop.default.setup, plugins } = {}) {
  const notices = [], events = [], imports = [], listeners = new Set()
  const children = new Map()
  let handlers, contract
  const sessions = await createAgentSessions({
    location,
    ...(plugins && { plugin: { list: plugins } }),
    session: {
      synthetic: async n => notices.push(n),
      get: async ({ sessionID }) => sessionID === parent.id ? parent : readback?.(children.get(sessionID)) ?? children.get(sessionID),
    },
    rpc: { register: async (definition, methods) => {
      handlers = methods
      contract = definition
      return { events: { emit: async (name, data) => {
        events.push(data)
        for (const listener of listeners) listener({ type: `rpc.${definition.id}.${name}`, location, data })
      } } }
    } },
  })
  t.after(() => sessions.close())
  const client = {
    rpc(definition) {
      assert.equal(definition.id, contract.id)
      return {
        events: { on(name, fn) {
          assert.equal(name, "ready")
          listeners.add(fn)
          return () => listeners.delete(fn)
        } },
        ...Object.fromEntries(Object.entries(handlers).map(([name, fn]) => [name, async (input, options) => {
          assert.equal(options.location.directory, location.directory)
          return fn(input)
        }])),
      }
    },
    experimental: { session: { import: async snapshot => {
      imports.push(snapshot)
      await importing?.(snapshot)
      children.set(snapshot.info.id, snapshot.info)
      return { data: snapshot.info }
    } } },
  }
  for (let i = 0; i < windows; i++) t.after(setupDesktop({ client }))
  return { sessions, notices, events, imports, handlers, children }
}

test("two Desktop windows import only once per task, even with identical labels", bounded, async t => {
  const { sessions, notices, imports, events } = await harness(t, { windows: 2 })
  await Promise.all(["Check A", "Check B"].map(prompt => deliver(sessions, { t: { ...turn, prompt } })))
  assert.equal(imports.length, 2)
  assert.equal(new Set(imports.map(s => s.info.id)).size, 2)
  assert.equal(new Set(imports.flatMap(s => s.messages.map(m => m.id))).size, 4)
  assert.deepEqual(imports.map(s => s.messages[0].text).sort(), ["Check A", "Check B"])
  for (const { info, messages } of imports) {
    assert.match(info.id, /^ses_/)
    assert.equal(info.parentID, parent.id)
    assert.equal(info.outcome, "succeeded")
    assert.deepEqual(info.metadata, { "vibe-workflow.agentSnapshot": true })
    assert.deepEqual(info.model, { providerID: "Example Lab (Demo)", id: "Example Model" })
    assert.deepEqual(messages[1].model, { providerID: "demo-cli", id: "example" })
    assert.equal(notices.filter(n => n.metadata?.childID === info.id).length, 1)
  }
  assert.ok(events.every(e => Object.keys(e).join() === "ticket"))
  // The delivery text carries the reply by design, never the prompt: no event or notice holds a prompt.
  assert.doesNotMatch(JSON.stringify([events, notices]), /Check A|Check B/)
})

function desktopBundle(globals = {}) {
  const exports = {}
  runInNewContext(readFileSync(new URL("../../src/agent-desktop.cjs", import.meta.url), "utf8"), {
    exports, AbortController, AbortSignal, queueMicrotask, ...globals,
  })
  return exports.default
}

test("open Desktop windows fetch an imported reply on first open, without invalidating native sessions", bounded, async t => {
  const windows = Array.from({ length: 2 }, () => {
    const synced = new Set()
    const listeners = new Set()
    const cleanups = []
    const gui = desktopBundle({
      require(name) {
        if (name === "@opencode/plugin/gui") return { createKeyed: (get, setup) => setup(get()) }
        assert.equal(name, "solid-js")
        return { onCleanup: cleanup => cleanups.push(cleanup) }
      },
    })
    const data = {
      on(type, listener) {
        assert.equal(type, "session.created")
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      session: { message: { invalidate: id => synced.delete(id) } },
    }
    gui.setup({ servers: { get: key => key === "sidecar" ? { data } : undefined } })
    const dispose = () => cleanups.splice(0).forEach(cleanup => cleanup())
    t.after(dispose)
    return {
      dispose,
      created({ id, parentID, metadata }) {
        for (const listener of listeners) listener({ data: { sessionID: id, parentID, metadata } })
        // Desktop can finish marking a new session synced after typed subscribers run.
        synced.add(id)
      },
      open: ({ info, messages }) => synced.has(info.id) ? [] : messages,
    }
  })
  const { sessions, imports } = await harness(t, {
    importing: snapshot => windows.forEach(window => window.created(snapshot.info)),
  })
  await deliver(sessions)
  const native = { info: { id: "ses_native", parentID: parent.id }, messages: ["native"] }
  const root = { info: { id: "ses_root", metadata: { "vibe-workflow.agentSnapshot": true } }, messages: ["root"] }
  for (const window of windows) {
    window.created(native.info)
    window.created(root.info)
  }
  await flush()
  for (const window of windows) {
    assert.equal(window.open(imports[0])[1]?.content[0].text, result.reply)
    assert.deepEqual(window.open(native), [])
    assert.deepEqual(window.open(root), [])
    window.created(imports[0].info)
    window.dispose()
  }
  await flush()
  for (const window of windows) {
    assert.deepEqual(window.open(imports[0]), [])
  }
})

test("unavailable GUI cache helpers do not disable Desktop imports", bounded, async t => {
  const gui = desktopBundle()
  const { sessions, notices, imports } = await harness(t, {
    setupDesktop: ({ client }) => gui.setup({ client, servers: { get: () => undefined } }),
  })
  await deliver(sessions)
  assert.equal(notices[0].metadata.childID, imports[0].info.id)
})

test("wrong directory cannot consume a ticket; replay and forged destinations cannot link", bounded, async t => {
  const { sessions, handlers, events, notices, children } = await harness(t, { windows: 0 })
  const done = deliver(sessions)
  await flush()
  const input = { ...events[0], directory: location.directory }
  assert.deepEqual(await handlers.claim({ ...input, directory: "/other" }), {})
  const { snapshot, receipt } = await handlers.claim(input)
  assert.ok(snapshot)
  assert.deepEqual(await handlers.claim(input), {})
  await handlers.finish({ ...input, ok: false })
  await handlers.finish({ ...input, directory: "/other", receipt, ok: false })
  children.set(snapshot.info.id, snapshot.info)
  await handlers.finish({ ...input, receipt, ok: true, childID: "ses_fake" })
  await done
  await handlers.finish({ ...input, receipt, ok: true })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].metadata.childID, snapshot.info.id)
  assert.ok(receipt && receipt !== input.ticket)
  assert.ok(!JSON.stringify([events, notices]).includes(receipt))
})

test("deleted parents and locations the public import cannot represent never offer a transcript", bounded, async t => {
  const { sessions, events, notices } = await harness(t)
  sessions.forget(parent.id)
  await deliver(sessions)
  await deliver(sessions, { t: { ...turn, parent: { ...parent, location: { ...location, workspaceID: "ws_other" } } } })
  assert.deepEqual(events, [])
  assert.equal(notices.filter(n => n.metadata?.childID).length, 0)
})

test("failed import or mismatched child data keeps exactly one plain outcome", bounded, async t => {
  for (const options of [
    { importing: () => { throw Error("offline") } },
    ...[{ parentID: "other" }, { id: "other" }, { projectID: "other" }, { location: { directory: "/other" } }]
      .map(change => ({ readback: info => ({ ...info, ...change }) })),
  ]) {
    const { sessions, notices } = await harness(t, options)
    await deliver(sessions)
    assert.deepEqual(notices.map(n => n.metadata?.state), ["completed"])
    assert.equal(notices[0].metadata.childID, undefined)
  }
})

test("timeout and cleanup release tickets, even when import finishes late", bounded, async t => {
  for (const action of ["forget", "close", "timeout"]) {
    const hold = Promise.withResolvers()
    t.after(() => hold.resolve())
    const { sessions, notices, imports, children } = await harness(t, { importing: () => hold.promise })
    const done = deliver(sessions)
    await flush()
    assert.equal(imports.length, 1)
    if (action === "forget") sessions.forget(parent.id)
    if (action === "close") sessions.close()
    await done
    hold.resolve()
    await flush()
    assert.equal(children.size, 1)
    // A parent deleted during the handoff gets no result at all; otherwise the plain result is sent with no child.
    assert.equal(notices.length, action === "forget" ? 0 : 1)
    if (action !== "forget") assert.equal(notices[0].metadata.childID, undefined)
  }
})

test("without a loaded Desktop bridge the handoff is skipped, not waited for", bounded, async t => {
  // OpenCode 2.6.0 skips legacy .cjs GUI bundles, so this plugin is listed without the gui feature.
  let lists = 0
  const without = async () => { lists++; return { data: [{ id: "other", features: { gui: true } },
    { id: "vibe-workflow", features: { server: true, rpc: true } }] } }
  const { sessions, notices, events } = await harness(t, { plugins: without })
  const started = Date.now()
  await deliver(sessions)
  await deliver(sessions)
  assert.ok(Date.now() - started < 1000, "no 3 s claim wait")
  assert.equal(events.length, 0)
  assert.equal(lists, 1, "the plugin list is read once")
  assert.deepEqual(notices.filter(n => n.metadata).map(n => [n.metadata.state, n.metadata.childID]),
    [["completed", undefined], ["completed", undefined]])
  // A host that lists the Desktop bridge, or cannot list plugins, keeps the handoff.
  for (const plugins of [async () => [{ id: "vibe-workflow", features: { server: true, gui: true } }],
    async () => [{ id: "vibe-workflow" }], async () => { throw Error("unavailable") }]) {
    const linked = await harness(t, { plugins })
    await deliver(linked.sessions)
    assert.equal(linked.imports.length, 1)
    assert.ok(linked.notices.at(-1).metadata.childID)
  }
})

test("overflow does not evict pending claims; missing models skip handoff", bounded, async t => {
  const { sessions, handlers, events, notices } = await harness(t, { windows: 0 })
  await deliver(sessions, { answer: { ...result, model: undefined } })
  const waiting = Array.from({ length: 64 }, () => deliver(sessions))
  await deliver(sessions)
  assert.equal(events.length, 64)
  assert.ok((await handlers.claim({ ...events[0], directory: location.directory })).snapshot)
  sessions.close()
  await Promise.all(waiting)
  assert.equal(notices.filter(n => n.metadata?.state === "completed").length, 66)
})

test("a turn cancelled during the handoff posts no result", bounded, async t => {
  const hold = Promise.withResolvers()
  t.after(() => hold.resolve())
  const { sessions, notices, imports } = await harness(t, { importing: () => hold.promise })
  let cancelled = false
  const done = sessions.deliver({ parent, label: turn.label, deliveryID: messageID(), sessionId: "agy-test", answer: result,
    model, offer: { role: turn.role, prompt: turn.prompt }, cancelled: () => cancelled })
  await flush()
  assert.equal(imports.length, 1)
  // The cancel lands while the handoff waits on the host; the result must not be posted afterwards.
  cancelled = true
  hold.resolve()
  assert.equal(await done, true)
  await flush()
  assert.deepEqual(notices, [])
})

function bare(synthetic, options = {}) {
  return createAgentSessions({ location, session: { synthetic, get: async () => parent }, ...options })
}

test("deliver sends the background result with its id, label and metadata, and no resume key", bounded, async () => {
  const notices = []
  const sessions = await bare(async n => { notices.push(n) })
  const id = messageID()
  assert.equal(await sessions.deliver({ parent, label: "Review", deliveryID: id, sessionId: "agy-1", answer: result,
    model: undefined }), true)
  assert.deepEqual(notices, [{
    sessionID: parent.id, id, description: "Review",
    text: renderResult({ state: "completed", label: "Review", sessionId: "agy-1", body: "Looks good" }),
    metadata: { source: "subagent", agent: "Vibe", state: "completed" },
  }])
  assert.equal("resume" in notices[0], false)
  await sessions.close()
})

test("deliver sends a plain outcome body for every non-completed state", bounded, async () => {
  const notices = []
  const sessions = await bare(async n => { notices.push(n) })
  await sessions.deliver({ parent, label: "Review", deliveryID: messageID(), sessionId: "agy-2",
    answer: { status: "error", error: "agy_acp_error", work_started: false, model_ref: "agy-acp/m" } })
  await sessions.deliver({ parent, label: "Review", deliveryID: messageID(), sessionId: "agy-2",
    answer: { status: "cancelled", stop_reason: "cancelled", reply: "private" } })
  assert.deepEqual(notices.map(n => n.metadata.state), ["error", "cancelled"])
  assert.equal(JSON.parse(notices[0].text.split("\n\n")[1].split("\n</background-result>")[0]).error, "agy_acp_error")
  assert.doesNotMatch(notices[1].text, /private/)
  await sessions.close()
})

test("deliver counts a synthetic conflict as admitted and any other failure as not", bounded, async () => {
  const conflict = Object.assign(new Error("already exists"), { name: "SyntheticConflictError" })
  const tagged = Object.assign(new Error("already exists"), { _tag: "SyntheticConflictError" })
  const messaged = new Error("SyntheticConflict: duplicate id")
  for (const error of [conflict, tagged, messaged]) {
    const sessions = await bare(async () => { throw error })
    assert.equal(await deliverPlain(sessions), true, error.message)
    await sessions.close()
  }
  for (const error of [new Error("server already closing"), new Error("server closing")]) {
    const sessions = await bare(async () => { throw error })
    assert.equal(await deliverPlain(sessions), false, error.message)
    await sessions.close()
  }
})

test("deliver never throws when the host has no synthetic message", bounded, async () => {
  const sessions = await createAgentSessions({ location, session: { get: async () => parent } })
  assert.equal(await deliverPlain(sessions), false)
  await sessions.close()
})

async function deliverPlain(sessions) {
  return sessions.deliver({ parent, label: "Review", deliveryID: messageID(), sessionId: "agy-3", answer: result })
}

test("a parent deleted while its transcript is offered gets no result and no child", bounded, async t => {
  const h = await harness(t, { plugins: async () => { h.sessions.forget(parent.id); return [] } })
  assert.equal(await deliver(h.sessions), true)
  assert.equal(h.imports.length, 0)
  assert.equal(h.events.length, 0)
  assert.deepEqual(h.notices, [])
})

test("a parent deleted before its result is delivered gets no synthetic message", bounded, async () => {
  const notices = []
  const sessions = await bare(async n => { notices.push(n) })
  sessions.forget(parent.id)
  assert.equal(await deliverPlain(sessions), true)
  assert.deepEqual(notices, [])
  await sessions.close()
})
