import { isAbsolute } from "node:path"

// The pull requests one session delivers, one item per repository and branch. Pure: no git, GitHub or storage access.
// A hint (a delivery command that succeeded) only marks a branch for the next turn-end read; GitHub's answer decides.

export const MAX_ITEMS = 8
const MAX_OIDS = 4
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const REPO = /^[\w-]+\/[\w.-]+$/
const BRANCH = /^[^-\s][^\s\0]{0,199}$/
const STATES = [null, "OPEN", "MERGED", "CLOSED"]
const finite = (value) => typeof value === "number" && Number.isFinite(value)
const positive = (value) => Number.isSafeInteger(value) && value > 0
const oids = (value) => Array.isArray(value) && value.length <= MAX_OIDS && value.every(oid => typeof oid === "string" && OID.test(oid))
const keyOf = (item) => `${item.repo}\0${item.branch}`
const newest = (list, oid) => [...list.filter(each => each !== oid), oid].slice(-MAX_OIDS)

function valid(item) {
  if (!item || typeof item !== "object") return false
  const { repo, branch, top, bound, number, state, title, cells, final, pending } = item
  return typeof repo === "string" && repo.length <= 200 && REPO.test(repo) && typeof branch === "string" && BRANCH.test(branch) &&
    typeof top === "string" && top.length <= 4096 && isAbsolute(top) && (bound === null || finite(bound)) && oids(item.oids) && oids(item.pushed) &&
    (number === null || positive(number)) && STATES.includes(state) && typeof title === "string" && title.length <= 200 &&
    typeof final === "boolean" && typeof pending === "boolean" && final === (cells === 5) &&
    (cells === 0 ? number === null && (state === null || state === "CLOSED")
      : number !== null && (cells === 4 ? state === "OPEN" || state === "MERGED"
        : cells === 5 && (state === "MERGED" || (state === "CLOSED" && title.startsWith("[SUPERSEDED]")))))
}

// Rebuilt from exactly the known fields, so a stored record can never carry anything else into the next save.
export function restoreItems(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set(), items = []
  // A stored list is never read past a small multiple of the cap, whatever its length.
  for (const raw of value.slice(0, MAX_ITEMS * 8)) {
    if (items.length >= MAX_ITEMS || !valid(raw) || seen.has(keyOf(raw))) continue
    seen.add(keyOf(raw))
    const { repo, branch, top, bound, number, state, title, cells, final, pending } = raw
    items.push({ repo, branch, top, bound, oids: [...raw.oids], pushed: [...raw.pushed], number, state, title, cells, final, pending })
  }
  return items
}

export function addHint(items, { repo, branch, top, oid, at, bound, pushed }) {
  const index = items.findIndex(item => item.repo === repo && item.branch === branch)
  const start = finite(bound) ? bound : at
  if (index >= 0) {
    const old = items[index]
    // A branch reused after its PR finished needs a fresh verification: the old pin would hide a replacement PR.
    if (old.final) {
      const fresh = { ...old, top, bound: start, oids: newest(old.oids, oid), pushed: pushed ? newest(old.pushed, oid) : [...old.pushed],
        number: null, state: null, title: "", cells: 0, final: false, pending: true }
      return { items: items.map((item, i) => i === index ? fresh : item), refused: false }
    }
    const next = { ...old, top, oids: newest(old.oids, oid), pushed: pushed ? newest(old.pushed, oid) : [...old.pushed],
      bound: old.bound === null ? start : Math.min(old.bound, start), pending: true }
    return { items: items.map((item, i) => i === index ? next : item), refused: false }
  }
  const fresh = { repo, branch, top, bound: start, oids: [oid], pushed: pushed ? [oid] : [], number: null, state: null,
    title: "", cells: 0, final: false, pending: true }
  if (items.length < MAX_ITEMS) return { items: [...items, fresh], refused: false }
  const oldest = items.findIndex(item => item.final)
  if (oldest < 0) return { items, refused: true }
  return { items: [...items.slice(0, oldest), ...items.slice(oldest + 1), fresh], refused: false }
}

export const needsRead = (item) => item.pending || (item.number !== null && !item.final)

// `pr` is the verified answer for this item, or null when GitHub showed nothing that qualifies.
export function applyPR(item, pr, { gone, primary, cleanupOn }) {
  if (!pr) return { ...item, pending: false }
  const superseded = pr.state === "CLOSED" && pr.title.startsWith("[SUPERSEDED]")
  if (pr.state === "CLOSED" && !superseded) return { ...item, number: null, state: "CLOSED", cells: 0, final: false, pending: false }
  const done = (pr.state === "MERGED" || superseded) && (gone || primary || !cleanupOn)
  const kept = item.number === pr.number && item.cells === 5
  const cells = done || kept ? 5 : 4
  return { ...item, number: pr.number, state: pr.state, title: pr.title, cells, final: cells === 5, pending: false }
}

// One meter for the session: the task's own progress (when it counts) and every followed PR, averaged and rounded down.
// The item on the task's own branch is the task's PR, so it folds into the task value instead of counting twice.
export function combine(task, items) {
  const values = []
  let own = task ? task.cells : null, folded = false
  for (const item of items) {
    if (item.cells === 0) continue
    if (task && item.branch === task.branch) { own = Math.max(own, item.cells); folded = true }
    else values.push(item.cells)
  }
  if (task && (task.counted || folded)) values.push(own)
  if (!values.length) return task?.cells ?? 1
  return Math.floor(values.reduce((sum, cells) => sum + cells, 0) / values.length)
}
