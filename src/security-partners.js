import { readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, sep } from "node:path"

export const SECURITY_PARTNERS = Object.freeze(["differential-review", "sharp-edges", "agentic-actions-auditor", "supply-chain-risk-auditor"])

const TRUSTED_ROOTS = [[".config", "opencode", "skills"], [".agents", "skills"]]

const realOrNull = (path) => realpath(path).catch(() => null)
const inside = (path, root) => path !== null && root !== null && path.startsWith(root + sep)

// The skill name a SKILL.md declares in its frontmatter, or null. The document is read as text and never run.
function declaredName(text) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1]
  const value = frontmatter && /^name:[ \t]*(.*?)[ \t\r]*$/m.exec(frontmatter)?.[1]
  return value ? value.replace(/^(["'])(.*)\1$/, "$2") : null
}

// A truncated copy or another skill's document does not count, so the install step can repair it.
async function installed(folder, roots, name) {
  const real = await realOrNull(folder)
  if (!roots.some((root) => inside(real, root))) return false
  const skill = await realOrNull(join(folder, "SKILL.md"))
  if (!inside(skill, real)) return false
  try { return (await stat(skill)).isFile() && declaredName(await readFile(skill, "utf8")) === name } catch { return false }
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
