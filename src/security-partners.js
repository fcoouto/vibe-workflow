import { stat, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join, sep } from "node:path"

export const SECURITY_PARTNERS = Object.freeze(["differential-review", "sharp-edges", "agentic-actions-auditor", "supply-chain-risk-auditor"])

const TRUSTED_ROOTS = [[".config", "opencode", "skills"], [".agents", "skills"]]

const realOrNull = (path) => realpath(path).catch(() => null)
const inside = (path, root) => path !== null && root !== null && path.startsWith(root + sep)

async function installed(folder, roots) {
  const real = await realOrNull(folder)
  if (!roots.some((root) => inside(real, root))) return false
  const skill = await realOrNull(join(folder, "SKILL.md"))
  if (!inside(skill, real)) return false
  return stat(skill).then((info) => info.isFile(), () => false)
}

const homeOf = (options) => {
  if (options === undefined) return homedir()
  if (options === null || typeof options !== "object") return null
  return options.home === undefined ? homedir() : options.home
}

async function missingPartners(home) {
  if (typeof home !== "string" || home === "") return [...SECURITY_PARTNERS]
  const roots = await Promise.all(TRUSTED_ROOTS.map((parts) => realOrNull(join(home, ...parts))))
  const missing = []
  for (const name of SECURITY_PARTNERS) {
    let found = false
    for (const parts of TRUSTED_ROOTS) found ||= await installed(join(home, ...parts, name), roots)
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
