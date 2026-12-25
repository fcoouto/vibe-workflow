// The vibe-select launcher and the private folders that hold it. Shared by the endpoint and every account install.
import { randomBytes } from "node:crypto"
import { closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync,
  writeFileSync } from "node:fs"
import { join } from "node:path"

export const LAUNCHER_DIR = "orchestrator"
export const LAUNCHER_NAME = "vibe-select"

const ownedByUser = (stat) => typeof process.getuid !== "function" || stat.uid === process.getuid()

// The folder is trusted only as a real directory this user owns, with no group or other access.
export function privateFolder(path) {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if (error?.code !== "EEXIST") throw error
  }
  const stat = lstatSync(path)
  return stat.isDirectory() && ownedByUser(stat) && (stat.mode & 0o077) === 0
}

// Writes under a temp name opened with `wx`, sets the mode before any byte is written, then renames over the target.
export function writeAtomic(folder, name, content, mode) {
  const temp = join(folder, `.${name}.${randomBytes(8).toString("hex")}.tmp`)
  let fd
  try {
    fd = openSync(temp, "wx", 0o600)
    fchmodSync(fd, mode)
    writeFileSync(fd, content)
    closeSync(fd)
    fd = undefined
    renameSync(temp, join(folder, name))
  } catch (error) {
    if (fd !== undefined) try { closeSync(fd) } catch {}
    try { unlinkSync(temp) } catch {}
    throw error
  }
}

export function installLauncher(folder, source) {
  const target = join(folder, LAUNCHER_NAME)
  const info = lstatSync(target, { throwIfNoEntry: false })
  if (info?.isFile() && ownedByUser(info) && (info.mode & 0o7777) === 0o700 && readFileSync(target, "utf8") === source) return
  writeAtomic(folder, LAUNCHER_NAME, source, 0o700)
}

// Makes or checks the state folder and its orchestrator folder. Returns the orchestrator path, or null if either is unsafe.
export function orchestratorFolder(stateDir) {
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const base = realpathSync(stateDir)
    // The state folder itself must be this user's, with no group or other write access; its children are checked below.
    const baseInfo = lstatSync(base)
    if (!baseInfo.isDirectory() || !ownedByUser(baseInfo) || (baseInfo.mode & 0o022) !== 0) return null
    const orchestrator = join(base, LAUNCHER_DIR)
    return privateFolder(orchestrator) ? orchestrator : null
  } catch {
    return null
  }
}

// Installs the launcher at <stateDir>/orchestrator/vibe-select (0700) and returns its path, or null on any failure.
export function ensureLauncher(stateDir, source) {
  try {
    const orchestrator = orchestratorFolder(stateDir)
    if (orchestrator === null) return null
    installLauncher(orchestrator, source)
    return join(orchestrator, LAUNCHER_NAME)
  } catch {
    return null
  }
}
