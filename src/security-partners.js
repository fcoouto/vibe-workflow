import { constants } from "node:fs"
import { open, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, sep } from "node:path"

export const SECURITY_PARTNERS = Object.freeze(["differential-review", "sharp-edges", "agentic-actions-auditor", "supply-chain-risk-auditor"])

const TRUSTED_ROOTS = [[".config", "opencode", "skills"], [".agents", "skills"]]
const HEADER_LIMIT = 8192

const realOrNull = (path) => realpath(path).catch(() => null)
const inside = (path, root) => path !== null && root !== null && path.startsWith(root + sep)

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

// A truncated copy or another skill's document does not count, so the install step can repair it.
async function installed(folder, roots, name) {
  const real = await realOrNull(folder)
  if (!roots.some((root) => inside(real, root))) return false
  const skill = await realOrNull(join(folder, "SKILL.md"))
  if (!inside(skill, real)) return false
  try {
    const document = await head(skill)
    return document !== null && declaredName(document) === name
  } catch { return false }
}

const homeOf = (options) => {
  if (options === undefined) return homedir()
  if (options === null || typeof options !== "object") return null
  return options.home === undefined ? homedir() : options.home
}

// A relative home, such as HOME=., would resolve against the process directory, which may be the project.
async function missingPartners(home) {
  if (typeof home !== "string" || !isAbsolute(home)) return [...SECURITY_PARTNERS]
  const roots = await Promise.all(TRUSTED_ROOTS.map((parts) => realOrNull(join(home, ...parts))))
  const missing = []
  for (const name of SECURITY_PARTNERS) {
    let found = false
    for (const parts of TRUSTED_ROOTS) found ||= await installed(join(home, ...parts, name), roots, name)
    if (!found) missing.push(name)
  }
  return missing
}

export async function checkSecurityPartners(options) {
  const missing = await missingPartners(homeOf(options))
  return missing.length
    ? { state: "setup_needed", reason: "partner_skills_missing", missing }
    : { state: "ready", reason: null, missing }
}
