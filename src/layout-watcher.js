import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { appendNote } from "./advice.js"
import { sessionProvider } from "./agy-client.js"
import { CLI_PROVIDERS, isCliProvider } from "./cli-providers.js"

export const LAYOUT_MARKER = "vibe-workflow: Keep files small and single-job"
export const LAYOUT_NOTE = `${LAYOUT_MARKER} (advisory defaults: 300 lines UI, 600 code, 1000 tests; recorded layout overrides). Before creating a UI component or helper, check existing shared folders and reuse/extend what exists instead of duplicating. Even when a prompt names a large file, if that file is already over its target, do NOT add new functions or UI sections inline—place new code in a small focused file (existing domain/role folder first, then a sibling file), keep only minimal wiring in the large file, and flag its line count as a follow-up split candidate. Never move existing files without user approval; load vibe-project-layout for placement, splits, or audits.`

export function noteLayoutAwareness(tools, enabled) {
  for (const name of ["edit", "write", "patch"]) {
    try {
      const entry = tools?.[name]
      if (!entry || typeof entry !== "object" || (entry.description !== undefined && typeof entry.description !== "string")) continue
      const parts = (entry.description ?? "").split("\n\n").filter((part) => part && !part.startsWith(LAYOUT_MARKER))
      if (enabled === true) parts.push(LAYOUT_NOTE)
      const description = parts.join("\n\n")
      if (entry.description !== description && !(entry.description === undefined && !description)) entry.description = description
    } catch {}
  }
}

const UI = new Set("tsx jsx vue svelte astro css scss sass less html htm".split(" "))
const CODE = new Set("py ts mts cts js mjs cjs go rs rb java kt kts swift cs php c cc cpp cxx h hpp sh bash zsh ex exs dart scala lua zig sql".split(" "))
const EXCLUDED = new Set(".git node_modules dist build out .next .nuxt .svelte-kit .venv venv __pycache__ coverage vendor target .vibe-workflow .superpowers .impeccable migrations __snapshots__".split(" "))
const TEST_DIRS = new Set(["tests", "test", "__tests__", "spec", "specs"])

export function classifyFile(path) {
  if (typeof path !== "string") return null
  const parts = path.split("/")
  const file = parts.at(-1)
  if (parts.some((part) => EXCLUDED.has(part)) || /(?:^|\/)docs\/(?:superpowers|vibe-workflow)\//.test(path) ||
      /(?:\.lockb?$|^go\.sum$|\.(?:bundle|generated|gen)\.|(?:\.min\.(?:js|css)|\.g\.dart|\.pb\.go|_pb2\.py|\.d\.ts|\.snap|\.map)$)/i.test(file)) return null
  const ext = file.includes(".") ? file.split(".").at(-1).toLowerCase() : ""
  if (!UI.has(ext) && !CODE.has(ext)) return null
  if (parts.slice(0, -1).some((part) => TEST_DIRS.has(part)) ||
      /\.(?:test|spec)\./.test(file) || /^test_.*\.py$/.test(file) ||
      /_test\.(?:go|rs|py|ts|js)$/.test(file) || /Test\.(?:java|kt|cs|swift)$/.test(file))
    return { kind: "test", cap: 1000 }
  return UI.has(ext) ? { kind: "ui", cap: 300 } : { kind: "code", cap: 600 }
}

const MAX_BYTES = 512 * 1024
const LABEL = { ui: "UI", code: "code", test: "test" }
const PREFIX = "vibe-workflow: Oversized files (advisory defaults; recorded overrides — put new code in a small file, flag split): "

function bounded(map, key, value, limit) {
  map.delete(key)
  map.set(key, value)
  if (map.size > limit) map.delete(map.keys().next().value)
}

async function waitFor(promise, ms) {
  let timer
  try { return await Promise.race([promise, new Promise((done) => { timer = setTimeout(done, ms) })]) }
  finally { clearTimeout(timer) }
}

export function createLayoutWatcher(ctx, { onboarded, directory, cliProviders = CLI_PROVIDERS, deadlineMs = 500, waitMs = 400 } = {}) {
  let closed = false, nextGen = 0
  const warned = new Map(), pending = new Map(), generations = new Map(), flights = new Map()
  const native = new Map(), seen = new Map()
  const current = (id, gen) => !closed && generations.get(id) === gen
  const enabled = async () => { try { return !closed && await onboarded() === true } catch { return false } }
  const root = typeof directory === "string" && isAbsolute(directory) ? resolve(directory) : null
  const inside = (base, path) => path.startsWith(base + sep)
  function codeSpan(path) {
    const runs = path.match(/`+/g)
    if (!runs) return `\`${path}\``
    const fence = "`".repeat(Math.max(...runs.map((r) => r.length)) + 1)
    return `${fence} ${path} ${fence}`
  }

  // Node stdlib lacks openat/RESOLVE_BENEATH; walk parents with lstat, open with O_NOFOLLOW, and re-verify dev/ino.
  async function noSymlinkParents(base, rel) {
    let cur = base
    for (const part of rel.split("/").slice(0, -1)) {
      cur = resolve(cur, part)
      if (!(await lstat(cur)).isDirectory()) return false
    }
    return true
  }

  const boundedRead = (fn, stopAt) => {
    const ms = stopAt - Date.now()
    if (ms <= 0) return Promise.resolve(undefined)
    return waitFor(Promise.resolve().then(fn).catch(() => undefined), ms)
  }

  async function inspect(raw) {
    try {
      if (!root || typeof raw !== "string" || !raw.trim() || /[\\<>\p{C}\p{Z}]/u.test(raw.replaceAll(" ", "")) ||
          raw.split("/").includes("..")) return null
      const path = resolve(root, raw)
      if (!inside(root, path)) return null
      const rel = relative(root, path).split(sep).join("/")
      const type = classifyFile(rel)
      if (!type) return null
      const base = await realpath(root)
      const candidate = resolve(base, rel)
      if (!inside(base, candidate) || !await noSymlinkParents(base, rel)) return null
      const info = await lstat(candidate)
      if (!info.isFile()) return null
      const handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      let data
      try {
        const stat = await handle.stat()
        if (!stat.isFile()) return null
        const [reBase, reTarget, reLink] = await Promise.all([realpath(root), realpath(candidate), lstat(candidate)])
        if (reBase !== base || !inside(reBase, reTarget) || !reLink.isFile() ||
            reLink.dev !== stat.dev || reLink.ino !== stat.ino || !await noSymlinkParents(reBase, rel)) return null
        const buffer = Buffer.alloc(MAX_BYTES)
        let length = 0
        while (length < MAX_BYTES) {
          const result = await handle.read(buffer, length, MAX_BYTES - length, length)
          if (!result.bytesRead) break
          length += result.bytesRead
        }
        data = { buffer: buffer.subarray(0, length), over: stat.size > MAX_BYTES }
      } finally { await handle.close() }
      if (data.buffer.subarray(0, 8192).includes(0)) return null
      const text = data.buffer.toString("utf8")
      const first = text.split("\n", 6)
      if (first[0].length > 2000 || first.slice(0, 5).some((line) => /@generated|DO NOT EDIT|Code generated by|Auto-generated|This file is automatically generated/i.test(line))) return null
      const count = text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0
      return data.over || count > type.cap ? { rel, ...type, count, over: data.over } : null
    } catch { return null }
  }

  function shouldWarn(id, item) {
    const last = warned.get(id)?.get(item.rel)
    return last === undefined || (!item.over && item.count >= last + 100)
  }
  function markWarned(id, item) {
    let files = warned.get(id)
    if (!files) { files = new Map(); bounded(warned, id, files, 128) }
    bounded(files, item.rel, item.over ? Number.MAX_SAFE_INTEGER : item.count, 256)
  }
  const longNote = (item) => `vibe-workflow: ${codeSpan(item.rel)} is ${item.over ? "over 512 KB" : `${item.count} lines`} (advisory ${LABEL[item.kind]} target: ${item.cap}; a project's recorded layout overrides this). Keep one job per file: extract new logic/UI into a small focused file (domain/role folder first) rather than growing it further, or propose a split to the user. Follow the vibe-project-layout skill before moving files.`
  function compact(items) {
    let result = PREFIX
    const included = []
    for (const item of items) {
      const suffix = ` (${item.over ? ">512KB" : `${item.count}L`}/${item.cap} ${LABEL[item.kind]})`
      let part = `${codeSpan(item.rel)}${suffix}`
      if (result === PREFIX && result.length + part.length > 350) {
        const budget = 350 - PREFIX.length - suffix.length
        let tail = item.rel.slice(-80)
        while (tail.length && codeSpan(`…${tail}`).length > budget) {
          tail = tail.slice(tail.match(/^`+/)?.[0].length || 1)
        }
        part = `${codeSpan(`…${tail}`)}${suffix}`
      }
      const next = result + (result === PREFIX ? "" : ", ") + part
      if (next.length > 350) break
      result = next
      included.push(item)
    }
    return { note: included.length ? result : null, included }
  }
  async function gather(paths, live) {
    const items = []
    const seenRel = new Set()
    for (const path of [...new Set(paths)].slice(0, 16)) {
      if (!live()) break
      const item = await inspect(path)
      if (item && !seenRel.has(item.rel)) { seenRel.add(item.rel); items.push(item) }
    }
    return items
  }
  async function onAfter(event) {
    try {
      if (typeof event?.sessionID !== "string" || !event.sessionID ||
          event.status !== "completed" || !["write", "edit", "patch"].includes(event.tool)) return
      const stopAt = Date.now() + deadlineMs
      const live = () => !closed && Date.now() < stopAt
      if (await boundedRead(() => enabled(), stopAt) !== true || !live()) return
      for (const id of [event.messageID, event.assistantMessageID]) if (typeof id === "string") bounded(native, id, true, 256)
      const paths = event.tool === "patch" ? (event.result?.metadata?.files ?? [])
        .filter((f) => (f?.status === "added" || f?.status === "modified") &&
          !(f.status === "modified" && f.additions === 0 && f.deletions === 0)).map((f) => f.file) : [event.input?.path]
      const items = await boundedRead(() => gather(paths, live), stopAt)
      if (!Array.isArray(items) || !live()) return
      const notes = []
      for (const item of items) {
        if (notes.length === 3) break
        if (shouldWarn(event.sessionID, item)) { markWarned(event.sessionID, item); notes.push(longNote(item)) }
      }
      if (notes.length) appendNote(event, notes.join("\n"))
    } catch {}
  }
  async function ingest(sessionID, gen, stopAt) {
    try {
      const read = (fn) => boundedRead(fn, stopAt)
      const live = () => !closed && Date.now() < stopAt && current(sessionID, gen)
      if (!root || await read(() => enabled()) !== true || !current(sessionID, gen)) return
      const infoRaw = await read(() => ctx.session.get({ sessionID }))
      const info = infoRaw?.data ?? infoRaw
      if (!info || !current(sessionID, gen)) return
      const provider = await read(() => sessionProvider(ctx, info))
      if (!isCliProvider(provider, cliProviders) || !current(sessionID, gen)) return
      if (typeof info.location?.directory !== "string" || !isAbsolute(info.location.directory)) return
      const here = await read(() => realpath(root))
      if (!here || await read(() => realpath(info.location.directory)) !== here || !current(sessionID, gen)) return
      const raw = await read(() => ctx.session.context({ sessionID }))
      if (!current(sessionID, gen)) return
      const list = Array.isArray(raw) ? raw : raw?.messages ?? raw?.data
      if (!Array.isArray(list)) return
      const turn = list.slice(list.findLastIndex((row) => row?.type === "user" || row?.type === "synthetic") + 1)
      const folders = new Array(turn.length)
      let folder = here
      for (let i = turn.length - 1; i >= 0; i--) {
        if (turn[i]?.type === "location-switched") {
          const from = turn[i].previous?.location?.directory
          folder = typeof from === "string" && isAbsolute(from) ? from : null
        }
        folders[i] = folder
      }
      const paths = [], ids = []
      for (let i = 0; i < turn.length; i++) {
        const row = turn[i]
        if (row?.type !== "assistant" || typeof row.id !== "string" || !isCliProvider(row.model?.providerID, cliProviders) ||
            native.has(row.id) || seen.has(row.id) || !folders[i]) continue
        if (Date.now() >= stopAt) return
        if (await read(() => realpath(folders[i])) !== here) continue
        ids.push(row.id)
        const parts = Array.isArray(row.content) ? row.content : Array.isArray(row.parts) ? row.parts : []
        for (const part of parts) if (part?.type === "tool" && ["write", "edit"].includes(part.name) &&
          part.executed === true && part.state?.status === "completed" && typeof part.state.input?.path === "string")
          paths.push(part.state.input.path)
      }
      const items = await read(() => gather(paths, live))
      if (!Array.isArray(items) || !current(sessionID, gen)) return
      for (const id of ids) bounded(seen, id, true, 256)
      const candidates = items.filter((item) => shouldWarn(sessionID, item)).slice(0, 3)
      const { note, included } = compact(candidates)
      if (note) bounded(pending, sessionID, { note, items: included }, 128)
      else pending.delete(sessionID)
    } catch {}
  }
  function ingestCliTurn(id) {
    if (closed || typeof id !== "string" || !id) return Promise.resolve()
    pending.delete(id)
    if (typeof ctx.session?.context !== "function") return Promise.resolve()
    const stopAt = Date.now() + deadlineMs
    let gen = generations.get(id)
    if (gen === undefined) {
      gen = ++nextGen
      bounded(generations, id, gen, 128)
    }
    const promise = ingest(id, gen, stopAt)
    bounded(flights, id, promise, 128)
    return promise.finally(() => { if (flights.get(id) === promise) flights.delete(id) })
  }
  async function pendingCliNote(id) {
    try { if (flights.has(id)) await waitFor(flights.get(id), waitMs) } catch {}
    if (closed) return null
    const entry = pending.get(id)
    if (!entry) return null
    for (const item of entry.items) markWarned(id, item)
    entry.items = []
    return entry.note
  }
  function onTurnStart(id) { if (!closed && typeof id === "string") bounded(generations, id, ++nextGen, 128) }
  function onTurnAbort(id) { onTurnStart(id); pending.delete(id) }
  function forget(id) { onTurnStart(id); pending.delete(id); warned.delete(id); flights.delete(id) }
  function close() { closed = true; for (const map of [warned, pending, generations, flights, native, seen]) map.clear() }
  return { onAfter, ingestCliTurn, pendingCliNote, onTurnStart, onTurnAbort, forget, close }
}

export async function registerLayoutWatcher(ctx, options = {}) {
  const watcher = createLayoutWatcher(ctx, options)
  let registered = false
  try {
    if (typeof ctx.tool?.hook === "function") {
      await ctx.tool.hook("execute.after", watcher.onAfter)
      registered = true
    }
  } catch {}
  return { registered, ...watcher }
}
