import { execFile } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)
const KINDS = { specs: "spec", plans: "plan" }

export function artifact(path) {
  const at = path.lastIndexOf("/docs/superpowers/")
  if (at < 0) return null
  const parts = path.slice(at + "/docs/superpowers/".length).split("/")
  const kind = KINDS[parts[0]]
  if (!kind || parts.length !== 2 || !parts[1].endsWith(".md")) return null
  const slug = parts[1].slice(0, -3).replace(/^\d{4}-\d{2}-\d{2}-/, "").replace(/-design$/, "").replaceAll("-", " ")
  return { kind, top: path.slice(0, at), slug }
}

export function declaredPaths(planText) {
  const found = new Set()
  let inside = false
  const read = (text) => {
    for (const [, token] of text.matchAll(/`([^`]+)`/g)) {
      if (/[./]/.test(token)) found.add(token.replace(/:\d+(?:-\d+)?$/, ""))
    }
  }
  for (const line of planText.split("\n")) {
    if (line.trim() === "") inside = false
    else if (line.startsWith("**Files:**")) { inside = true; read(line.slice("**Files:**".length)) }
    else if (inside) read(line)
  }
  return [...found]
}

export async function readPlanPaths(plan) {
  return declaredPaths(await readFile(plan, "utf8"))
}

export async function defaultRun(command, args, { cwd, timeout }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")))
  // GIT_OPTIONAL_LOCKS=0: `git status` must never refresh the index or hold index.lock against the agent's own git commands.
  const { stdout } = await exec(command, args, { cwd, env: { ...env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" }, timeout, maxBuffer: 1 << 20 })
  return stdout
}

const paths = (text) => text.split("\0").filter(Boolean)

export function matchesWork(facts, candidates) {
  return facts.exists && !facts.errors.some(({ step }) => step === "status") &&
    (facts.dirty.some(path => candidates.has(path)) || facts.changed.some(path => candidates.has(path)))
}

// A short code for a failed read: never the message, which can carry paths or remote URLs.
const codeOf = (error) => error?.killed ? "timeout"
  : typeof error?.code === "string" && /^[\w:]{1,40}$/.test(error.code) ? error.code
  : Number.isInteger(error?.code) ? `exit:${error.code}` : "error"

// The branch checked out in `top`, for a tool-time record: null when detached, on the default branch or unreadable.
export async function branchOf({ top, run = defaultRun }) {
  try {
    const status = await run("git", ["status", "--porcelain=v2", "--branch", "-uno"], { cwd: top, timeout: 2000 })
    const head = status.match(/^# branch\.head (.+)$/m)?.[1]
    if (!head || head === "(detached)") return null
    const base = (await run("git", ["rev-parse", "--abbrev-ref", "origin/HEAD"], { cwd: top, timeout: 2000 }).catch(() => "")).trim()
    return head === (base || "origin/main").replace(/^origin\//, "") ? null : head
  } catch { return null }
}

export async function deliveryHead({ top, run = defaultRun }) {
  try {
    const git = (...args) => run("git", args, { cwd: top, timeout: 2000 })
    const remote = async (...flags) => {
      const url = (await git("remote", "get-url", ...flags, "--all", "origin")).trim()
      return /^(?:https:\/\/github\.com\/|(?:ssh:\/\/git@github\.com\/|git@github\.com:))([\w-]+\/[\w.-]+?)(?:\.git)?$/i.exec(url)?.[1].toLowerCase()
    }
    const [branch, oid, repo, push] = await Promise.all([branchOf({ top, run }), git("rev-parse", "HEAD"),
      remote(), remote("--push")])
    if (!branch || !repo || repo !== push || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid.trim())) return null
    return { branch, repo, oid: oid.trim() }
  } catch { return null }
}

// The shared git folder of a checkout: equal for a main checkout and its linked worktrees; null when unreadable.
export async function commonDir({ top, run = defaultRun }) {
  try {
    const out = (await run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: top, timeout: 2000 })).trim()
    return out || null
  } catch { return null }
}

const number = n => Number.isSafeInteger(n) && n > 0
export function validProof(value) {
  if (!value || typeof value.repo !== "string" || !/^[\w-]+\/[\w.-]+$/.test(value.repo) ||
      typeof value.branch !== "string" || !/^[^-\s][^\s\0]{0,199}$/.test(value.branch)) return false
  return Object.keys(value).every(key => key === "repo" || key === "branch" ||
    (key === "pushedOid" && typeof value[key] === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value[key])) ||
    (["createdNumber", "mergedNumber", "pinnedNumber"].includes(key) && number(value[key])))
}

async function verifiedPR(proof, run, cwd) {
  if (!validProof(proof)) return null
  const { repo, branch, pushedOid, pinnedNumber, createdNumber, mergedNumber } = proof
  const exact = pinnedNumber ?? createdNumber
  if (!exact && !pushedOid) return null
  const id = exact ?? mergedNumber
  const query = id ? ["view", String(id)] : ["list", "--head", branch, "--state", "open", "--limit", "2"]
  const data = JSON.parse(await run("gh", ["pr", ...query, "--repo", `github.com/${repo}`, "--json",
    "number,url,state,title,headRefName,headRefOid,isCrossRepository"], { cwd, timeout: 5000 }))
  const pr = id ? data : Array.isArray(data) && data.length === 1 ? data[0] : null
  if (!number(pr?.number) || (id && pr.number !== id) || pr.isCrossRepository !== false ||
      pr.headRefName !== branch || pr.url?.toLowerCase() !== `https://github.com/${repo}/pull/${pr.number}` ||
      !["OPEN", "MERGED", "CLOSED"].includes(pr.state) || (!id && pr.state !== "OPEN") ||
      (!exact && pr.headRefOid !== pushedOid)) return null
  return { number: pr.number, state: pr.state, title: pr.title }
}

// `seen` (a branch seen at an earlier turn end) is used only on positive evidence that the checkout no longer shows a
// branch: the folder is gone (ENOENT) or a successful status read shows a detached head. A PR found through it counts
// only when it was created at or after `bound`, so a reused branch name cannot credit a PR opened before the task.
export async function readFacts({ top, plan, remembered = null, seen = null, bound = null, fallback, run = defaultRun, localOnly = false, proof }) {
  const git = (cwd, ...args) => run("git", args, { cwd, timeout: 2000 })
  const where = await stat(top).then((info) => ({ exists: info.isDirectory(), gone: false }),
    (error) => ({ exists: false, gone: error?.code === "ENOENT" }))
  const facts = { exists: where.exists, gone: where.gone, detached: false, branch: null, upstream: false, base: "origin/main",
    head: null, via: null, oid: null, dirty: [], changed: [], declared: [], pr: null, errors: [] }
  const failed = (step) => (error) => { facts.errors.push({ step, code: codeOf(error) }) }
  if (facts.exists) {
    // A failed read yields no branch header, so it never reads as detached.
    const status = (await git(top, "status", "--porcelain=v2", "--branch", "-z", "-uall")
      .catch((error) => { failed("status")(error); return "" })).split("\0")
    status.pop() // Empty terminator, or an incomplete record.
    const untracked = []
    let branch = null
    for (let i = 0; i < status.length; i++) {
      const record = status[i]
      if (record.startsWith("2 ")) {
        const old = status[++i] // A rename's old path is its own record, not a header or untracked path.
        const rename = /^2 (?:\S+ ){7}([RC])\d+ (.+)$/s.exec(record)
        if (old && rename) {
          facts.dirty.push(rename[2])
          if (rename[1] === "R") facts.dirty.push(old)
        }
      } else if (record.startsWith("1 ")) {
        const path = /^1 (?:\S+ ){7}(.+)$/s.exec(record)?.[1]
        if (path) facts.dirty.push(path)
      } else if (/^# branch\.oid (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record)) facts.oid = record.slice(13)
      else if (record.startsWith("# branch.head ")) branch = record.slice("# branch.head ".length)
      else if (record.startsWith("# branch.upstream ")) facts.upstream = true
      else if (record.startsWith("? ")) untracked.push(record.slice(2))
    }
    facts.dirty.push(...untracked)
    facts.detached = branch === "(detached)"
    facts.branch = branch === "(detached)" ? null : branch
    facts.base = (await git(top, "rev-parse", "--abbrev-ref", "origin/HEAD").catch(() => "")).trim() || "origin/main"
    try {
      const diff = paths(await git(top, "diff", "--name-only", "-z", "--merge-base", facts.base))
      facts.changed = [...new Set([...diff, ...untracked])]
    } catch (error) { failed("diff")(error) }
    if (plan) facts.declared = await readPlanPaths(resolve(top, plan)).catch((error) => { failed("plan")(error); return [] })
    if (facts.branch && facts.upstream && facts.branch !== facts.base.replace(/^origin\//, "")) Object.assign(facts, { head: facts.branch, via: "branch" })
  }
  if (!facts.head && remembered) Object.assign(facts, { head: remembered, via: "remembered" })
  else if (!facts.head && seen && typeof bound === "number" && (facts.gone || facts.detached)) Object.assign(facts, { head: seen, via: "seen" })
  if (localOnly) return facts
  if (proof !== undefined) {
    if (proof && (facts.gone || facts.detached || facts.branch === proof.branch)) {
      try { facts.pr = await verifiedPR(proof, run, facts.exists ? top : fallback) }
      catch (error) { failed("pr")(error) }
    }
    return facts
  }
  if (!facts.head) return facts
  try {
    const out = await run("gh", ["pr", "list", "--head", facts.head, "--state", "all", "--json", "state,title,createdAt", "--limit", "1"],
      { cwd: facts.exists ? top : fallback, timeout: 5000 })
    const [first] = JSON.parse(out)
    const dated = facts.via !== "seen" || Date.parse(first?.createdAt) >= bound
    if (first && dated) facts.pr = { state: first.state, title: first.title }
  } catch (error) { failed("pr")(error) }
  return facts
}
