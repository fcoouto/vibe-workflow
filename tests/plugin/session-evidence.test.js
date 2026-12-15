import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createEvidence, workPaths } from "../../src/session-evidence.js"

test("only an exact native step consumes an edit", () => {
  const batch = createEvidence()
  const event = { sessionID: "s", messageID: "m", status: "completed", tool: "edit", input: { path: "/repo/src/a" } }
  const step = { location: { directory: "/repo" }, data: { sessionID: "s", assistantMessageID: "m", files: ["src/a"] } }
  assert.deepEqual(batch.take(step), [])
  batch.after(event, "/repo")
  assert.deepEqual(batch.take({ ...step, data: { ...step.data, assistantMessageID: "next" } }), [])
  batch.clear()
  for (const extra of [{ messageID: null }, { status: "error" }, { tool: "read" }, { input: { path: "../repo/src/a" } }]) {
    batch.after({ ...event, ...extra }, "/repo")
    assert.deepEqual(batch.take(step), [])
  }
  batch.after(event, "/repo")
  batch.after(event, "/repo")
  for (const data of [{ sessionID: "other" }, { assistantMessageID: "other" }])
    assert.deepEqual(batch.take({ ...step, data: { ...step.data, ...data } }), [])
  assert.deepEqual(batch.take(step), ["src/a"])
  assert.deepEqual(batch.take(step), [])
  for (const status of ["added", "deleted", "modified"]) {
    const files = [{ status, file: "src/a" }, { status: "modified", file: "other", additions: 0, deletions: 0 }]
    batch.after({ ...event, tool: "patch", result: { metadata: { files } } }, "/repo")
    assert.deepEqual(batch.take({ ...step, data: { ...step.data, files: ["src/a", "other"] } }), ["src/a"])
  }
  for (let i = 0; i < 129; i++) batch.after({ ...event, input: { path: `f${i}` } }, "/repo")
  assert.deepEqual(batch.take({ ...step, data: { ...step.data, files: ["f128"] } }), [])
  batch.after(event, "/repo")
  batch.forget("s")
  assert.deepEqual(batch.take(step), [])
})

test("work paths exclude bookkeeping, foreign roots, symlinks and nested repositories", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "work-paths-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "other/.git"), { recursive: true })
  symlinkSync(tmpdir(), join(root, "out"))
  writeFileSync(join(root, "regular"), "x")
  assert.deepEqual(await workPaths(root, root, ["regular/bad", "good"]), new Set(["good"]))
  assert.deepEqual(await workPaths(root, root, ["other/f", "out/deleted", "/elsewhere", "../file", ".git/config",
    ".vibe-workflow/settings.json", ".superpowers/a", ".impeccable/x", "docs/superpowers/plans/p.md",
    "docs/vibe-workflow/council-sessions/a", "docs/a.md", "deleted/dir/file"]), new Set(["docs/a.md", "deleted/dir/file"]))
})
