import { randomBytes } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"

function ensureDirectory(dir) {
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    if (realpathSync(dir) !== dir) throw Error("linked state directory")
    return
  }
  ensureDirectory(dirname(dir))
  try { mkdirSync(dir, { mode: 0o700 }) } catch (error) {
    if (error.code !== "EEXIST") throw error
    if (realpathSync(dir) !== dir) throw Error("linked state directory")
  }
}

// Keep this private preference independent of the project's router state_dir.
function grantPath(env, create = false) {
  const base = env.XDG_STATE_HOME || env.HOME
  if (!base || !isAbsolute(base) || base.split("/").includes("..")) throw Error("unsafe state root")
  const root = env.XDG_STATE_HOME ? resolve(base) : resolve(base, ".local/state")
  const folder = join(root, "vibe-workflow", "agy-cli")
  for (const dir of [root, join(root, "vibe-workflow"), folder]) {
    if (create) ensureDirectory(dir)
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) ||
        (dir === folder && (info.mode & 0o7777) !== 0o700)) throw Error("unsafe state directory")
  }
  if (realpathSync(folder) !== folder) throw Error("linked state directory")
  return join(folder, "enabled.json")
}

function privateFile(path) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() ||
      (info.mode & 0o7777) !== 0o600)) throw Error("unsafe grant")
  return info
}

// Same exact bytes and file checks as runtime/plans/antigravity/agy.py.
export function agyEnabled(env = process.env) {
  try {
    const path = grantPath(env)
    const info = privateFile(path)
    if (info?.size !== 5) return false
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const actual = fstatSync(fd)
      const bytes = Buffer.alloc(7)
      return actual.dev === info.dev && actual.ino === info.ino && actual.nlink === 1 &&
        readSync(fd, bytes) === 5 && bytes.toString("utf8", 0, 5) === "true\n"
    } finally { closeSync(fd) }
  } catch { return false }
}

function save(enabled) {
  const path = grantPath(process.env, true)
  privateFile(path)
  const temp = `${path}.${randomBytes(12).toString("hex")}`
  const fd = openSync(temp, "wx", 0o600)
  try {
    try { writeFileSync(fd, enabled ? "true\n" : "false\n") } finally { closeSync(fd) }
    privateFile(temp)
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch {}
    throw error
  }
}

const usage = "Usage: /vibe-agy-cli for status, /vibe-agy-cli on or /vibe-agy-cli off."
function message(arg) {
  if (arg && arg !== "on" && arg !== "off") return usage
  if (arg) {
    try { save(arg === "on") } catch {
      return "Could not save Antigravity CLI permission. Check ownership and permissions on your vibe-workflow/agy-cli state folder."
    }
  }
  const status = `Antigravity CLI: ${agyEnabled() ? "on" : "off"} for all projects.`
  if (arg === "off") return `${status} Running tasks can finish.`
  return `${status} When on, Vibe Workflow can list models, check sign-in and quota, and delegate tasks. ${usage}`
}

export async function registerAgyCommand(ctx) {
  if (typeof ctx.command?.transform !== "function" || typeof ctx.session?.synthetic !== "function") return
  await ctx.command.transform(editor => editor.add({
    name: "vibe-agy-cli",
    description: "Check Antigravity CLI permission or set it to on or off for all projects.",
    execute: async ({ sessionID, prompt }) => {
      const text = message(typeof prompt?.text === "string" ? prompt.text.trim() : "")
      await ctx.session.synthetic({ sessionID, resume: false, text, description: text })
    },
  }))
}
