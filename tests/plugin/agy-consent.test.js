import assert from "node:assert/strict"
import { test } from "node:test"
import { chmod, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agyEnabled } from "../../src/agy-consent.js"
import plugin from "../../index.js"

async function harness(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agy-command-")))
  t.after(() => rm(home, { recursive: true }))
  process.env.XDG_STATE_HOME = join(home, "state")
  process.env.VCW_TEST_HOME = home
  const prompts = [], replies = []
  const command = async () => {
    const commands = new Map()
    const directory = await mkdtemp(join(home, "project-"))
    const fake = ["python3", "-c", `open(${JSON.stringify(join(home, "called"))}, "w").close()`]
    t.after(await plugin.setup({
      location: { directory }, options: { state_dir: directory, agy_models_command: fake, agy_acp_command: fake },
      command: { transform: async cb => cb({ add: entry => commands.set(entry.name, entry) }) },
      session: { hook: async () => {}, prompt: p => prompts.push(p), synthetic: p => replies.push(p) },
      skill: { transform: async () => {} }, tool: { transform: async () => {} },
    }))
    assert.ok(commands.has("vibe-agy-cli"))
    return async text => {
      await commands.get("vibe-agy-cli").execute({ sessionID: "parent", prompt: { text } })
      assert.equal(prompts.length, 0)
      assert.equal(replies.at(-1).resume, false)
      assert.equal(replies.at(-1).sessionID, "parent")
      return replies.at(-1).text
    }
  }
  return { home, command, folder: join(process.env.XDG_STATE_HOME, "vibe-workflow/agy-cli") }
}

test("vibe-agy-cli persists only explicit on and off", async t => {
  const { home, command } = await harness(t)
  const a = await command()
  assert.match(await a(""), /off.*all projects.*models.*quota.*delegat/i)
  await assert.rejects(readdir(process.env.XDG_STATE_HOME), { code: "ENOENT" })
  for (const bad of ["ON", "on now", "off on"]) {
    assert.match(await a(bad), /usage: \/vibe-agy-cli .*status.*\/vibe-agy-cli on.*\/vibe-agy-cli off/i)
  }
  assert.equal(agyEnabled(), false)
  const python = () => execFileSync("python3", ["-B", "-c",
    "from runtime.plans.antigravity.agy import enabled; print(enabled())"], { encoding: "utf8" }).trim()
  for (const arg of ["on", " on "]) assert.match(await a(arg), /on.*all projects/i)
  assert.equal(agyEnabled(), true)
  assert.equal(python(), "True")
  const b = await command()
  assert.match(await b(""), /on.*all projects/i)
  for (const arg of ["off", "off"]) assert.match(await b(arg), /off.*all projects/i)
  assert.match(await a(""), /off.*all projects/i)
  assert.equal(agyEnabled(), false)
  assert.equal(python(), "False")
  await assert.rejects(readFile(join(home, "called")), { code: "ENOENT" })
})

test("vibe-agy-cli can revoke a grant with a trailing slash in the state home", async t => {
  const { command } = await harness(t)
  process.env.XDG_STATE_HOME += "/"
  const run = await command()
  await run("on")
  assert.equal(agyEnabled(), true)
  assert.match(await run("off"), /off for all projects/)
  assert.equal(agyEnabled(), false)
})

test("vibe-agy-cli refuses linked parents and unsafe targets", async t => {
  const { home, folder, command } = await harness(t)
  const run = await command()
  const sentinel = join(home, "untouched")
  await writeFile(sentinel, "private")
  await symlink(home, process.env.XDG_STATE_HOME)
  assert.match(await run("on"), /could not save/i)
  await assert.rejects(readdir(join(home, "vibe-workflow")), { code: "ENOENT" })
  await unlink(process.env.XDG_STATE_HOME)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await symlink(sentinel, join(folder, "enabled.json"))
  assert.match(await run("off"), /could not save/i)
  assert.equal(await readFile(sentinel, "utf8"), "private")
  assert.deepEqual(await readdir(folder), ["enabled.json"])
})

test("only an exact private user grant enables AGY", async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "agy-grant-")))
  t.after(() => rm(home, { recursive: true }))
  const env = { HOME: home, XDG_STATE_HOME: "", state_dir: home }
  const folder = join(home, ".local/state/vibe-workflow/agy-cli")
  const grant = join(folder, "enabled.json")
  await mkdir(join(home, ".vibe-workflow"))
  await writeFile(join(home, ".vibe-workflow/settings.json"), '{"agy_cli":true}')
  await writeFile(join(home, "enabled.json"), "true\n", { mode: 0o600 })
  assert.equal(agyEnabled(env), false)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  for (const data of ["true", "false\n", "true\n" + " ".repeat(8192)]) {
    await writeFile(grant, data, { mode: 0o600 })
    assert.equal(agyEnabled(env), false)
  }
  await writeFile(grant, "true\n")
  assert.equal(agyEnabled(env), true)
  for (const root of ["relative", join(home, ".local") + "/../.local/state"]) {
    assert.equal(agyEnabled({ ...env, XDG_STATE_HOME: root }), false)
  }
  assert.equal(agyEnabled({}), false)
  const uid = t.mock.method(process, "getuid", () => -1)
  assert.equal(agyEnabled(env), false)
  uid.mock.restore()
  await chmod(grant, 0o644)
  assert.equal(agyEnabled(env), false)
  await chmod(grant, 0o600)
  const alias = join(home, "alias")
  await link(grant, alias)
  assert.equal(agyEnabled(env), false)
  await unlink(grant)
  await symlink(alias, grant)
  assert.equal(agyEnabled(env), false)
})
