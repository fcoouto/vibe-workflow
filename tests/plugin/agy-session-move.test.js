import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DESCRIPTION, MAX_MOVES_PER_USER, RETRY_MS, SETTLE_MS, createAgySessionMove } from "../../src/agy-session-move.js"

const HERE = "/agy-move/primary"
const ELSEWHERE = "/agy-move/worktree"
const AGY = { id: "gemini-4-neon", providerID: "agy-client" }
const OTHER = { id: "gpt-x", providerID: "openai" }
let seq = 0

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const gate = () => {
  let open
  const promise = new Promise((resolve) => { open = resolve })
  return { promise, open }
}
const movePart = (over = {}) => ({ id: "prt_move", type: "tool", name: "session move", executed: true,
  state: { status: "completed", input: { directory: HERE } }, ...over })
const user = (id = "msg_user") => ({ id, type: "user" })
const turn = (id, parts = [movePart({ id: `${id}_move` })], over = {}) => ({ id, type: "assistant", model: AGY, parts, ...over })
// OpenCode 2.6.3's ctx.session.context rows: the tool calls sit in `content`, not `parts`, and a turn ends with an idle row.
const contentTurn = (id, content = [movePart({ id: `${id}_move` })], over = {}) => ({ id, type: "assistant", model: AGY, content, ...over })
// OpenCode 2.6.3's idle row: a successful turn ends with outcome "succeeded" (not "completed", which is ToolState.status).
const idleRow = (id = "idle_1") => ({ id, type: "idle", outcome: "succeeded" })
const resume = (id) => ({ id, type: "synthetic", description: DESCRIPTION })
const movedEvent = (sessionID, directory = HERE) => ({ type: "session.moved", data: { sessionID, location: { directory } } })
const event = (type, sessionID) => ({ type, data: { sessionID } })
const succeeded = (sessionID) => event("session.execution.succeeded", sessionID)
// The host reports the move and the turn's end, as the destination copy receives them.
const arrive = (s) => {
  s.move.onEvent(movedEvent(s.sessionID))
  s.move.onEvent(succeeded(s.sessionID))
}

// A fake host: one session's info and context rows, the ctx.session calls, and a `calls` log. `hold` delays
// the next lookups until it resolves; each lookup reads it when called.
// `defaultModel` is what ctx.model.default answers for a session with no session.model.
function host({ sessionID = `ses_${++seq}`, dir = HERE, info = {}, list = [user(), turn("msg_a1")], synthetic, defaultModel } = {}) {
  const calls = []
  const state = { info: { id: sessionID, model: AGY, location: { directory: dir }, time: { busy: 100, idle: 200 }, ...info }, list, hold: null }
  const ctx = {
    location: { directory: dir },
    ...(defaultModel !== undefined && { model: { default: async () => defaultModel } }),
    session: {
      async get({ sessionID: id }) {
        calls.push(["get", id])
        if (state.hold) await state.hold
        return state.info
      },
      async context({ sessionID: id }) {
        calls.push(["context", id])
        if (state.hold) await state.hold
        return state.list
      },
      async synthetic(input) {
        calls.push(["synthetic", input])
        if (synthetic) await synthetic(input)
      },
    },
  }
  return { sessionID, ctx, state, calls }
}

// One copy of the module over one host. Timers are short; the copy is closed when the test ends.
function setup(t, { host: hostOpts, refreshNotes, ...opts } = {}) {
  const h = host(hostOpts)
  const move = createAgySessionMove(h.ctx, {
    started: 0, settleMs: 5, retryMs: 5, lookupMs: 500,
    refreshNotes: refreshNotes ?? (async (id) => { h.calls.push(["refresh", id]) }),
    ...opts,
  })
  t.after(() => move.close())
  const synthetics = () => h.calls.filter(([name]) => name === "synthetic").map(([, input]) => input)
  return { ...h, move, synthetics }
}

test("exports the plan's constants", () => {
  assert.equal(DESCRIPTION, "vibe-workflow session move continue")
  assert.equal(SETTLE_MS, 250)
  assert.equal(RETRY_MS, 500)
  assert.equal(MAX_MOVES_PER_USER, 2)
})

test("fires once after moved then succeeded, refreshing notes before synthetic with queue, resume and description", async (t) => {
  const s = setup(t, { host: { info: { time: { busy: 300 } } } })
  s.move.onEvent(movedEvent(s.sessionID))
  await settle(20)
  assert.equal(s.synthetics().length, 0, "the session is still running when moved arrives")
  s.state.info = { ...s.state.info, time: { busy: 300, idle: 400 } }
  s.move.onEvent(succeeded(s.sessionID))
  await settle()
  assert.deepEqual(s.synthetics(), [{
    sessionID: s.sessionID, text: `[Session moved to ${HERE}. Continue from where you left off.]`,
    description: DESCRIPTION, delivery: "queue", resume: true,
  }])
  const names = s.calls.map(([name]) => name)
  assert.ok(names.indexOf("refresh") < names.indexOf("synthetic"), "notes refresh before the resume turn")
})

test("fires once when succeeded arrives before moved", async (t) => {
  const s = setup(t)
  s.move.onEvent(succeeded(s.sessionID))
  s.move.onEvent(movedEvent(s.sessionID))
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("fires once when a closing assistant message follows the session move step", async (t) => {
  const s = setup(t, { host: { list: [user(), turn("msg_a1"), turn("msg_a2", [])] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("fires once when a location-switched entry sits between the move and the closing message", async (t) => {
  const s = setup(t, { host: { list: [user(), turn("msg_a1"), { type: "location-switched", previous: { location: { directory: ELSEWHERE } } }, turn("msg_a2", [])] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("fires once when trailing location-switched entries sit at the end of context", async (t) => {
  const s = setup(t, { host: { list: [user(), turn("msg_a1"), { type: "location-switched", previous: { location: { directory: ELSEWHERE } } }] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("fires once when OpenCode 2.6.3 keeps the move in content and ends the turn with a location-switched and an idle row", async (t) => {
  const s = setup(t, { host: { list: [user(), contentTurn("msg_a1"), { type: "location-switched", previous: { location: { directory: ELSEWHERE } } }, idleRow()] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("fires once when OpenCode 2.6.3 ends a turn with an idle row and no location-switched row", async (t) => {
  const s = setup(t, { host: { list: [user(), contentTurn("msg_a1"), idleRow()] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("the destination copy keeps its timer after a source copy closes", async (t) => {
  const s = setup(t, { settleMs: 60 })
  const sourceReads = []
  const sourceSession = { get: async () => sourceReads.push("get"), context: async () => sourceReads.push("context"), synthetic: async () => sourceReads.push("synthetic") }
  const source = createAgySessionMove({ location: { directory: ELSEWHERE }, session: sourceSession }, { started: 0, settleMs: 60, refreshNotes: async () => {} })
  for (const copy of [s.move, source]) copy.onEvent(movedEvent(s.sessionID))
  for (const copy of [s.move, source]) copy.onEvent(succeeded(s.sessionID))
  source.close()
  await settle(150)
  assert.equal(s.synthetics().length, 1)
  assert.deepEqual(sourceReads, [], "the source copy never reads or resumes the session")
})

test("fires at most once across broadcast copies, duplicate events and a later repeat", async (t) => {
  const s = setup(t)
  const other = createAgySessionMove(s.ctx, { started: 0, settleMs: 5, refreshNotes: async () => {} })
  t.after(() => other.close())
  for (const copy of [s.move, other, s.move]) copy.onEvent(movedEvent(s.sessionID))
  for (const copy of [other, s.move, other]) copy.onEvent(succeeded(s.sessionID))
  await settle()
  assert.equal(s.synthetics().length, 1)
  s.move.onEvent(succeeded(s.sessionID))
  await settle()
  assert.equal(s.synthetics().length, 1, "the claim holds for the same turn")
})

test("stays silent on a manual idle move, where the last turn has no session move part", async (t) => {
  const s = setup(t, { host: { list: [user(), turn("msg_a1", [])] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 0)
})

test("stays silent for subagents", async (t) => {
  const s = setup(t, { host: { info: { parentID: "ses_parent" } } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 0)
})

test("stays silent for sessions and rows on another provider", async (t) => {
  const other = setup(t, { host: { info: { model: OTHER } } })
  const row = setup(t, { host: { list: [user(), turn("msg_a1", undefined, { model: OTHER })] } })
  arrive(other)
  arrive(row)
  await settle()
  assert.equal(other.synthetics().length, 0)
  assert.equal(row.synthetics().length, 0)
})

test("stays silent when the session move tool part failed", async (t) => {
  const s = setup(t, { host: { list: [user(), turn("msg_a1", [movePart({ state: { status: "error" } })])] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 0)
})

for (const type of ["session.execution.failed", "session.execution.interrupted", "session.deleted"]) {
  test(`stays silent after ${type} follows the move`, async (t) => {
    const s = setup(t)
    arrive(s)
    s.move.onEvent(event(type, s.sessionID))
    await settle()
    assert.equal(s.synthetics().length, 0)
  })
}

for (const type of ["session.execution.started", "session.deleted"]) {
  test(`stays silent when ${type} arrives during the initial lookup`, async (t) => {
    const s = setup(t)
    const release = gate()
    s.state.hold = release.promise
    s.move.onEvent(movedEvent(s.sessionID))
    s.state.hold = null
    s.move.onEvent(event(type, s.sessionID))
    release.open()
    await settle()
    assert.equal(s.synthetics().length, 0)
  })

  test(`stays silent when ${type} arrives during the settle window`, async (t) => {
    const s = setup(t, { settleMs: 80 })
    s.move.onEvent(movedEvent(s.sessionID))
    await settle(20)
    s.move.onEvent(event(type, s.sessionID))
    await settle(120)
    assert.equal(s.synthetics().length, 0)
  })

  test(`stays silent when ${type} arrives while refreshNotes is awaiting`, async (t) => {
    const called = gate()
    const release = gate()
    let refreshed = false
    const s = setup(t, { refreshNotes: async () => { refreshed = true; called.open(); await release.promise } })
    s.move.onEvent(movedEvent(s.sessionID))
    await Promise.race([called.promise, settle(1000)])
    assert.equal(refreshed, true, "refreshNotes ran")
    s.move.onEvent(event(type, s.sessionID))
    release.open()
    await settle()
    assert.equal(s.synthetics().length, 0)
  })
}

test("stays silent when a new user row lands during the settle window", async (t) => {
  const s = setup(t, { settleMs: 80 })
  s.move.onEvent(movedEvent(s.sessionID))
  await settle(20)
  s.state.list = [...s.state.list, user("msg_user2")]
  await settle(120)
  assert.equal(s.synthetics().length, 0)
})

test("stays silent when the session turns running during the settle window", async (t) => {
  const s = setup(t, { settleMs: 80 })
  s.move.onEvent(movedEvent(s.sessionID))
  await settle(20)
  s.state.info = { ...s.state.info, time: { busy: 300 } }
  await settle(120)
  assert.equal(s.synthetics().length, 0)
})

test("refuses a turn with no id on its part or row without poisoning the claim", async (t) => {
  const s = setup(t, { host: { list: [user(), turn("msg_a1", [movePart({ id: undefined })], { id: undefined })] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 0)
  s.state.list = [user(), turn("msg_a1", [movePart({ id: undefined })])]
  s.move.onEvent(succeeded(s.sessionID))
  await settle()
  assert.equal(s.synthetics().length, 1, "the row id stands in for the part id")
})

test("stops after the maximum resume entries since the last user row, and resets on a new user row", async (t) => {
  const earlier = Array.from({ length: MAX_MOVES_PER_USER }, (_, i) => resume(`syn_${i}`))
  const s = setup(t, { host: { list: [user(), ...earlier, turn("msg_a1")] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 0)
  s.state.list = [...s.state.list, user("msg_user2"), turn("msg_a2")]
  s.move.onEvent(succeeded(s.sessionID))
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("retries synthetic once after retryMs when it rejects, then gives up", async (t) => {
  let attempts = 0
  const s = setup(t, { retryMs: 20, host: { synthetic: async () => { attempts++; throw new Error("busy") } } })
  arrive(s)
  await settle(120)
  assert.equal(attempts, 2)
})

test("delivers on the retry when the first synthetic rejects once", async (t) => {
  let attempts = 0
  const s = setup(t, { retryMs: 20, host: { synthetic: async () => { if (++attempts === 1) throw new Error("busy") } } })
  arrive(s)
  await settle(120)
  assert.equal(attempts, 2)
})

test("cancels the retry when close() runs during the first attempt", async (t) => {
  let attempts = 0
  const s = setup(t, { retryMs: 20, host: { synthetic: async () => { attempts++; s.move.close(); throw new Error("busy") } } })
  arrive(s)
  await settle(120)
  assert.equal(attempts, 1)
})

test("counts a succeeded turn only within ttlMs of the move", async (t) => {
  let clock = 1000
  const s = setup(t, { now: () => clock, ttlMs: 100, host: { info: { time: { busy: 300 } } } })
  s.move.onEvent(movedEvent(s.sessionID))
  await settle(20)
  s.state.info = { ...s.state.info, time: { busy: 300, idle: 400 } }
  clock = 1101
  s.move.onEvent(succeeded(s.sessionID))
  await settle(20)
  assert.equal(s.synthetics().length, 0, "101 ms after the move is past the ttl")
  clock = 1050
  s.move.onEvent(succeeded(s.sessionID))
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("stays silent when the session moved somewhere other than this copy", async (t) => {
  const s = setup(t)
  s.move.onEvent(movedEvent(s.sessionID, ELSEWHERE))
  s.move.onEvent(succeeded(s.sessionID))
  await settle()
  assert.equal(s.synthetics().length, 0)
})

test("stays silent without a checkout directory", async (t) => {
  const s = setup(t, { host: { dir: null } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 0)
})

test("matches a symlinked checkout to its real folder", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agy-move-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const real = join(root, "primary")
  const link = join(root, "link")
  await mkdir(real)
  await symlink(real, link)
  const s = setup(t, { host: { dir: real, list: [user(), turn("msg_a1", [movePart({ state: { status: "completed", input: { directory: link } } })])] } })
  s.move.onEvent(movedEvent(s.sessionID, link))
  s.move.onEvent(succeeded(s.sessionID))
  await settle()
  assert.equal(s.synthetics().length, 1)
  assert.equal(s.synthetics()[0].text, `[Session moved to ${real}. Continue from where you left off.]`)
})

test("a failing refreshNotes does not stop the resume", async (t) => {
  const s = setup(t, { refreshNotes: async () => { throw new Error("notes down") } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("ignores events after close()", async (t) => {
  const s = setup(t)
  s.move.close()
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 0)
})

// A turn that failed or was interrupted never resumes, and a move counts only for the folder its call named.
// OpenCode 2.6.3 leaves session.model unset when the session runs the configured default model.
test("resolves the provider from the default model when session.model is unset", async (t) => {
  const onAgy = setup(t, { host: { info: { model: undefined }, defaultModel: { data: { providerID: AGY.providerID, id: "gemini-4-neon" } } } })
  arrive(onAgy)
  await settle()
  assert.equal(onAgy.synthetics().length, 1)
  const onOther = setup(t, { host: { info: { model: undefined }, defaultModel: { data: { providerID: OTHER.providerID, id: OTHER.id } } } })
  arrive(onOther)
  await settle()
  assert.equal(onOther.synthetics().length, 0)
})

test("stays silent when the turn ended with a failed or interrupted idle row", async (t) => {
  for (const outcome of ["failed", "interrupted"]) {
    const s = setup(t, { host: { list: [user(), contentTurn("msg_a1"), { id: `idle_${outcome}`, type: "idle", outcome }] } })
    arrive(s)
    await settle()
    assert.equal(s.synthetics().length, 0, outcome)
  }
})

test("stays silent when the session info reports a failed or interrupted turn", async (t) => {
  for (const outcome of ["failed", "interrupted"]) {
    const s = setup(t, { host: { info: { outcome } } })
    arrive(s)
    await settle()
    assert.equal(s.synthetics().length, 0, outcome)
  }
})

test("stays silent on a manual move here when the turn's session move named another folder", async (t) => {
  const s = setup(t, { host: { list: [user(), turn("msg_a1", [movePart({ state: { status: "completed", input: { directory: ELSEWHERE } } })])] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 0)
})

test("resolves a relative session move target against the folder its row ran in, not this copy", async (t) => {
  // The move ran in /agy-move/worktree/app, so "../primary" is /agy-move/worktree/primary: another folder.
  const s = setup(t, { host: { list: [user(), turn("msg_a1", [movePart({ state: { status: "completed", input: { directory: "../primary" } } })]),
    { id: "sw_1", type: "location-switched", previous: { location: { directory: "/agy-move/worktree/app" } } }, turn("msg_a2", [])] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 0)
})

test("a relative session move target that resolves to this folder counts", async (t) => {
  const s = setup(t, { host: { list: [user(), turn("msg_a1", [movePart({ state: { status: "completed", input: { directory: "../../primary" } } })]),
    { id: "sw_1", type: "location-switched", previous: { location: { directory: "/agy-move/worktree/app" } } }, turn("msg_a2", [])] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("stays silent when the model leaves agy-client during the settle window", async (t) => {
  const s = setup(t, { settleMs: 80 })
  arrive(s)
  await settle(20)
  s.state.info = { ...s.state.info, model: OTHER }
  await settle(150)
  assert.equal(s.synthetics().length, 0)
})

test("stays silent when the turn fails during the settle window", async (t) => {
  const s = setup(t, { settleMs: 80 })
  arrive(s)
  await settle(20)
  s.state.info = { ...s.state.info, outcome: "failed" }
  await settle(150)
  assert.equal(s.synthetics().length, 0)
})

test("refuses to resume in a folder whose path has control characters", async (t) => {
  const bad = "/agy-move/bad\u0007folder"
  const s = setup(t, { host: { dir: bad, list: [user(), turn("msg_a1", [movePart({ state: { status: "completed", input: { directory: bad } } })])] } })
  s.move.onEvent(movedEvent(s.sessionID, bad))
  s.move.onEvent(succeeded(s.sessionID))
  await settle()
  assert.equal(s.synthetics().length, 0)
})

test("a later turn that moves nothing skips the session lookup once a resume was sent", async (t) => {
  const s = setup(t)
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 1)
  s.calls.length = 0
  s.move.onEvent(succeeded(s.sessionID))
  await settle()
  assert.deepEqual(s.calls, [], "no session read for the turn after the sent resume")
})

test("stays silent when the turn's assistant row carries an error", async (t) => {
  for (const error of [{ name: "APIError" }, "boom"]) {
    const s = setup(t, { host: { list: [user(), turn("msg_a1", undefined, { error })] } })
    arrive(s)
    await settle()
    assert.equal(s.synthetics().length, 0, JSON.stringify(error))
  }
})

test("resumes when the assistant row's error is null, as well as when it is omitted", async (t) => {
  const s = setup(t, { host: { list: [user(), turn("msg_a1", undefined, { error: null })] } })
  arrive(s)
  await settle()
  assert.equal(s.synthetics().length, 1)
})

test("an idle row resumes only with the OpenCode 2.6.3 outcome succeeded and no error", async (t) => {
  const idle = (over) => ({ id: "idle_x", type: "idle", outcome: "succeeded", ...over })
  const ok = setup(t, { host: { list: [user(), contentTurn("msg_a1"), idle()] } })
  arrive(ok)
  await settle()
  assert.equal(ok.synthetics().length, 1)
  for (const row of [idle({ outcome: "completed" }), idle({ outcome: "failed" }), idle({ outcome: "interrupted" }),
    idle({ error: { message: "boom" } })]) {
    const s = setup(t, { host: { list: [user(), contentTurn("msg_a1"), row] } })
    arrive(s)
    await settle()
    assert.equal(s.synthetics().length, 0, JSON.stringify(row))
  }
})
