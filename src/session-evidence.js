import { lstat } from "node:fs/promises"
import { join, relative, resolve } from "node:path"

const excluded = /^(?:\.git|\.vibe-workflow|\.superpowers|\.impeccable|docs\/vibe-workflow\/council-sessions|docs\/superpowers\/(?:plans|specs))(?:\/|$)/
const valid = path => typeof path === "string" && path && !/[\0\\]/.test(path) && !path.split("/").includes("..")

// Keep one pending assistant step per session. A late hook cannot join a different step.
export function createEvidence() {
  const pending = new Map()
  return {
    forget: id => pending.delete(id),
    clear: () => pending.clear(),
    after({ sessionID, messageID, status, tool, input, result }, directory, admission) {
      if (!directory || status !== "completed" || typeof messageID !== "string" || !messageID) return
      const files = tool === "patch" ? result?.metadata?.files :
        tool === "edit" || tool === "write" ? [{ file: input?.path, status: "modified" }] : null
      if (!Array.isArray(files)) return
      let batch = pending.get(sessionID)
      for (const item of files) {
        if (!valid(item?.file) || !["added", "modified", "deleted"].includes(item.status) ||
            (item.status === "modified" && item.additions === 0 && item.deletions === 0)) continue
        const path = relative(directory, resolve(directory, item.file))
        if (!valid(path) || excluded.test(path)) continue
        if (batch?.messageID !== messageID) {
          batch = { messageID, directory, admission, paths: new Set() }
          pending.set(sessionID, batch)
          if (pending.size > 128) pending.delete(pending.keys().next().value)
        }
        if (batch.paths.size >= 128) break
        batch.paths.add(path)
      }
    },
    take({ location, data: { sessionID, assistantMessageID, files } }, accept) {
      const batch = pending.get(sessionID)
      if (!batch || batch.messageID !== assistantMessageID || location?.directory !== batch.directory) return []
      pending.delete(sessionID)
      if (!Array.isArray(files)) return []
      const snapshot = new Set(files)
      const matches = [...batch.paths].filter(path => snapshot.has(path))
      if (matches.length) accept?.(matches, batch.admission)
      return matches
    },
  }
}

export async function workPaths(top, cwd, paths) {
  const accepted = new Set()
  const info = path => lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error
  })
  candidates: for (const file of paths.slice(0, 128)) {
    if (!valid(file)) continue
    const path = relative(top, resolve(cwd, file))
    if (!valid(path) || excluded.test(path)) continue
    let parent = top
    try {
      for (const part of path.split("/")) {
        parent = join(parent, part)
        const entry = await info(parent)
        if (!entry) break // A deleted path can have missing parents.
        if (entry.isSymbolicLink() || (entry.isDirectory() && await info(join(parent, ".git")))) continue candidates
      }
    } catch { continue }
    accepted.add(path)
  }
  return accepted
}
