import assert from "node:assert/strict"
import test from "node:test"
import { MAX_ITEMS, addHint, applyPR, combine, needsRead, restoreItems } from "../../src/session-prs.js"

const A = "a".repeat(40), B = "b".repeat(40)
const item = (extra = {}) => ({ repo: "org/repo", branch: "feat/x", top: "/w/x", bound: 1000, oids: [A], pushed: [],
  number: 7, state: "OPEN", title: "Add x", cells: 4, final: false, pending: false, ...extra })

test("restoreItems keeps only valid items", () => {
  assert.equal(MAX_ITEMS, 8)
  assert.deepEqual(restoreItems([item()]), [item()])
  for (const bad of [{ oids: ["abc"] }, { cells: 3 }, { final: true }, { number: null }, { oids: [A, A, A, A, A] },
    { pushed: "x" }, { top: "rel" }, { repo: "org repo" }, { state: "DRAFT" }, { title: "x".repeat(201) }, { pending: 1 },
    { cells: 5, final: true }, { state: "CLOSED" }, { state: "CLOSED", cells: 5, final: true },
    { state: "MERGED", cells: 0, number: null }, { cells: 0, number: null }])
    assert.deepEqual(restoreItems([item(bad)]), [], JSON.stringify(bad))
  assert.deepEqual(restoreItems([item({ cells: 0, number: null, state: null })]), [item({ cells: 0, number: null, state: null })])
  assert.deepEqual(restoreItems([{ ...item(), extra: "kept?" }]), [item()])
  assert.deepEqual(restoreItems([item({ title: "first" }), item({ title: "second" })]), [item({ title: "first" })])
  const ten = Array.from({ length: 10 }, (_, i) => item({ branch: `b${i}` }))
  assert.equal(restoreItems(ten).length, 8)
  assert.deepEqual(restoreItems([item({ top: "/" + "x".repeat(4096) }), item({ repo: `o/${"r".repeat(200)}` })]), [])
  let reads = 0
  const huge = new Proxy(Array.from({ length: 10000 }, (_, i) => item({ branch: `b${i}` })), { get(target, key) {
    if (/^\d+$/.test(String(key))) reads++
    return Reflect.get(target, key)
  } })
  assert.equal(restoreItems(huge).length, 8)
  assert.ok(reads <= 64, `read ${reads} entries`)
  assert.deepEqual(restoreItems("nope"), [])
  assert.deepEqual(restoreItems(undefined), [])
})

test("addHint merges by repo and branch, keeps the earliest bound and never mutates", () => {
  const start = [item({ pending: false })]
  const frozen = JSON.stringify(start)
  const merged = addHint(start, { repo: "org/repo", branch: "feat/x", top: "/w/y", oid: B, at: 500, bound: null, pushed: true })
  assert.equal(JSON.stringify(start), frozen)
  assert.equal(merged.refused, false)
  assert.deepEqual(merged.items, [item({ top: "/w/y", bound: 500, oids: [A, B], pushed: [B], pending: true })])
  const later = addHint(merged.items, { repo: "org/repo", branch: "feat/x", top: "/w/y", oid: B, at: 9000, bound: 9000, pushed: false })
  assert.equal(later.items[0].bound, 500)
  assert.deepEqual(later.items[0].oids, [A, B])
  const fresh = addHint([], { repo: "org/repo", branch: "feat/y", top: "/w/z", oid: A, at: 50, bound: 20, pushed: false })
  assert.deepEqual(fresh.items, [{ repo: "org/repo", branch: "feat/y", top: "/w/z", bound: 20, oids: [A], pushed: [],
    number: null, state: null, title: "", cells: 0, final: false, pending: true }])
  assert.equal(addHint([], { repo: "org/repo", branch: "feat/y", top: "/w/z", oid: A, at: 50, bound: null, pushed: false }).items[0].bound, 50)
  const many = addHint([], { repo: "org/repo", branch: "x", top: "/w", oid: A, at: 1, bound: null, pushed: false })
  let items = many.items
  for (const oid of ["c", "d", "e", "f"].map(c => c.repeat(40)))
    items = addHint(items, { repo: "org/repo", branch: "x", top: "/w", oid, at: 2, bound: null, pushed: true }).items
  assert.deepEqual(items[0].oids, ["c", "d", "e", "f"].map(c => c.repeat(40)))
  assert.equal(items[0].pushed.length, 4)
})

test("a ninth item replaces the oldest final one or is refused", () => {
  const hint = { repo: "org/repo", branch: "new", top: "/w/n", oid: A, at: 1, bound: null, pushed: false }
  const open = Array.from({ length: 8 }, (_, i) => item({ branch: `b${i}` }))
  assert.deepEqual(addHint(open, hint), { items: open, refused: true })
  const withFinal = open.map((it, i) => i === 2 || i === 5 ? { ...it, state: "MERGED", cells: 5, final: true } : it)
  const result = addHint(withFinal, hint)
  assert.equal(result.refused, false)
  assert.equal(result.items.length, 8)
  assert.ok(!result.items.some(it => it.branch === "b2"))
  assert.ok(result.items.some(it => it.branch === "b5"))
  assert.equal(result.items.at(-1).branch, "new")
})

test("needsRead", () => {
  assert.equal(needsRead(item({ pending: true, number: null, cells: 0 })), true)
  assert.equal(needsRead(item()), true)
  assert.equal(needsRead(item({ number: null, cells: 0, state: null })), false)
  assert.equal(needsRead(item({ state: "MERGED", cells: 5, final: true })), false)
})

test("applyPR cells", () => {
  const at = { gone: false, primary: false, cleanupOn: true }
  const pr = (state, title = "Add x") => ({ number: 7, state, title })
  const fresh = item({ number: null, state: null, cells: 0, pending: true })
  assert.deepEqual(applyPR(fresh, pr("OPEN"), at), item({ pending: false }))
  assert.deepEqual(applyPR(fresh, pr("MERGED"), { ...at, gone: true }), item({ state: "MERGED", cells: 5, final: true }))
  assert.equal(applyPR(fresh, pr("MERGED"), at).cells, 4)
  assert.equal(applyPR(fresh, pr("MERGED"), { ...at, cleanupOn: false }).cells, 5)
  assert.equal(applyPR(fresh, pr("CLOSED", "[SUPERSEDED] Add x"), { ...at, primary: true }).cells, 5)
  assert.deepEqual(applyPR(item(), pr("CLOSED"), at), item({ number: null, state: "CLOSED", cells: 0 }))
  assert.deepEqual(applyPR(item({ pending: true }), null, at), item())
  assert.deepEqual(applyPR(fresh, null, at), { ...fresh, pending: false })
  const five = item({ state: "MERGED", cells: 5, final: true })
  assert.equal(applyPR(five, pr("MERGED"), at).cells, 5)
})

test("combine", () => {
  const counted = (cells, branch = "task") => ({ cells, branch, counted: true })
  assert.equal(combine(counted(2), [item({ branch: "a", cells: 5 }), item({ branch: "b", cells: 4 })]), 3)
  assert.equal(combine(counted(1, "feat/x"), [item({ cells: 5 })]), 5)
  assert.equal(combine(counted(2), [item({ branch: "a", cells: 5 }), item({ branch: "b", cells: 5 })]), 4)
  assert.equal(combine({ cells: 1, branch: "task", counted: false }, [item({ cells: 5 })]), 5)
  assert.equal(combine({ cells: 1, branch: "feat/x", counted: false }, [item({ cells: 4 }), item({ branch: "a", cells: 5 })]), 4)
  assert.equal(combine(counted(3), []), 3)
  assert.equal(combine(counted(3), [item({ cells: 0, number: null, branch: "a" })]), 3)
  assert.equal(combine(null, [item({ cells: 4 }), item({ branch: "a", cells: 5 })]), 4)
  assert.equal(combine(null, []), 1)
})

test("a new hint on a final branch starts a fresh verification", () => {
  const done = item({ state: "MERGED", cells: 5, final: true })
  const { items } = addHint([done], { repo: "org/repo", branch: "feat/x", top: "/w/x", oid: B, at: 5000, bound: null, pushed: true })
  assert.deepEqual(items, [item({ bound: 5000, oids: [A, B], pushed: [B], number: null, state: null, title: "", cells: 0,
    final: false, pending: true })])
  assert.deepEqual(restoreItems([item({ state: "CLOSED", title: "[SUPERSEDED] x", cells: 5, final: true })]).length, 1)
  assert.deepEqual(restoreItems([item({ state: "CLOSED", cells: 0, number: null })]).length, 1)
  assert.deepEqual(restoreItems([item({ state: "MERGED", cells: 4 })]).length, 1)
})
