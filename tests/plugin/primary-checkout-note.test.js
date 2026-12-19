import assert from "node:assert/strict"
import { test } from "node:test"
import { MARKER, createPrimaryCheckoutNote, noteEditTools, primaryCheckoutNote } from "../../src/primary-checkout-note.js"

const TOP = "vibe-workflow: this session is in the primary checkout (/p). Your human partner's declared preference, " +
  "set during onboarding: do task work in a worktree, never in the primary checkout. Before you use this tool for task " +
  "work, create a worktree with worktree_create, then move this session there with session.move in a call of its own; " +
  "the move applies after that call returns. Untracked files such as .env and installed dependencies are not copied. " +
  "If those tools are unavailable, ask your human partner. An explicit request from your human partner in this session " +
  "overrides this."
const SUB = "vibe-workflow: this session is in the primary checkout (/p) and is a subagent. Do not create a worktree " +
  "or move this session. Before you use this tool for task work, stop and report to your parent session that it is in " +
  "the primary checkout, unless your instructions say to work here."

const inside = (dir, root) => dir === root || dir.startsWith(root + "/")
function decider({ settings = { state: "on", project: "/p" }, session = { directory: "/p", parentID: null },
  checkout, deadlineMs } = {}) {
  const calls = { settings: 0, session: 0, checkout: 0 }
  const reads = {
    settings: async () => { calls.settings++; if (settings instanceof Error) throw settings; return settings },
    session: async () => { calls.session++; if (session instanceof Error) throw session; return session },
    checkout: checkout ? async (dir) => { calls.checkout++; return checkout(dir) } : async (dir) => {
      calls.checkout++
      return inside(dir, "/p") ? { top: "/p" } : inside(dir, "/wt") ? { top: "/wt" } : null
    },
  }
  return { calls, decide: createPrimaryCheckoutNote({ ...reads, ...(deadlineMs && { deadlineMs }) }) }
}
const tools = () => ({ edit: { description: "Edit." }, write: { description: "Write." }, patch: { description: "Patch." },
  bash: { description: "Run." } })

test("notes keep the exact wording", () => {
  assert.equal(primaryCheckoutNote("/p"), TOP)
  assert.equal(primaryCheckoutNote("/p", { subagent: true }), SUB)
  assert.ok(TOP.startsWith(MARKER) && SUB.startsWith(MARKER))
})

test("a top-level session in the primary checkout gets the note", async () => {
  assert.equal(await decider().decide.note("s1"), TOP)
  assert.equal(await decider({ session: { directory: "/p/app", parentID: null } }).decide.note("s1"), TOP)
})

test("a subagent gets the subagent note", async () => {
  assert.equal(await decider({ session: { directory: "/p", parentID: "ses_parent" } }).decide.note("s1"), SUB)
})

test("no note in a worktree, another repository or outside Git", async () => {
  for (const directory of ["/wt", "/wt/app", "/other"]) {
    assert.equal(await decider({ session: { directory, parentID: null } }).decide.note("s1"), null, directory)
  }
  assert.equal(await decider({ checkout: () => null }).decide.note("s1"), null)
})

test("no note unless the workflow is on", async () => {
  for (const settings of [{ state: "off", project: "/p" }, { state: "not_onboarded", project: "/p" },
    { state: "blocked", project: "/p" }, { state: "on", project: null }]) {
    const { calls, decide } = decider({ settings })
    assert.equal(await decide.note("s1"), null, settings.state)
    assert.deepEqual([calls.session, calls.checkout], [0, 0], settings.state)
  }
})

test("no note without a session", async () => {
  assert.equal(await decider().decide.note(undefined), null)
  assert.equal(await decider({ session: null }).decide.note("s1"), null)
  assert.equal(await decider({ session: { directory: null, parentID: null } }).decide.note("s1"), null)
})

test("any read that throws gives no note", async () => {
  assert.equal(await decider({ settings: new Error("settings") }).decide.note("s1"), null)
  assert.equal(await decider({ session: new Error("session") }).decide.note("s1"), null)
  assert.equal(await decider({ checkout: () => { throw new Error("git") } }).decide.note("s1"), null)
})

test("a hung read strips the note within the deadline", async () => {
  const { decide } = decider({ checkout: () => new Promise(() => {}), deadlineMs: 20 })
  const started = Date.now()
  assert.equal(await decide.note("s1"), null)
  assert.ok(Date.now() - started < 500)
  const shared = tools()
  noteEditTools(shared, TOP)
  noteEditTools(shared, await decide.note("s1"))
  assert.equal(shared.edit.description, "Edit.")
})

test("checkout is read once per directory", async () => {
  const { calls, decide } = decider()
  await decide.note("s1")
  await decide.note("s2")
  assert.equal(calls.checkout, 1)
})

test("noteEditTools appends to edit, write and patch only", () => {
  const shared = tools()
  noteEditTools(shared, TOP)
  assert.equal(shared.edit.description, "Edit.\n\n" + TOP)
  assert.equal(shared.write.description, "Write.\n\n" + TOP)
  assert.equal(shared.patch.description, "Patch.\n\n" + TOP)
  assert.equal(shared.bash.description, "Run.")
})

test("applying the same note twice keeps one", () => {
  const shared = tools()
  noteEditTools(shared, TOP)
  noteEditTools(shared, TOP)
  for (const name of ["edit", "write", "patch"]) assert.equal(shared[name].description.split(TOP).length, 2, name)
})

test("a later request without the condition strips the note", () => {
  const shared = tools()
  noteEditTools(shared, TOP)
  noteEditTools(shared, null)
  assert.deepEqual(shared, tools())
})

test("a changed note replaces the old one", () => {
  const shared = tools()
  noteEditTools(shared, TOP)
  const other = primaryCheckoutNote("/q")
  noteEditTools(shared, other)
  assert.equal(shared.edit.description, "Edit.\n\n" + other)
})

test("odd tool entries are handled", () => {
  const empty = { edit: {} }
  noteEditTools(empty, TOP)
  assert.equal(empty.edit.description, TOP)
  noteEditTools(empty, null)
  assert.equal(empty.edit.description, "")
  const odd = { edit: { description: 7 } }
  noteEditTools(odd, TOP)
  assert.equal(odd.edit.description, 7)
  assert.doesNotThrow(() => noteEditTools(undefined, TOP))
  assert.doesNotThrow(() => noteEditTools({ edit: null }, TOP))
  assert.doesNotThrow(() => noteEditTools({ edit: Object.freeze({ description: "Edit." }) }, TOP))
})

test("a session record passed in is used without reading the session again", async () => {
  const { calls, decide } = decider({ session: new Error("must not read") })
  assert.equal(await decide.note("s1", { directory: "/p", parentID: null }), TOP)
  assert.equal(await decide.note("s1", { directory: "/p", parentID: "ses_parent" }), SUB)
  assert.equal(await decide.note("s1", null), null)
  assert.equal(calls.session, 0)
})

test("a relative or empty session directory gives no note and no Git read", async () => {
  for (const directory of ["", ".", "app"]) {
    const { calls, decide } = decider({ session: { directory, parentID: null } })
    assert.equal(await decide.note("s1"), null, directory)
    assert.equal(calls.checkout, 0, directory)
  }
})
