import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { GATE_FILE, readGate } from "../../src/headless-gate.js"

const MAX_BYTES = 4096
const OFF = { enabled: false, paid_tiers: false }
const VALID = { v: 1, enabled: true, paid_tiers: false }
const text = (value) => JSON.stringify(value)

function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "headless-gate-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function gate(root, content, mode = 0o600) {
  const path = join(root, GATE_FILE)
  writeFileSync(path, content)
  chmodSync(path, mode)
  return root
}

test("a valid gate file turns headless on with paid tiers off", async (t) => {
  const root = gate(sandbox(t), text(VALID))
  assert.deepEqual(await readGate(root), { enabled: true, paid_tiers: false })
})

test("a valid gate file with paid_tiers true turns paid tiers on", async (t) => {
  const root = gate(sandbox(t), text({ ...VALID, paid_tiers: true }))
  assert.deepEqual(await readGate(root), { enabled: true, paid_tiers: true })
})

test("a missing gate file keeps headless off", async (t) => {
  assert.deepEqual(await readGate(sandbox(t)), OFF)
})

test("a symlinked gate file is refused even when its target is a valid gate", async (t) => {
  const root = sandbox(t)
  const target = join(root, "elsewhere.json")
  writeFileSync(target, text(VALID))
  chmodSync(target, 0o600)
  symlinkSync(target, join(root, GATE_FILE))
  assert.deepEqual(await readGate(root), OFF)
})

test("a gate path that is not a regular file keeps headless off", async (t) => {
  const root = sandbox(t)
  mkdirSync(join(root, GATE_FILE), { mode: 0o600 })
  assert.deepEqual(await readGate(root), OFF)
})

test("a gate file readable by group or others, or executable, keeps headless off", async (t) => {
  for (const mode of [0o644, 0o640, 0o604, 0o666, 0o700]) {
    const root = gate(sandbox(t), text(VALID), mode)
    assert.deepEqual(await readGate(root), OFF, `mode ${mode.toString(8)}`)
  }
})

test("a gate file owned by another user keeps headless off", async (t) => {
  const root = gate(sandbox(t), text(VALID))
  assert.deepEqual(await readGate(root), { enabled: true, paid_tiers: false })
  const real = process.getuid
  process.getuid = () => real.call(process) + 1
  t.after(() => { process.getuid = real })
  assert.deepEqual(await readGate(root), OFF)
})

test("a host with no getuid keeps headless off", async (t) => {
  const root = gate(sandbox(t), text(VALID))
  const real = process.getuid
  process.getuid = undefined
  t.after(() => { process.getuid = real })
  assert.deepEqual(await readGate(root), OFF)
})

test("a gate file with an extra key keeps headless off", async (t) => {
  const root = gate(sandbox(t), text({ ...VALID, note: "x" }))
  assert.deepEqual(await readGate(root), OFF)
})

test("a gate file missing a key keeps headless off", async (t) => {
  const root = gate(sandbox(t), text({ v: 1, enabled: true }))
  assert.deepEqual(await readGate(root), OFF)
})

test("a gate file whose enabled is not the boolean true keeps headless off", async (t) => {
  const root = gate(sandbox(t), text({ ...VALID, enabled: "true" }))
  assert.deepEqual(await readGate(root), OFF)
})

test("paid_tiers only is its own state", async (t) => {
  assert.deepEqual(await readGate(gate(sandbox(t), text({ ...VALID, paid_tiers: "only" }))), { enabled: true, paid_tiers: "only" })
})

test("a gate file whose paid_tiers is no known value keeps headless off", async (t) => {
  for (const paid_tiers of ["true", "yes", "ONLY", 1, null]) {
    const root = gate(sandbox(t), text({ ...VALID, paid_tiers }))
    assert.deepEqual(await readGate(root), OFF, `paid_tiers ${JSON.stringify(paid_tiers)}`)
  }
})

test("a gate file with another version keeps headless off", async (t) => {
  const root = gate(sandbox(t), text({ ...VALID, v: 2 }))
  assert.deepEqual(await readGate(root), OFF)
})

test("a gate file that is not a JSON object keeps headless off", async (t) => {
  for (const content of ["{", "not json", "[]", "null", "1"]) {
    const root = gate(sandbox(t), content)
    assert.deepEqual(await readGate(root), OFF, content)
  }
})

test("an oversized gate file keeps headless off even when its JSON is valid", async (t) => {
  const body = text(VALID)
  const root = gate(sandbox(t), body + " ".repeat(MAX_BYTES - body.length + 1))
  assert.deepEqual(await readGate(root), OFF)
})

test("a gate file of exactly the size limit is read", async (t) => {
  const body = text(VALID)
  const root = gate(sandbox(t), body + " ".repeat(MAX_BYTES - body.length))
  assert.deepEqual(await readGate(root), { enabled: true, paid_tiers: false })
})
