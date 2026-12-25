import assert from "node:assert/strict"
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { LAUNCHER_DIR, LAUNCHER_NAME, ensureLauncher } from "../../src/launcher.js"

const SOURCE = "print('launcher')\n"

function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "launcher-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, stateDir: join(root, "state") }
}

test("ensureLauncher installs the launcher as a 0700 file with the exact source and nothing else", (t) => {
  const sb = sandbox(t)
  const path = ensureLauncher(sb.stateDir, SOURCE)
  assert.equal(path, join(realpathSync(sb.stateDir), LAUNCHER_DIR, LAUNCHER_NAME))
  assert.equal(readFileSync(path, "utf8"), SOURCE)
  assert.equal(statSync(path).mode & 0o777, 0o700)
  assert.deepEqual(readdirSync(join(sb.stateDir, LAUNCHER_DIR)), [LAUNCHER_NAME])
})

test("a second ensureLauncher call with the same source does not rewrite the launcher", (t) => {
  const sb = sandbox(t)
  const path = ensureLauncher(sb.stateDir, SOURCE)
  const before = lstatSync(path)
  assert.equal(ensureLauncher(sb.stateDir, SOURCE), path)
  const after = lstatSync(path)
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeMs, before.mtimeMs)
})

test("ensureLauncher returns null for a state folder that group or other users can write, and writes nothing", (t) => {
  const sb = sandbox(t)
  mkdirSync(sb.stateDir, { mode: 0o700 })
  chmodSync(sb.stateDir, 0o775)
  assert.equal(ensureLauncher(sb.stateDir, SOURCE), null)
  assert.deepEqual(readdirSync(sb.stateDir), [])
})

test("ensureLauncher returns null for a symlinked orchestrator folder and writes nothing through it", (t) => {
  const sb = sandbox(t)
  const elsewhere = join(sb.root, "elsewhere")
  mkdirSync(elsewhere)
  mkdirSync(sb.stateDir, { mode: 0o700 })
  symlinkSync(elsewhere, join(sb.stateDir, LAUNCHER_DIR))
  assert.equal(ensureLauncher(sb.stateDir, SOURCE), null)
  assert.deepEqual(readdirSync(elsewhere), [])
})

test("ensureLauncher returns null instead of throwing when the state path is a plain file", (t) => {
  const sb = sandbox(t)
  writeFileSync(sb.stateDir, "not a folder")
  assert.equal(ensureLauncher(sb.stateDir, SOURCE), null)
})
