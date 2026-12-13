// Thin local `agy acp` stdio client and zero-token `agy models` reader for delegated subagent runs.
import { spawn } from "node:child_process"
import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path"
import { agyEnabled } from "./agy-consent.js"

export const PROVIDER = "agy-acp"
export const RUNNER = "agy_subagent"
export const disabled = () => ({ status: "error", error: "agy_disabled", hint: "/vibe-agy-cli on" })

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
const ENV_ALLOWLIST = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"]
const MODELS_TIMEOUT_MS = 5000
const MODELS_TTL_MS = 10 * 60 * 1000
const MODELS_MAX_BYTES = 256 * 1024
const RPC_INIT_TIMEOUT_MS = 15000
const PROMPT_TIMEOUT_MS = 120 * 60 * 1000
const MAX_LINE_BYTES = 1024 * 1024
const MAX_REPLY_BYTES = 256 * 1024
const MAX_SESSIONS = 64

const READ_ONLY_ALLOW_KIND = /^(?:read|search|grep|find|list|glob|view|inspect|fetch_docs)$/i
const READ_ONLY_ALLOW_NAME = /^(?:read_file|view_file|view_file_outline|view_code_item|list_dir|find_by_name|grep_search|glob|search|ls|stat)$/i
const READ_ONLY_DENY_TOKEN = /^(?:edit|write|delete|remove|patch|create|execute|exec|run|shell|bash|terminal|subagent|agent|move|rename|replace|append|mkdir|rmdir|chmod|chown|install|deploy|push|commit|merge|curl|wget|fetch|http|browser|web|url)$/i
const SENSITIVE_PATH = /(?:^|[\\/\s"'=:])(?:\.env(?:\.[^\\/\s"']*)?|\.ssh|\.aws|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|[^\\/\s"']*\.(?:pem|key|p12|pfx)|\.git[\\/]config)(?=$|[\\/\s"'])/i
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
      const lab = { __proto__: null, gemini: "Google", claude: "Anthropic", gpt: "OpenAI" }[id.split("-")[0]]
      const name = cached?.find(model => model.id === id)?.name
      return { cli: "AGY", lab, name, providerID: PROVIDER, id, variant: effort }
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
  if (/^bypasssandbox$/i.test(key)) return value === false
  if (!Number.isFinite(value)) return false
  return /^(timeout|waitmsbeforeasync)$/i.test(key) ||
    /^[a-z_]*(timeout|wait|delay|duration|interval|deadline)_?(ms|milliseconds|seconds|minutes)$/i.test(key)
}

// Resolve existing ancestors even for new files. A dangling link is not a missing file.
function targetPaths(cwd, path) {
  if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1)
  let actual = isAbsolute(path) ? "/" : realpathSync(cwd)
  let linked = false
  for (const part of path.split("/")) {
    if (!part || part === ".") continue
    if (linked && part === "..") return null
    const next = join(actual, part)
    const info = lstatSync(next, { throwIfNoEntry: false })
    if (info?.isSymbolicLink()) {
      linked = true
      actual = realpathSync(next)
    } else actual = next
  }
  const named = resolve(cwd, path)
  return [...new Set([named, actual])]
}

// Match OpenCode FileAccess: ask about the directory, offer to remember its enclosing project.
function externalScope(directory) {
  for (let root = directory; ; root = dirname(root)) {
    if (existsSync(join(root, ".git")) || existsSync(join(root, ".hg"))) return join(root, "*")
    if (dirname(root) === root) return join(directory, "*")
  }
}

export function hostChecks(toolCall, directory, cwd, worktree, readOnly = false) {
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
        if (readOnly && (!local || SENSITIVE_PATH.test(target))) {
          return { operation, error: "agy_permission_read_only" }
        }
        const internal = local || (project !== "/" && inside(project, target))
        if (!internal) {
          const folder = path === commandDirectory || operation === "glob" || statSync(target, { throwIfNoEntry: false })?.isDirectory()
          external.add(folder ? target : dirname(target))
        }
        if (!search && !shell) resources.add(internal ? relative(local ?? directory, target) || "." : target)
      }
    }
  } catch { return invalid }
  if (operation === "move" && resources.size < 2) return invalid
  const checks = []
  if (external.size) checks.push({ action: "external_directory", resources: [...external].map(dir => join(dir, "*")),
    save: [...external].map(externalScope) })
  // Only OpenCode's native shell scanner can propose a command prefix.
  checks.push({ action, resources: [...resources], ...(!shell && { save: ["*"] }) })
  return { operation, checks, targets }
}

function toolCallText(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return ""
  const parts = [toolCall.kind, toolCall.title, toolCall.name]
  if (toolCall.rawInput !== undefined) {
    try { parts.push(typeof toolCall.rawInput === "string" ? toolCall.rawInput : JSON.stringify(toolCall.rawInput)) } catch {}
  }
  for (const path of toolPaths(toolCall, operationOf(toolCall)) ?? []) parts.push(path, normalize(path.replaceAll("\\", "/")))
  return parts.filter((value) => typeof value === "string" && value).join(" ")
}

function tokensOf(text) {
  if (typeof text !== "string" || !text) return []
  return text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean)
}

export function readOnlyAllows(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return false
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.trim() : ""
  const name = typeof toolCall.name === "string" ? toolCall.name.trim() : ""
  // Fail closed unless the tool kind or name explicitly matches a read-only inspection tool.
  const explicitlySafe = READ_ONLY_ALLOW_KIND.test(kind) || READ_ONLY_ALLOW_NAME.test(name)
  if (!explicitlySafe) return false
  for (const token of [...tokensOf(kind), ...tokensOf(name)]) {
    if (READ_ONLY_DENY_TOKEN.test(token)) return false
  }
  const text = toolCallText(toolCall)
  if (SENSITIVE_PATH.test(text)) return false
  return true
}

function extractChunkText(update) {
  if (!update || typeof update !== "object") return ""
  const kind = update.sessionUpdate ?? update.type
  if (kind !== "agent_message_chunk") return ""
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

function createWorker({ cmd, env, enabled, readOnly, initTimeoutMs, onPermission }) {
  let child = null
  let ready = null
  let nextId = 1
  let buffer = ""
  let closed = false
  const pending = new Map()
  const listeners = new Map()
  const sessions = new Map()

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
        listeners.delete(params.sessionId)
        sessions.delete(params.sessionId)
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
        const optionId = selectOption(params?.options, allowed && listeners.get(sessionId) === turn
          ? ["allow_once"] : ["reject_once", "reject_always"])
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } },
        })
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
      buffer = ""
      proc.stdin.on("error", () => {})
      proc.stdout.setEncoding("utf8")
      proc.stdout.on("data", (chunk) => {
        if (proc !== child) return
        buffer += chunk
        if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
          stop()
          failAll(new Error("agy_acp_output_too_large"))
          return
        }
        let nl
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          handleLine(line)
        }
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
    ensureReady,
    request,
    sessions,
    listen(sessionId, context, update) {
      const turn = { context, update, workStarted: false }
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
} = {}) {
  const workers = new Map() // readOnly boolean -> worker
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
        if (readOnly && !readOnlyAllows(request.toolCall)) return "agy_permission_read_only"
        if (typeof permission !== "function") return "agy_permission_unavailable"
        const decision = await permission({ ...request, readOnly })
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
    if (hasCwd && (typeof input.cwd !== "string" || !isAbsolute(input.cwd))) {
      return { status: "error", error: "invalid_cwd" }
    }
    let cwd = hasCwd ? input.cwd : context.directory
    if (typeof cwd !== "string" || !isAbsolute(cwd) || SENSITIVE_PATH.test(cwd) || SENSITIVE_PATH.test(normalize(cwd))) {
      return { status: "error", error: "invalid_cwd" }
    }
    if (hasCwd) {
      try {
        cwd = realpathSync(cwd)
        if (!inside(realpathSync(context.directory), cwd) || SENSITIVE_PATH.test(cwd)) {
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

    let sessionId = typeof input?.session_id === "string" && input.session_id.trim() ? input.session_id.trim() : null
    const resumed = !!sessionId
    const parent = typeof context.sessionID === "string" ? context.sessionID.trim() : ""
    let session = worker.sessions.get(sessionId)
    if (sessionId) {
      if (!parent || session?.parent !== parent || session.cwd !== cwd) {
        return { status: "error", error: "invalid_session" }
      }
      if (session.busy) return { status: "error", error: "session_busy" }
      session.busy = true
    }
    let effectivePrompt = prompt
    if (readOnly) {
      effectivePrompt = "Read-only task. Use the supplied context first. If needed, use only built-in file read " +
        "and search tools. Never run shell commands, edit files or delegate. Return the requested result directly, " +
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

    let turn
    try {
      await worker.ensureReady()
      if (sessionId) {
        await session.closing
        await worker.request("session/load", { sessionId, cwd, mcpServers: [] }, initTimeoutMs)
      } else {
        const created = await worker.request("session/new", { cwd, mcpServers: [] }, initTimeoutMs)
        sessionId = created?.sessionId
        if (typeof sessionId !== "string" || !sessionId) throw new Error("agy_acp_session_failed")
        if (worker.sessions.has(sessionId)) throw new Error("agy_acp_session_conflict")
        session = { parent, cwd, busy: true }
        worker.sessions.set(sessionId, session)
      }
      if (base) {
        await worker.request("session/set_config_option", { sessionId, configId: "model", value: base }, initTimeoutMs)
      }
      if (effort) {
        await worker.request("session/set_config_option", { sessionId, configId: "thought_level", value: effort }, initTimeoutMs)
      }
      await worker.request("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: readOnly ? "plan" : "default",
      }, initTimeoutMs)

      const chunks = []
      let replyBytes = 0
      turn = worker.listen(sessionId, { ...context, cwd, sessionID: parent }, (update) => {
        // AGY can end a turn right after a denied command, leaving only a progress message.
        const kind = update?.sessionUpdate ?? update?.type
        if (readOnly && (kind === "tool_call" || kind === "tool_call_update") && update.status === "failed") {
          turn.hasAnswer = false
        }
        const text = extractChunkText(update)
        if (!text) return
        replyBytes += Buffer.byteLength(text)
        if (replyBytes <= MAX_REPLY_BYTES) {
          chunks.push(text)
          if (text.trim()) turn.hasAnswer = true
        }
      })
      try {
        const result = await worker.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: effectivePrompt }],
        }, promptTimeoutMs, context.signal, () => {
          const label = typeof input.description === "string"
            ? input.description.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim() : ""
          session.description = [...label].slice(0, 100).join("") || session.description || "Delegated task"
          context.onDispatch?.(resumed, session.description)
        })
        const stopReason = context.signal?.aborted ? abortReason(context.signal) : result?.stopReason
        const cancelled = stopReason === "cancelled" || stopReason === "timeout"
        if (!cancelled && (!turn.hasAnswer || stopReason !== "end_turn" || replyBytes > MAX_REPLY_BYTES)) {
          const error = replyBytes > MAX_REPLY_BYTES ? "agy_reply_too_large"
            : stopReason !== "end_turn" ? "agy_incomplete_reply" : turn.permissionError ?? "agy_no_final_reply"
          return { status: "error", error, session_id: sessionId, model_ref: modelRef, stop_reason: stopReason,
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
      }
    } catch (error) {
      if (context.signal?.aborted) {
        return { status: "cancelled", stop_reason: abortReason(context.signal), session_id: sessionId, model_ref: modelRef }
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
      if (session) {
        // Release the CLI's per-session process; only the owner may load its history again.
        session.closing = worker.request("session/close", { sessionId }, initTimeoutMs).catch(() => {})
        session.busy = false
      }
      if (worker.sessions.size > MAX_SESSIONS) {
        for (const [id, entry] of worker.sessions) {
          if (!entry.busy) { worker.sessions.delete(id); break }
        }
      }
    }
  }

  return {
    run,
    close() {
      closed = true
      for (const worker of workers.values()) worker.close()
      workers.clear()
    },
  }
}
