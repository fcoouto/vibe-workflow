import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { isAbsolute, join } from "node:path"

// Keep this private preference independent of the project's router state_dir.
function grantPath(env) {
  const base = env.XDG_STATE_HOME || env.HOME
  if (!base || !isAbsolute(base) || base.split("/").includes("..")) throw Error("unsafe state root")
  const root = env.XDG_STATE_HOME ? join(base) : join(base, ".local/state")
  const folder = join(root, "vibe-workflow", "agy-cli")
  for (const dir of [root, join(root, "vibe-workflow"), folder]) {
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
