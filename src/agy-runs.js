// Durable records of running AGY turns, so a restarted OpenCode can find and continue orphaned runs.
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { agyLabel } from "./agy-acp.js"

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const ANSWER_KEYS = ["status", "error", "hint", "operation", "model_ref", "work_started", "stop_reason"]
const RECORD_FILE = /^[0-9a-f]{32}\.json$/
const DELIVERY_ID = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/
const CLAIM_FILE = /^([0-9a-f]{32}\.json)\.claim-(\d+)-[0-9A-Za-z]+$/
const BACKGROUND_RUNS = Symbol.for("vibe-workflow.agy-background-runs.v1")
const LATEST_RUNS = Symbol.for("vibe-workflow.agy-latest-runs.v1")

let lastNow = -1
let counter = 0

// The turns this process runs, by AGY session ID, shared by every plugin instance in the process so a cancel from any
// instance reaches the turn wherever it was launched. Each entry carries its own `drop`, which removes its record.
export function sharedBackgroundRuns() {
  return globalThis[BACKGROUND_RUNS] ??= new Map()
}

// The delivery ID of each AGY session's newest turn, shared by every plugin instance in the process: after a same-process
// reload, an older instance must not treat a newer turn's record as its own.
export function sharedLatestRuns() {
  return globalThis[LATEST_RUNS] ??= new Map()
}

function randomBase62(length) {
  return Array.from(randomBytes(length), (byte) => BASE62[byte % 62]).join("")
}

// Same shape as upstream OpenCode identifiers: 48 bits of time and counter, then 14 random characters.
export function messageID(now = Date.now()) {
  if (now !== lastNow) {
    lastNow = now
    counter = 0
  }
  counter += 1
  const stamp = BigInt.asUintN(48, BigInt(now) * 0x1000n + BigInt(counter))
  return `msg_${stamp.toString(16).padStart(12, "0")}${randomBase62(14)}`
}

export function renderResult({ state, label, sessionId, body }) {
  const description = agyLabel(label).replace(/"/g, "'").replace(/</g, "‹").replace(/>/g, "›")
  // The body cannot open a closing tag in any letter case, so no spelling of the envelope's end survives in it.
  const payload = String(body ?? "").replace(/<\/background-result/gi, "<\\/background-result")
  // The session ID is one short line of plain characters: anything else becomes `_`, and the line holds 128 at most.
  const session = String(sessionId ?? "").replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 128)
  return `<background-result kind="subagent" state="${state}" description="${description}">\nAGY session_id: ${session}\n\n${payload}\n</background-result>`
}

export function answerBody(answer) {
  if (answer?.status === "completed") return answer.reply ?? ""
  const body = {}
  for (const key of ANSWER_KEYS) if (Object.hasOwn(answer ?? {}, key)) body[key] = answer[key]
  return JSON.stringify(body)
}

export function ownerIdentity(pid) {
  // Only a positive integer names a process; anything else has no start identity.
  if (!Number.isInteger(pid) || pid <= 0) return null
  try {
    // A fixed locale and time zone, so every OpenCode process reads the same start for the same process.
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null
  } catch {
    return null
  }
}

// True unless the owner is provably gone: an exited PID (ESRCH), or a live PID whose start identity
// is known and differs from the recorded one. A record saved without a known start (`start` null)
// is never taken over while its PID lives. Other kill errors (EPERM) and unknown identity count as alive.
export function ownerAlive(owner, identity = ownerIdentity) {
  // A PID that names no process (missing, zero, negative, fractional) is gone, never a live owner.
  if (!Number.isInteger(owner?.pid) || owner.pid <= 0) return false
  try {
    try {
      process.kill(owner.pid, 0)
    } catch (error) {
      return error?.code !== "ESRCH"
    }
    if (owner.start == null) return true
    const now = identity(owner.pid)
    return now == null || now === owner.start
  } catch {
    return true
  }
}

// True only when `worker` provably is the process a record named: a PID other than this process's, and the recorded
// start identity equal to the live one. Anything unknown is not the same process, so it is never signalled.
export function sameProcess(worker, identity = ownerIdentity) {
  const pid = worker?.pid
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || typeof worker.start !== "string") return false
  try {
    return identity(pid) === worker.start
  } catch {
    return false
  }
}

// True only for a PID that names a process which has exited. A PID that names no process (zero, negative, fractional)
// is not gone: it is not a claimant at all.
function pidGone(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === "ESRCH"
  }
}

const text = (value) => typeof value === "string" && value.length > 0

// Every field a launch or recovery writes, with the type each must have. A record that breaks any rule is not a run.
function validRecord(record) {
  return record?.v === 1 &&
    Number.isInteger(record.owner?.pid) && record.owner.pid > 0 &&
    (record.state === "running" || record.state === "delivering") &&
    text(record.parent) && text(record.ownerScope) && text(record.sessionId) && text(record.location) &&
    typeof record.cwd === "string" && isAbsolute(record.cwd) &&
    typeof record.readOnly === "boolean" &&
    typeof record.deliveryID === "string" && DELIVERY_ID.test(record.deliveryID) &&
    (record.modelRef === null || typeof record.modelRef === "string") &&
    (record.label === undefined || typeof record.label === "string") &&
    (record.worker === undefined || record.worker === null ||
      (typeof record.worker === "object" && !Array.isArray(record.worker)))
}

function readRecord(file) {
  let fd
  try {
    // O_NOFOLLOW refuses a symlink, and fstat checks the descriptor that was opened, so no path is read twice.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    if (!fstatSync(fd).isFile()) return null
    const record = JSON.parse(readFileSync(fd, "utf8"))
    return validRecord(record) ? record : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

export function createAgyRuns({ dir, pid = process.pid, identity = ownerIdentity }) {
  const fileFor = (sessionId) => join(dir, `${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.json`)

  // The claim each record this instance took, by AGY session ID, with the owner the claim replaced: `release` restores it.
  const claims = new Map()

  // The folder is trusted only as a real directory this user owns, with no group or other access. A missing folder is
  // trusted: the first write creates it with mode 0700.
  function trusted() {
    let stat
    try {
      stat = lstatSync(dir)
    } catch (error) {
      return error?.code === "ENOENT"
    }
    // Without `getuid` (not POSIX), only the symlink and mode checks apply.
    const owned = typeof process.getuid !== "function" || stat.uid === process.getuid()
    return stat.isDirectory() && owned && (stat.mode & 0o077) === 0
  }
  function requireTrusted() {
    if (!trusted()) throw new Error("the AGY run records folder is not private to this user")
  }

  function writeAtomic(file, data) {
    requireTrusted()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Checked again after the create: a symlink or a permissive folder that appeared in the race window is refused.
    requireTrusted()
    const temp = `${file}.tmp-${pid}-${randomBase62(8)}`
    try {
      // `wx` never reuses a temp file another writer owns.
      writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" })
      renameSync(temp, file)
    } catch (error) {
      try { unlinkSync(temp) } catch {}
      throw error
    }
  }

  // Returns the file to try for recovery, or null. A dead claimant's claim file counts only while no record file exists.
  function candidate(name) {
    if (RECORD_FILE.test(name)) return { source: name, base: name }
    const match = CLAIM_FILE.exec(name)
    if (!match || !pidGone(Number(match[2])) || existsSync(join(dir, match[1]))) return null
    return { source: name, base: match[1] }
  }

  return {
    save(record) {
      writeAtomic(fileFor(record.sessionId), { ...record, v: 1, owner: { pid, start: identity(pid) } })
    },

    mark(sessionId, state) {
      requireTrusted()
      const file = fileFor(sessionId)
      const record = readRecord(file)
      if (!record) return false
      writeAtomic(file, { ...record, state })
      return true
    },

    remove(sessionId) {
      try { if (trusted()) unlinkSync(fileFor(sessionId)) } catch {}
    },

    list() {
      if (!trusted()) return []
      let names
      try { names = readdirSync(dir) } catch { return [] }
      return names.filter((name) => RECORD_FILE.test(name)).map((name) => readRecord(join(dir, name))).filter(Boolean)
    },

    async orphans(location) {
      const found = []
      if (!trusted()) return found
      let names
      try { names = readdirSync(dir) } catch { return found }
      for (const name of names) {
        const cand = candidate(name)
        if (!cand) continue
        const source = join(dir, cand.source)
        const before = readRecord(source)
        if (!before || before.location !== location || ownerAlive(before.owner, identity)) continue

        // Claim by rename: exactly one instance wins; the losers see ENOENT.
        const claim = join(dir, `${cand.base}.claim-${pid}-${randomBase62(8)}`)
        try {
          renameSync(source, claim)
        } catch {
          continue
        }
        const claimed = readRecord(claim)
        if (!claimed || claimed.location !== location || ownerAlive(claimed.owner, identity)) {
          try { renameSync(claim, source) } catch {}
          continue
        }
        // The owned copy replaces the claim first, then the claim becomes the record: no crash leaves a claim beside a record.
        const owned = { ...claimed, owner: { pid, start: identity(pid) } }
        try {
          writeAtomic(claim, owned)
          renameSync(claim, join(dir, cand.base))
        } catch {
          try { writeAtomic(claim, claimed) } catch {}
          try { renameSync(claim, source) } catch {}
          continue
        }
        claims.set(owned.sessionId, { owner: claimed.owner, deliveryID: claimed.deliveryID })
        found.push(owned)
      }
      return found
    },

    // Gives back a record this instance claimed but never started: its owner returns to the dead one, so a later start claims it.
    release(sessionId) {
      const claim = claims.get(sessionId)
      if (!claim) return false
      claims.delete(sessionId)
      requireTrusted()
      const file = fileFor(sessionId)
      const record = readRecord(file)
      // Only the claimed record itself goes back: another turn of this process may have saved its own under the session.
      if (!record || record.owner?.pid !== pid || record.deliveryID !== claim.deliveryID) return false
      writeAtomic(file, { ...record, owner: claim.owner })
      return true
    },
  }
}
