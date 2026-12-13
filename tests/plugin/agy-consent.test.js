import assert from "node:assert/strict"
import { test } from "node:test"
import { chmod, link, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agyEnabled } from "../../src/agy-consent.js"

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
