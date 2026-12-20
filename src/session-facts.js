import { execFile } from "node:child_process"
import { readFile, realpath, stat } from "node:fs/promises"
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

const OTHER = Object.freeze({ kind: "other", top: null })
const real = (path) => realpath(path).catch(() => null)

// Where a folder sits: the main checkout (`main`, or any folder inside it), a linked worktree of the same repository
// (`top` is its checkout top), or anything else. Paths are compared after realpath. Never throws.
export async function placeOf({ dir, main, run = defaultRun }) {
  if (typeof dir !== "string" || typeof main !== "string") return OTHER
  try {
    const shown = (await run("git", ["rev-parse", "--show-toplevel"], { cwd: dir, timeout: 2000 })).trim()
    const [top, home] = await Promise.all([shown ? real(shown) : null, real(main)])
    if (!top || !home) return OTHER
    if (top === home) return { kind: "main", top }
    const [mine, theirs] = await Promise.all([commonDir({ top, run }), commonDir({ top: home, run })])
    if (!mine || !theirs) return OTHER
    // A git folder that cannot be resolved is compared as git printed it.
    const [a, b] = await Promise.all([mine, theirs].map((dir) => realpath(dir).catch(() => dir)))
    return a === b ? { kind: "worktree", top } : OTHER
  } catch { return OTHER }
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

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const FIELDS = "number url state title headRefName headRefOid isCrossRepository createdAt"
const BRANCH_LIMIT = 10
const MAX_LOOKUPS = 8

// One GitHub read for a repository's followed branches and pinned numbers. Branch names and numbers travel only as
// GraphQL variables (`-f` keeps a branch such as `123` a string), so no value can change the query.
export async function lookupPRs({ repo, branches, numbers, run = defaultRun, cwd }) {
  if (typeof repo !== "string" || !/^[\w-]+\/[\w.-]+$/.test(repo) || !Array.isArray(branches) || !Array.isArray(numbers) ||
      branches.length + numbers.length > MAX_LOOKUPS || !branches.every(b => typeof b === "string" && b) || !numbers.every(number))
    throw Error("invalid lookup")
  const [owner, name] = repo.split("/")
  const vars = ["$owner: String!", "$name: String!"], fields = [], args = []
  branches.forEach((branch, i) => {
    vars.push(`$h${i}: String!`)
    fields.push(`b${i}: pullRequests(headRefName: $h${i}, first: ${BRANCH_LIMIT}, states: [OPEN, MERGED, CLOSED], ` +
      `orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ${FIELDS} } }`)
    args.push("-f", `h${i}=${branch}`)
  })
  numbers.forEach((n, i) => {
    vars.push(`$n${i}: Int!`)
    fields.push(`p${i}: pullRequest(number: $n${i}) { ${FIELDS} }`)
    args.push("-F", `n${i}=${n}`)
  })
  const query = `query(${vars.join(", ")}) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`
  const out = await run("gh", ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...args],
    { cwd, timeout: 5000 })
  const data = JSON.parse(out)?.data?.repository
  if (!data || typeof data !== "object") throw Error("unreadable lookup")
  const byBranch = new Map(), byNumber = new Map()
  branches.forEach((branch, i) => { byBranch.set(branch, Array.isArray(data[`b${i}`]?.nodes) ? data[`b${i}`].nodes : []) })
  numbers.forEach((n, i) => { if (data[`p${i}`] && typeof data[`p${i}`] === "object") byNumber.set(n, data[`p${i}`]) })
  return { byBranch, byNumber }
}

const sameRepoPR = (pr, repo, branch) => pr && typeof pr === "object" && number(pr.number) && pr.isCrossRepository === false &&
  pr.headRefName === branch && typeof pr.url === "string" && pr.url.toLowerCase() === `https://github.com/${repo}/pull/${pr.number}` &&
  ["OPEN", "MERGED", "CLOSED"].includes(pr.state)
const summary = (pr) => ({ number: pr.number, state: pr.state, title: typeof pr.title === "string" ? pr.title.slice(0, 200) : "" })

// A new PR counts only when this work made it: its head is a commit this session saw, and it was opened after the work
// began, unless the session pushed that head itself. A full page with no single match may hide one: ambiguous.
export function choosePR(prs, { repo, branch, oids = [], pushed = [], bound = null }) {
  const list = Array.isArray(prs) ? prs : []
  const matches = list.filter(pr => sameRepoPR(pr, repo, branch) && OID.test(pr.headRefOid ?? "") &&
    (oids.includes(pr.headRefOid) || pushed.includes(pr.headRefOid)) &&
    (pushed.includes(pr.headRefOid) || (typeof bound === "number" && Date.parse(pr.createdAt) >= bound)))
  if (matches.length === 1 && list.length < BRANCH_LIMIT) return { pr: summary(matches[0]), reason: null }
  return { pr: null, reason: matches.length > 1 || list.length >= BRANCH_LIMIT ? "ambiguous" : "none" }
}

// A pinned PR keeps its pin through rebases, but never across branches, repositories or forks.
export function pinnedPR(pr, { repo, branch }) {
  return sameRepoPR(pr, repo, branch) ? summary(pr) : null
}

// `seen` (a branch seen at an earlier turn end) is used only on positive evidence that the checkout no longer shows a
// branch: the folder is gone (ENOENT) or a successful status read shows a detached head. A PR found through it counts
// only when it was created at or after `bound`, so a reused branch name cannot credit a PR opened before the task.
// `followed` lists branches whose PRs Title Sync already verifies another way; their older lookup is skipped.
export async function readFacts({ top, plan, remembered = null, seen = null, bound = null, fallback, run = defaultRun, localOnly = false, proof,
  followed = [] }) {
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
  if (localOnly || (facts.head && followed.includes(facts.head)) || (proof && followed.includes(proof.branch))) return facts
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
