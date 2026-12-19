import assert from "node:assert/strict"
import { execFile, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createHash } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync } from "node:fs"
import { Agent, IncomingMessage, request as httpRequest, Server, ServerResponse } from "node:http"
import { Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { LAUNCHER_DIR, startEndpoint } from "../../src/orchestrator-endpoint.js"

const execFileAsync = promisify(execFile)
const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const LAUNCHER_SOURCE = readFileSync(join(ROOT, "scripts", "vibe-select.py"), "utf8")
const SESSION = "ses_test123"
const MAX_BYTES = 65536
const ENDPOINT_NAME = /^\d+-[0-9a-f]{16}-[0-9a-f]{16}\.json$/
const SCHEMA = { type: "object", additionalProperties: false, required: ["v"], properties: { v: { type: "integer", const: 2 } } }
const SCHEMAS = { select: SCHEMA, rate: SCHEMA, onboard: SCHEMA, council: SCHEMA }
const REFUSED = (reason) => JSON.stringify({ state: "refused", reason })
const FAILED = JSON.stringify({ state: "failed" })
const valid = (extra = {}) => JSON.stringify({ session_id: SESSION, request: { v: 2 }, ...extra })

function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orchestrator-endpoint-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, "work")
  mkdirSync(directory)
  return { root, directory, stateDir: join(root, "state") }
}

function sessionFor(directory, providerID = "agy-client") {
  return async (sessionID) => (sessionID === SESSION ? { directory, providerID } : null)
}

function echo(calls) {
  const handler = (name) => async (request, { signal, sessionID }) => {
    calls.push({ name, request, sessionID })
    return JSON.stringify({ answer: name, request, sessionID, aborted: signal.aborted })
  }
  return { select: handler("select"), rate: handler("rate"), onboard: handler("onboard"), council: handler("council") }
}

function options(sb, extra = {}) {
  return { stateDir: sb.stateDir, directory: sb.directory, schemas: SCHEMAS, session: sessionFor(sb.directory),
    handlers: echo([]), launcherSource: LAUNCHER_SOURCE, ...extra }
}

function endpointFiles(sb) {
  const folder = join(sb.stateDir, LAUNCHER_DIR, "endpoints")
  return readdirSync(folder).sort().map((name) => ({ name, ...JSON.parse(readFileSync(join(folder, name), "utf8")) }))
}

async function serve(t, sb, extra = {}) {
  const calls = []
  const endpoint = await startEndpoint(options(sb, { handlers: echo(calls), ...extra }))
  assert.notEqual(endpoint, null, "the endpoint starts")
  t.after(() => endpoint.close())
  const files = endpointFiles(sb)
  assert.equal(files.length, 1)
  return { endpoint, calls, port: files[0].port, token: files[0].token }
}

function send(port, path, { method = "POST", token, body = "", headers = {}, agent = false,
  host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    let socket = null
    const req = httpRequest({ host: "127.0.0.1", port, path, method, agent, headers: {
      Host: host, "Content-Type": "application/json",
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }), ...headers } }, (res) => {
      const chunks = []
      res.on("data", (chunk) => chunks.push(chunk))
      res.on("error", reject)
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers,
        text: Buffer.concat(chunks).toString("utf8"), socket }))
    })
    req.on("socket", (value) => { socket = value })
    req.on("error", reject)
    req.end(body)
  })
}

test("writes a 0600 endpoint file in a 0700 folder, and close removes it and stops the listener", async (t) => {
  const sb = sandbox(t)
  const previous = process.umask(0o022)
  t.after(() => process.umask(previous))
  const endpoint = await startEndpoint(options(sb))
  assert.notEqual(endpoint, null)
  const folder = join(sb.stateDir, LAUNCHER_DIR, "endpoints")
  assert.equal(statSync(folder).mode & 0o777, 0o700)
  const [name] = readdirSync(folder)
  assert.match(name, ENDPOINT_NAME)
  assert.equal(name.split("-")[1], createHash("sha256").update(sb.directory).digest("hex").slice(0, 16))
  assert.equal(statSync(join(folder, name)).mode & 0o777, 0o600)
  const file = JSON.parse(readFileSync(join(folder, name), "utf8"))
  assert.deepEqual(Object.keys(file).sort(), ["directory", "pid", "port", "token", "v"])
  assert.deepEqual([file.v, file.pid, file.directory], [1, process.pid, sb.directory])
  assert.match(file.token, /^[0-9a-f]{64}$/)
  const live = await send(file.port, "/v1/select", { token: file.token, body: valid() })
  assert.equal(live.status, 200)
  endpoint.close()
  assert.deepEqual(readdirSync(folder), [])
  await assert.rejects(send(file.port, "/v1/select", { token: file.token, body: valid() }))
})

test("two instances in one process and location keep separate files", async (t) => {
  const sb = sandbox(t)
  const first = await startEndpoint(options(sb))
  const second = await startEndpoint(options(sb))
  assert.notEqual(first, null)
  assert.notEqual(second, null)
  t.after(() => second.close())
  assert.equal(endpointFiles(sb).length, 2)
  first.close()
  const [remaining] = endpointFiles(sb)
  assert.equal(endpointFiles(sb).length, 1)
  const answer = await send(remaining.port, "/v1/select", { token: remaining.token, body: valid() })
  assert.equal(answer.status, 200)
})

test("installs the launcher at orchestrator/vibe-select as a 0700 file and leaves a safe one alone", async (t) => {
  const sb = sandbox(t)
  const first = await startEndpoint(options(sb))
  assert.notEqual(first, null)
  const launcher = join(sb.root, "state", LAUNCHER_DIR, "vibe-select")
  assert.equal(first.launcher, launcher)
  assert.equal(readFileSync(launcher, "utf8"), LAUNCHER_SOURCE)
  assert.equal(statSync(launcher).mode & 0o777, 0o700)
  first.close()
  const before = lstatSync(launcher)
  const second = await startEndpoint(options(sb))
  assert.notEqual(second, null)
  t.after(() => second.close())
  const after = lstatSync(launcher)
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeMs, before.mtimeMs)
})

test("replaces an unsafe launcher and leaves a symlink's target untouched", async (t) => {
  const cases = {
    "a symlink": (sb, path) => {
      const outside = join(sb.root, "outside")
      writeFileSync(outside, "keep")
      symlinkSync(outside, path)
      return outside
    },
    "a 0755 file": (sb, path) => {
      writeFileSync(path, LAUNCHER_SOURCE)
      chmodSync(path, 0o755)
    },
    "a file with other content": (sb, path) => {
      writeFileSync(path, "print('old')\n")
      chmodSync(path, 0o700)
    },
  }
  for (const [name, plant] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const sb = sandbox(t)
      mkdirSync(join(sb.stateDir, LAUNCHER_DIR), { recursive: true, mode: 0o700 })
      const path = join(sb.stateDir, LAUNCHER_DIR, "vibe-select")
      const outside = plant(sb, path)
      const endpoint = await startEndpoint(options(sb))
      assert.notEqual(endpoint, null)
      t.after(() => endpoint.close())
      const info = lstatSync(path)
      assert.ok(info.isFile() && !info.isSymbolicLink())
      assert.equal(info.mode & 0o777, 0o700)
      assert.equal(readFileSync(path, "utf8"), LAUNCHER_SOURCE)
      if (outside) assert.equal(readFileSync(outside, "utf8"), "keep")
    })
  }
})

test("refuses an unsafe private folder and writes nothing", async (t) => {
  await t.test("symlinked orchestrator folder", async (t) => {
    const sb = sandbox(t)
    const elsewhere = join(sb.root, "elsewhere")
    mkdirSync(elsewhere)
    mkdirSync(sb.stateDir)
    symlinkSync(elsewhere, join(sb.stateDir, LAUNCHER_DIR))
    assert.equal(await startEndpoint(options(sb)), null)
    assert.deepEqual(readdirSync(elsewhere), [])
  })
  await t.test("endpoints folder with group and other access", async (t) => {
    const sb = sandbox(t)
    const endpoints = join(sb.stateDir, LAUNCHER_DIR, "endpoints")
    mkdirSync(endpoints, { recursive: true, mode: 0o700 })
    chmodSync(endpoints, 0o755)
    assert.equal(await startEndpoint(options(sb)), null)
    assert.deepEqual(readdirSync(endpoints), [])
    assert.deepEqual(readdirSync(join(sb.stateDir, LAUNCHER_DIR)), ["endpoints"])
  })
})

test("refuses a state folder that group or other users can write, and writes nothing", async (t) => {
  const sb = sandbox(t)
  mkdirSync(sb.stateDir, { mode: 0o700 })
  chmodSync(sb.stateDir, 0o775)
  const endpoint = await startEndpoint(options(sb))
  t.after(() => endpoint?.close())
  assert.equal(endpoint, null)
  assert.deepEqual(readdirSync(sb.stateDir), [])
})

test("accepts a symlinked state folder and resolves it", async (t) => {
  const sb = sandbox(t)
  const real = join(sb.root, "real-state")
  mkdirSync(real, { mode: 0o700 })
  symlinkSync(real, sb.stateDir)
  const endpoint = await startEndpoint(options(sb))
  assert.notEqual(endpoint, null)
  t.after(() => endpoint.close())
  assert.equal(endpoint.launcher, join(real, LAUNCHER_DIR, "vibe-select"))
  assert.equal(readdirSync(join(real, LAUNCHER_DIR, "endpoints")).length, 1)
})

test("prunes endpoint files of dead processes and leaves live, other-shaped and plain files alone", async (t) => {
  const sb = sandbox(t)
  const endpoints = join(sb.stateDir, LAUNCHER_DIR, "endpoints")
  mkdirSync(endpoints, { recursive: true, mode: 0o700 })
  const dead = spawnSync(process.execPath, ["-e", ""]).pid
  const hex16 = "0123456789abcdef"
  const deadFile = `${dead}-${hex16}-${hex16}.json`
  const liveFile = `${process.pid}-${hex16}-${hex16}.json`
  const otherShape = `${dead}-short.json`
  const plain = "notes.json"
  for (const name of [deadFile, liveFile, otherShape, plain]) writeFileSync(join(endpoints, name), "{}")
  const endpoint = await startEndpoint(options(sb))
  assert.notEqual(endpoint, null)
  t.after(() => endpoint.close())
  const names = readdirSync(endpoints)
  assert.ok(!names.includes(deadFile))
  for (const name of [liveFile, otherShape, plain]) assert.ok(names.includes(name), name)
})

test("a wrong token, a missing Authorization, a foreign Host, a method or a path is refused", async (t) => {
  const sb = sandbox(t)
  const { calls, port, token } = await serve(t, sb)
  const cases = [
    ["wrong token is 401", { token: "0".repeat(64) }, 401, "unauthorized"],
    ["missing Authorization is 401", {}, 401, "unauthorized"],
    ["Host localhost is 421", { token, host: `localhost:${port}` }, 421, "bad_host"],
    ["GET is 405", { token, method: "GET" }, 405, "method_not_allowed"],
    ["unknown path is 404", { token, path: "/v1/other" }, 404, "not_found"],
  ]
  for (const [name, options, status, reason] of cases) {
    await t.test(name, async () => {
      const res = await send(port, options.path ?? "/v1/select", { body: valid(), ...options })
      assert.equal(res.status, status)
      assert.equal(res.text, REFUSED(reason))
      if (status === 405) assert.equal(res.headers.allow, "POST")
    })
  }
  assert.deepEqual(calls, [])
})

test("a malformed or unchecked request is refused before the handler", async (t) => {
  const sb = sandbox(t)
  const { calls, port, token } = await serve(t, sb)
  const cases = {
    "not JSON": "not json",
    "not an object": "[]",
    "no session_id": JSON.stringify({ request: { v: 2 } }),
    "a session_id of the wrong shape": JSON.stringify({ session_id: "ses-bad", request: { v: 2 } }),
    "a session_id past 253 characters": JSON.stringify({ session_id: `ses${"a".repeat(254)}`, request: { v: 2 } }),
    "a request the schema rejects": valid({ request: { v: 3 } }),
    "no request": JSON.stringify({ session_id: SESSION }),
  }
  for (const [name, body] of Object.entries(cases)) {
    await t.test(name, async () => {
      const res = await send(port, "/v1/select", { token, body })
      assert.equal(res.status, 400)
      assert.equal(res.text, REFUSED("invalid_request"))
    })
  }
  assert.deepEqual(calls, [])
})

test("a session that is unknown, elsewhere, unreadable or not on agy-client is refused", async (t) => {
  const cases = [
    ["an unknown session", (sb) => sessionFor(sb.directory), "ses_unknown", "foreign_session"],
    ["a session in another location", () => async () => ({ directory: "/elsewhere", providerID: "agy-client" }),
      SESSION, "foreign_session"],
    ["a session lookup that throws", () => async () => { throw new Error("gone") }, SESSION, "foreign_session"],
    ["a session on another provider", (sb) => sessionFor(sb.directory, "openai"), SESSION, "not_agy_session"],
  ]
  for (const [name, session, sessionID, reason] of cases) {
    await t.test(name, async (t) => {
      const sb = sandbox(t)
      const { calls, port, token } = await serve(t, sb, { session: session(sb) })
      const res = await send(port, "/v1/select", { token, body: valid({ session_id: sessionID }) })
      assert.equal(res.status, 403)
      assert.equal(res.text, REFUSED(reason))
      assert.deepEqual(calls, [])
    })
  }
})

test("a valid select or rate reaches its handler with the parsed request and the session", async (t) => {
  const sb = sandbox(t)
  const { calls, port, token } = await serve(t, sb)
  for (const path of ["/v1/select", "/v1/rate"]) {
    const res = await send(port, path, { token, body: valid() })
    assert.equal(res.status, 200)
    assert.equal(res.headers["content-type"], "application/json")
    assert.deepEqual(JSON.parse(res.text), { answer: path.slice(4), request: { v: 2 }, sessionID: SESSION, aborted: false })
  }
  assert.deepEqual(calls.map((call) => call.name), ["select", "rate"])
})

test("onboard and council validate, check the session and reach their own handlers", async (t) => {
  const sb = sandbox(t)
  const { calls, port, token } = await serve(t, sb)
  for (const path of ["/v1/onboard", "/v1/council"]) {
    const ok = await send(port, path, { token, body: valid() })
    assert.equal(ok.status, 200, path)
    assert.deepEqual(JSON.parse(ok.text), { answer: path.slice(4), request: { v: 2 }, sessionID: SESSION, aborted: false })
    const bad = await send(port, path, { token, body: valid({ request: { v: 3 } }) })
    assert.equal(bad.status, 400, path)
    assert.equal(bad.text, REFUSED("invalid_request"), path)
    const wrongHost = await send(port, path, { token, body: valid(), host: "localhost:1" })
    assert.equal(wrongHost.status, 421, path)
    const noToken = await send(port, path, { body: valid() })
    assert.equal(noToken.status, 401, path)
    const foreign = await send(port, path, { token, body: valid({ session_id: "ses_unknown" }) })
    assert.equal(foreign.status, 403, path)
    assert.equal(foreign.text, REFUSED("foreign_session"), path)
  }
  assert.deepEqual(calls.map((call) => call.name), ["onboard", "council"])
})

test("a handler that throws or returns no text answers 500 failed", async (t) => {
  const sb = sandbox(t)
  const { port, token } = await serve(t, sb, { handlers: {
    select: async () => { throw new Error("boom") },
    rate: async () => 5,
  } })
  for (const path of ["/v1/select", "/v1/rate"]) {
    const res = await send(port, path, { token, body: valid() })
    assert.equal(res.status, 500)
    assert.equal(res.text, FAILED)
  }
})

test("a normal request is not aborted before its handler answers", async (t) => {
  const sb = sandbox(t)
  const { port, token } = await serve(t, sb, { handlers: { ...echo([]), select: async (request, { signal }) =>
    JSON.stringify({ aborted: signal.aborted }) } })
  const res = await send(port, "/v1/select", { token, body: valid() })
  assert.equal(res.text, '{"aborted":false}')
})

test("a client disconnect aborts the handler's signal", async (t) => {
  const sb = sandbox(t)
  let entered
  const started = new Promise((resolve) => { entered = resolve })
  let aborted
  const abortedSeen = new Promise((resolve) => { aborted = resolve })
  const { port, token } = await serve(t, sb, { handlers: { ...echo([]), select: async (request, { signal }) => {
    signal.addEventListener("abort", () => aborted(true))
    entered()
    return new Promise(() => {})
  } } })
  const req = httpRequest({ host: "127.0.0.1", port, path: "/v1/select", method: "POST", agent: false, headers: {
    Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, "Content-Type": "application/json" } })
  req.on("error", () => {})
  req.end(valid())
  await started
  req.destroy()
  assert.equal(await abortedSeen, true)
})

test("close aborts in-flight handlers", async (t) => {
  const sb = sandbox(t)
  let entered
  const started = new Promise((resolve) => { entered = resolve })
  let sawAbort = false
  const { endpoint, port, token } = await serve(t, sb, { handlers: { ...echo([]), select: async (request, { signal }) => {
    signal.addEventListener("abort", () => { sawAbort = true })
    entered()
    await new Promise((resolve) => signal.addEventListener("abort", resolve))
    return JSON.stringify({ answer: "late" })
  } } })
  const pending = send(port, "/v1/select", { token, body: valid() }).catch((error) => error)
  await started
  endpoint.close()
  assert.ok((await pending) instanceof Error)
  assert.equal(sawAbort, true)
})

test("close closes idle keep-alive sockets", async (t) => {
  const sb = sandbox(t)
  const agent = new Agent({ keepAlive: true })
  t.after(() => agent.destroy())
  const { endpoint, port, token } = await serve(t, sb)
  const first = await send(port, "/v1/select", { token, body: valid(), agent })
  assert.equal(first.status, 200)
  assert.ok(first.socket)
  const closed = once(first.socket, "close")
  endpoint.close()
  await closed
  assert.equal(first.socket.destroyed, true)
})

test("a body one byte over the limit is answered 413 and never reaches the handler", async (t) => {
  const sb = sandbox(t)
  const { calls, port, token } = await serve(t, sb)
  // The overflow is detected only when the last byte is read, so nothing is left unread and no reset races the 413.
  const res = await send(port, "/v1/select", { token, body: Buffer.alloc(MAX_BYTES + 1, "a") })
  assert.equal(res.status, 413)
  assert.equal(res.text, REFUSED("too_large"))
  assert.deepEqual(calls, [])
})

test("a request emitted after close is refused without reading the closed server's address", async (t) => {
  const sb = sandbox(t)
  const listening = []
  const hadOwn = Object.hasOwn(Server.prototype, "listen")
  const originalListen = Server.prototype.listen
  Server.prototype.listen = function listen(...args) {
    listening.push(this)
    return originalListen.apply(this, args)
  }
  t.after(() => {
    if (hadOwn) Server.prototype.listen = originalListen
    else delete Server.prototype.listen
  })
  const endpoint = await startEndpoint(options(sb))
  assert.notEqual(endpoint, null)
  endpoint.close()
  const [server] = listening
  assert.equal(server.address(), null)
  const socket = new Socket()
  t.after(() => socket.destroy())
  const req = new IncomingMessage(socket)
  req.method = "POST"
  req.url = "/v1/select"
  req.headers = { host: "localhost:1" }
  const res = new ServerResponse(req)
  assert.doesNotThrow(() => server.emit("request", req, res))
  assert.equal(res.statusCode, 421)
})

test("a body over the limit is cut off with 413 and never reaches the handler", async (t) => {
  const sb = sandbox(t)
  const { calls, port, token } = await serve(t, sb)
  const body = Buffer.alloc(MAX_BYTES * 128, "a")
  const outcome = await new Promise((resolve) => {
    let sent = false
    const req = httpRequest({ host: "127.0.0.1", port, path: "/v1/select", method: "POST", agent: false, headers: {
      Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, "Content-Type": "application/json",
      "Content-Length": body.length } }, (res) => {
      const chunks = []
      res.on("data", (chunk) => chunks.push(chunk))
      res.on("error", (error) => resolve({ error: error.code, sent }))
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8"), sent }))
    })
    req.on("finish", () => { sent = true })
    req.on("error", (error) => resolve({ error: error.code, sent }))
    req.end(body)
  })
  assert.equal(outcome.sent, false, "the connection closed before the whole body was sent")
  if (outcome.status === undefined) assert.ok(["ECONNRESET", "EPIPE"].includes(outcome.error), outcome.error)
  else {
    assert.equal(outcome.status, 413)
    assert.equal(outcome.text, REFUSED("too_large"))
  }
  assert.deepEqual(calls, [])
})

test("the real launcher reaches the installed endpoint for select and rate", async (t) => {
  const sb = sandbox(t)
  const { endpoint, calls } = await serve(t, sb)
  const env = { PATH: process.env.PATH, OPENCODE_SESSION_ID: SESSION }
  const select = await execFileAsync(endpoint.launcher, [JSON.stringify({ v: 2 })],
    { cwd: sb.directory, env, timeout: 30000 })
  assert.deepEqual(JSON.parse(select.stdout), { answer: "select", request: { v: 2 }, sessionID: SESSION, aborted: false })
  const rate = await execFileAsync(endpoint.launcher, ["rate", JSON.stringify({ v: 2 })],
    { cwd: sb.directory, env, timeout: 30000 })
  assert.deepEqual(JSON.parse(rate.stdout), { answer: "rate", request: { v: 2 }, sessionID: SESSION, aborted: false })
  assert.deepEqual(calls.map((call) => call.name), ["select", "rate"])
})

test("the real launcher reaches the installed endpoint for onboard and council", async (t) => {
  const sb = sandbox(t)
  const { endpoint, calls } = await serve(t, sb)
  const env = { PATH: process.env.PATH, OPENCODE_SESSION_ID: SESSION }
  const onboard = await execFileAsync(endpoint.launcher, ["onboard", JSON.stringify({ v: 2 })],
    { cwd: sb.directory, env, timeout: 30000 })
  assert.deepEqual(JSON.parse(onboard.stdout), { answer: "onboard", request: { v: 2 }, sessionID: SESSION, aborted: false })
  const council = await execFileAsync(endpoint.launcher, ["council", JSON.stringify({ v: 2 })],
    { cwd: sb.directory, env, timeout: 30000 })
  assert.deepEqual(JSON.parse(council.stdout), { answer: "council", request: { v: 2 }, sessionID: SESSION, aborted: false })
  assert.deepEqual(calls.map((call) => call.name), ["onboard", "council"])
})
