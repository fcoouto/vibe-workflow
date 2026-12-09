import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, sep } from "node:path"

export const SECURITY_PARTNERS = Object.freeze(["differential-review", "sharp-edges", "agentic-actions-auditor", "supply-chain-risk-auditor"])

const SKILL_ROOTS = [[".agents", "skills"], [".opencode", "skills"]]
const HEADER_LIMIT = 8192

const realOrNull = (path) => realpath(path).catch(() => null)
const inside = (path, root) => path !== null && root !== null && path.startsWith(root + sep)
const overlap = (path, root) => path === root || inside(path, root) || inside(root, path)

// Reads only the start of a document: enough for its frontmatter, whatever the size of its body.
async function head(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile()) return null
    const buffer = Buffer.alloc(HEADER_LIMIT)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    return { text: buffer.toString("utf8", 0, size), whole: size < buffer.length }
  } finally { await file.close() }
}

// The one top-level `name` the frontmatter declares, or null when the block is missing, unclosed or names two.
// The text is only compared, never run. An unquoted value ends at an inline comment; a quoted one keeps its text.
function declaredName({ text, whole }) {
  const lines = text.split(/\r?\n/), delimiter = /^---[ \t]*$/
  const end = delimiter.test(lines[0]) ? lines.findIndex((line, index) => index > 0 && delimiter.test(line)) : -1
  // The last line of a cut-off read may be the start of a longer line, so it cannot close the block.
  if (end < 0 || (!whole && end === lines.length - 1)) return null
  const names = lines.slice(1, end).map((line) => /^(?:name|"name"|'name')[ \t]*:(?:[ \t]+(.*))?$/.exec(line)).filter(Boolean)
  if (names.length !== 1) return null
  const value = (names[0][1] ?? "").trim()
  if (!/^["']/.test(value)) return value.replace(/(?:^|[ \t])#.*$/, "").trim() || null
  return /^(["'])(.*?)\1(?:[ \t]+#.*)?$/.exec(value)?.[2] ?? null
}

// Readiness only: a valid header does not establish a skill's origin or review trust.
async function installedFile(folder, roots, checkout, name) {
  const real = await realOrNull(folder)
  if (!roots.some((root) => inside(real, root))) return null
  const skill = await realOrNull(join(folder, "SKILL.md"))
  if (!inside(skill, real)) return null
  try {
    // A linked worktree or nested repository owns its own skills.
    for (let directory = dirname(skill); directory !== checkout; directory = dirname(directory)) {
      try {
        await lstat(join(directory, ".git"))
        return null
      } catch (error) {
        if (error.code !== "ENOENT") return null
      }
    }
    const document = await head(skill)
    return document !== null && declaredName(document) === name ? skill : null
  } catch { return null }
}

export async function projectSkillFiles(root, names) {
  const found = new Map()
  if (typeof root !== "string" || !isAbsolute(root)) return found
  const checkout = await realOrNull(root), home = await realOrNull(homedir())
  if (!checkout || checkout === home) return found
  const folders = SKILL_ROOTS.map((parts) => join(checkout, ...parts))
  const config = process.env.XDG_CONFIG_HOME
  const userFolders = [join(homedir(), ".agents", "skills"), join(homedir(), ".claude", "skills"),
    join(homedir(), ".config", "opencode", "skills")]
  if (config && isAbsolute(config)) userFolders.push(join(config, "opencode", "skills"))
  const userRoots = (await Promise.all(userFolders.map(realOrNull))).filter(Boolean)
  const roots = (await Promise.all(folders.map(realOrNull)))
    .filter((path) => inside(path, checkout) && !userRoots.some((userRoot) => overlap(path, userRoot)))
  for (const name of names) {
    const files = new Set()
    let blocked = false
    for (const folder of folders) {
      const location = join(folder, name)
      try { await lstat(location) } catch (error) {
        if (error.code !== "ENOENT") blocked = true
        continue
      }
      const file = await installedFile(location, roots, checkout, name)
      if (file) files.add(file)
      else blocked = true
    }
    if (!blocked && files.size === 1) found.set(name, files.values().next().value)
  }
  return found
}

export async function checkSecurityPartners(root) {
  const installed = await projectSkillFiles(root, SECURITY_PARTNERS)
  const missing = SECURITY_PARTNERS.filter((name) => !installed.has(name))
  return missing.length
    ? { state: "setup_needed", reason: "partner_skills_missing", missing }
    : { state: "ready", reason: null, missing }
}
