// One-time upgrade notices for 0.27.0 AGY runs and consent files after retiring the built-in AGY runner.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, unlinkSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"

const RECORD_FILE = /^[0-9a-f]{32}\.json$/
const DELIVERY_ID = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/
const MAX_RECORD_BYTES = 65536
const UPGRADE_BODY = "This AGY subagent run stopped when vibe-workflow upgraded. Its AGY worker may still be running."

const text = (value) => typeof value === "string" && value.length > 0

function agyLabel(value) {
  if (typeof value !== "string") return ""
  return [...value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim()].slice(0, 100).join("")
}

function renderResult({ label, sessionId, body }) {
  const description = agyLabel(label).replace(/"/g, "'").replace(/</g, "‹").replace(/>/g, "›")
  // The body cannot open a closing tag in any letter case, so no spelling of the envelope's end survives in it.
  const payload = String(body ?? "").replace(/<\/background-result/gi, "<\\/background-result")
  // The session ID is one short line of plain characters: anything else becomes `_`, and the line holds 128 at most.
  const session = String(sessionId ?? "").replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 128)
  return `<background-result kind="subagent" state="error" description="${description}">\nAGY session_id: ${session}\n\n${payload}\n</background-result>`
}

// Same version-1 field checks 0.27.0 wrote in src/agy-runs.js.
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

// The folder is trusted only as a real directory this user owns, with no group or other access.
function trusted(dir) {
  let stat
  try {
    stat = lstatSync(dir)
  } catch {
    return false
  }
  const owned = typeof process.getuid !== "function" || stat.uid === process.getuid()
  return stat.isDirectory() && owned && (stat.mode & 0o077) === 0
}

function readRecord(file) {
  let fd
  try {
    // O_NOFOLLOW refuses a symlink, and fstat checks the descriptor that was opened, so no path is read twice.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const stat = fstatSync(fd)
    const owned = typeof process.getuid !== "function" || stat.uid === process.getuid()
    if (!stat.isFile() || !owned || (stat.mode & 0o022) !== 0 || stat.size > MAX_RECORD_BYTES) return null
    const record = JSON.parse(readFileSync(fd, "utf8"))
    return validRecord(record) ? record : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

const conflict = (error) => error?.name === "SyntheticConflictError" || error?._tag === "SyntheticConflictError" ||
  String(error?.message ?? "").includes("SyntheticConflict")
const notFound = (error) => error?.name === "NotFoundError" || error?._tag === "NotFoundError" ||
  error?.status === 404 || /not found/i.test(String(error?.message ?? ""))

// A run whose owner process is still alive belongs to that process: its real result would conflict with a notice.
// Same probe as 0.27.0 `ownerAlive`: only ESRCH means gone, and EPERM counts as alive.
function otherOwnerAlive(pid, kill) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== "ESRCH"
  }
}

export async function noticeOldRuns(ctx, { dir, directory, kill = (pid, signal) => process.kill(pid, signal) }) {
  if (!trusted(dir) || typeof ctx?.session?.synthetic !== "function") return 0
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  const remove = (file) => {
    try { if (trusted(dir)) unlinkSync(file) } catch {}
  }
  let noticed = 0
  for (const name of names) {
    if (!RECORD_FILE.test(name)) continue
    if (!trusted(dir)) break
    const file = join(dir, name)
    const record = readRecord(file)
    if (!record || record.location !== directory) continue
    // Left untouched: no notice, no delete, until that process ends.
    if (otherOwnerAlive(record.owner.pid, kill)) continue
    if (typeof ctx.session.get === "function") {
      let session = null
      try { session = await ctx.session.get({ sessionID: record.parent }) } catch {}
      const scope = session ? JSON.stringify([session.projectID ?? null, session.location?.directory ?? null,
        session.location?.workspaceID ?? null]) : null
      if (!session || typeof session.location?.directory !== "string" || scope !== record.ownerScope) {
        remove(file)
        continue
      }
    }
    const label = agyLabel(record.label)
    const body = renderResult({ label, sessionId: record.sessionId, body: UPGRADE_BODY })
    try {
      await ctx.session.synthetic({
        sessionID: record.parent,
        id: record.deliveryID,
        resume: false,
        ...(label && { description: label }),
        text: body,
        metadata: { source: "subagent", agent: "Vibe", state: "error" },
      }, { signal: AbortSignal.timeout(3000) })
      remove(file)
      noticed += 1
    } catch (error) {
      if (conflict(error)) {
        remove(file)
        noticed += 1
      } else if (notFound(error)) {
        remove(file)
      }
    }
  }
  return noticed
}

// Whether the 0.27.0 machine-wide AGY consent file exists (same path logic as the retired src/agy-consent.js).
export function hasOldConsent(env = process.env) {
  try {
    const base = env.XDG_STATE_HOME || env.HOME
    if (!base || !isAbsolute(base) || base.split("/").includes("..")) return false
    const root = env.XDG_STATE_HOME ? resolve(base) : resolve(base, ".local/state")
    const folder = join(root, "vibe-workflow", "agy-cli")
    if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return false
    const info = lstatSync(join(folder, "enabled.json"), { throwIfNoEntry: false })
    return Boolean(info?.isFile())
  } catch {
    return false
  }
}

let missingNoticed = false

export function missingNoticeOnce() {
  if (missingNoticed) return false
  missingNoticed = true
  return true
}
