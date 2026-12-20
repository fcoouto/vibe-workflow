import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { CLI_PROVIDERS, cliProvider, hasCliPlugin, isCliProvider } from "../../src/cli-providers.js"
import { ENTRY_KEY, createAgyNotes } from "../../src/agy-notes.js"
import { createAgySessionMove } from "../../src/agy-session-move.js"
import { startEndpoint } from "../../src/orchestrator-endpoint.js"
import { registerSessionTitles } from "../../src/session-titles.js"

const FAKE_ID = "future-cli"
const FAKE_DESCRIPTOR = Object.freeze({
  providerID: FAKE_ID,
  pluginID: "opencode-future-cli",
  questionTool: "prompt_user",
  moveTool: "move_workspace",
  notesBudget: 6200,
  noCreativeTimBudget: 4500,
})

test("CLI_PROVIDERS is immutable at runtime and lookup helpers fail closed on unknown values", () => {
  assert.equal(Object.isFrozen(CLI_PROVIDERS), true)
  const agy = cliProvider("agy-client")
  assert.equal(agy?.providerID, "agy-client")
  assert.equal(agy?.pluginID, "opencode-agy-client")
  assert.equal(agy?.questionTool, "ask_question")
  assert.equal(agy?.moveTool, "session move")
  assert.equal(isCliProvider("agy-client"), true)
  for (const other of [null, undefined, "", "openai", "claude-agent", "__proto__", "toString", 42]) {
    assert.equal(cliProvider(other), null, String(other))
    assert.equal(isCliProvider(other), false, String(other))
  }
  assert.equal(hasCliPlugin([{ id: "opencode-agy-client" }]), true)
  assert.equal(hasCliPlugin([{ id: "other-plugin" }]), false)
  assert.equal(hasCliPlugin(null), false)
})

test("a custom CLI provider registry enables notes, move resume, Title Sync (turn-end and live), and endpoint auth", async (t) => {
  const providers = Object.freeze(Object.assign(Object.create(null), { [FAKE_ID]: FAKE_DESCRIPTOR }))
  assert.equal(isCliProvider(FAKE_ID), false)
  assert.equal(isCliProvider(FAKE_ID, providers), true)
  assert.equal(hasCliPlugin([{ id: "opencode-future-cli" }], providers), true)

  // 1. Notes delivery uses the registered provider's questionTool.
  const puts = []
  const notes = createAgyNotes({
    location: { directory: "/repo" },
    session: {
      get: async () => ({ id: "ses_1", model: { providerID: FAKE_ID, id: "m1" }, location: { directory: "/repo" } }),
      instructions: { entry: { put: async (arg) => { puts.push(arg) }, remove: async () => {} } },
    },
  }, {
    providers,
    notesFor: async ({ cli }) => [`tool=${cli.questionTool}`],
  })
  await notes.onPrompt({ sessionID: "ses_1" })
  assert.deepEqual(puts, [{ sessionID: "ses_1", key: ENTRY_KEY, value: "tool=prompt_user" }])

  // 2. Session move auto-resume matches the registered provider and its moveTool.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cli-prov-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dest = join(root, "dest")
  mkdirSync(dest)
  const synthetic = []
  const move = createAgySessionMove({
    location: { directory: dest },
    session: {
      get: async () => ({ id: "ses_move", model: { providerID: FAKE_ID, id: "m1" }, location: { directory: dest }, outcome: "succeeded", time: { busy: 1, idle: 2 } }),
      context: async () => [
        { type: "user" },
        { type: "assistant", id: "msg_1", model: { providerID: FAKE_ID }, content: [
          { type: "tool", id: "call_m", name: "move_workspace", executed: true, state: { status: "completed", input: { directory: dest } } },
        ] },
        { type: "location-switched", previous: { location: { directory: root } } },
        { type: "idle", outcome: "succeeded" },
      ],
      synthetic: async (arg) => { synthetic.push(arg) },
    },
  }, { providers, settleMs: 1, retryMs: 1, started: 100 })
  t.after(() => move.close())
  move.onEvent({ type: "session.moved", data: { sessionID: "ses_move", location: { directory: dest } } })
  move.onEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_move" } })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(synthetic.length, 1)

  // 3. Loopback endpoint authorizes the registered provider.
  const stateDir = join(root, "state")
  const ep = await startEndpoint({
    stateDir,
    directory: root,
    launcherSource: "#!/usr/bin/env python3\n",
    schemas: { select: { type: "object", additionalProperties: false, properties: {} } },
    session: async () => ({ directory: root, providerID: FAKE_ID }),
    handlers: { select: async () => JSON.stringify({ state: "ok" }) },
    providers,
  })
  assert.ok(ep)
  t.after(() => ep.close())
  const epDir = join(stateDir, "orchestrator", "endpoints")
  const [epFile] = readdirSync(epDir)
  const { port, token } = JSON.parse(readFileSync(join(epDir, epFile), "utf8"))
  const res = await fetch(`http://127.0.0.1:${port}/v1/select`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ session_id: "ses_1", request: {} }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { state: "ok" })

  // 4. Title Sync ingests executed=true tools (turn-end and live shell delivery) for the registered provider.
  const repo = join(root, "repo")
  mkdirSync(join(repo, "docs/superpowers/specs"), { recursive: true })
  const spec = join(repo, "docs/superpowers/specs/2026-12-20-future-cli-design.md")
  writeFileSync(spec, "# spec\n")
  let pushEvent
  const stream = {
    [Symbol.asyncIterator]() {
      const queue = []
      let wake
      pushEvent = (e) => { if (wake) { const r = wake; wake = null; r({ value: e, done: false }) } else queue.push(e) }
      return { next: () => queue.length ? Promise.resolve({ value: queue.shift(), done: false }) : new Promise((r) => { wake = r }) }
    },
  }
  const updates = []
  const stored = new Map()
  const titles = await registerSessionTitles({
    location: { directory: repo, project: { id: "proj_1" } },
    tool: { hook: async () => {} },
    event: { subscribe: async () => stream },
    session: {
      get: async () => ({ id: "ses_t", title: "Future CLI", model: { providerID: FAKE_ID, id: "m1" }, location: { directory: repo }, time: { idle: 2 } }),
      context: async () => [
        { type: "user" },
        { type: "assistant", id: "msg_t", model: { providerID: FAKE_ID }, content: [
          { type: "tool", id: "call_w", name: "write", executed: true, state: { status: "completed", input: { path: spec }, content: "" } },
        ] },
      ],
      update: async ({ title }) => { updates.push(title) },
      list: async () => [],
    },
    storage: {
      get: async (k) => stored.get(k),
      set: async (k, v) => { stored.set(k, v) },
      remove: async (k) => { stored.delete(k) },
      scan: async () => ({ entries: [] }),
    },
  }, {
    providers,
    settings: { inspect: async () => ({ state: "on", root: repo, source: repo }) },
    gitWorkflow: { inspect: async () => ({ state: "off" }) },
    run: async (_cmd, args) => args.includes("--porcelain=v2") ? "# branch.head feat/x\n" : "",
  })
  t.after(() => titles.close())
  pushEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_t" } })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(updates.at(-1), "⚫︎⚪︎⚪︎⚪︎⚪︎ WAITING · future cli")
  pushEvent({ type: "session.tool.input.started", data: { sessionID: "ses_t", assistantMessageID: "msg_2", id: "call_push", name: "shell" } })
  pushEvent({ type: "session.tool.called", data: { sessionID: "ses_t", assistantMessageID: "msg_2", id: "call_push", input: { command: "git push -u origin feat/x" }, executed: true } })
  pushEvent({ type: "session.tool.success", data: { sessionID: "ses_t", assistantMessageID: "msg_2", id: "call_push", content: [{ type: "text", text: "Command exited with code 0.\n" }], executed: true } })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(stored.get("session-titles/ses_t")?.task?.remembered, "feat/x")
})
