// Thin local `agy acp` stdio client and zero-token `agy models` reader for delegated subagent runs.
import { spawn } from "node:child_process"
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { agyEnabled } from "./agy-consent.js"

export const PROVIDER = "agy-acp"
export const RUNNER = "agy_subagent"
export const disabled = () => ({ status: "error", error: "agy_disabled", hint: "/vibe-agy-cli on" })

export function agyLabel(value) {
  if (typeof value !== "string") return ""
  return [...value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim()].slice(0, 100).join("")
}

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
const ENV_ALLOWLIST = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"]
const MODELS_TIMEOUT_MS = 5000
const MODELS_TTL_MS = 10 * 60 * 1000
const MODELS_MAX_BYTES = 256 * 1024
const RPC_INIT_TIMEOUT_MS = 15000
const PROMPT_TIMEOUT_MS = 120 * 60 * 1000
const MAX_SESSIONS = 64
const SESSION_OWNERSHIP = Symbol.for("vibe-workflow.agy-session-ownership.v1")

export function sharedAgySessionMaps() {
  return globalThis[SESSION_OWNERSHIP] ??= new Map()
}

function pruneIdleSessions(sessions) {
  if (sessions.size <= MAX_SESSIONS) return
  const idle = [...sessions].filter(([, session]) => !session.busy && !session.closing)
  for (const [key] of idle.slice(0, Math.max(0, idle.length - MAX_SESSIONS))) sessions.delete(key)
}

const QUOTA_ERROR = /^(?:RESOURCE_EXHAUSTED|quota[ _-](?:exhausted|exceeded)|rate[ _-]limit(?:ed| exceeded)?)\b/i
const UI_HINT = /\b(ui|ux|frontend|front-end|design|layout|component|page|screen|css|tailwind|shadcn|impeccable|creative[- ]?tim|react|next\.?js|style|polish)\b/i

function absolutePath(raw) {
  if (typeof raw !== "string") return ""
  return raw.split(":").filter((entry) => entry && isAbsolute(entry)).join(":")
}

export function cleanEnv(environ = process.env) {
  const env = {}
  for (const key of ENV_ALLOWLIST) {
    const value = environ?.[key]
    if (typeof value === "string" && value) env[key] = value
  }
  env.PATH = absolutePath(env.PATH)
  if (env.TMPDIR && !isAbsolute(env.TMPDIR)) delete env.TMPDIR
  return env
}

export function findAgy(environ = process.env) {
  if (environ && Object.hasOwn(environ, "VCW_TEST_HOME")) return null
  for (const folder of absolutePath(environ?.PATH).split(":")) {
    if (!folder) continue
    const candidate = join(folder, "agy")
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK)
        return candidate
      }
    } catch {}
  }
  return null
}

export function splitAgyModel(id) {
  if (typeof id !== "string" || !id) return null
  const parts = id.split("-")
  const effort = parts.length > 1 && EFFORTS.includes(parts.at(-1)) ? parts.pop() : null
  const base = parts.join("-")
  return base ? { base, effort } : null
}

export function parseModelRef(model, explicitEffort = null) {
  if (explicitEffort !== null && !EFFORTS.includes(explicitEffort)) return null
  if (model === undefined) return { base: null, effort: explicitEffort }
  if (typeof model !== "string") return null
  let raw = model.trim()
  if (raw.startsWith(`${PROVIDER}/`)) raw = raw.slice(PROVIDER.length + 1)
  const [name, tag, extra] = raw.split("#")
  if (extra !== undefined || /[\s/]/.test(name) || (tag !== undefined && !EFFORTS.includes(tag))) return null
  const split = splitAgyModel(name)
  if (!split) return null
  const effort = explicitEffort ?? tag ?? split.effort
  if ((tag && tag !== effort) || (split.effort && split.effort !== effort)) return null
  return { base: split.base, effort }
}

export function groupOf(base) {
  if (typeof base !== "string") return null
  if (base.includes("claude") || base.includes("gpt")) return "claude"
  if (base.includes("gemini")) return "gemini-pro"
  return null
}

export function parseAgyModelsOutput(stdout) {
  if (typeof stdout !== "string" || !stdout) return []
  const groups = new Map()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const [id, rawName] = line.split("\t")
    if (!id || /[\s#/]/.test(id) || id.length > 256) continue
    const split = splitAgyModel(id)
    if (!split) continue
    const display = (rawName ?? "").replace(/\s*\([^()]*\)\s*$/, "").trim() || split.base
    let entry = groups.get(split.base)
    if (!entry) {
      entry = { provider: PROVIDER, id: split.base, model: split.base, name: display, family: null, variants: new Set(), context: null, released: null }
      groups.set(split.base, entry)
    }
    if (split.effort) entry.variants.add(split.effort)
  }
  return [...groups.values()].map((entry) => ({
    ...entry,
    variants: EFFORTS.filter((effort) => entry.variants.has(effort)),
  }))
}

export function createAgyModels({ env = process.env, enabled = () => agyEnabled(env), command = null,
  ttlMs = MODELS_TTL_MS, timeoutMs = MODELS_TIMEOUT_MS, now = Date.now } = {}) {
  let cached = null
  let expiresAt = 0
  let inflight = null
  let cancel = null

  function readOnce() {
    const cmd = command ?? (() => {
      const bin = findAgy(env)
      return bin ? [bin, "models"] : null
    })()
    if (!cmd || !cmd.length) return Promise.resolve([])
    return new Promise((resolve) => {
      let child, timer, size = 0, settled = false
      const chunks = []
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        cancel = null
        resolve(value)
      }
      const stop = () => {
        if (settled) return
        // A descendant can hold stdout open after the CLI exits.
        if (child.pid) try { process.kill(-child.pid, "SIGKILL") } catch {}
        child.stdout.destroy()
        finish([])
      }
      try {
        child = spawn(cmd[0], cmd.slice(1), { cwd: "/", env: cleanEnv(env), detached: true, stdio: ["ignore", "pipe", "ignore"] })
      } catch { finish([]); return }
      cancel = stop
      timer = setTimeout(stop, timeoutMs)
      timer.unref?.()
      child.stdout.on("data", (chunk) => {
        size += chunk.length
        if (size > MODELS_MAX_BYTES) stop()
        else chunks.push(chunk)
      })
      child.on("error", stop)
      child.stdout.on("error", stop)
      child.on("close", (code) => {
        if (settled || code !== 0) return finish([])
        finish(parseAgyModelsOutput(Buffer.concat(chunks).toString("utf8")))
      })
    })
  }

  return {
    snapshotModel(modelRef) {
      const parsed = parseModelRef(modelRef)
      if (!parsed?.base) return
      const { base: id, effort } = parsed
      const family = id.split("-")[0]
      const cli = family === "gemini" ? "Google Antigravity CLI" : "AGY"
      const lab = { __proto__: null, claude: "Anthropic", gpt: "OpenAI" }[family]
      const name = cached?.find(model => model.id === id)?.name
      return { cli, lab, name, providerID: PROVIDER, id, variant: effort }
    },
    async list() {
      if (!enabled()) return []
      if (cached !== null && now() < expiresAt) return cached
      if (!inflight) {
        const request = readOnce().then((items) => {
          if (inflight !== request || !enabled()) return []
          cached = items
          expiresAt = now() + (items.length ? ttlMs : Math.min(ttlMs, 30_000))
          return items
        }).finally(() => { if (inflight === request) inflight = null })
        inflight = request
      }
      return inflight
    },
    clear() { cancel?.(); inflight = null; cached = null; expiresAt = 0 },
  }
}

function selectOption(options, wantedKinds) {
  if (!Array.isArray(options)) return null
  for (const kind of wantedKinds) {
    const hit = options.find((opt) => opt?.kind === kind && typeof opt.optionId === "string")
    if (hit) return hit.optionId
  }
  return null
}

const TOOL_NAMES = new Map([
  ["read_file", "read"], ["view_file", "read"], ["list_dir", "read"], ["list_directory", "read"],
  ["edit_file", "edit"], ["write_file", "edit"], ["write_to_file", "edit"], ["replace_file_content", "edit"],
  ["delete_file", "delete"], ["move_file", "move"], ["rename_file", "move"],
  ["grep_search", "grep"], ["grep", "grep"], ["find_by_name", "glob"], ["glob", "glob"],
  ["run_command", "shell"], ["run_shell_command", "shell"], ["shell", "shell"],
  ["search_web", "websearch"], ["web_search", "websearch"], ["websearch", "websearch"],
  ["read_url_content", "webfetch"], ["web_fetch", "webfetch"], ["webfetch", "webfetch"],
])

function operationOf(tool) {
  const named = TOOL_NAMES.get(tool?.name)
  const kind = tool?.kind
  if (!kind || kind === "other" || kind === "tool") return named ?? "unknown"
  if (kind === "search") return named ?? "grep"
  if (kind === "fetch") return named ?? "webfetch"
  if (kind === "execute") return "shell"
  if (kind === "write") return "edit"
  return ["read", "edit", "move", "delete", "grep", "glob", "webfetch", "websearch", "shell"].includes(kind)
    ? kind : "unknown"
}

function validString(value) {
  return typeof value === "string" && value.trim() && !value.includes("\0")
}

function toolPaths(toolCall, operation) {
  const paths = []
  if (toolCall?.locations != null && !Array.isArray(toolCall.locations)) return null
  for (const loc of toolCall?.locations ?? []) {
    paths.push(typeof loc === "string" ? loc : loc?.path)
  }
  const input = toolCall?.rawInput
  if (operation === "move") {
    // Locations are hints, not proof of both endpoints.
    const pair = [["source", "destination"], ["from", "to"], ["oldPath", "newPath"], ["SourcePath", "DestinationPath"], ["Source", "Destination"]]
      .find(keys => keys.every(key => typeof input?.[key] === "string"))
    if (!pair || Object.keys(input).some(k => !pair.includes(k) && !(/^description$/i.test(k) && typeof input[k] === "string"))) return null
    paths.push(input[pair[0]], input[pair[1]])
  } else if (typeof input === "string") paths.push(input)
  else for (const [key, value] of Object.entries(input ?? {})) {
    if (/^(?:(?:absolute|target|search|directory|file)?_?(?:paths?|files?)|dir|directory|search_?directory|cwd|workdir|working_?directory)$/i.test(key)) {
      if (Array.isArray(value) && !value.length) return null
      for (const path of Array.isArray(value) ? value : [value]) paths.push(path)
    } else if (key === "Edits") {
      if (operation !== "edit" || !validString(input.Path) || !Array.isArray(value) || !value.length ||
          !value.every(e => typeof e?.Target === "string" && typeof e.Replacement === "string" && Object.keys(e).length === 2)) return null
    } else if (key === "Target" || key === "Replacement") {
      if (operation !== "edit" || !validString(input.Path) || input.Edits !== undefined ||
          typeof input.Target !== "string" || typeof input.Replacement !== "string") return null
    } else if (!/^(?:content|codecontent|filecontent|targetcontent|replacementcontent|startline|endline|byteoffset|bytelimit|offset|limit|query|pattern|description|toolsummary|allowmultiple|overwrite|append|isartifact|ignorecase|isregex|matchperline|maxdepth|type|recursive)$/i.test(key)
               || typeof value === "object") return null
  }
  return paths.every(validString) ? paths : null
}

function inside(root, path) {
  const local = relative(root, path)
  return local !== ".." && !local.startsWith("../")
}

function oneField(input, pattern) {
  const fields = Object.keys(input ?? {}).filter(k => pattern.test(k))
  return fields.length === 1 ? input[fields[0]] : undefined
}

// AGY controls execution timing. Only the command and its locations are permission resources.
function shellMetadata(key, value) {
  if (/^(description|toolsummary)$/i.test(key)) return typeof value === "string"
  if (/^(blocking|safetoautorun|isdaemon|runpersistent)$/i.test(key)) return typeof value === "boolean"
  // AGY retries a sandbox-blocked command with BypassSandbox. A native subagent has no sandbox, so the shell rule decides.
  if (/^bypasssandbox$/i.test(key)) return typeof value === "boolean"
  if (!Number.isFinite(value)) return false
  return /^(timeout|waitmsbeforeasync)$/i.test(key) ||
    /^[a-z_]*(timeout|wait|delay|duration|interval|deadline)_?(ms|milliseconds|seconds|minutes)$/i.test(key)
}

// Resolve existing ancestors even for new files. A dangling link is not a missing file. `..` after a link leaves its
// target, as the file system does. A component below a non-directory is taken as written, and the access itself then
// fails, as it would for a native tool. Every later component is still resolved, so `..` back out of a file cannot
// skip a link.
function targetPaths(cwd, path) {
  if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1)
  let actual = isAbsolute(path) ? "/" : realpathSync(cwd)
  for (const part of path.split("/")) {
    if (!part || part === ".") continue
    if (part === "..") {
      actual = dirname(actual)
      continue
    }
    const next = join(actual, part)
    let info
    try { info = lstatSync(next, { throwIfNoEntry: false }) } catch (error) {
      if (error.code !== "ENOTDIR") throw error
    }
    actual = info?.isSymbolicLink() ? realpathSync(next) : next
  }
  const named = resolve(cwd, path)
  return [...new Set([named, actual])]
}

function isDirectory(path) {
  try { return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true } catch { return false }
}

// What native "Allow always" saves for a web URL (OpenCode's Permission.site): its site, or only the URL itself.
function site(url) {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\?#]|$)/i.exec(url)?.[0]
  if (origin) return [origin, `${origin}/*`]
  return /[*?]/.test(url) ? [] : [url]
}

// Match OpenCode FileAccess: ask about the directory, offer to remember its enclosing project.
function externalScope(directory) {
  for (let root = directory; ; root = dirname(root)) {
    if (existsSync(join(root, ".git")) || existsSync(join(root, ".hg"))) return join(root, "*")
    if (dirname(root) === root) return join(directory, "*")
  }
}

export function hostChecks(toolCall, directory, cwd, worktree) {
  const operation = operationOf(toolCall)
  const invalid = { operation, error: "agy_permission_invalid" }
  if (operation === "unknown") return { operation, error: "agy_permission_unsupported" }
  const { kind, name, rawInput: input } = toolCall
  if ((TOOL_NAMES.has(name) && TOOL_NAMES.get(name) !== operation) ||
      (kind === "search" && !["glob", "grep", "websearch"].includes(operation)) ||
      (kind === "fetch" && operation !== "webfetch") || Array.isArray(input) ||
      (input != null && typeof input !== "object" && typeof input !== "string")) return invalid
  const search = operation === "grep" || operation === "glob"
  const shell = operation === "shell"
  const action = ["delete", "move"].includes(operation) ? "edit" : operation
  const external = new Set()
  const resources = new Set()
  const paths = []
  let commandDirectory
  if (operation === "websearch" || operation === "webfetch") {
    const field = operation === "websearch" ? /^query$/i : /^url$/i
    const value = typeof input === "string" ? input : oneField(input, field)
    if (!validString(value) || (typeof input !== "string" && Object.keys(input).some(k =>
      !field.test(k) && !(k === "Description" && typeof input[k] === "string")))) return invalid
    if (operation === "webfetch") {
      try { if (!/^https?:$/.test(new URL(value).protocol)) return invalid } catch { return invalid }
    }
    resources.add(value)
  } else if (shell) {
    const commandField = /^(commandline|command)$/i
    const command = oneField(input, commandField)
    if (!validString(command)) return invalid
    resources.add(command)
    for (const [key, value] of Object.entries(input)) {
      if (/^(cwd|working_?directory|workdir)$/i.test(key)) paths.push(value)
      else if (!commandField.test(key) && !shellMetadata(key, value)) return invalid
    }
    if (paths.length > 1 || !paths.every(validString)) return invalid
    commandDirectory = paths[0]
    const locations = toolPaths({ locations: toolCall.locations }, operation)
    if (!locations) return invalid
    paths.push(...locations)
  } else {
    const files = toolPaths(toolCall, operation)
    if (!files) return invalid
    paths.push(...files)
    if (search) {
      const pattern = oneField(input, /^(query|pattern)$/i)
      if (!validString(pattern)) return invalid
      if (operation === "glob" && (isAbsolute(pattern) || pattern.startsWith("~/") || pattern.split("/").includes(".."))) {
        const prefix = pattern.split(/[*?{[]/, 1)[0]
        if (pattern.slice(prefix.length).split("/").includes("..")) return invalid
        const base = prefix.endsWith("/") || prefix.split("/").at(-1) === ".." ? prefix : dirname(prefix)
        if (isAbsolute(base) || base.startsWith("~/") || base === "~") paths.push(base)
        else if (paths.length) paths.push(...paths.map(root => `${root}/${base}`))
        else paths.push(base)
      }
      resources.add(pattern)
    } else if (!paths.length) return invalid
  }
  const targets = []
  try {
    const root = realpathSync(directory)
    const project = worktree && isAbsolute(worktree) ? resolve(worktree) : "/"
    for (const path of paths) {
      const resolved = targetPaths(cwd, path)
      if (!resolved) return invalid
      for (const target of resolved) {
        targets.push(target)
        const local = inside(directory, target) ? directory : inside(root, target) ? root : null
        const internal = local || (project !== "/" && inside(project, target))
        if (!internal) {
          const folder = path === commandDirectory || operation === "glob" || isDirectory(target)
          external.add(folder ? target : dirname(target))
        }
        if (!search && !shell) resources.add(internal ? relative(local ?? directory, target) || "." : target)
      }
    }
  } catch {
    return invalid
  }
  if (operation === "move" && resources.size < 2) return invalid
  const checks = []
  if (external.size) checks.push({ action: "external_directory", resources: [...external].map(dir => join(dir, "*")),
    save: [...external].map(externalScope) })
  // Only OpenCode's native shell scanner can propose a command prefix. A fetch proposes its site, as natively.
  const save = shell ? null : operation === "webfetch" ? site([...resources][0]) : ["*"]
  checks.push({ action, resources: [...resources], ...(save?.length && { save }) })
  return { operation, checks, targets }
}

function extractChunkText(update, expected = "agent_message_chunk") {
  if (!update || typeof update !== "object") return ""
  const kind = update.sessionUpdate ?? update.type
  if (kind !== expected) return ""
  const content = update.content
  if (typeof content === "string") return content
  if (content && typeof content === "object" && !Array.isArray(content)) {
    return content.type === "text" && typeof content.text === "string" ? content.text : ""
  }
  if (Array.isArray(content)) {
    return content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("")
  }
  return ""
}

function quotaFailure(error) {
  const data = error.data
  if (error.code !== 429 && data?.code !== 429 && data?.status !== "RESOURCE_EXHAUSTED"
      && !(typeof error.message === "string" && QUOTA_ERROR.test(error.message))) return null
  const seconds = data?.retry_after_seconds ?? data?.retryAfterSeconds
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8 * 86400 ? { retry_after_seconds: seconds } : {}
}

function abortReason(signal) {
  return signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled"
}

async function waitForClose(closing, signal) {
  if (!closing || signal?.aborted) return
  if (!signal) return closing
  let cancel
  const cancelled = new Promise((resolve) => {
    cancel = resolve
    signal.addEventListener("abort", cancel, { once: true })
  })
  try { await Promise.race([closing, cancelled]) }
  finally { signal.removeEventListener("abort", cancel) }
}

// An approval identifies the operation, never its outcome. Keep paths only for
// this prompt; load/resume can reuse an earlier toolCallId.
function editEvidence(sink) {
  const pending = new Map()
  return {
    permission(call, allowed) {
      const id = call?.toolCallId
      if (!validString(id)) return
      if (!allowed || pending.has(id)) { pending.delete(id); return }
      if (pending.size >= 128 || operationOf(call) !== "edit") return
      const paths = toolPaths(call, "edit")
      if (paths?.length && paths.every(path => path === paths[0])) pending.set(id, paths[0])
    },
    update(call) {
      const id = call.toolCallId, path = pending.get(id)
      if (!path) return
      const paths = toolPaths(call, "edit")
      if ((call.kind && operationOf(call) !== "edit") || (call.name && TOOL_NAMES.get(call.name) !== "edit") ||
          !paths || paths.some(item => item !== path) ||
          call.status === "failed") {
        pending.delete(id)
        return
      }
      if (call.status !== "completed") return
      pending.delete(id)
      sink.edit(id, [path])
    },
    finish: () => sink.finish(),
  }
}

function createWorker({ cmd, env, enabled, readOnly, initTimeoutMs, onPermission }) {
  let child = null
  let ready = null
  let nextId = 1
  let closed = false
  const pending = new Map()
  const listeners = new Map()

  function failAll(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    for (const entry of pending.values()) {
      entry.cleanup()
      entry.reject(err)
    }
    pending.clear()
    listeners.clear()
    child = null
    ready = null
  }

  function writeMessage(payload) {
    if (!child?.stdin?.writable) throw new Error("agy_acp_unavailable")
    child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  function notify(method, params) {
    try { writeMessage({ jsonrpc: "2.0", method, params }) } catch {}
  }

  function request(method, params, timeoutMs, signal, onSent) {
    return new Promise((resolve, reject) => {
      // Recheck after each awaited setup step, but always allow cleanup of an existing turn.
      if (method !== "session/close" && !enabled()) return reject(new Error("agy_disabled"))
      if (closed || !child?.stdin?.writable) return reject(new Error("agy_acp_unavailable"))
      const id = nextId++
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", cancel)
        pending.delete(id)
      }
      const cancel = () => {
        cleanup()
        if (method !== "session/prompt") return reject(new Error(`agy_acp_timeout:${method}`))
        notify("session/cancel", { sessionId: params.sessionId })
        // A late update from an unacknowledged turn must not reach a later prompt.
        listeners.get(params.sessionId)?.retire()
        listeners.delete(params.sessionId)
        resolve({ stopReason: signal?.aborted ? abortReason(signal) : "timeout" })
      }
      const timer = setTimeout(cancel, timeoutMs)
      timer.unref?.()
      if (signal?.aborted) return cancel()
      signal?.addEventListener("abort", cancel, { once: true })
      pending.set(id, { resolve, reject, cleanup })
      try {
        writeMessage({ jsonrpc: "2.0", id, method, params })
      } catch (err) {
        cleanup()
        return reject(err)
      }
      // A notice failure must never reject a prompt that is already running.
      try { onSent?.() } catch {}
    })
  }

  async function handleServerRequest(msg) {
    const { id, method, params } = msg
    if (method === "session/request_permission") {
      try {
        const sessionId = params?.sessionId
        const turn = listeners.get(sessionId)
        const proc = child
        let allowed = false
        if (turn) {
          turn.workStarted = true
          try {
            const result = await onPermission({ ...turn.context, toolCall: params?.toolCall,
              active: () => listeners.get(sessionId) === turn && proc === child })
            allowed = result === true
            if (!allowed) turn.permissionError ??= typeof result === "string" ? result : "agy_permission_denied"
          } catch {
            turn.permissionError ??= "agy_permission_denied"
          }
          if (!allowed) {
            turn.operation ??= operationOf(params?.toolCall)
            turn.hasAnswer = false
          }
        }
        if (proc !== child) return
        // Never fall back to allow_always so per-call checks cannot be bypassed later in the session.
        const authorized = allowed && listeners.get(sessionId) === turn
        const optionId = selectOption(params?.options, authorized
          ? ["allow_once"] : ["reject_once", "reject_always"])
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } },
        })
        try { turn?.evidence?.permission(params.toolCall, authorized && Boolean(optionId)) } catch {}
      } catch {
        try { writeMessage({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } }) } catch {}
      }
      return
    }
    try {
      writeMessage({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported client method: ${method}` } })
    } catch {}
  }

  function handleLine(line) {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (!msg || typeof msg !== "object") return
    if (typeof msg.method === "string" && msg.id !== undefined) {
      void handleServerRequest(msg)
      return
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id)
      entry.cleanup()
      if (msg.error) {
        const err = new Error("agy_acp_error")
        err.quota = quotaFailure(msg.error)
        err.expired = msg.error.data?.code === "ACCESS_TOKEN_EXPIRED" ||
          (typeof msg.error.message === "string" && /^(?:access token|provider access|subscription) (?:has )?expired\b/i.test(msg.error.message))
        entry.reject(err)
      } else {
        entry.resolve(msg.result)
      }
      return
    }
    if (msg.method === "session/update" && typeof msg.params?.sessionId === "string") {
      const turn = listeners.get(msg.params.sessionId)
      if (turn) {
        const update = msg.params.update
        const kind = update?.sessionUpdate ?? update?.type
        if (["tool_call", "tool_call_update", "agent_message_chunk", "agent_thought_chunk"].includes(kind)) {
          turn.workStarted = true
        }
        turn.update(update)
      }
    }
  }

  function ensureReady() {
    if (closed) return Promise.reject(new Error("agy_acp_closed"))
    if (ready) return ready
    ready = (async () => {
      if (!enabled()) throw new Error("agy_disabled")
      const args = [...cmd.slice(1), ...(readOnly ? ["--sandbox"] : [])]
      const proc = spawn(cmd[0], args, { cwd: "/", env: cleanEnv(env), detached: true, stdio: ["pipe", "pipe", "ignore"] })
      child = proc
      let fragments = []
      proc.stdin.on("error", () => {})
      proc.stdout.setEncoding("utf8")
      proc.stdout.on("data", (chunk) => {
        if (proc !== child) return
        const lines = chunk.split("\n")
        fragments.push(lines[0])
        if (lines.length === 1) return
        let first
        try {
          first = fragments.join("")
        } catch {
          fragments = []
          stop()
          proc.stdout.destroy()
          failAll(new Error("agy_acp_unrepresentable_output"))
          return
        }
        fragments = [lines.at(-1)]
        handleLine(first)
        for (const line of lines.slice(1, -1)) handleLine(line)
      })
      proc.on("error", (err) => { if (proc === child) failAll(err) })
      proc.on("close", () => { if (proc === child) failAll(new Error("agy_acp_exited")) })
      await request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "vibe-workflow", version: "1" },
      }, initTimeoutMs)
    })().catch((err) => {
      stop()
      failAll(err)
      throw err
    })
    return ready
  }

  function stop() {
    const proc = child
    child = null
    ready = null
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
    try { proc.stdin?.end() } catch {}
    if (!proc.pid) return
    try { process.kill(-proc.pid, "SIGTERM") } catch {}
    const killTimer = setTimeout(() => { try { process.kill(-proc.pid, "SIGKILL") } catch {} }, 2000)
    killTimer.unref?.()
  }

  return {
    ensureReady, pid: () => child?.pid ?? null,
    request,
    listen(sessionId, context, update, retire) {
      const turn = { context, update, retire, workStarted: false }
      listeners.set(sessionId, turn)
      turn.unlisten = () => { if (listeners.get(sessionId) === turn) listeners.delete(sessionId) }
      return turn
    },
    close() {
      closed = true
      stop()
      failAll(new Error("agy_acp_closed"))
    },
  }
}

export function createAgySubagent({
  env = process.env,
  enabled = () => agyEnabled(env),
  command = null,
  initTimeoutMs = RPC_INIT_TIMEOUT_MS,
  promptTimeoutMs = PROMPT_TIMEOUT_MS,
  permission = null,
  onQuotaError = null,
  primaryNote = null,
  creativeTimNote = null,
  sessionMaps = new Map(),
} = {}) {
  const workers = new Map() // readOnly boolean -> worker
  const pendingCloses = new Set()
  let closed = false

  function resolveCommand() {
    if (command) return command
    const bin = findAgy(env)
    return bin ? [bin, "acp", "--stdio", "--process-per-session"] : null
  }

  function workerFor(readOnly) {
    const existing = workers.get(readOnly)
    if (existing) return existing
    const cmd = resolveCommand()
    if (!cmd) return null
    const worker = createWorker({
      cmd,
      env,
      enabled,
      readOnly,
      initTimeoutMs,
      onPermission: async (request) => {
        if (typeof permission !== "function") return "agy_permission_unavailable"
        const decision = await permission(request)
        return request.active() && decision
      },
    })
    workers.set(readOnly, worker)
    return worker
  }

  async function run(input, context = {}) {
    if (!enabled()) return disabled()
    if (closed) return { status: "error", error: "agy_acp_closed" }
    if (context.signal?.aborted) return { status: "cancelled", stop_reason: abortReason(context.signal) }
    const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : ""
    if (!prompt || Buffer.byteLength(prompt) > 65536) return { status: "error", error: "invalid_prompt" }
    const hasCwd = input?.cwd !== undefined && input?.cwd !== null
    let cwd = hasCwd ? input.cwd : context.directory
    if (typeof cwd !== "string" || !isAbsolute(cwd)) {
      return { status: "error", error: "invalid_cwd" }
    }
    if (hasCwd) {
      try {
        cwd = realpathSync(cwd)
        if (!inside(realpathSync(context.directory), cwd) || !statSync(cwd).isDirectory()) {
          return { status: "error", error: "invalid_cwd" }
        }
      } catch { return { status: "error", error: "invalid_cwd" } }
    }
    const readOnly = input?.read_only === true
    const parsed = parseModelRef(input?.model, input?.effort ?? null)
    if (!parsed) return { status: "error", error: "invalid_model" }
    const { base, effort } = parsed
    const modelRef = base ? `${PROVIDER}/${base}${effort ? `#${effort}` : ""}` : null
    const worker = workerFor(readOnly)
    if (!worker) return { status: "unavailable", error: "agy_unavailable", model_ref: modelRef }

    let sessions = sessionMaps.get(readOnly)
    if (!sessions) sessionMaps.set(readOnly, sessions = new Map())
    const ownerScope = context.ownerScope ?? null
    let sessionId = typeof input?.session_id === "string" && input.session_id.trim() ? input.session_id.trim() : null
    // A Desktop snapshot is a reference to a turn, never an ACP session to load.
    if (context.childID !== undefined) {
      sessionId = [...sessions].find(([, record]) => record.childID === context.childID)?.[0]
      if (!sessionId) return { status: "error", error: "invalid_session" }
    }
    const resumed = !!sessionId
    const parent = typeof context.sessionID === "string" ? context.sessionID.trim() : ""
    let session = sessions.get(sessionId)
    if (sessionId) {
      if (!parent || session?.parent !== parent || session.ownerScope !== ownerScope || session.cwd !== cwd) {
        return { status: "error", error: "invalid_session" }
      }
      if (session.busy) return { status: "error", error: "session_busy" }
      session.busy = true
    }
    const retire = () => {
      if (session && sessions.get(sessionId) === session) sessions.delete(sessionId)
    }
    const restartLost = () => (retire(), { status: "error", error: "agy_restart_lost", session_id: sessionId, model_ref: modelRef })
    let effectivePrompt = prompt
    if (readOnly) {
      effectivePrompt = "Read-only task. Use the supplied context first. Return the requested result directly, " +
        "without progress updates. If blocked, explain what you could not verify.\n\n" + prompt
    } else if (!sessionId) {
      const notes = []
      if (typeof primaryNote === "function") {
        try {
          const note = await primaryNote(context.sessionID, cwd)
          if (note) notes.push(note)
        } catch {}
      }
      if (typeof creativeTimNote === "function" && UI_HINT.test(prompt)) {
        try {
          const note = await creativeTimNote()
          if (note) notes.push(note)
        } catch {}
      }
      if (notes.length) effectivePrompt = `${notes.join("\n\n")}\n\n${prompt}`
    }

    let turn, history, opened = false
    const signal = context.signal
    const setupRequest = (method, params, onSent) => {
      signal?.throwIfAborted()
      return worker.request(method, params, initTimeoutMs, undefined, onSent)
    }
    try {
      // The old generation still owns any release of this ACP session.
      await waitForClose(session?.closing, signal)
      signal?.throwIfAborted()
      await worker.ensureReady()
      if (sessionId) {
        // Replayed user prompts prove history; bare slash modes do not. Only a JSON-RPC answer to the load means it is lost; transport failures keep the session owned.
        let replayed = 0
        if (context.requireHistory) {
          history = worker.listen(sessionId, context, (update) => {
            const text = extractChunkText(update, "user_message_chunk").trim()
            if (text && !/^\/\w+$/.test(text)) replayed++
          }, () => {})
        }
        const loaded = await setupRequest("session/load", { sessionId, cwd, mcpServers: [] }, () => { opened = true })
          .then(() => true, (error) => {
            if (!history || signal?.aborted || error?.message !== "agy_acp_error" || error.expired || error.quota) throw error
            return false
          })
        history?.unlisten()
        history = null
        if (!loaded || (context.requireHistory && !replayed)) return restartLost()
      } else {
        const created = await setupRequest("session/new", { cwd, mcpServers: [] })
        sessionId = created?.sessionId
        if (typeof sessionId !== "string" || !sessionId) throw new Error("agy_acp_session_failed")
        if (sessions.has(sessionId)) throw new Error("agy_acp_session_conflict")
        session = { parent, ownerScope, cwd, busy: true }
        opened = true
        sessions.set(sessionId, session)
      }
      if (base) {
        await setupRequest("session/set_config_option", { sessionId, configId: "model", value: base })
      }
      if (effort) {
        await setupRequest("session/set_config_option", { sessionId, configId: "thought_level", value: effort })
      }
      await setupRequest("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: readOnly || context.planMode === true ? "plan" : "default",
      })

      signal?.throwIfAborted()
      const chunks = []
      turn = worker.listen(sessionId, { ...context, cwd, sessionID: parent }, (update) => {
        // AGY can end a turn right after a denied command, leaving only a progress message.
        const kind = update?.sessionUpdate ?? update?.type
        if (kind === "tool_call" || kind === "tool_call_update") {
          try { turn.evidence?.update(update) } catch {}
        }
        if (readOnly && (kind === "tool_call" || kind === "tool_call_update") && update.status === "failed") {
          turn.hasAnswer = false
        }
        const text = extractChunkText(update)
        if (!text) return
        chunks.push(text)
        if (text.trim()) turn.hasAnswer = true
      }, retire)
      try {
        const result = await worker.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: effectivePrompt }],
        }, promptTimeoutMs, signal, () => {
          if (!readOnly) {
            try {
              const sink = context.beginEvidence?.(cwd)
              if (sink) turn.evidence = editEvidence(sink)
            } catch {}
          }
          session.description = agyLabel(input.description) || session.description || "Delegated task"
          // A legacy resume may dispatch while this turn's Desktop import is pending.
          const pending = Symbol()
          if (context.nativeLaunch) session.childID = pending
          else delete session.childID
          context.onDispatch?.(resumed, session.description, childID => {
            if (session.childID !== pending || sessions.get(sessionId) !== session) return false
            if (childID) session.childID = childID
            else delete session.childID
            return Boolean(childID)
          })
          context.onStarted?.({ sessionId, modelRef, worker: { pid: worker.pid() } })
        })
        const stopReason = signal?.aborted ? abortReason(signal) : result?.stopReason
        if (signal?.aborted) retire()
        const cancelled = stopReason === "cancelled" || stopReason === "timeout"
        if (!cancelled && (!turn.hasAnswer || stopReason !== "end_turn")) {
          const error = stopReason !== "end_turn" ? "agy_incomplete_reply" : turn.permissionError ?? "agy_no_final_reply"
          return { status: "error", session_id: sessionId, model_ref: modelRef, stop_reason: stopReason,
            error,
            ...(error === turn.permissionError && { operation: turn.operation }) }
        }
        return {
          status: cancelled ? "cancelled" : "completed",
          session_id: sessionId,
          model_ref: modelRef,
          stop_reason: stopReason,
          reply: chunks.join(""),
        }
      } finally {
        turn.unlisten()
        try { await turn.evidence?.finish() } catch {}
      }
    } catch (error) {
      if (signal?.aborted) {
        if (turn || !resumed) retire()
        return { status: "cancelled", stop_reason: abortReason(signal), session_id: sessionId, model_ref: modelRef }
      }
      if (error?.message === "agy_disabled") return disabled()
      const workStarted = turn?.workStarted ?? false
      if (error?.expired) {
        return { status: "error", work_started: workStarted, session_id: sessionId, model_ref: modelRef,
          error: workStarted ? "agy_access_interrupted" : "agy_access_expired" }
      }
      if (error?.quota) {
        const group = groupOf(base)
        if (typeof onQuotaError === "function") {
          try { await onQuotaError({ group, model: base, ...error.quota }) } catch {}
        }
        return { status: workStarted ? "error" : "quota_exhausted", work_started: workStarted,
          session_id: sessionId, model_ref: modelRef, error: workStarted ? "agy_quota_interrupted" : "quota_exhausted" }
      }
      const code = error?.message?.startsWith("agy_acp_") ? error.message : "agy_acp_failed"
      return { status: "error", session_id: sessionId, model_ref: modelRef, error: code }
    } finally {
      history?.unlisten()
      if (session) {
        if (opened) {
          // The next turn can claim the record now, but cannot load it until release settles.
          const closing = worker.request("session/close", { sessionId }, initTimeoutMs).catch(() => {})
          session.closing = closing
          pendingCloses.add(closing)
          void closing.then(() => {
            pendingCloses.delete(closing)
            if (session.closing === closing) session.closing = undefined
            pruneIdleSessions(sessions)
          })
        }
        session.busy = false
        pruneIdleSessions(sessions)
      }
    }
  }

  // Registers an idle session that a previous process owned; the next resume still checks parent, scope and cwd.
  function adopt(sessionId, { parent, ownerScope = null, cwd, readOnly = false } = {}) {
    if (closed || typeof sessionId !== "string" || !sessionId) return false
    let sessions = sessionMaps.get(readOnly === true)
    if (!sessions) sessionMaps.set(readOnly === true, sessions = new Map())
    if (sessions.has(sessionId)) return false
    sessions.set(sessionId, { parent, ownerScope, cwd, busy: false })
    return true
  }

  function close() {
    closed = true
    for (const worker of workers.values()) worker.close()
    workers.clear()
  }

  return {
    run, close, adopt,
    // The plugin calls this after its admitted runs return.
    async drain() {
      closed = true
      await Promise.all(pendingCloses)
      close()
    },
  }
}
