import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { classifyFile, noteLayoutAwareness, LAYOUT_NOTE, createLayoutWatcher, registerLayoutWatcher } from "../../src/layout-watcher.js"

const lines = (n, trailing = true) => Array(n).fill("x").join("\n") + (trailing ? "\n" : "")
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "layout-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const put = async (path, text) => {
    await mkdir(join(root, path, ".."), { recursive: true })
    await writeFile(join(root, path), text)
  }
  const session = { location: { directory: root }, model: { providerID: "agy-client" } }
  const ctx = { session: { get: async () => session, context: async () => [] } }
  const watcher = createLayoutWatcher(ctx, { directory: root, onboarded: async () => true })
  const run = async (path, options = {}) => {
    const event = { tool: "write", status: "completed", sessionID: "s", input: { path }, result: { content: "" }, ...options }
    await watcher.onAfter(event)
    return event.result.content
  }
  return { root, put, watcher, run, ctx, session }
}
const tool = (path) => ({ type: "tool", name: "write", executed: true, state: { status: "completed", input: { path } } })
const row = (id, path) => ({ type: "assistant", id, model: { providerID: "agy-client" }, content: [tool(path)] })

test("classifies code, tests, and exclusions in precedence order", () => {
  for (const ext of ["tsx", "jsx", "vue", "svelte", "astro", "css", "scss", "sass", "less", "html", "htm"])
    assert.deepEqual(classifyFile(`src/a.${ext}`), { kind: "ui", cap: 300 })
  for (const path of ["src/a.py", "src/a.ts", "src/a.js", "src/a.mjs", "src/a.go", "src/a.rs", "src/contest/a.js", "src/rebuild/a.js"])
    assert.deepEqual(classifyFile(path), { kind: "code", cap: 600 })
  for (const path of ["tests/foo.py", "src/App.test.tsx", "foo_test.go", "test_bar.py"])
    assert.deepEqual(classifyFile(path), { kind: "test", cap: 1000 })
  for (const path of ["tests/data.json", "src/foo.test.d.ts", "tests/foo.min.js", ".git/a.js", "node_modules/a.js",
    "dist/a.js", "build/a.js", ".next/a.js", ".venv/a.js", "__pycache__/a.py", "coverage/a.js", "vendor/a.js",
    "target/a.rs", ".vibe-workflow/a.js", "docs/superpowers/a.js", "migrations/a.sql", "prisma/migrations/001.sql",
    "app/migrations/001.sql", "__snapshots__/a.js", "package-lock.json", "pnpm-lock.yaml", "Cargo.lock", "x.lock",
    "x.min.js", "x.bundle.js", "x.bundle.v2.js", "x.generated.ts", "x.gen.v2.ts", "x.d.ts", "x.snap", "x.json", "x.md", "x.svg"])
    assert.equal(classifyFile(path), null, path)
})

test("tool note is gated, idempotent and preserves other notes", () => {
  const tools = Object.fromEntries(["edit", "write", "patch", "read"].map((x) => [x, { description: "base\n\nother note" }]))
  noteLayoutAwareness(tools, true)
  noteLayoutAwareness(tools, true)
  for (const x of ["edit", "write", "patch"]) assert.equal(tools[x].description, `base\n\nother note\n\n${LAYOUT_NOTE}`)
  assert.equal(tools.read.description, "base\n\nother note")
  noteLayoutAwareness(tools, false)
  assert.equal(tools.edit.description, "base\n\nother note")
})

test("native boundaries, trailing newlines, and cadence", async (t) => {
  const { put, run, root, ctx } = await fixture(t)
  for (const [file, cap, toolName] of [["a.tsx", 300, "write"], ["b.py", 600, "edit"], ["c.test.js", 1000, "write"]]) {
    for (const trailing of [true, false]) {
      await put(file, lines(cap, trailing))
      assert.equal(await run(file, { tool: toolName }), "")
    }
    await put(file, lines(cap + 1, false))
    assert.match(await run(join(root, file), { tool: toolName }), new RegExp(`${cap + 1} lines`))
  }
  await put("rel.tsx", lines(301, false))
  assert.match(await run("rel.tsx", { tool: "edit" }), /301 lines/)
  const off = createLayoutWatcher(ctx, { directory: root, onboarded: async () => false })
  const offEvent = { tool: "write", status: "completed", sessionID: "s", input: { path: "rel.tsx" }, result: { content: "" } }
  await off.onAfter(offEvent)
  assert.equal(offEvent.result.content, "")
  for (const n of [310, 350, 409, 410]) {
    await put("cadence.tsx", lines(n))
    assert.equal(Boolean(await run("cadence.tsx")), n === 310 || n === 410)
  }
})

test("content guards and 512KB boundary", async (t) => {
  const { put, run } = await fixture(t)
  for (const [file, data, warning] of [
    ["binary.js", "x\n".repeat(4095) + "x\0" + lines(700), false],
    ["after.js", "x\n".repeat(4096) + "\0" + lines(700), true],
    ["gen.js", lines(4) + "// @generated\n" + lines(700), false],
    ["later.js", lines(5) + "# DO NOT EDIT\n" + lines(700), true],
    ["min.js", "x".repeat(2001) + "\n" + lines(700), false],
    ["exact.js", "x\n".repeat(262144), true],
    ["large.js", "x\n".repeat(262144) + "x", true],
  ]) {
    await put(file, data)
    const out = await run(file)
    assert.equal(Boolean(out), warning, file)
    if (file === "large.js") {
      assert.match(out, /over 512 KB/)
      assert.equal(await run(file), "")
    }
    if (file === "exact.js") assert.match(out, /262144 lines/)
  }
})

test("rejects escapes and skips no-op or unsuccessful events", async (t) => {
  const { root, put, run } = await fixture(t)
  const outside = await mkdtemp(join(tmpdir(), "layout-outside-"))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await writeFile(join(outside, "big.js"), lines(700))
  await symlink(join(outside, "big.js"), join(root, "link.js"))
  await symlink(outside, join(root, "linked-dir"))
  await put("a.js", lines(700))
  for (const path of ["../outside.py", `${root}-other/big.js`, "link.js", "linked-dir/big.js", "missing.js", "a\\b.js", "a\0.js"])
    assert.equal(await run(path), "", path)
  assert.equal(await run("a.js", { status: "failed" }), "")
  assert.equal(await run("a.js", { tool: "patch", result: { content: "", metadata: { files: [
    { file: "a.js", status: "deleted" }, { file: "a.js", status: "modified", additions: 0, deletions: 0 },
  ] } } }), "")
})

test("hook registration fails silently and inspection/warning counts are bounded", async (t) => {
  const { root, put, watcher } = await fixture(t)
  for (let i = 0; i < 16; i++) await put(`ok${i}.js`, lines(10))
  await put("17th.js", lines(700))
  const capped = { tool: "patch", status: "completed", sessionID: "s16", result: { content: "", metadata: { files:
    [...Array.from({ length: 16 }, (_, i) => ({ file: `ok${i}.js`, status: "added" })), { file: "17th.js", status: "added" }] } } }
  await watcher.onAfter(capped)
  assert.equal(capped.result.content, "")
  for (let i = 0; i < 17; i++) await put(`${i}.js`, lines(700))
  const event = { tool: "patch", status: "completed", sessionID: "s", result: { content: "", metadata: { files:
    Array.from({ length: 17 }, (_, i) => ({ file: `${i}.js`, status: "added" })) } } }
  await watcher.onAfter(event)
  assert.equal(event.result.content.split("vibe-workflow:").length - 1, 3)
  assert.equal((await registerLayoutWatcher({}, { directory: root, onboarded: () => { throw Error() } })).registered, false)
  assert.equal((await registerLayoutWatcher({ tool: { hook: () => { throw Error() } } }, { directory: root })).registered, false)
})

test("CLI note is idempotent, supports child/parts/edit/compact cap, clean turns clear it, native provider makes no context read", async (t) => {
  const { put, ctx, watcher, session } = await fixture(t)
  await put("a.js", lines(700))
  let calls = 0
  ctx.session.context = async () => { calls++; return { messages: [row("m1", "a.js")] } }
  session.model.providerID = "native"
  await watcher.ingestCliTurn("s")
  assert.equal(calls, 0)
  session.model.providerID = "agy-client"
  session.parentID = "parent-1"
  await watcher.ingestCliTurn("s")
  const note = await watcher.pendingCliNote("s")
  assert.match(note, /`a.js` \(700L\/600 code\)/)
  assert.equal(await watcher.pendingCliNote("s"), note)
  await watcher.ingestCliTurn("s")
  assert.equal(await watcher.pendingCliNote("s"), null)

  ctx.session.context = async () => ({ messages: [{ type: "assistant", id: "p1", model: { providerID: "agy-client" },
    parts: [{ ...tool("a.js"), name: "edit" }] }] })
  await watcher.ingestCliTurn("child-parts")
  assert.match(await watcher.pendingCliNote("child-parts"), /`a.js` \(700L\/600 code\)/)

  const nested = [0, 1, 2].map((i) => `src/features/alpha/beta/gamma/delta/epsilon/zeta/module_${i}_with_long_name.js`)
  for (const p of nested) await put(p, lines(700))
  ctx.session.context = async () => [{ type: "assistant", id: "nest", model: { providerID: "agy-client" }, content: nested.map(tool) }]
  await watcher.ingestCliTurn("nested")
  const nestedNote = await watcher.pendingCliNote("nested")
  assert.ok(nestedNote.length <= 350, `expected <= 350, got ${nestedNote.length}`)
  assert.equal(nestedNote.includes("\n"), false)
  assert.equal((nestedNote.match(/`/g) ?? []).length % 2, 0)

  const longPath = `${`${"a".repeat(29)}/`.repeat(9)}${"b".repeat(27)}.js`
  assert.equal(longPath.length, 300)
  await put(longPath, lines(700))
  ctx.session.context = async () => [row("long", longPath)]
  await watcher.ingestCliTurn("long")
  const longNote = await watcher.pendingCliNote("long")
  assert.ok(longNote.length <= 350, `expected <= 350, got ${longNote.length}`)
  assert.equal((longNote.match(/`/g) ?? []).length, 2)
  assert.match(longNote, /`…[^`]*b{27}\.js` \(700L\/600 code\)/)
})

test("CLI skips nativeMessages and seenCliMessages duplicates", async (t) => {
  const { put, ctx, watcher, run } = await fixture(t)
  await put("dup.js", lines(700))
  await run("dup.js", { sessionID: "native-s", messageID: "nm1", assistantMessageID: "nm2" })
  ctx.session.context = async () => [row("nm1", "dup.js"), row("nm2", "dup.js")]
  await watcher.ingestCliTurn("cli-dedup")
  assert.equal(await watcher.pendingCliNote("cli-dedup"), null)

  await put("seen.js", lines(700))
  ctx.session.context = async () => [row("sm1", "seen.js")]
  await watcher.ingestCliTurn("cli-seen")
  assert.match(await watcher.pendingCliNote("cli-seen"), /`seen.js`/)
  // Bump file by +100 so only seenCliMessages prevents re-warning the same row id.
  await put("seen.js", lines(810))
  await watcher.ingestCliTurn("cli-seen")
  assert.equal(await watcher.pendingCliNote("cli-seen"), null)
})

test("late CLI turn cannot survive a new turn or abort, and abort clears pending note", async (t) => {
  const { put, ctx, watcher } = await fixture(t)
  await put("a.js", lines(700))
  ctx.session.context = async () => [row("seed", "a.js")]
  await watcher.ingestCliTurn("s")
  assert.match(await watcher.pendingCliNote("s"), /a\.js/)
  watcher.onTurnAbort("s")
  assert.equal(await watcher.pendingCliNote("s"), null)

  for (const action of ["onTurnStart", "onTurnAbort"]) {
    let release
    let started
    const ready = new Promise((resolve) => { started = resolve })
    ctx.session.context = () => { started(); return new Promise((resolve) => { release = resolve }) }
    const pending = watcher.ingestCliTurn("s")
    await ready
    watcher[action]("s")
    release([row(action, "a.js")])
    await pending
    assert.equal(await watcher.pendingCliNote("s"), null)
  }
})

test("CLI location switch ignores rows from another checkout or missing/relative previous directory", async (t) => {
  const { root, put, ctx, watcher } = await fixture(t)
  await put("old.js", lines(700))
  await put("new.js", lines(700))
  for (const [id, prev] of [
    ["abs", { previous: { location: { directory: join(root, "..") } } }],
    ["missing", {}],
    ["rel", { previous: { location: { directory: "relative/dir" } } }],
  ]) {
    ctx.session.context = async () => ({ data: [row(`old-${id}`, "old.js"),
      { type: "location-switched", ...prev }, row(`new-${id}`, "new.js")] })
    await watcher.ingestCliTurn(`loc-${id}`)
    const note = await watcher.pendingCliNote(`loc-${id}`)
    assert.match(note, /new\.js/, id)
    assert.doesNotMatch(note, /old\.js/, id)
  }
})

test("forget clears session caches, close stops work, and maps evict at bounds", async (t) => {
  const { put, ctx, watcher, run } = await fixture(t)
  await put("a.js", lines(700))
  assert.match(await run("a.js", { sessionID: "sf" }), /700 lines/)
  assert.equal(await run("a.js", { sessionID: "sf" }), "")
  ctx.session.context = async () => [row("mf", "a.js")]
  await watcher.ingestCliTurn("sf")
  watcher.forget("sf")
  assert.equal(await watcher.pendingCliNote("sf"), null)
  assert.match(await run("a.js", { sessionID: "sf" }), /700 lines/)

  for (let i = 0; i < 129; i++) {
    ctx.session.context = async () => [row(`e-${i}`, "a.js")]
    await watcher.ingestCliTurn(`ev-${i}`)
  }
  assert.equal(await watcher.pendingCliNote("ev-0"), null)
  assert.match(await watcher.pendingCliNote("ev-128"), /a\.js/)

  watcher.close()
  assert.equal(await watcher.pendingCliNote("ev-128"), null)
  assert.equal(await run("a.js", { sessionID: "after-close" }), "")
  ctx.session.context = async () => [row("after-close", "a.js")]
  await watcher.ingestCliTurn("after-close")
  assert.equal(await watcher.pendingCliNote("after-close"), null)
})

test("omitted 3rd compact item is not marked warned until displayed", async (t) => {
  const { put, ctx, watcher } = await fixture(t)
  const nested = [0, 1, 2].map((i) => `src/features/alpha/beta/gamma/delta/epsilon/zeta/module_${i}_with_long_name.js`)
  for (const p of nested) await put(p, lines(700))
  ctx.session.context = async () => [{ type: "assistant", id: "c1", model: { providerID: "agy-client" }, content: nested.map(tool) }]
  await watcher.ingestCliTurn("omit3")
  const first = await watcher.pendingCliNote("omit3")
  assert.match(first, /module_0_with_long_name\.js/)
  assert.match(first, /module_1_with_long_name\.js/)
  assert.doesNotMatch(first, /module_2_with_long_name\.js/)
  // Same line count on next turn: module_2 must still warn because it was omitted above.
  ctx.session.context = async () => [row("c2", nested[2])]
  await watcher.ingestCliTurn("omit3")
  assert.match(await watcher.pendingCliNote("omit3"), /module_2_with_long_name\.js/)
})

test("newline and CR filenames are rejected and backtick filenames keep exact names in balanced code spans", async (t) => {
  const { put, ctx, watcher, run } = await fixture(t)
  await put("a\nb.js", lines(700))
  await put("a\rb.js", lines(700))
  await put("a`b.js", lines(700))
  assert.equal(await run("a\nb.js", { sessionID: "ctrl" }), "")
  assert.equal(await run("a\rb.js", { sessionID: "ctrl" }), "")
  const nativeBacktick = await run("a`b.js", { sessionID: "ctrl" })
  assert.ok(nativeBacktick.includes("`` a`b.js ``"), nativeBacktick)
  assert.doesNotMatch(nativeBacktick, /a'b\.js/)
  assert.equal(nativeBacktick.trimStart().includes("\n"), false)
  ctx.session.context = async () => [{ type: "assistant", id: "fn1", model: { providerID: "agy-client" },
    content: [tool("a\nb.js"), tool("a\rb.js"), tool("a`b.js")] }]
  await watcher.ingestCliTurn("fn-cli")
  const cliNote = await watcher.pendingCliNote("fn-cli")
  assert.equal(cliNote.includes("\n"), false)
  assert.ok(cliNote.includes("`` a`b.js ``"), cliNote)
  assert.doesNotMatch(cliNote, /a'b\.js/)
  assert.ok(cliNote.length <= 350)

  for (const [id, file] of [["bt60", `${"`".repeat(60)}.js`], ["bt90", `dir/${"`".repeat(90)}.js`]]) {
    await put(file, lines(700))
    ctx.session.context = async () => [row(id, file)]
    await watcher.ingestCliTurn(id)
    const note = await watcher.pendingCliNote(id)
    assert.ok(note && note.length <= 350, `${id}: ${note?.length}`)
    assert.equal(note.includes("\n"), false)
    const span = note.match(/: (`+)(.*)\1 \(700L\/600 code\)$/)
    assert.ok(span, `${id}: unbalanced or malformed span in ${note}`)
  }
})

test("expired deadline skips or absorbs rejecting session.context without unhandledRejection", async (t) => {
  const { root } = await fixture(t)
  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on("unhandledRejection", onUnhandled)
  t.after(() => process.off("unhandledRejection", onUnhandled))

  let contextCalls = 0
  const expiredCtx = {
    session: {
      get: async () => { await new Promise((r) => setTimeout(r, 40)); return { location: { directory: root }, model: { providerID: "agy-client" } } },
      context: () => { contextCalls++; return Promise.reject(new Error("expired boom")) },
    },
  }
  const w1 = createLayoutWatcher(expiredCtx, { directory: root, onboarded: async () => true, deadlineMs: 10, waitMs: 100 })
  await w1.ingestCliTurn("exp")
  assert.equal(contextCalls, 0)
  assert.equal(await w1.pendingCliNote("exp"), null)

  const lateRejectCtx = {
    session: {
      get: async () => ({ location: { directory: root }, model: { providerID: "agy-client" } }),
      context: () => new Promise((_, reject) => setTimeout(() => reject(new Error("late boom")), 40)),
    },
  }
  const w2 = createLayoutWatcher(lateRejectCtx, { directory: root, onboarded: async () => true, deadlineMs: 15, waitMs: 100 })
  await w2.ingestCliTurn("late")
  await new Promise((r) => setTimeout(r, 60))
  assert.deepEqual(unhandled, [])
})

test("evicting generation during in-flight CLI turn discards stale result even if session restarts", async (t) => {
  const { put, ctx, watcher } = await fixture(t)
  await put("stale.js", lines(700))
  let release
  let started
  const ready = new Promise((resolve) => { started = resolve })
  ctx.session.context = () => { started(); return new Promise((resolve) => { release = resolve }) }
  const oldTurn = watcher.ingestCliTurn("victim")
  await ready
  for (let i = 0; i < 128; i++) watcher.onTurnStart(`other-${i}`)
  // Restart victim after eviction so it gets a brand-new generation token.
  watcher.onTurnStart("victim")
  release([row("stale-row", "stale.js")])
  await oldTurn
  assert.equal(await watcher.pendingCliNote("victim"), null)
})

test("CLI ingestion applies one shared deadline across onboarded, session.get, sessionProvider, and context", async (t) => {
  const { root, put } = await fixture(t)
  await put("a.js", lines(700))
  const never = () => new Promise(() => {})
  const okCtx = { session: { get: async () => ({ location: { directory: root }, model: { providerID: "agy-client" } }), context: async () => [row("m", "a.js")] } }
  for (const [name, ctx, onboarded] of [
    ["onboarded", okCtx, never],
    ["session.get", { session: { get: never, context: async () => [row("m", "a.js")] } }, async () => true],
    ["agent.get", { session: { get: async () => ({ location: { directory: root }, agent: "build" }), context: async () => [row("m", "a.js")] }, agent: { get: never } }, async () => true],
    ["model.default", { session: { get: async () => ({ location: { directory: root } }), context: async () => [row("m", "a.js")] }, model: { default: never } }, async () => true],
    ["session.context", { session: { get: async () => ({ location: { directory: root }, model: { providerID: "agy-client" } }), context: never } }, async () => true],
  ]) {
    const w = createLayoutWatcher(ctx, { directory: root, onboarded, deadlineMs: 80, waitMs: 250 })
    const start = Date.now()
    await w.ingestCliTurn(`stall-${name}`)
    const elapsed = Date.now() - start
    assert.ok(elapsed < 220, `${name} hung for ${elapsed}ms`)
    assert.equal(await w.pendingCliNote(`stall-${name}`), null, name)
  }
})

test("native onAfter bounds stalled onboarded, stops gather on deadline or close, and rejects non-string sessionID", async (t) => {
  const { root, put, ctx } = await fixture(t)
  await put("a.js", lines(700))
  const never = () => new Promise(() => {})
  const stalled = createLayoutWatcher(ctx, { directory: root, onboarded: never, deadlineMs: 60, waitMs: 200 })
  const stalledEvent = { tool: "write", status: "completed", sessionID: "s-stall", input: { path: "a.js" }, result: { content: "" } }
  const start = Date.now()
  await stalled.onAfter(stalledEvent)
  assert.ok(Date.now() - start < 200, "native onAfter hung on stalled onboarded")
  assert.equal(stalledEvent.result.content, "")

  for (let i = 0; i < 4; i++) await put(`g${i}.js`, lines(700))
  const realNow = Date.now
  let nowCalls = 0
  t.after(() => { Date.now = realNow })
  Date.now = () => (++nowCalls <= 5 ? 1000 : 2000)
  const expiring = createLayoutWatcher(ctx, { directory: root, onboarded: async () => true, deadlineMs: 50, waitMs: 200 })
  const expEvent = { tool: "patch", status: "completed", sessionID: "s-exp", result: { content: "", metadata: { files:
    Array.from({ length: 4 }, (_, i) => ({ file: `g${i}.js`, status: "added" })) } } }
  await expiring.onAfter(expEvent)
  Date.now = realNow
  assert.equal(expEvent.result.content, "")
  assert.equal(nowCalls, 7, `gather did not break on expired deadline (Date.now calls=${nowCalls})`)

  let release
  let entered
  const ready = new Promise((r) => { entered = r })
  const closing = createLayoutWatcher(ctx, {
    directory: root,
    onboarded: () => { entered(); return new Promise((r) => { release = r }) },
    deadlineMs: 500,
  })
  const closeEvent = { tool: "write", status: "completed", sessionID: "s-close", input: { path: "a.js" }, result: { content: "" } }
  const pending = closing.onAfter(closeEvent)
  await ready
  closing.close()
  release(true)
  await pending
  assert.equal(closeEvent.result.content, "")

  const guard = createLayoutWatcher(ctx, { directory: root, onboarded: async () => true })
  for (const sessionID of [undefined, null, "", 42, {}]) {
    const bad = { tool: "write", status: "completed", sessionID, input: { path: "a.js" }, result: { content: "" } }
    await guard.onAfter(bad)
    assert.equal(bad.result.content, "", String(sessionID))
  }
})

test("CLI does not mark files warned until pendingCliNote delivers the note", async (t) => {
  const { root, put, ctx } = await fixture(t)
  await put("race.js", lines(700))
  const w = createLayoutWatcher(ctx, { directory: root, onboarded: async () => true, waitMs: 30, deadlineMs: 200 })
  ctx.session.context = () => new Promise((r) => setTimeout(() => r([row("race-1", "race.js")]), 60))
  const firstIngest = w.ingestCliTurn("race")
  assert.equal(await w.pendingCliNote("race"), null)
  await firstIngest
  ctx.session.context = async () => []
  await w.ingestCliTurn("race")
  assert.equal(await w.pendingCliNote("race"), null)
  ctx.session.context = async () => [row("race-2", "race.js")]
  await w.ingestCliTurn("race")
  assert.match(await w.pendingCliNote("race"), /`race.js` \(700L\/600 code\)/)
})

test("newer CLI turn clears prior pending warning even if context times out or rejects", async (t) => {
  const { root, put, ctx } = await fixture(t)
  await put("stale.js", lines(700))
  const w = createLayoutWatcher(ctx, { directory: root, onboarded: async () => true, deadlineMs: 50, waitMs: 200 })
  ctx.session.context = async () => [row("t1-a", "stale.js")]
  await w.ingestCliTurn("timeout-s")
  assert.match(await w.pendingCliNote("timeout-s"), /stale\.js/)
  ctx.session.context = () => new Promise(() => {})
  await w.ingestCliTurn("timeout-s")
  assert.equal(await w.pendingCliNote("timeout-s"), null)

  ctx.session.context = async () => [row("t1-b", "stale.js")]
  await w.ingestCliTurn("reject-s")
  assert.match(await w.pendingCliNote("reject-s"), /stale\.js/)
  ctx.session.context = () => Promise.reject(new Error("boom"))
  await w.ingestCliTurn("reject-s")
  assert.equal(await w.pendingCliNote("reject-s"), null)
})

test("inspect rejects control, BiDi, separator, and angle-bracket filenames while allowing ASCII spaces", async (t) => {
  const { put, ctx, watcher, run } = await fixture(t)
  const bad = ["esc\x1b.js", "bidi\u202e.js", "sep\u2028.js", "</context>big.js"]
  const good = "my big file.js"
  for (const name of [...bad, good]) await put(name, lines(700))
  for (const name of bad) assert.equal(await run(name, { sessionID: "uni-n" }), "", JSON.stringify(name))
  assert.match(await run(good, { sessionID: "uni-n" }), /`my big file\.js`/)
  ctx.session.context = async () => [{ type: "assistant", id: "uni-c", model: { providerID: "agy-client" },
    content: [...bad, good].map(tool) }]
  await watcher.ingestCliTurn("uni-c")
  const cliNote = await watcher.pendingCliNote("uni-c")
  assert.match(cliNote, /`my big file\.js` \(700L\/600 code\)/)
  for (const name of bad) assert.equal(cliNote.includes(name), false, JSON.stringify(name))
})
