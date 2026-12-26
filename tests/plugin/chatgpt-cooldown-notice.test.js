import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { RECHECK_ERRORS } from "../../src/council.js"

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
process.env.VCW_TEST_HOME = mkdtempSync(join(tmpdir(), "vcw-test-home-"))
process.env.XDG_STATE_HOME = await realpath(process.env.VCW_TEST_HOME)

const ECHO = `from pathlib import Path\nprint(Path(__file__).resolve().parents[1].joinpath("answer.json").read_text())\n`
const TASK = { files: "1-2", spec: "exact", risk: "reversible" }
const MODEL = {
  id: "gpt-x", modelID: "gpt-x", providerID: "openai", type: "chat", family: "gpt",
  name: "GPT X", package: "@ai-sdk/openai", settings: {}, headers: {}, capabilities: { tools: true },
  variants: [{ id: "high" }], time: { released: 1767225600000 }, cost: { input: 0, output: 0 },
  status: "active", enabled: true, limit: { context: 100000, output: 32000 },
}

async function setupEchoFixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-cooldown-notice-")))
  for (const name of ["index.js", "package.json", "src", "config", "skills"]) {
    await cp(join(REPO, name), join(root, name), { recursive: true })
  }
  await mkdir(join(root, "scripts"), { recursive: true })
  await cp(join(REPO, "scripts", "vibe-select.py"), join(root, "scripts", "vibe-select.py"))
  await writeFile(join(root, "scripts", "select.py"), ECHO)
  await mkdir(join(root, ".vibe-workflow"), { recursive: true })
  await writeFile(join(root, ".vibe-workflow", "settings.json"),
    JSON.stringify({ version: 1, features: [{ smart_router: { enabled: true } }] }))
  const tools = new Map([["subagent", Object.freeze({ native: true })]])
  const ctx = {
    location: { directory: root },
    options: { state_dir: join(root, "state") },
    tool: { transform: async (cb) => cb({ add: (tool) => tools.set(tool.name, tool) }) },
    skill: { transform: async (cb) => cb({ add: () => {} }) },
    session: { hook: async () => {}, get: async () => undefined },
    model: { list: async () => ({ location: { directory: root }, data: [MODEL] }) },
  }
  const plugin = (await import(pathToFileURL(join(root, "index.js")))).default
  const cleanup = await plugin.setup(ctx)
  const execute = async (sessionID) => JSON.parse(
    (await tools.get("smart_router_select").execute(
      { v: 2, work_kind: "review", task: TASK },
      { signal: new AbortController().signal, sessionID },
    )).content,
  )
  return { root, cleanup, execute, answerFile: join(root, "answer.json") }
}

test("JS RECHECK_ERRORS stays identical to Python codex.ERRORS", () => {
  const py = JSON.parse(execFileSync(
    "python3", ["-B", "-c", "import json; from runtime.plans.chatgpt import codex; print(json.dumps(sorted(codex.ERRORS)))"],
    { cwd: REPO, encoding: "utf8" },
  ))
  assert.deepEqual([...RECHECK_ERRORS].sort(), py)
})

test("failureAdvice surfaces recheck_error once per code and ignores untrusted values on a fresh session", async () => {
  const f = await setupEchoFixture()
  const baseCooldown = { estimated_until: 1893456000, recovery: "unverified" }
  const baseAnswer = {
    state: "no_selection", route: null, reason: "no_eligible_route",
    excluded: [{ reason: "quota_exhausted", route: "opencode-chatgpt-subscription:example" }],
    admission: false, reservation: false, spend_permit: false,
  }
  const plainExpected = "vibe-workflow: Smart Router found no eligible route. "
    + "Check usage limits or try again later. "
    + "ChatGPT cooldown is estimated to end at 2030-01-01T00:00:00.000Z. "
    + "OpenCode has not verified quota recovery."
  try {
    // 1. Plain cooldown notice emitted once, then deduped.
    await writeFile(f.answerFile, JSON.stringify({ ...baseAnswer, chatgpt_cooldown: baseCooldown }))
    assert.equal((await f.execute("ses_cooldown")).notice, plainExpected)
    assert.equal((await f.execute("ses_cooldown")).notice, null)

    // 2. Newly appearing recheck_error bypasses the plain dedup key once, then dedups.
    await writeFile(f.answerFile, JSON.stringify({
      ...baseAnswer, chatgpt_cooldown: { ...baseCooldown, recheck_error: "codex_timeout" },
    }))
    assert.equal((await f.execute("ses_cooldown")).notice, `${plainExpected} Last Codex quota recheck timed out.`)
    assert.equal((await f.execute("ses_cooldown")).notice, null)

    // 3. Untrusted recheck_error on a fresh session emits plain notice (never leaking the string) and uses plain dedup key.
    await writeFile(f.answerFile, JSON.stringify({
      ...baseAnswer, chatgpt_cooldown: { ...baseCooldown, recheck_error: "arbitrary_error" },
    }))
    const untrusted = await f.execute("ses_untrusted")
    assert.equal(untrusted.notice, plainExpected)
    assert.ok(!untrusted.notice.includes("arbitrary_error"))
    await writeFile(f.answerFile, JSON.stringify({ ...baseAnswer, chatgpt_cooldown: baseCooldown }))
    assert.equal((await f.execute("ses_untrusted")).notice, null)
  } finally {
    await f.cleanup?.()
    await rm(f.root, { recursive: true })
  }
})
