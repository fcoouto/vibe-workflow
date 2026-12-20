// Loopback listener that serves Smart Router picks to AGY sessions through the vibe-select launcher.
// Every request is untrusted: the token, Host, session and body are each checked before a handler runs.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync,
  unlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { isAbsolute, join } from "node:path"
import { isCliProvider } from "./cli-providers.js"
import { checkRequest } from "./request-check.js"

export const LAUNCHER_DIR = "orchestrator"
const LAUNCHER_NAME = "vibe-select"
const ENDPOINT_FILE = /^(\d+)-[0-9a-f]{16}-[0-9a-f]{16}\.json$/
const SESSION_ID = /^ses[A-Za-z0-9_]{1,253}$/
const MAX_BYTES = 65536
const ROUTES = new Map([["/v1/select", "select"], ["/v1/rate", "rate"], ["/v1/onboard", "onboard"],
  ["/v1/council", "council"]])
const FAILED = JSON.stringify({ state: "failed" })

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const sha256 = (text) => createHash("sha256").update(text)
const refusal = (reason) => JSON.stringify({ state: "refused", reason })
const ownedByUser = (stat) => typeof process.getuid !== "function" || stat.uid === process.getuid()

function removeQuietly(path) {
  try { unlinkSync(path) } catch {}
}

// Only ESRCH means gone; EPERM counts as alive.
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== "ESRCH"
  }
}

// The folder is trusted only as a real directory this user owns, with no group or other access.
function privateFolder(path) {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if (error?.code !== "EEXIST") throw error
  }
  const stat = lstatSync(path)
  return stat.isDirectory() && ownedByUser(stat) && (stat.mode & 0o077) === 0
}

// Writes under a temp name opened with `wx`, sets the mode before any byte is written, then renames over the target.
function writeAtomic(folder, name, content, mode) {
  const temp = join(folder, `.${name}.${randomBytes(8).toString("hex")}.tmp`)
  let fd
  try {
    fd = openSync(temp, "wx", 0o600)
    fchmodSync(fd, mode)
    writeFileSync(fd, content)
    closeSync(fd)
    fd = undefined
    renameSync(temp, join(folder, name))
  } catch (error) {
    if (fd !== undefined) try { closeSync(fd) } catch {}
    removeQuietly(temp)
    throw error
  }
}

function installLauncher(folder, source) {
  const target = join(folder, LAUNCHER_NAME)
  const info = lstatSync(target, { throwIfNoEntry: false })
  if (info?.isFile() && ownedByUser(info) && (info.mode & 0o7777) === 0o700 && readFileSync(target, "utf8") === source) return
  writeAtomic(folder, LAUNCHER_NAME, source, 0o700)
}

function pruneDead(folder) {
  for (const name of readdirSync(folder)) {
    const match = ENDPOINT_FILE.exec(name)
    const pid = match ? Number(match[1]) : 0
    if (pid > 0 && pid < 2 ** 31 && !alive(pid)) removeQuietly(join(folder, name))
  }
}

function send(res, status, body, headers = {}) {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...headers })
  res.end(body)
}

// Collects the body up to MAX_BYTES while it streams. Past the limit it answers 413 and drops the socket.
function readBody(req, res) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false
    const settle = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    req.on("data", (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BYTES) {
        settle(null)
        send(res, 413, refusal("too_large"), { Connection: "close" })
        req.socket.destroySoon()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => settle(Buffer.concat(chunks).toString("utf8")))
    req.on("error", () => settle(null))
    res.on("close", () => settle(null))
  })
}

export async function startEndpoint({ stateDir, directory, schemas, session, handlers, launcherSource, providers }) {
  let server = null
  try {
    if (typeof directory !== "string" || !isAbsolute(directory)) return null
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const base = realpathSync(stateDir)
    // The state folder itself must be this user's, with no group or other write access; its children are checked below.
    const baseInfo = lstatSync(base)
    if (!baseInfo.isDirectory() || !ownedByUser(baseInfo) || (baseInfo.mode & 0o022) !== 0) return null
    const orchestrator = join(base, LAUNCHER_DIR)
    const endpoints = join(orchestrator, "endpoints")
    if (!privateFolder(orchestrator) || !privateFolder(endpoints)) return null
    installLauncher(orchestrator, launcherSource)
    pruneDead(endpoints)

    const token = randomBytes(32).toString("hex")
    const tokenDigest = sha256(token).digest()
    const nonce = randomBytes(8).toString("hex")
    const inflight = new Set()

    const authorized = (header) => {
      const match = typeof header === "string" ? /^Bearer (\S+)$/.exec(header) : null
      return match !== null && timingSafeEqual(sha256(match[1]).digest(), tokenDigest)
    }

    const handle = async (req, res, port) => {
      const controller = new AbortController()
      inflight.add(controller)
      // A client that leaves before the answer aborts the handler. A finished answer never does.
      res.on("close", () => {
        if (!res.writableFinished) controller.abort()
        inflight.delete(controller)
      })
      if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 421, refusal("bad_host"))
      if (!authorized(req.headers.authorization)) return send(res, 401, refusal("unauthorized"))
      if (req.method !== "POST") return send(res, 405, refusal("method_not_allowed"), { Allow: "POST" })
      const route = ROUTES.get(req.url)
      if (!route) return send(res, 404, refusal("not_found"))

      const body = await readBody(req, res)
      if (body === null) return
      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        parsed = undefined
      }
      if (!isObject(parsed) || typeof parsed.session_id !== "string" || !SESSION_ID.test(parsed.session_id) ||
        !checkRequest(schemas?.[route], parsed.request)) return send(res, 400, refusal("invalid_request"))

      let info = null
      try {
        info = await session(parsed.session_id)
      } catch {
        info = null
      }
      if (!info || info.directory !== directory) return send(res, 403, refusal("foreign_session"))
      // Wire reason stays `not_agy_session` for backwards compatibility with scripts/vibe-select.py.
      if (!isCliProvider(info.providerID, providers)) return send(res, 403, refusal("not_agy_session"))
      if (controller.signal.aborted) return

      let answer
      try {
        answer = await handlers[route](parsed.request, { signal: controller.signal, sessionID: parsed.session_id })
      } catch {
        answer = undefined
      }
      if (controller.signal.aborted) return
      if (typeof answer !== "string") return send(res, 500, FAILED)
      send(res, 200, answer)
    }

    // Set once in the listen callback: server.address() is null after close(), so a late request must not read it.
    let port = 0
    server = createServer((req, res) => {
      handle(req, res, port).catch(() => {
        if (res.headersSent) res.destroy()
        else send(res, 500, FAILED)
      })
    })
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        port = server.address().port
        server.off("error", reject)
        resolve()
      })
    })
    const name = `${process.pid}-${sha256(directory).digest("hex").slice(0, 16)}-${nonce}.json`
    writeAtomic(endpoints, name, JSON.stringify({ v: 1, pid: process.pid, directory, port, token }), 0o600)

    let closed = false
    const close = () => {
      if (closed) return
      closed = true
      for (const controller of inflight) controller.abort()
      inflight.clear()
      server.close()
      server.closeAllConnections()
      removeQuietly(join(endpoints, name))
    }
    return { launcher: join(orchestrator, LAUNCHER_NAME), close }
  } catch {
    if (server?.listening) server.close()
    return null
  }
}
