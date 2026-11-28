import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { test } from "node:test"
import { SECURITY_PARTNERS, checkSecurityPartners } from "../../src/security-partners.js"

const OPENCODE = [".config", "opencode", "skills"]
const SHARED = [".agents", "skills"]

async function tempDir(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "vibe-partners-")))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function install(home, root, name, document = `---\nname: ${name}\ndescription: Fixture.\n---\n\n# Fixture\n`) {
  const folder = join(home, ...root, name)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, "SKILL.md"), document)
  return folder
}

async function installAll(home, root = SHARED, skip = []) {
  for (const name of SECURITY_PARTNERS) if (!skip.includes(name)) await install(home, root, name)
}

const missingOf = (names) => ({ state: "setup_needed", reason: "partner_skills_missing", missing: names })

test("the four Trail of Bits skills are named in the required order", () => {
  assert.deepEqual([...SECURITY_PARTNERS],
    ["differential-review", "sharp-edges", "agentic-actions-auditor", "supply-chain-risk-auditor"])
})

test("all four skills in the shared folder are ready", async (t) => {
  const home = await tempDir(t)
  await installAll(home)
  assert.deepEqual(await checkSecurityPartners({ home }), { state: "ready", reason: null, missing: [] })
})

test("an absent skill is reported as missing", async (t) => {
  const home = await tempDir(t)
  await installAll(home, SHARED, ["sharp-edges"])
  assert.deepEqual(await checkSecurityPartners({ home }), missingOf(["sharp-edges"]))
})

test("a SKILL.md directory or an empty folder does not count", async (t) => {
  const home = await tempDir(t)
  await installAll(home, SHARED, ["sharp-edges", "agentic-actions-auditor"])
  await mkdir(join(home, ...SHARED, "sharp-edges", "SKILL.md"), { recursive: true })
  await mkdir(join(home, ...SHARED, "agentic-actions-auditor"))
  assert.deepEqual(await checkSecurityPartners({ home }), missingOf(["sharp-edges", "agentic-actions-auditor"]))
})

test("a link inside the OpenCode root into the shared root counts", async (t) => {
  const home = await tempDir(t)
  await installAll(home, SHARED, ["differential-review"])
  await install(home, SHARED, "dr-target", "---\nname: differential-review\n---\n")
  await mkdir(join(home, ...OPENCODE), { recursive: true })
  await symlink(join(home, ...SHARED, "dr-target"), join(home, ...OPENCODE, "differential-review"), "dir")
  assert.deepEqual(await checkSecurityPartners({ home }), { state: "ready", reason: null, missing: [] })
})

test("an empty, unreadable or misnamed SKILL.md does not count", async (t) => {
  const named = (name) => `---\nname: ${name}\n---\n`
  const documents = { empty: "", "no frontmatter": "# sharp-edges\n", "another skill": named("dr-target"),
    "a longer name": named("sharp-edges-extra"), "name outside the frontmatter": `---\ndescription: x\n---\nname: sharp-edges\n`,
    "unclosed frontmatter": "---\nname: sharp-edges\n" }
  for (const [label, document] of Object.entries(documents)) {
    const home = await tempDir(t)
    await installAll(home, SHARED, ["sharp-edges"])
    await install(home, SHARED, "sharp-edges", document)
    assert.deepEqual(await checkSecurityPartners({ home }), missingOf(["sharp-edges"]), label)
  }
  if (process.getuid?.() === 0) return
  const home = await tempDir(t)
  await installAll(home)
  const path = join(home, ...SHARED, "sharp-edges", "SKILL.md")
  await chmod(path, 0o000)
  assert.deepEqual(await checkSecurityPartners({ home }), missingOf(["sharp-edges"]), "unreadable")
})

test("a quoted name, a later name line or Windows line endings still identify the skill", async (t) => {
  for (const document of ['---\nname: "sharp-edges"\n---\n', "---\nname: 'sharp-edges'\n---\n",
    "---\ndescription: x\nname:   sharp-edges  \n---\n", "---\r\nname: sharp-edges\r\n---\r\n"]) {
    const home = await tempDir(t)
    await installAll(home, SHARED, ["sharp-edges"])
    await install(home, SHARED, "sharp-edges", document)
    assert.deepEqual(await checkSecurityPartners({ home }), { state: "ready", reason: null, missing: [] }, document)
  }
})

test("a home that is not an absolute path reports every skill missing", async (t) => {
  const home = await tempDir(t)
  await installAll(home)
  const below = relative(process.cwd(), home)
  assert.deepEqual(await checkSecurityPartners({ home: below }), missingOf([...SECURITY_PARTNERS]))
  await withHome(t, below)
  assert.deepEqual(await checkSecurityPartners(), missingOf([...SECURITY_PARTNERS]), "from os.homedir()")
})

test("a folder linked to a directory outside both roots does not count", async (t) => {
  const home = await tempDir(t), outside = await tempDir(t)
  await installAll(home, SHARED, ["sharp-edges"])
  await install(outside, [], "sharp-edges")
  await symlink(join(outside, "sharp-edges"), join(home, ...SHARED, "sharp-edges"), "dir")
  assert.deepEqual(await checkSecurityPartners({ home }), missingOf(["sharp-edges"]))
})

test("a SKILL.md linked to a file outside both roots does not count", async (t) => {
  const home = await tempDir(t), outside = await tempDir(t)
  await installAll(home)
  await writeFile(join(outside, "SKILL.md"), "---\nname: supply-chain-risk-auditor\n---\n")
  const folder = join(home, ...SHARED, "supply-chain-risk-auditor")
  await rm(join(folder, "SKILL.md"))
  await symlink(join(outside, "SKILL.md"), join(folder, "SKILL.md"))
  assert.deepEqual(await checkSecurityPartners({ home }), missingOf(["supply-chain-risk-auditor"]))
})

test("a home that does not exist reports every skill missing without throwing", async (t) => {
  const home = join(await tempDir(t), "missing")
  assert.deepEqual(await checkSecurityPartners({ home }), missingOf([...SECURITY_PARTNERS]))
})

async function withHome(t, home) {
  const previous = process.env.HOME
  process.env.HOME = home
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous })
}

test("invalid options or home report every skill missing without throwing", async (t) => {
  const home = await tempDir(t)
  await installAll(home)
  await withHome(t, home)
  for (const options of [null, 42, { home: null }, { home: 42 }, { home: "" }]) {
    assert.deepEqual(await checkSecurityPartners(options), missingOf([...SECURITY_PARTNERS]), JSON.stringify(options))
  }
})

test("no options or no home uses os.homedir()", async (t) => {
  const home = await tempDir(t)
  await installAll(home)
  await withHome(t, home)
  const ready = { state: "ready", reason: null, missing: [] }
  assert.deepEqual(await checkSecurityPartners(), ready)
  assert.deepEqual(await checkSecurityPartners({}), ready)
  assert.deepEqual(await checkSecurityPartners({ home: undefined }), ready)
})
