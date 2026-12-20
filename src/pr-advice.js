import { execFile } from "node:child_process"
import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)
const MAX_SESSIONS = 200
const SHELLS = new Set(["bash", "shell"])
const SEPARATORS = new Set([";", "&", "|", "(", ")", "{", "}"])

// Scanners below walk a shell command without evaluating it. Quoted text, command substitutions and
// heredoc bodies are skipped, so only words at command position can match.
function skipBackticks(text, i) {
  while (i < text.length && text[i] !== "`") i += text[i] === "\\" ? 2 : 1
  return i + 1
}

function skipDouble(text, i) {
  while (i < text.length) {
    if (text[i] === "\\") i += 2
    else if (text[i] === '"') return i + 1
    else if (text[i] === "$" && text[i + 1] === "(") i = skipSubstitution(text, i + 2)
    else if (text[i] === "`") i = skipBackticks(text, i + 1)
    else i++
  }
  return i
}

// At "<<" (not "<<<"): reads the operator and its delimiter word.
function heredocStart(text, i) {
  let j = i + 2
  const dash = text[j] === "-"
  if (dash) j++
  while (text[j] === " " || text[j] === "\t") j++
  const quote = text[j] === "'" || text[j] === '"' ? text[j] : null
  if (quote) j++
  const start = j
  while (j < text.length && (quote ? text[j] !== quote : !/[\s;&|()<>]/.test(text[j]))) j++
  return { delimiter: text.slice(start, j), dash, next: quote ? j + 1 : j }
}

// At the newline ending the operator's line: returns the index of the newline closing each body.
function skipHeredocBodies(text, i, pending) {
  for (const { delimiter, dash } of pending) {
    let start = i + 1
    for (;;) {
      if (start >= text.length) return text.length
      let end = text.indexOf("\n", start)
      if (end < 0) end = text.length
      const line = text.slice(start, end)
      if ((dash ? line.replace(/^\t+/, "") : line) === delimiter) { i = end; break }
      start = end + 1
    }
  }
  return i
}

function skipSubstitution(text, i) {
  let depth = 1
  const pending = []
  while (i < text.length) {
    const c = text[i]
    if (c === "\\") i += 2
    else if (c === "'") { const end = text.indexOf("'", i + 1); i = end < 0 ? text.length : end + 1 }
    else if (c === '"') i = skipDouble(text, i + 1)
    else if (c === "`") i = skipBackticks(text, i + 1)
    else if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
      const found = heredocStart(text, i)
      pending.push(found)
      i = found.next
    } else if (c === "\n" && pending.length) { i = skipHeredocBodies(text, i, pending.splice(0)); i++ }
    else if (c === "(") { depth++; i++ }
    else if (c === ")") { depth--; i++; if (!depth) return i }
    else i++
  }
  return i
}

// A word keeps `quoted` (any quoted part) and `bare` (it began unquoted) so flags are never read from quoted text.
// Strict mode rejects every operator except `&&`, which splits parts; an empty part rejects the whole text.
function simpleCommands(text, strict = false) {
  const commands = [[]]
  const pending = []
  let word = null, i = 0
  const open = (quoted) => {
    word ??= { text: "", quoted: false, bare: !quoted }
    if (quoted) word.quoted = true
  }
  const flush = () => { if (word) { commands.at(-1).push(word); word = null } }
  const split = () => { flush(); if (commands.at(-1).length) commands.push([]) }
  while (i < text.length) {
    const c = text[i]
    if (strict && c === "&" && text[i + 1] === "&") {
      flush()
      if (!commands.at(-1).length) return []
      commands.push([])
      i += 2
      continue
    }
    if (strict && (SEPARATORS.has(c) || "\n\r$`<>\\#*?[]~".includes(c))) return []
    if (c === "\\") { open(true); word.text += text[i + 1] ?? ""; i += 2 }
    else if (c === "'") {
      open(true)
      const end = text.indexOf("'", i + 1)
      if (strict && end < 0) return []
      word.text += text.slice(i + 1, end < 0 ? text.length : end)
      i = end < 0 ? text.length : end + 1
    } else if (c === '"') {
      open(true)
      const end = skipDouble(text, i + 1)
      if (strict && (text[end - 1] !== '"' || /[$`\\]/.test(text.slice(i, end)))) return []
      word.text += text.slice(i + 1, Math.max(i + 1, end - 1))
      i = end
    } else if (c === "`") { open(true); i = skipBackticks(text, i + 1) }
    else if (c === "$" && text[i + 1] === "(") { open(true); i = skipSubstitution(text, i + 2) }
    else if (c === "$" && text[i + 1] === "{") {
      open(false)
      const end = text.indexOf("}", i + 2)
      word.text += text.slice(i, end < 0 ? text.length : end + 1)
      i = end < 0 ? text.length : end + 1
    } else if (c === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
      flush()
      const found = heredocStart(text, i)
      pending.push(found)
      i = found.next
    } else if (c === "\n") {
      split()
      if (pending.length) i = skipHeredocBodies(text, i, pending.splice(0))
      i++
    } else if (SEPARATORS.has(c)) { split(); i++ }
    else if (c === " " || c === "\t" || c === "\r") { flush(); i++ }
    else { open(false); word.text += c; i++ }
  }
  flush()
  if (strict && !commands.at(-1).length) return []
  return commands.filter((words) => words.length)
}

const flag = (words, ...names) => words.some((word) => !word.quoted && names.includes(word.text))

function titleOf(words) {
  for (const [index, word] of words.entries()) {
    if (word.bare && word.text.startsWith("--title=")) return word.text.slice("--title=".length)
    if (!word.quoted && (word.text === "-t" || word.text === "--title")) return words[index + 1]?.text ?? null
  }
  return null
}

// Options of `gh pr create` and `gh pr ready` whose value is the next word.
const VALUE_OPTIONS = new Set(["--title", "-t", "--body", "-b", "--body-file", "-F", "--base", "-B", "--head", "-H",
  "--repo", "-R", "--label", "-l", "--assignee", "-a", "--reviewer", "-r", "--milestone", "-m", "--project", "-p",
  "--template", "-T"])
const PREVIEW_OPTIONS = new Set(["--help", "-h", "--dry-run"])

// Help and dry-run forms change no pull request, so they must not prompt a ship check. gh receives a quoted
// word without its quotes, so quoting is ignored here; a word that is another option's value is data, not a flag.
function isPreview(words) {
  for (let index = 0; index < words.length; index++) {
    if (VALUE_OPTIONS.has(words[index].text)) index++
    else if (PREVIEW_OPTIONS.has(words[index].text)) return true
  }
  return false
}

// Only git and gh may run before a delivery: any other command could change PATH, the folder or the environment
// a later part runs in. gh subcommands that change its own repository, aliases or settings are excluded too.
const GH_SETUP = new Set(["repo", "alias", "config", "extension"])
const MAX_ACTIONS = 8
const isDelivery = (words) => (words[0] === "git" && (words[1] === "push" || (words[1] === "-C" && words[3] === "push"))) ||
  (words[0] === "gh" && words[1] === "pr" && ["create", "merge", "ready"].includes(words[2]))

// Unlike advice, delivery needs proof that these literal commands ran: one command, or parts joined only by `&&`,
// whose zero exit proves every part ran and succeeded. Null when rejected or when no part is a delivery.
export function titleActions(command) {
  const parts = simpleCommands(command, true)
  const actions = []
  for (const part of parts) {
    const words = part.map(word => word.text)
    if (words[0] === "rtk") words.shift()
    if (!["git", "gh"].includes(words[0]) || (words[0] === "gh" && GH_SETUP.has(words[1]))) return null
    // The checkout is read after the whole call: once a delivery ran, a later part must not move HEAD or the branch.
    if (!isDelivery(words)) { if (actions.length) return null; continue }
    if (words[0] === "gh" && isPreview(part.slice(part.length - words.length + 3))) return null
    const action = deliveryOf(words)
    if (!action || actions.push(action) > MAX_ACTIONS) return null
  }
  return actions.length ? actions : null
}

// Values of these gh options are data: they never name a PR number.
const DELIVERY_VALUES = new Set([...VALUE_OPTIONS, "--match-head-commit", "--author-email", "-A", "--subject"])
const REF = /^[\w][\w./-]*$/
const REPO = /^[\w-]+\/[\w.-]+$/
const PULL = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/i

// Only the verb matters: Title Sync proves the PR on GitHub afterwards, so flags never refuse a delivery. The fields
// kept here are hints. A preview changes nothing and records nothing.
function deliveryOf(words) {
  if (words[0] === "git") {
    let dir
    words.shift()
    if (words[0] === "-C") {
      words.shift()
      dir = words.shift()
      if (!dir) return null
    }
    if (words.shift() !== "push") return null
    const short = (letter) => words.some(word => /^-[a-zA-Z]+$/.test(word) && word.includes(letter))
    if (words.some(word => word === "--dry-run" || word === "--help") || short("n") || short("h")) return null
    const [remote, refspec] = words.filter(word => !word.startsWith("-"))
    const action = { kind: "push", ...(dir && { dir }) }
    if (remote && remote !== "origin") action.remote = remote
    if (refspec) {
      const [source, dest] = refspec.split(":")
      if (REF.test(source)) action.head = source
      if (dest !== undefined && dest !== source && REF.test(dest)) action.dest = dest
    }
    // Tags only, a deletion or an empty source: the checkout's head was not pushed to its branch.
    if (words.includes("--delete") || short("d") || refspec?.startsWith(":") || (!refspec && words.includes("--tags")))
      action.skipsHead = true
    return action
  }
  const [, , verb, ...args] = words
  const action = { kind: `pr_${verb}` }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith("-")) {
      if (!DELIVERY_VALUES.has(arg)) continue
      const value = args[++i]
      if ((arg === "--repo" || arg === "-R") && REPO.test(value ?? "")) action.repo = value.toLowerCase()
      else if (verb === "create" && (arg === "--head" || arg === "-H") && value) action.head = value
      continue
    }
    if (action.number) continue
    const pull = PULL.exec(arg)
    if (pull && Number.isSafeInteger(+pull[2])) Object.assign(action, { number: +pull[2], repo: pull[1].toLowerCase() })
    else if (/^[1-9]\d*$/.test(arg) && Number.isSafeInteger(Number(arg))) action.number = Number(arg)
  }
  return action
}

export function classify(command) {
  const actions = []
  let moved = false
  for (const words of simpleCommands(command)) {
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0].text)) words.shift()
    if (words[0]?.text === "rtk" && ["gh", "git"].includes(words[1]?.text)) words.shift()
    const [first, second, third] = words.map((word) => word.text)
    if (first === "cd" || first === "pushd") moved = true
    else if (first === "gh" && second === "pr") {
      const rest = words.slice(3)
      const preview = (third === "create" || third === "ready" || third === "merge") && isPreview(rest) && { preview: true }
      if (third === "create") actions.push({ kind: "pr_create", draft: flag(rest, "--draft", "-d"), title: titleOf(rest), ...preview })
      else if (third === "ready") actions.push({ kind: "pr_ready", undo: flag(rest, "--undo"), ...preview })
      else if (third === "edit") { const title = titleOf(rest); if (title !== null) actions.push({ kind: "pr_retitle", title }) }
      else if (third === "merge") actions.push({ kind: "pr_merge", auto: flag(rest, "--auto"), ...preview })
    } else if (first === "git") {
      let index = 1, dir = null
      while (words[index]?.bare && words[index].text.startsWith("-")) {
        if (words[index].text === "-C") { dir = words[index + 1]?.text ?? null; index += 2 }
        else index += words[index].text === "-c" ? 2 : 1
      }
      const sub = words[index]?.text, rest = words.slice(index + 1)
      if (sub === "push" && !flag(rest, "--dry-run", "-n")) actions.push({ kind: "push" })
      else if (sub === "checkout" || sub === "switch" || (sub === "branch" && flag(rest, "-m", "-M", "--move"))) {
        actions.push({ kind: "checkout", dir, moved })
      }
    }
  }
  return actions
}

const SUMMARY = "vibe-workflow: open pull requests as [BLOCKED] drafts, mark one [READY] only when its checks and review " +
  "cover the current head, and return it to [BLOCKED] draft after any push or base change. See the vibe-pull-requests skill."
const SHIP_PR = "vibe-workflow: before this pull request is reviewed or merged, its Security section must cover the " +
  "current head (vibe-security-review ship check). If it is missing or stale, run the check now; if a blocking finding " +
  "is open, keep or return the pull request to draft, titled [BLOCKED] when the git workflow is on."
const NOTES = {
  notDraft: "vibe-workflow: this pull request was not opened as a draft; run `gh pr ready --undo` to make it one.",
  notBlocked: 'vibe-workflow: retitle it with `gh pr edit --title "[BLOCKED] <title>"`.',
  push: "vibe-workflow: you pushed after opening or readying a pull request; if it is [READY], return it to [BLOCKED] " +
    "draft (`gh pr ready --undo`, then retitle it `[BLOCKED] ...`) until its evidence covers the new head.",
  userMerges: "vibe-workflow: this pull request is [READY]. The user merges: stop here and tell them it awaits their merge, " +
    "unless they asked you to merge this one.",
  agentMerges: "vibe-workflow: before merging, confirm the checks and review evidence cover the current head; " +
    "merge only a [READY] pull request whose evidence is current.",
  leftovers: "vibe-workflow: Before marking it [READY], check the worktree's leftover files per the worktree cleanup steps " +
    "in vibe-pull-requests; delete nothing before the merge.",
}

function mergeNote(auto, agentMerge, primaryPath, cleanup) {
  const where = primaryPath ? ` (${primaryPath})` : ""
  const when = auto ? "once the auto-merge completes" : "if this merge landed on main"
  return `vibe-workflow: ${when}, update the primary checkout${where}: when it is clean (ignoring ` +
    ".vibe-workflow/settings.json) and on main, run `git fetch origin main` then `git merge --ff-only origin/main` there; " +
    "otherwise report it and change nothing." +
    (agentMerge ? "" : " The user chose to merge pull requests themselves; tell them you merged this one.") +
    (cleanup ? ` Cleanup is on: once ${auto ? "the auto-merge completes" : "the merge is confirmed"}, follow the worktree ` +
      "cleanup steps in the vibe-pull-requests skill (detach, safe-delete the branch, remove the worktree last)." : "")
}

function remember(map, key, value) {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_SESSIONS) map.delete(map.keys().next().value)
}

export function createAdvisor({ settings, primary, checkout, shipCheck = async () => false, sweep = null }) {
  const armed = new Map()
  const branches = new Map()
  return {
    clear() { armed.clear(); branches.clear() },
    async advise(event, sessionID) {
      try {
        if (!event || !SHELLS.has(event.tool) || !event.ok || typeof event.command !== "string") return null
        const actions = classify(event.command)
        if (!actions.length) return null
        const eligible = actions.some((action) => (action.kind === "pr_create" && !action.preview) ||
          (action.kind === "pr_ready" && !action.undo && !action.preview) ||
          (action.kind === "pr_retitle" && action.title.startsWith("[READY]")))
        // The two gates are independent: failing workflow settings never clear a ship note already decided.
        let ship = false, state = null
        if (eligible) { try { ship = await shipCheck() === true } catch {} }
        try { state = await settings() } catch {}
        if (state?.state !== "on") return ship ? SHIP_PR : null
        const agentMerge = state.agent_merge === true, cleanup = state.worktree_cleanup === true, notes = []
        const arm = (value) => { if (sessionID) { if (value) remember(armed, sessionID, true); else armed.delete(sessionID) } }
        for (const action of actions) {
          if (action.kind === "pr_create") {
            notes.push(SUMMARY)
            if (!action.draft) notes.push(NOTES.notDraft)
            if (action.title !== null && !action.title.startsWith("[BLOCKED]")) notes.push(NOTES.notBlocked)
            if (cleanup) notes.push(NOTES.leftovers)
            arm(true)
          } else if (action.kind === "pr_ready" && action.undo) arm(false)
          else if (action.kind === "pr_ready" || (action.kind === "pr_retitle" && action.title.startsWith("[READY]"))) {
            notes.push(agentMerge ? NOTES.agentMerges : NOTES.userMerges)
            arm(true)
          } else if (action.kind === "pr_merge") notes.push(mergeNote(action.auto, agentMerge, await primary(), cleanup))
          else if (action.kind === "pr_retitle" && /^\[(BLOCKED|SUPERSEDED)\]/.test(action.title)) arm(false)
          else if (action.kind === "push" && sessionID && armed.has(sessionID)) {
            notes.push(NOTES.push)
            arm(false)
          } else if (action.kind === "checkout" && sessionID && !action.moved) {
            const directory = action.dir ? resolve(event.directory ?? "", action.dir) : event.directory
            const [info, home] = directory ? await Promise.all([checkout(directory), primary()]) : []
            const seen = branches.get(sessionID) ?? new Set()
            if (info && home && info.top === home && info.branch !== "main" && !seen.has(info.branch)) {
              seen.add(info.branch)
              remember(branches, sessionID, seen)
              notes.push(`vibe-workflow: the primary checkout (${home}) is now ` +
                (info.branch === "HEAD" ? "detached" : `on ${info.branch}`) +
                ". Never touch the primary checkout; tell the user, and do task work in a worktree.")
            }
          }
        }
        const qualifying = actions.some((action) => (action.kind === "pr_ready" && !action.undo && !action.preview) ||
          (action.kind === "pr_retitle" && action.title.startsWith("[READY]")) || (action.kind === "pr_merge" && !action.auto && !action.preview))
        if (qualifying && cleanup) {
          let line = null
          try { line = await sweep?.note({ exclude: [event.directory] }) } catch {}
          if (line) notes.push(line)
        }
        if (ship) notes.push(SHIP_PR)
        return notes.length ? notes.join("\n") : null
      } catch { return null }
    },
  }
}

export async function defaultCheckout(directory) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
  try {
    const { stdout } = await exec("git", ["-C", directory, "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"],
      { env: { ...env, LC_ALL: "C" }, timeout: 2000, maxBuffer: 8192 })
    const [top, branch] = stdout.trimEnd().split("\n")
    return top && branch ? { top: await realpath(top), branch } : null
  } catch { return null }
}
