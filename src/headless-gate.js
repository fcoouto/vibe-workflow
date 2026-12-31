// Reads the account's headless gate file. Any failure, including a missing, linked, foreign or malformed file,
// leaves headless off, so this never throws.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { join } from "node:path"

export const GATE_FILE = "headless.json"
const MAX_BYTES = 4096
const KEYS = ["enabled", "paid_tiers", "v"]
const off = () => ({ enabled: false, paid_tiers: false })

// Only a regular file this user owns, with exactly mode 0600, counts. Unknown owners fail closed.
const privateFile = (stat) => stat.isFile() && typeof process.getuid === "function"
  && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600

function parseGate(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return off()
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return off()
  const keys = Object.keys(value).sort()
  if (keys.length !== KEYS.length || keys.some((key, index) => key !== KEYS[index])) return off()
  if (value.v !== 1 || value.enabled !== true) return off()
  // "only": the owner says every sign-in on this machine is pay per use. A version that does not know it reads "off".
  if (typeof value.paid_tiers !== "boolean" && value.paid_tiers !== "only") return off()
  return { enabled: true, paid_tiers: value.paid_tiers }
}

export async function readGate(stateDir) {
  let fd
  try {
    const path = join(stateDir, GATE_FILE)
    const before = lstatSync(path, { throwIfNoEntry: false })
    if (before === undefined || !privateFile(before)) return off()
    // O_NOFOLLOW makes the open refuse a symlink swapped in after the lstat; the fstat then pins the same inode.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(fd)
    if (!privateFile(opened) || opened.dev !== before.dev || opened.ino !== before.ino) return off()
    const buffer = Buffer.alloc(MAX_BYTES + 1)
    let length = 0
    for (;;) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (count === 0) break
      length += count
      if (length > MAX_BYTES) return off()
    }
    return parseGate(buffer.toString("utf8", 0, length))
  } catch {
    return off()
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}
