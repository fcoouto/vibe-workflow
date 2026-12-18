import assert from "node:assert/strict"
import { test } from "node:test"
import { ENTRY_KEY, canEdit, createAgyNotes, routerNote } from "../../src/agy-notes.js"

const AGY = { id: "gemini-4-neon", providerID: "agy-client" }
const OPENAI = { id: "gpt-x", providerID: "openai" }
const session = (over = {}) => ({ id: "ses_1", agent: "build", model: AGY, permissions: [], ...over })
const rule = (effect, resource = "*", action = "edit") => ({ action, resource, effect })
const prompt = { text: "hi" }
const puts = (h) => h.calls.filter(([name]) => name === "put").map(([, input]) => input)
const names = (h) => h.calls.map(([name]) => name)

// A fake host. `info` merges into every session the host reports; `agents` maps agent IDs to agents. Entry calls
// are recorded in `calls`, and each notesFor input in `seen`.
function harness({ info = {}, agents = {}, notes = ["<note1>", "<note2>"], getSession, agentGet, put, remove,
  instructions = true, deadlineMs } = {}) {
  const calls = []
  const seen = []
  const entry = {
    put: put ?? (async (input) => { calls.push(["put", input]) }),
    remove: remove ?? (async (input) => { calls.push(["remove", input]) }),
  }
  const ctx = {
    session: {
      get: getSession ?? (async ({ sessionID }) => session({ id: sessionID, ...info })),
      ...(instructions && { instructions: { entry } }),
    },
    agent: { get: agentGet ?? (async ({ agentID }) => agents[agentID]) },
  }
  const agy = createAgyNotes(ctx, { deadlineMs, notesFor: async (input) => {
    seen.push(input)
    return typeof notes === "function" ? notes(input) : notes
  } })
  return { agy, calls, seen }
}

test("the entry key is fixed", () => {
  assert.equal(ENTRY_KEY, "vibe-workflow.notes")
})

test("puts one entry for an agy-client session", async () => {
  const h = harness()
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [["put", { sessionID: "ses_1", key: ENTRY_KEY, value: "<note1>\n\n<note2>" }]])
  assert.deepEqual(h.seen, [{ sessionID: "ses_1", agentID: "build", canEdit: true, topLevel: true }])
})

test("notesFor receives topLevel true without parentID and false with one", async () => {
  const top = harness()
  await top.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(top.seen[0].topLevel, true)
  const child = harness({ info: { parentID: "ses_0" } })
  await child.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(child.seen[0].topLevel, false)
})

test("a null session with an agy-client prompt model gives topLevel false", async () => {
  const h = harness({ getSession: async () => null })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt: { text: "hi", model: AGY } })
  assert.deepEqual(h.seen, [{ sessionID: "ses_1", agentID: undefined, canEdit: true, topLevel: false }])
})

test("close stops later prompts from reaching the host", async () => {
  const h = harness()
  h.agy.close()
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.seen, [])
})

test("close during a prompt stops its write", async () => {
  let h
  h = harness({ notes: () => { h.agy.close(); return ["<note>"] } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(h.seen.length, 1)
  assert.deepEqual(h.calls, [])
})

test("routerNote names the launcher path", () => {
  assert.equal(routerNote("/state/orchestrator/vibe-select"), "vibe-workflow: Smart Router is on. Before you delegate, " +
    "load the smart-router skill and follow it. Launch subagents only with OpenCode's subagent tool, never your built-in " +
    "subagent. Smart Router command: /state/orchestrator/vibe-select")
})

test("uses the prompt's model when the prompt sets one", async () => {
  const h = harness({ info: { model: OPENAI } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt: { text: "hi", model: AGY } })
  assert.deepEqual(names(h), ["put"])
})

test("a non-AGY prompt model removes the entry even on an AGY session", async () => {
  const h = harness({ info: { model: AGY } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt: { text: "hi", model: OPENAI } })
  assert.deepEqual(h.calls, [["remove", { sessionID: "ses_1", key: ENTRY_KEY }]])
})

test("prompt model with no session info still puts the entry", async () => {
  const h = harness({ getSession: async () => null })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt: { text: "hi", model: AGY } })
  assert.deepEqual(names(h), ["put"])
  assert.deepEqual(h.seen, [{ sessionID: "ses_1", agentID: undefined, canEdit: true, topLevel: false }])
})

test("uses the session's model when the prompt has none", async () => {
  const h = harness({ info: { model: AGY } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(names(h), ["put"])
})

test("removes the entry on a non-AGY prompt", async () => {
  const h = harness({ info: { model: OPENAI } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [["remove", { sessionID: "ses_1", key: ENTRY_KEY }]])
  assert.deepEqual(h.seen, [])
})

test("removes the entry when no note applies", async () => {
  const h = harness({ notes: [] })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [["remove", { sessionID: "ses_1", key: ENTRY_KEY }]])
})

test("removes the entry it put once the notes go empty", async () => {
  let current = ["<note1>"]
  const h = harness({ notes: () => current })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  current = []
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(names(h), ["put", "remove"])
})

test("does not repeat a remove on repeated non-AGY prompts", async () => {
  const h = harness({ info: { model: OPENAI } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(names(h), ["remove"])
})

test("canEdit: a full edit deny, or a full deny on every action, stops the notes", () => {
  assert.equal(canEdit([rule("deny")]), false)
  assert.equal(canEdit([rule("deny", "*", "*")]), false)
})

test("canEdit: a later full allow wins over an earlier deny, and a later full deny over an allow", () => {
  assert.equal(canEdit([rule("deny"), rule("allow")]), true)
  assert.equal(canEdit([rule("allow"), rule("deny")]), false)
})

test("canEdit: a deny on a narrower resource or another action does not decide", () => {
  assert.equal(canEdit([rule("deny", "*.md")]), true)
  assert.equal(canEdit([rule("deny", "*", "write")]), true)
})

test("canEdit: ask and no rules both count as can edit", () => {
  assert.equal(canEdit([rule("ask")]), true)
  assert.equal(canEdit([]), true)
  assert.equal(canEdit(undefined), true)
})

test("the agent's rules come before the session's, and the last matching rule wins", async () => {
  const agentDenies = harness({ agents: { build: { permissions: [rule("deny")] } }, info: { permissions: [rule("allow")] } })
  await agentDenies.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(agentDenies.seen[0].canEdit, true)
  const sessionDenies = harness({ agents: { build: { permissions: [rule("allow")] } }, info: { permissions: [rule("deny")] } })
  await sessionDenies.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(sessionDenies.seen[0].canEdit, false)
})

test("a session without an agent reads no agent rules", async () => {
  const agents = []
  const h = harness({ info: { agent: undefined, permissions: [rule("deny")] }, agentGet: async (input) => { agents.push(input); return { permissions: [rule("allow")] } } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(agents, [])
  assert.equal(h.seen[0].canEdit, false)
})

test("a failing agent lookup adds no agent rules, and the session's still apply", async () => {
  const h = harness({ info: { permissions: [rule("deny")] }, agentGet: async () => { throw Error("gone") } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(h.seen[0].canEdit, false)
  const bare = harness({ agentGet: async () => { throw Error("gone") } })
  await bare.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(bare.seen[0].canEdit, true)
})

test("does not put again when the text is unchanged, and puts again when it changes", async () => {
  let current = ["<note1>"]
  const h = harness({ notes: () => current })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(puts(h).length, 1)
  current = ["<note2>"]
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(puts(h).map((input) => input.value), ["<note1>", "<note2>"])
})

test("forget drops the remembered text, so the next prompt puts again", async () => {
  const h = harness()
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  h.agy.forget("ses_1")
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(puts(h).length, 2)
})

test("remembers at most 256 sessions", async () => {
  const h = harness()
  for (let n = 0; n < 257; n++) await h.agy.onPrompt({ sessionID: `ses_${n}`, prompt })
  assert.equal(puts(h).length, 257)
  await h.agy.onPrompt({ sessionID: "ses_256", prompt })
  assert.equal(puts(h).length, 257)
  await h.agy.onPrompt({ sessionID: "ses_0", prompt })
  assert.equal(puts(h).length, 258)
})

test("never throws when the host calls fail", async () => {
  const noInstructions = harness({ instructions: false })
  await noInstructions.agy.onPrompt({ sessionID: "ses_1", prompt })
  const noSession = harness({ getSession: async () => { throw Error("gone") } })
  await noSession.agy.onPrompt({ sessionID: "ses_1", prompt })
  const broken = harness({ notes: () => { throw Error("boom") } })
  await broken.agy.onPrompt({ sessionID: "ses_1", prompt })
  const bareInput = harness()
  await bareInput.agy.onPrompt({ sessionID: "ses_1" })
  await bareInput.agy.onPrompt(undefined)
  bareInput.agy.forget(undefined)
  let rejected = 0
  const refusing = harness({ put: async () => { rejected += 1; if (rejected === 1) throw Error("refused") } })
  await refusing.agy.onPrompt({ sessionID: "ses_1", prompt })
  await refusing.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(rejected, 2, "a refused put is not remembered, so the next prompt tries again")
})

// The timeouts fail a hung test with a message; node:test has no default per-test timeout.
test("onPrompt returns by the deadline when session.get never settles", { timeout: 5000 }, async () => {
  const h = harness({ deadlineMs: 20, getSession: () => new Promise(() => {}) })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [])
})

test("onPrompt returns by the deadline when entry.put never settles, and the next prompt puts again", { timeout: 5000 }, async () => {
  const written = []
  let attempts = 0
  const h = harness({ deadlineMs: 20, put: (input) => {
    attempts += 1
    if (attempts === 1) return new Promise(() => {})
    written.push(input)
    return Promise.resolve()
  } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(attempts, 2)
  assert.deepEqual(written.map((input) => input.value), ["<note1>\n\n<note2>"])
})

test("a put that resolves after its deadline is not remembered, so the next prompt puts again", { timeout: 5000 }, async () => {
  const resolvers = []
  let attempts = 0
  const h = harness({ deadlineMs: 20, put: () => {
    attempts += 1
    return new Promise((resolve) => { resolvers.push(resolve) })
  } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  resolvers.shift()()
  await new Promise((resolve) => setImmediate(resolve))
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(attempts, 2)
})
