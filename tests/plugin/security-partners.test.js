import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { test } from "node:test"
import { SECURITY_PARTNERS, checkSecurityPartners } from "../../src/security-partners.js"

const OPENCODE = [".opencode", "skills"]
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
  assert.deepEqual(await checkSecurityPartners(home), { state: "ready", reason: null, missing: [] })
})

test("an absent skill is reported as missing", async (t) => {
  const home = await tempDir(t)
  await installAll(home, SHARED, ["sharp-edges"])
  assert.deepEqual(await checkSecurityPartners(home), missingOf(["sharp-edges"]))
})

test("a SKILL.md directory or an empty folder does not count", async (t) => {
  const home = await tempDir(t)
  await installAll(home, SHARED, ["sharp-edges", "agentic-actions-auditor"])
  await mkdir(join(home, ...SHARED, "sharp-edges", "SKILL.md"), { recursive: true })
  await mkdir(join(home, ...SHARED, "agentic-actions-auditor"))
  assert.deepEqual(await checkSecurityPartners(home), missingOf(["sharp-edges", "agentic-actions-auditor"]))
})

test("a link inside the OpenCode root into the shared root counts", async (t) => {
  const home = await tempDir(t)
  await installAll(home, SHARED, ["differential-review"])
  await install(home, SHARED, "dr-target", "---\nname: differential-review\n---\n")
  await mkdir(join(home, ...OPENCODE), { recursive: true })
  await symlink(join(home, ...SHARED, "dr-target"), join(home, ...OPENCODE, "differential-review"), "dir")
  assert.deepEqual(await checkSecurityPartners(home), { state: "ready", reason: null, missing: [] })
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
    assert.deepEqual(await checkSecurityPartners(home), missingOf(["sharp-edges"]), label)
  }
  if (process.getuid?.() === 0) return
  const home = await tempDir(t)
  await installAll(home)
  const path = join(home, ...SHARED, "sharp-edges", "SKILL.md")
  await chmod(path, 0o000)
  assert.deepEqual(await checkSecurityPartners(home), missingOf(["sharp-edges"]), "unreadable")
})

// Readiness of a home whose sharp-edges document is `document`, the other three skills being valid.
async function withDocument(t, document) {
  const home = await tempDir(t)
  await installAll(home, SHARED, ["sharp-edges"])
  await install(home, SHARED, "sharp-edges", document)
  return checkSecurityPartners(home)
}
const READY = { state: "ready", reason: null, missing: [] }

test("a quoted name, a later name line or Windows line endings still identify the skill", async (t) => {
  for (const document of ['---\nname: "sharp-edges"\n---\n', "---\nname: 'sharp-edges'\n---\n",
    "---\ndescription: x\nname:   sharp-edges  \n---\n", "---\r\nname: sharp-edges\r\n---\r\n"]) {
    assert.deepEqual(await withDocument(t, document), READY, document)
  }
})

test("an inline comment after the name is not part of it, unless it is inside quotes", async (t) => {
  for (const document of ["---\nname: sharp-edges # the skill\n---\n", "---\nname: sharp-edges\t#x\n---\n",
    '---\nname: "sharp-edges" # the skill\n---\n', "---\nname: sharp-edges\nmetadata:\n  name: other\n---\n"]) {
    assert.deepEqual(await withDocument(t, document), READY, document)
  }
  for (const document of ['---\nname: "sharp-edges # the skill"\n---\n', "---\nname: sharp-edges#the-skill\n---\n",
    "---\nname: # sharp-edges\n---\n", '---\nname: "sharp-edges" trailing\n---\n', '---\nname: "sharp-edges\n---\n',
    "---\nmetadata:\n  name: sharp-edges\n---\n"]) {
    assert.deepEqual(await withDocument(t, document), missingOf(["sharp-edges"]), document)
  }
})

test("more than one top-level name in the frontmatter does not count", async (t) => {
  for (const document of ["---\nname: sharp-edges\nname: dr-target\n---\n", "---\nname: dr-target\nname: sharp-edges\n---\n",
    "---\nname: sharp-edges\ndescription: x\nname: sharp-edges\n---\n", '---\n"name": dr-target\nname: sharp-edges\n---\n',
    "---\nname: sharp-edges\nname : dr-target\n---\n"]) {
    assert.deepEqual(await withDocument(t, document), missingOf(["sharp-edges"]), document)
  }
})

test("only the first 8 KiB are read: a large body counts, a header that closes later does not", async (t) => {
  const header = "---\nname: sharp-edges\ndescription: Fixture.\n---\n"
  assert.deepEqual(await withDocument(t, header + "body\n".repeat(400000)), READY, "a short header with a 2 MB body")
  const fill = (length) => "x".repeat(length)
  const late = `---\nname: sharp-edges\ndescription: ${fill(8192)}\n---\n`
  assert.deepEqual(await withDocument(t, late), missingOf(["sharp-edges"]), "the header closes after 8 KiB")
  // The 8 KiB end on what looks like the closing line, but the line goes on and the header closes later.
  const start = "---\nname: sharp-edges\ndescription: "
  const cut = `${start}${fill(8192 - start.length - 4)}\n---`
  assert.equal(Buffer.byteLength(cut), 8192)
  assert.deepEqual(await withDocument(t, `${cut}more\n---\n`), missingOf(["sharp-edges"]), "a cut delimiter line")
  const fits = `${start}${fill(8192 - start.length - 5)}\n---\n`
  assert.equal(Buffer.byteLength(fits), 8192)
  assert.deepEqual(await withDocument(t, `${fits}body\n`), READY, "a header that closes exactly at 8 KiB")
})

test("a relative checkout path reports every skill missing", async (t) => {
  const home = await tempDir(t)
  await installAll(home)
  const below = relative(process.cwd(), home)
  assert.deepEqual(await checkSecurityPartners(below), missingOf([...SECURITY_PARTNERS]))
})

test("a folder linked to a directory outside both roots does not count", async (t) => {
  const home = await tempDir(t), outside = await tempDir(t)
  await installAll(home, SHARED, ["sharp-edges"])
  await install(outside, [], "sharp-edges")
  await symlink(join(outside, "sharp-edges"), join(home, ...SHARED, "sharp-edges"), "dir")
  assert.deepEqual(await checkSecurityPartners(home), missingOf(["sharp-edges"]))
})

test("a SKILL.md linked to a file outside both roots does not count", async (t) => {
  const home = await tempDir(t), outside = await tempDir(t)
  await installAll(home)
  await writeFile(join(outside, "SKILL.md"), "---\nname: supply-chain-risk-auditor\n---\n")
  const folder = join(home, ...SHARED, "supply-chain-risk-auditor")
  await rm(join(folder, "SKILL.md"))
  await symlink(join(outside, "SKILL.md"), join(folder, "SKILL.md"))
  assert.deepEqual(await checkSecurityPartners(home), missingOf(["supply-chain-risk-auditor"]))
})

test("a checkout that does not exist reports every skill missing without throwing", async (t) => {
  const home = join(await tempDir(t), "missing")
  assert.deepEqual(await checkSecurityPartners(home), missingOf([...SECURITY_PARTNERS]))
})

async function withHome(t, home) {
  const previous = process.env.HOME
  process.env.HOME = home
  t.after(() => { if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous })
}

test("an invalid checkout reports every skill missing without throwing", async (t) => {
  const home = await tempDir(t)
  await installAll(home)
  await withHome(t, home)
  for (const options of [undefined, null, 42, {}, ""]) {
    assert.deepEqual(await checkSecurityPartners(options), missingOf([...SECURITY_PARTNERS]), JSON.stringify(options))
  }
})

test("user and sibling copies do not count for this checkout, including through a linked root", async (t) => {
  const home = await tempDir(t), checkout = await tempDir(t), sibling = await tempDir(t)
  await installAll(home)
  await installAll(sibling)
  await withHome(t, home)
  assert.deepEqual(await checkSecurityPartners(home), missingOf([...SECURITY_PARTNERS]))
  await symlink(join(sibling, ".agents"), join(checkout, ".agents"), "dir")
  assert.deepEqual(await checkSecurityPartners(checkout), missingOf([...SECURITY_PARTNERS]))
})

test("two distinct local copies do not count as one ready security skill", async (t) => {
  const checkout = await tempDir(t)
  await installAll(checkout)
  await install(checkout, OPENCODE, "sharp-edges")
  assert.deepEqual(await checkSecurityPartners(checkout), missingOf(["sharp-edges"]))
})

test("a user-wide skill root linked into the checkout never counts as project-local", async (t) => {
  const home = await tempDir(t), checkout = await tempDir(t)
  await installAll(checkout)
  await mkdir(join(home, ".agents"))
  await symlink(join(checkout, ...SHARED), join(home, ...SHARED), "dir")
  await withHome(t, home)
  assert.deepEqual(await checkSecurityPartners(checkout), missingOf([...SECURITY_PARTNERS]))
})

test("a nested checkout under a skill folder cannot provide its parent's skills", async (t) => {
  const checkout = await tempDir(t)
  await installAll(checkout, SHARED, ["sharp-edges"])
  const nested = join(checkout, ...SHARED, "nested-worktree")
  const skill = await install(nested, SHARED, "sharp-edges")
  await writeFile(join(nested, ".git"), "gitdir: fixture\n")
  await symlink(skill, join(checkout, ...SHARED, "sharp-edges"), "dir")
  assert.deepEqual(await checkSecurityPartners(checkout), missingOf(["sharp-edges"]))
})
