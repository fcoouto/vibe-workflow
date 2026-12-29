import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import fsp, { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { createProjectSettings } from "../../src/project.js"
import { registerOnboarding } from "../../src/onboarding.js"
import { SECURITY_PARTNERS } from "../../src/security-partners.js"

// Spawned selectors inherit this, so a real CLI can never reach the network.
process.env.VCW_TEST_HOME = mkdtempSync(join(tmpdir(), "vcw-test-home-"))

async function fixture(t, permission = async () => {}, prepare, configure) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vibe-onboard-")))
  t.after(() => rm(root, { recursive: true }))
  const nested = join(root, "nested")
  await mkdir(nested)
  const { execFileSync } = await import("node:child_process")
  execFileSync("git", ["init", "-q", root])
  const directory = prepare ? await prepare(root) : nested
  const tool = new Map([["subagent", Object.freeze({ native: true })]]), skills = new Map()
  const subagent = tool.get("subagent")
  const assertCalls = []
  const ctx = {
    location: { directory }, options: { state_dir: join(root, "private-router") },
    tool: { transform: async (apply) => apply({ add: (entry) => tool.set(entry.name, entry) }) },
    skill: { transform: async (apply) => apply({ add: (entry) => skills.set(entry.name, entry) }) },
    ...(permission && { permission: { assert: async (request) => { assertCalls.push(request); await permission(request) } } }),
    session: { hook: async () => {} },
  }
  configure?.(ctx)
  const cleanup = await (await import("../../index.js")).default.setup(ctx)
  t.after(() => cleanup?.())
  assert.ok(tool.has("vibe_workflow_onboard"), "onboarding tool is missing")
  const invocation = { sessionID: "ses_fixture", messageID: "msg_fixture", id: "call_fixture", agent: "build",
    signal: new AbortController().signal }
  const path = join(root, ".vibe-workflow", "settings.json")
  return { root, path, tool, skills, ctx, subagent, assertCalls, invocation,
    async execute(input, context = invocation) {
      return JSON.parse((await tool.get("vibe_workflow_onboard").execute({ v: 1, ...input }, context)).content)
    },
    async write(value) {
      await mkdir(join(root, ".vibe-workflow"), { recursive: true })
      await writeFile(path, JSON.stringify(value))
    } }
}

test("preview registers bundled onboarding, defaults on and writes nothing", async (t) => {
  const { execute, root, path, skills, tool, subagent } = await fixture(t)
  const preview = await execute({ op: "preview" })
  assert.equal(preview.root, root)
  assert.equal(preview.client, "opencode")
  assert.equal(preview.enabled, true)
  assert.equal(preview.readiness.state, "setup_needed")
  assert.deepEqual([...skills.keys()], ["vibe-onboard-project", "vibe-prepare-my-workspace", "vibe-pull-requests", "vibe-council", "vibe-project-layout", "vibe-security-review", "smart-router"])
  for (const { id, content } of skills.values()) {
    assert.match(content, /native question tool \(`question` in OpenCode\)/, id)
    assert.match(content, /wait for the user's answer/, id)
  }
  const skill = skills.get("vibe-onboard-project")
  assert.equal(skill.id, "vibe-onboard-project")
  assert.match(tool.get("vibe_workflow_onboard").description, /\bvibe-onboard-project\b/)
  assert.ok((await readFile(skill.path, "utf8")).includes("references/procedure.md"))
  assert.equal(tool.get("subagent"), subagent)
  await assert.rejects(stat(path), { code: "ENOENT" })
  const controller = new AbortController()
  controller.abort()
  const cancelled = await execute({ op: "apply", enabled: true, expected_snapshot: preview.snapshot },
    { sessionID: "ses_fixture", messageID: "msg_fixture", id: "apply", signal: controller.signal })
  assert.equal(cancelled.state, "blocked")
  await assert.rejects(stat(join(root, ".vibe-workflow")), { code: "ENOENT" })
})

test("native edit denial never applies", async (t) => {
  const denial = new Error("fixture native edit denied")
  const { execute, write, path, tool, subagent, assertCalls } = await fixture(t, async () => { throw denial })
  await write({ version: 1, features: [{ smart_router: { enabled: false } }] })
  const original = await readFile(path, "utf8"), preview = await execute({ op: "preview", enabled: true })
  await assert.rejects(execute({ op: "apply", enabled: true, expected_snapshot: preview.snapshot }), denial)
  assert.equal(await readFile(path, "utf8"), original)
  assert.equal(tool.get("subagent"), subagent)
  assert.deepEqual(assertCalls.map(({ action, resources }) => ({ action, resources })),
    [{ action: "edit", resources: ["../.vibe-workflow/settings.json"] }])
})

test("apply checks snapshot and keeps existing opt-out and unknown fields", async (t) => {
  const { execute, write, path, assertCalls } = await fixture(t)
  await write({ version: 1, features: [{ smart_router: { enabled: false } }], future: "PRIVATE-SENTINEL" })
  const current = await execute({ op: "preview" })
  assert.equal(current.enabled, false)
  assert.equal(current.readiness.state, "off")
  assert.ok(!JSON.stringify(current).includes("PRIVATE-SENTINEL"))
  assert.equal(assertCalls.length, 0)
  const preview = await execute({ op: "preview", enabled: true })
  await write({ version: 1, features: [{ smart_router: { enabled: false } }], future: "new" })
  assert.equal((await execute({ op: "apply", enabled: true, expected_snapshot: preview.snapshot })).reason,
    "project_settings_changed")
  const fresh = await execute({ op: "preview", enabled: true })
  const saved = await execute({ op: "apply", enabled: true, expected_snapshot: fresh.snapshot })
  assert.equal(saved.state, "saved")
  assert.equal(saved.readiness.state, "setup_needed")
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    version: 1, features: [{ smart_router: { enabled: true } }], future: "new",
  })
})

test("Creative Tim defaults off and enables project policy separately from workspace availability", async (t) => {
  let data = [], lookups = 0
  const { execute, root, path, assertCalls } = await fixture(t, undefined, undefined, (ctx) => {
    ctx.skill.list = async () => { lookups++; return { data } }
  })
  const request = (input) => execute({ feature: "creative_tim_ui", ...input })
  const initial = await request({ op: "preview" })
  assert.deepEqual([initial.state, initial.previous_enabled, initial.enabled], ["preview", null, false])
  assert.equal(lookups, 0)
  await assert.rejects(stat(path), { code: "ENOENT" })
  const proposal = await request({ op: "preview", enabled: true })
  const saved = await request({ op: "apply", enabled: true, expected_snapshot: proposal.snapshot })
  assert.equal(saved.state, "saved")
  assert.equal(saved.readiness.state, "setup_needed")
  assert.equal(assertCalls.length, 1)
  const folder = join(root, ".agents", "skills", "creative-tim-ui")
  const outside = await realpath(await mkdtemp(join(tmpdir(), "vibe-global-skill-")))
  t.after(() => rm(outside, { recursive: true }))
  const globalPath = join(outside, "SKILL.md")
  await writeFile(globalPath, "---\nname: creative-tim-ui\n---\n")
  data = [{ id: "creative-tim-ui", description: "Creative Tim UI", path: globalPath }]
  assert.equal((await request({ op: "preview" })).readiness.reason, "skill_missing")
  const hidden = join(root, ".claude", "skills", "creative-tim-ui")
  await mkdir(hidden, { recursive: true })
  await writeFile(join(hidden, "SKILL.md"), "---\nname: creative-tim-ui\n---\n")
  data = [{ ...data[0], path: join(hidden, "SKILL.md"), autoinvoke: false }]
  assert.equal((await request({ op: "preview" })).readiness.reason, "skill_not_advertised")
  await rm(join(hidden, "SKILL.md"))
  await mkdir(folder, { recursive: true })
  const local = join(folder, "SKILL.md")
  await writeFile(local, "---\nname: creative-tim-ui\n---\n")
  data = [{ ...data[0], path: local, autoinvoke: false }]
  assert.equal((await request({ op: "preview" })).readiness.reason, "skill_not_advertised")
  data[0].autoinvoke = true
  const ready = await request({ op: "preview" })
  assert.equal(ready.previous_enabled, true)
  assert.equal(ready.readiness.state, "ready")
  assert.equal((await execute({ op: "inspect", feature: "security_review" })).ship_check, false)
})

const gitIn = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
  "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" })
const prefs = (execute, input) => execute({ feature: "git_workflow", ...input })

test("frontend setup preview reports each skill from this checkout without changing settings", async (t) => {
  let data = [], lookups = 0
  const { execute, root, path, assertCalls } = await fixture(t, undefined, undefined, (ctx) => {
    ctx.skill.list = async () => { lookups++; return { data } }
  })
  const request = { feature: "frontend_skills", op: "preview" }
  const initial = await execute(request)
  assert.deepEqual(initial, {
    client: "opencode", state: "preview", root, project: root, project_onboarded: false, checkout_onboarded: false,
    readiness: {
      impeccable: { state: "setup_needed", reason: "skill_missing" },
      "vercel-react-best-practices": { state: "setup_needed", reason: "skill_missing" },
    },
  })
  assert.equal(lookups, 1)

  const local = join(root, ".agents", "skills", "impeccable")
  await mkdir(local, { recursive: true })
  await writeFile(join(local, "SKILL.md"), "---\nname: impeccable\n---\n")
  const outside = await realpath(await mkdtemp(join(tmpdir(), "vibe-global-skill-")))
  t.after(() => rm(outside, { recursive: true }))
  const global = join(outside, "SKILL.md")
  await writeFile(global, "---\nname: vercel-react-best-practices\n---\n")
  data = [{ id: "impeccable", description: "Design", path: join(local, "SKILL.md") },
    { id: "vercel-react-best-practices", description: "React", path: global }]
  assert.deepEqual((await execute(request)).readiness, {
    impeccable: { state: "ready", reason: null },
    "vercel-react-best-practices": { state: "setup_needed", reason: "skill_missing" },
  })
  data.shift()
  assert.equal((await execute(request)).readiness.impeccable.reason, "skill_not_advertised")
  assert.equal((await execute({ ...request, enabled: true })).reason, "invalid_request")
  assert.equal((await execute({ ...request, op: "apply" })).reason, "invalid_request")
  assert.equal(lookups, 3)
  assert.equal(assertCalls.length, 0)
  await assert.rejects(stat(path), { code: "ENOENT" })
})

test("git_workflow preview defaults on with user merge and writes nothing", async (t) => {
  const { execute, path, root } = await fixture(t)
  const preview = await prefs(execute, { op: "preview" })
  assert.deepEqual([preview.client, preview.state, preview.enabled, preview.agent_merge, preview.change],
    ["opencode", "preview", true, false, "create"])
  assert.equal(preview.root, root)
  await assert.rejects(stat(path), { code: "ENOENT" })
})

test("git_workflow apply asks for edit permission and saves only that entry", async (t) => {
  const { execute, write, path, assertCalls } = await fixture(t)
  await write({ version: 1, features: [{ smart_router: { enabled: false } }] })
  const preview = await prefs(execute, { op: "preview", agent_merge: true })
  const saved = await prefs(execute, { op: "apply", enabled: true, agent_merge: true, worktree_cleanup: false, expected_snapshot: preview.snapshot })
  assert.deepEqual([saved.state, saved.enabled, saved.agent_merge], ["saved", true, true])
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).features,
    [{ smart_router: { enabled: false } }, { git_workflow: { enabled: true, agent_merge: true, worktree_cleanup: false } }])
  assert.deepEqual(assertCalls.map(({ action, resources }) => ({ action, resources })),
    [{ action: "edit", resources: ["../.vibe-workflow/settings.json"] }])
})

test("agent_merge with the default feature is invalid and Smart Router results have no agent_merge", async (t) => {
  const { execute } = await fixture(t)
  assert.equal((await execute({ op: "preview", agent_merge: true })).reason, "invalid_request")
  assert.equal((await execute({ feature: "other", op: "preview" })).reason, "invalid_request")
  assert.ok(!("agent_merge" in await execute({ op: "preview" })))
})

test("git_workflow readiness reports guard_unavailable", async (t) => {
  const { execute } = await fixture(t)
  assert.deepEqual((await prefs(execute, { op: "preview" })).readiness, { state: "setup_needed", reason: "guard_unavailable" })
  assert.deepEqual((await prefs(execute, { op: "preview", enabled: false })).readiness, { state: "off", reason: null })
})

test("skip saves enabled false and agent_merge false with readiness off", async (t) => {
  const { execute, path } = await fixture(t)
  const preview = await prefs(execute, { op: "preview", enabled: false, agent_merge: false, worktree_cleanup: false })
  const saved = await prefs(execute, { op: "apply", enabled: false, agent_merge: false, worktree_cleanup: false, expected_snapshot: preview.snapshot })
  assert.deepEqual([saved.state, saved.readiness], ["saved", { state: "off", reason: null }])
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).features,
    [{ git_workflow: { enabled: false, agent_merge: false, worktree_cleanup: false } }])
})

test("git_workflow apply without agent_merge or worktree_cleanup is blocked", async (t) => {
  const { execute, path } = await fixture(t)
  const preview = await prefs(execute, { op: "preview" })
  assert.equal((await prefs(execute, { op: "apply", enabled: true, expected_snapshot: preview.snapshot })).reason, "invalid_request")
  assert.equal((await prefs(execute, { op: "apply", enabled: true, agent_merge: false, expected_snapshot: preview.snapshot })).reason,
    "invalid_request")
  await assert.rejects(stat(path), { code: "ENOENT" })
})

test("worktree_cleanup with the default feature is invalid", async (t) => {
  const { execute } = await fixture(t)
  assert.equal((await execute({ op: "preview", worktree_cleanup: true })).reason, "invalid_request")
  assert.equal((await execute({ op: "preview", worktree_cleanup: "yes", feature: "git_workflow" })).reason, "invalid_request")
})

test("preview reports previous_worktree_cleanup null for a file saved before this feature", async (t) => {
  const { execute, write } = await fixture(t)
  await write({ version: 1, features: [{ git_workflow: { enabled: true, agent_merge: true } }] })
  const preview = await prefs(execute, { op: "preview" })
  assert.deepEqual([preview.previous_worktree_cleanup, preview.previous_agent_merge, preview.worktree_cleanup, preview.change],
    [null, true, false, "update"])
})

test("an applied worktree_cleanup true is saved and read back", async (t) => {
  const { execute, path } = await fixture(t)
  const preview = await prefs(execute, { op: "preview", worktree_cleanup: true })
  assert.equal(preview.worktree_cleanup, true)
  const saved = await prefs(execute, { op: "apply", enabled: true, agent_merge: false, worktree_cleanup: true,
    expected_snapshot: preview.snapshot })
  assert.deepEqual([saved.state, saved.worktree_cleanup], ["saved", true])
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).features,
    [{ git_workflow: { enabled: true, agent_merge: false, worktree_cleanup: true } }])
  const again = await prefs(execute, { op: "preview" })
  assert.deepEqual([again.previous_worktree_cleanup, again.change], [true, "none"])
})

test("both choices apply in sequence on a primary checkout", async (t) => {
  const { execute, path } = await fixture(t)
  const router = await execute({ op: "preview", enabled: true })
  const pullRequests = await prefs(execute, { op: "preview", enabled: true, agent_merge: false, worktree_cleanup: false })
  assert.equal(router.snapshot, pullRequests.snapshot)
  assert.equal((await execute({ op: "apply", enabled: true, expected_snapshot: router.snapshot })).state, "saved")
  assert.equal((await prefs(execute, { op: "apply", enabled: true, agent_merge: false, worktree_cleanup: false,
    expected_snapshot: pullRequests.snapshot })).reason, "project_settings_changed")
  const again = await prefs(execute, { op: "preview", enabled: true, agent_merge: false, worktree_cleanup: false })
  assert.equal(again.change, "update")
  assert.equal((await prefs(execute, { op: "apply", enabled: true, agent_merge: false, worktree_cleanup: false, expected_snapshot: again.snapshot })).state, "saved")
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).features,
    [{ smart_router: { enabled: true } }, { git_workflow: { enabled: true, agent_merge: false, worktree_cleanup: false } }])
})

test("a missing ctx.permission blocks git_workflow apply", async (t) => {
  const { execute, path } = await fixture(t, null)
  const preview = await prefs(execute, { op: "preview" })
  const blocked = await prefs(execute, { op: "apply", enabled: true, agent_merge: false, worktree_cleanup: false, expected_snapshot: preview.snapshot })
  assert.equal(blocked.reason, "project_permission_unavailable")
  await assert.rejects(stat(path), { code: "ENOENT" })
})

// A session in a subfolder of a linked worktree; main's own file is `path`, the worktree's is `own`.
const inLinked = async (root) => {
  gitIn(root, "commit", "--allow-empty", "-qm", "fixture")
  const linked = join(root, "linked"), nested = join(linked, "nested")
  gitIn(root, "worktree", "add", "--detach", linked)
  await mkdir(nested)
  return nested
}

test("agy_cli is not a feature", async (t) => {
  const { execute, tool } = await fixture(t)
  const schema = tool.get("vibe_workflow_onboard")
  assert.ok(!schema.input.properties.feature.enum.includes("agy_cli"))
  assert.doesNotMatch(schema.description, /agy_cli/)
  for (const op of ["preview", "inspect", "apply"]) {
    assert.equal((await execute({ feature: "agy_cli", op })).reason, "invalid_request", op)
  }
})

test("frontend setup distinguishes a worktree onboarding save from primary-checkout eligibility", async (t) => {
  const { execute, root, path, write, assertCalls } = await fixture(t, undefined, inLinked, (ctx) => {
    ctx.skill.list = async () => { throw new Error("unavailable catalog") }
  })
  const front = () => execute({ op: "preview", feature: "frontend_skills" })
  await write({ version: 1, features: [{ git_workflow: { enabled: false } }] })
  const inherited = await front()
  assert.deepEqual([inherited.project_onboarded, inherited.checkout_onboarded], [true, false])
  await rm(path)

  const settings = { feature: "smart_router", enabled: false }
  const preview = await execute({ ...settings, op: "preview" })
  const saved = await execute({ ...settings, op: "apply", expected_snapshot: preview.snapshot })
  assert.equal(saved.state, "saved")
  const local = await front()
  assert.deepEqual([local.root, local.project, local.project_onboarded, local.checkout_onboarded],
    [join(root, "linked"), root, false, true])
  assert.deepEqual(local.readiness, {
    impeccable: { state: "setup_needed", reason: "skill_catalog_unavailable" },
    "vercel-react-best-practices": { state: "setup_needed", reason: "skill_catalog_unavailable" },
  })
  await assert.rejects(stat(path), { code: "ENOENT" })
  await write({ version: 1, features: [{ git_workflow: { enabled: false } }] })
  assert.equal((await front()).project_onboarded, true)
  assert.equal(assertCalls.length, 1)
})

test("frontend setup can use a confirmed local save when the repo has no primary checkout", async (t) => {
  const { execute, root } = await fixture(t, undefined, async (root) => {
    const bare = join(root, "bare.git"), linked = join(root, "linked")
    gitIn(root, "init", "-q", "--bare", bare)
    gitIn(bare, "worktree", "add", "-q", "--orphan", "-b", "main", linked)
    return linked
  }, (ctx) => {
    ctx.skill.list = async () => ({ data: [] })
  })
  const choice = { feature: "smart_router", enabled: false }
  const preview = await execute({ op: "preview", ...choice })
  assert.equal((await execute({ op: "apply", ...choice, expected_snapshot: preview.snapshot })).state, "saved")
  const result = await execute({ op: "preview", feature: "frontend_skills" })
  assert.deepEqual([result.state, result.root, result.checkout_onboarded, result.project_onboarded],
    ["preview", join(root, "linked"), true, false])
  assert.equal(result.readiness.impeccable.reason, "skill_missing")
})

test("linked worktree saves onboarding choices locally while Creative Tim guidance follows main", async (t) => {
  let context
  const { execute, path, root, assertCalls, write } = await fixture(t, async () => {}, inLinked, (ctx) => {
    ctx.session.hook = async (name, handler) => { if (name === "context") context = handler }
  })
  const own = join(root, "linked", ".vibe-workflow", "settings.json")
  for (const input of [{ feature: "smart_router", enabled: true },
    { feature: "git_workflow", enabled: true, agent_merge: false, worktree_cleanup: true },
    { feature: "session_titles", enabled: true },
    { feature: "security_review", enabled: true }, { feature: "creative_tim_ui", enabled: true }]) {
    const preview = await execute({ op: "preview", ...input })
    assert.equal(preview.root, join(root, "linked"))
    assert.equal((await execute({ op: "apply", ...input, expected_snapshot: preview.snapshot })).state, "saved")
  }
  await assert.rejects(stat(path), { code: "ENOENT" })
  assert.deepEqual(JSON.parse(await readFile(own, "utf8")).features, [{ smart_router: { enabled: true } },
    { git_workflow: { enabled: true, agent_merge: false, worktree_cleanup: true } }, { session_titles: { enabled: true } },
    { security_review: { enabled: true } }, { creative_tim_ui: { enabled: true } }])
  assert.deepEqual(assertCalls.map(({ resources }) => resources), Array(5).fill(["../.vibe-workflow/settings.json"]))
  const id = { type: "string" }
  const event = { tools: { skill: { input: { properties: { id } } } } }
  await context(event)
  assert.doesNotMatch(id.description, /creative-tim-ui/)
  await write({ version: 1, features: [{ creative_tim_ui: { enabled: true } }] })
  await context(event)
  assert.match(id.description, /creative-tim-ui/)
})

test("keeping every choice in the split case saves once and enables checkout-local titles", async (t) => {
  const { execute, write, path, root, assertCalls } = await fixture(t, async () => {}, inLinked)
  const git = { git_workflow: { enabled: true, agent_merge: true, worktree_cleanup: true } }
  await write({ version: 1, features: [git, { session_titles: { enabled: true } }] })
  const own = join(root, "linked", ".vibe-workflow", "settings.json"), before = await readFile(path, "utf8")
  await mkdir(join(root, "linked", ".vibe-workflow"))
  await writeFile(own, JSON.stringify({ version: 1, features: [{ smart_router: { enabled: true } }] }))
  const current = await prefs(execute, { op: "preview" })
  assert.deepEqual([current.previous_enabled, current.previous_agent_merge, current.previous_worktree_cleanup], [true, true, true])
  const inputs = [{ feature: "smart_router", enabled: true }, { feature: "git_workflow", ...git.git_workflow },
    { feature: "session_titles", enabled: true }]
  const changes = []
  for (const input of inputs) {
    const preview = await execute({ op: "preview", ...input })
    changes.push(preview.change)
    assert.equal((await execute({ op: "apply", ...input, expected_snapshot: preview.snapshot })).state,
      input.feature === "smart_router" ? "saved" : "unchanged")
  }
  assert.deepEqual(changes, ["update", "none", "none"])
  assert.equal(assertCalls.length, 1)
  assert.deepEqual(JSON.parse(await readFile(own, "utf8")).features,
    [git, { session_titles: { enabled: true } }, { smart_router: { enabled: true } }])
  assert.equal((await createProjectSettings(join(root, "linked"), "session_titles").inspect()).state, "on")
  for (const input of inputs) assert.equal((await execute({ op: "preview", ...input })).change, "none")
  assert.equal(await readFile(path, "utf8"), before)
})

test("operational git workflow inspection reads main, never onboarding's worktree preferences", async (t) => {
  const { execute, write, root, assertCalls } = await fixture(t, async () => {}, inLinked)
  const folder = join(root, "linked", ".vibe-workflow")
  await mkdir(folder)
  for (const main of [false, true]) {
    await write({ version: 1, features: [{ git_workflow: { enabled: true, agent_merge: main, worktree_cleanup: main } }] })
    await writeFile(join(folder, "settings.json"), JSON.stringify({
      version: 1, features: [{ git_workflow: { enabled: true, agent_merge: !main, worktree_cleanup: !main } }],
    }))
    const preview = await prefs(execute, { op: "preview" })
    assert.deepEqual([preview.previous_agent_merge, preview.previous_worktree_cleanup], [!main, !main])
    const actual = await prefs(execute, { op: "inspect" })
    assert.deepEqual([actual.state, actual.agent_merge, actual.worktree_cleanup], ["on", main, main])
  }
  assert.equal((await execute({ op: "inspect" })).reason, "invalid_request")
  assert.equal((await prefs(execute, { op: "inspect", agent_merge: true })).reason, "invalid_request")
  assert.equal(assertCalls.length, 0)
})

test("git workflow can save locally but reports unavailable when main cannot be resolved", async (t) => {
  const { execute, root } = await fixture(t, async () => {}, async (root) => {
    const bare = join(root, "bare.git"), linked = join(root, "linked")
    gitIn(root, "init", "-q", "--bare", bare)
    gitIn(bare, "worktree", "add", "-q", "--orphan", "-b", "main", linked)
    const folder = join(linked, ".vibe-workflow")
    await mkdir(folder)
    await writeFile(join(folder, "settings.json"), JSON.stringify({
      version: 1, features: [{ git_workflow: { enabled: true, agent_merge: true, worktree_cleanup: true } }],
    }))
    return linked
  })
  const actual = await prefs(execute, { op: "inspect" })
  assert.deepEqual([actual.state, actual.reason, actual.agent_merge, actual.worktree_cleanup],
    ["blocked", "project_root_unavailable", undefined, undefined])
  const choice = { enabled: true, agent_merge: true, worktree_cleanup: false }
  const preview = await prefs(execute, { op: "preview", ...choice })
  const unavailable = { state: "setup_needed", reason: "project_root_unavailable" }
  assert.deepEqual(preview.readiness, unavailable)
  const applied = await prefs(execute, { op: "apply", ...choice, expected_snapshot: preview.snapshot })
  assert.equal(applied.state, "saved")
  assert.deepEqual(applied.readiness, unavailable)
  const file = JSON.parse(await readFile(join(root, "linked", ".vibe-workflow", "settings.json"), "utf8"))
  assert.deepEqual(file.features, [{ git_workflow: choice }])
  assert.equal((await prefs(execute, { op: "inspect" })).state, "blocked")
})

test("Creative Tim inspect reports main's opt-in without changing the checkout", async (t) => {
  const { execute, write, root, assertCalls } = await fixture(t, undefined, inLinked)
  const folder = join(root, "linked", ".vibe-workflow")
  await mkdir(folder)
  await writeFile(join(folder, "settings.json"), JSON.stringify({
    version: 1, features: [{ creative_tim_ui: { enabled: true } }],
  }))
  await write({ version: 1, features: [{ creative_tim_ui: { enabled: false } }] })
  const feature = "creative_tim_ui"
  assert.equal((await execute({ op: "preview", feature })).previous_enabled, true)
  assert.deepEqual(await execute({ op: "inspect", feature }),
    { client: "opencode", state: "off", reason: null, enabled: false })
  await write({ version: 1, features: [{ creative_tim_ui: { enabled: true } }] })
  assert.equal((await execute({ op: "inspect", feature })).enabled, true)
  assert.equal(assertCalls.length, 0)
})

test("Creative Tim reports a local-only save when the canonical checkout is unavailable", async (t) => {
  const { execute } = await fixture(t, undefined, async (root) => {
    const bare = join(root, "bare.git"), linked = join(root, "linked")
    gitIn(root, "init", "-q", "--bare", bare)
    gitIn(bare, "worktree", "add", "-q", "--orphan", "-b", "main", linked)
    return linked
  }, (ctx) => {
    ctx.skill.list = async () => ({ data: [{ id: "creative-tim-ui", description: "Creative Tim UI" }] })
  })
  const choice = { feature: "creative_tim_ui", enabled: true }
  const preview = await execute({ op: "preview", ...choice })
  const saved = await execute({ op: "apply", ...choice, expected_snapshot: preview.snapshot })
  const unavailable = { state: "setup_needed", reason: "project_root_unavailable" }
  assert.equal(saved.state, "saved")
  assert.deepEqual(preview.readiness, unavailable)
  assert.deepEqual(saved.readiness, unavailable)
})

test("a denied native edit from a linked worktree writes nothing", async (t) => {
  const denial = new Error("fixture native edit denied")
  const { execute, root } = await fixture(t, async () => { throw denial }, inLinked)
  const preview = await prefs(execute, { op: "preview" })
  await assert.rejects(prefs(execute, { op: "apply", enabled: true, agent_merge: false, worktree_cleanup: false, expected_snapshot: preview.snapshot }), denial)
  await assert.rejects(stat(join(root, "linked", ".vibe-workflow")), { code: "ENOENT" })
  await assert.rejects(stat(join(root, ".vibe-workflow")), { code: "ENOENT" })
})

test("every onboarding question has the same control-shaped form", async (t) => {
  const { skills } = await fixture(t)
  const text = await readFile(new URL("./references/procedure.md", `file://${skills.get("vibe-onboard-project").path}`), "utf8")
  const questions = text.split(/^### \d+\. /m).slice(1).map((block) => block.split(/^## /m)[0])
  assert.equal(questions.length, 7)
  for (const block of questions) {
    const field = (name) => block.match(new RegExp(`^- ${name}: (.+)$`, "m"))?.[1]
    assert.ok(field("Header") && field("Header").length <= 30, field("Header"))
    assert.match(field("Question"), /\?$/)
    assert.ok(field("Context"), field("Header"))
    assert.doesNotMatch(field("Context"), /<project path>|^Project:/)
    const groups = block.split(/^- Choices/m).slice(1).map((group) => [...group.matchAll(/^ {2,}- (.+?) — (.+)$/gm)])
    for (const choices of groups) {
      assert.ok(choices.length >= 2 && choices.length <= 3, field("Header"))
      for (const [, label, description] of choices) {
        assert.ok(label.split(/\s+/).length <= 5, label)
        assert.ok(description.length > 0 && !/`|\bgh /.test(`${label}${description}`), label)
      }
    }
    if (field("Header") === "Creative Tim UI") {
      assert.equal(groups[0][0][1], "Leave it out (Default)")
      assert.equal(groups[1][0][1], "Keep it on (Current)")
      assert.match(groups[0][1][2], /install.*if missing/i)
      assert.match(groups[1][0][2], /install.*if missing/i)
      assert.equal(field("Question"), "Use Creative Tim's design guidelines as the foundation for UI work in this project?")
      assert.match(field("Context"), /theme and tokens stay yours/)
      assert.doesNotMatch(block, /shadcn/i)
      assert.match(block, /^- When the project already has UI.*Existing screens change only when touched.*foundation pass/m)
      assert.match(block, /^- When saved off, label the first choice Leave it out \(Current, Default\)\.$/m)
      assert.doesNotMatch(block, /require Creative Tim patterns|requiring Creative Tim patterns|project requirement/i)
    } else {
      assert.match(groups[0][0][1], /\(Recommended\)$/, field("Header"))
      for (const saved of groups.slice(1)) assert.match(saved[0][1], /\(Current, Recommended\)$/, field("Header"))
    }
  }
  assert.equal(questions.filter((block) => /^- Choices when it is saved on:/m.test(block)).length, 5)
  assert.equal(questions[5].match(/^- Header: (.+)$/m)[1], "Security review")
  assert.equal(questions[5].match(/^- Question: (.+)$/m)[1], "Check security before work ships in this project?")
  assert.match(questions[5].match(/^- Context: (.+)$/m)[1], /installs four Trail of Bits security skills/)
  assert.equal(questions[3].match(/^- Header: (.+)$/m)[1], "GitHub branch cleanup")
  assert.match(questions[1], /Turn off git guidance — No PR reminders, and no cleanup\./)
  for (const [index, phrase] of [[1, "Reminders are not available in this OpenCode, so this is guidance only."],
    [1, "current for the latest commit"], [1, "[BLOCKED]"],
    [2, "and older merged worktrees, and deletes tool caches such as `node_modules` without asking."],
    [2, "Before the pull request is marked ready, it asks about any other files in the task's folder."],
    [2, "Older worktrees with such files are skipped and reported, never asked about."],
    [4, "This OpenCode does not send session events, so titles will not update yet."],
    [3, "not only agents'"], [2, "Keep cleaning up (Current, Recommended)"], [4, "Keep showing it (Current, Recommended)"]]) {
    assert.ok(questions[index].includes(phrase), phrase)
  }
  const flat = text.replace(/\s+/g, " ")
  for (const phrase of ["`previous_agent_merge` `true` is Agents merge their own and `false` is I merge them",
    "In OpenCode, the control's question text is the Context followed by the Question",
    "For `false`, that gives Keep them (Current) first and Clean up (Recommended) second.",
    "For `false`, that gives Leave titles alone (Current) first and Show progress (Recommended) second.",
    "Use each Header, Question and choice label exactly as written, apart from the markers and the saved choice's place.",
    "If blocked, explain the fixed reason and stop. Otherwise, before question 1, write the opening line",
    "**Project: <project>. Client: <client>. Up to seven short questions.**",
    "never import or run the plugin's files outside the tool, and never write the settings file yourself",
    "\"feature\":\"git_workflow\",\"enabled\":true,\"agent_merge\":false,\"worktree_cleanup\":false",
    "\"feature\":\"session_titles\",\"enabled\":true"]) {
    assert.ok(flat.includes(phrase), phrase)
  }
  assert.equal(flat.split("the control's question text").length, 2)
  assert.doesNotMatch(text, /Question 1 (leaves|keeps)|Skip git workflow guidance|\*\*Skip\*\*|Remote branch cleanup/)
  const [smartRouter] = questions
  for (const phrase of ["Turn it on (Recommended)", "Leave it off", "Keep it on (Current, Recommended)", "Turn it off",
    "It is on, but not ready yet.", "readiness.state is setup_needed", "readiness.reason is selector_unavailable",
    "Check that Python and the plugin package are available.", "Suggestions start once it is ready."]) {
    assert.ok(smartRouter.includes(phrase), phrase)
  }
  assert.doesNotMatch(smartRouter, /Suggestions continue|not set up/)
  assert.ok(text.includes("Leave it off (Current)"))
  const savedOn = smartRouter.split(/^- Choices/m)[2]
  assert.match(savedOn.match(/^ {2,}- (.+?) — /m)[1], /\(Current, Recommended\)$/)
  assert.doesNotMatch(smartRouter, /Use Smart Router \(Recommended\)|Keep existing model selection/)
  assert.equal(questions[0].match(/^- Question: (.+)$/m)[1], "Use Smart Router for this project?")
  assert.equal(questions[1].match(/^- Question: (.+)$/m)[1], "Who merges ready pull requests in this project?")
  assert.equal(questions[2].match(/^- Question: (.+)$/m)[1], "Clean up after a pull request is merged in this project?")
  assert.equal(questions[3].match(/^- Question: (.+)$/m)[1], "Delete merged branches on GitHub automatically?")
  assert.equal(questions[4].match(/^- Question: (.+)$/m)[1], "Show task progress in the session title?")
  assert.doesNotMatch(text, /Save both\?|Save onboarding choices|one confirmation/)
  assert.doesNotMatch(text, /`\[(READY|BLOCKED)\]`/)
})

test("the procedure fixes the flow: up-front count, one report format, recovery and how to change later", async (t) => {
  const { skills } = await fixture(t)
  const text = await readFile(new URL("./references/procedure.md", `file://${skills.get("vibe-onboard-project").path}`), "utf8")
  for (const phrase of ["Up to seven short questions.", "Session titles: not saved.", "Unless question 5 was skipped, apply session titles last",
    "Session titles: Off — titles are left alone.",
    "Session titles: On — updated at the end of each turn.",
    "Session titles: On · Setup needed — this OpenCode does not deliver session events.",
    "Smart Router: Off —", "Smart Router: On · Scores loaded —", "Git workflow: Off —", "Git workflow: On · I merge —",
    "Git workflow: On · Agents merge —", "Git workflow: not saved.", "reminders registered", "Run onboarding again to change them",
    "Nothing to change", "Saving:", "native file-edit permission",
    "Git workflow: On · I merge, cleanup on —", "Git workflow: On · Agents merge, cleanup on —"]) {
    assert.ok(text.includes(phrase), phrase)
  }
  const flat = text.replace(/\s+/g, " ")
  for (const phrase of ["Before step 1, check where the session runs", "`git rev-parse --path-format=absolute --absolute-git-dir --git-common-dir`",
    "`worktree_create` with the name `onboard-vibe-workflow`", "`session.move`", "never save in the main checkout instead",
    "When `root` differs from `project` and Git workflow readiness does not have reason `project_root_unavailable`",
    "those used for the questions, including Smart Router's `previous_enabled` from question 1.",
    "Git workflow: Saved locally — the main checkout could not be resolved; agent merge and cleanup are unavailable.",
    "**Git workflow and cleanup take effect only after this branch is merged into main.**",
    "committing and merging that file is the user's step"]) {
    assert.ok(flat.includes(phrase), phrase)
  }
  for (const phrase of ["saved in the main checkout", "Smart Router is saved only in this worktree", "main checkout's settings file will change",
    "must run from the main checkout", "run onboarding from the main checkout"]) {
    assert.ok(!flat.includes(phrase), phrase)
  }
})

test("the onboarding procedure carries no AGY question, sign-in check or command handoff", async (t) => {
  const { skills } = await fixture(t)
  const skill = skills.get("vibe-onboard-project")
  assert.doesNotMatch(skill.description, /Antigravity/)
  const text = await readFile(new URL("./references/procedure.md", `file://${skill.path}`), "utf8")
  assert.doesNotMatch(text, /agy_cli|Antigravity|vibe-agy-cli|agy was not found/)
})

test("the onboarding skill falls back to the vibe-select CLI with the same JSON when onboard is absent", async (t) => {
  const { skills } = await fixture(t)
  const skill = skills.get("vibe-onboard-project")
  const text = await readFile(skill.path, "utf8")
  assert.ok(text.includes("When `vibe_workflow_onboard` is not in your tool list, run `<command from your vibe-workflow notes> onboard '<json>'` with the same JSON object."))
  assert.doesNotMatch(text, /agy_cli|Antigravity|vibe-agy-cli|agy was not found/)
})

// One numbered step of the procedure, as a single line of text.
const stepOf = (text, number) => text.match(new RegExp(`^${number}\\. .*(?:\\n(?!\\d+\\. ).*)*`, "m"))?.[0].replace(/\s+/g, " ")
const procedure = async (t) => {
  const { skills } = await fixture(t)
  return readFile(new URL("./references/procedure.md", `file://${skills.get("vibe-onboard-project").path}`), "utf8")
}
const INSTALL = "DISABLE_TELEMETRY=1 npx --yes skills@1.9.1 add https://github.com/trailofbits/skills --skill <name> --copy -a opencode -y"

test("security review onboarding pins install safeguards and readiness", async (t) => {
  const text = await procedure(t)
  const flat = text.replace(/\s+/g, " ")
  for (const phrase of ['"feature":"security_review"', "Security review: not saved.", "Apply security review first",
    "Nothing to change", "Security review: Off — no security reminders.",
    "Security review: On · Ready — four Trail of Bits skills installed in this checkout.",
    "Security review: On · Setup needed — missing or unavailable in this checkout: <names>."]) assert.ok(flat.includes(phrase), phrase)
  assert.match(stepOf(text, 7), /run step 10 .* any eligible opt-in skills/)
  assert.doesNotMatch(text, /Do not install anything,|Security review applies it first/)
})

test("the security install stages the official skill outside the project after a saved ON", async (t) => {
  const text = await procedure(t)
  const install = stepOf(text, 10)
  assert.match(install, /^10\. Install: /)
  // The whole command, upstream included, inside the install step and nowhere else in the procedure.
  assert.ok(install.includes(`\`${INSTALL}\``), "complete install command")
  assert.equal(text.split("trailofbits").length, 2)
  for (const phrase of ["only when all of these hold in this run",
    "answered question 6 with Turn it on or Keep it on", "No answer, a skipped question or an OFF answer is never ON",
    "returned `saved` or `unchanged` with `enabled` `true`", "a fresh `security_review` preview, with no `enabled`,",
    "`previous_enabled` is `true`", "A proposed `enabled` is not a saved choice",
    "private staging directory outside the project", "Do not use the target checkout's npm configuration",
    '`op: "inspect"`', '`state: "on"` and `enabled: true` from the main checkout',
    "Continue only if `previous_enabled` is also `true` in that checkout",
    "Set the command's working directory to that staging directory",
    "confirm with `pwd -P` before invoking the installer",
    "require native permission for the destination and any local Git exclusion write",
    "For both onboarding and checkout setup, require a fresh `setup_needed` readiness",
    "refuse any overlap with user-wide skill directories", "The staging lockfile stays in staging",
    "do not replace an existing entry", "exclude the exact skill path locally before copying",
    "report the failure and do not retry another way", "preview again"]) assert.ok(install.includes(phrase), phrase)
  assert.ok(install.indexOf("private staging directory outside the project") < install.indexOf(INSTALL))
  assert.doesNotMatch(install, /(?: -g | --global )/)
})

test("Creative Tim installs only after a saved opt-in and verified absence", async (t) => {
  const text = await procedure(t)
  const install = stepOf(text, 10)
  const command = "DISABLE_TELEMETRY=1 npx --yes skills@1.9.1 add https://github.com/creativetimofficial/ui --skill creative-tim-ui --copy -a opencode -y"
  assert.ok(install.includes(`\`${command}\``), "complete single-skill install command")
  assert.match(stepOf(text, 7), /run step 10 .* any eligible opt-in skills/)
  assert.match(install, /answered question 7 with Turn it on or Keep it on/)
  assert.match(install, /`creative_tim_ui` apply returned `saved` or `unchanged` with `enabled` `true`, or step 7 found Nothing to change/)
  assert.match(install, /fresh `creative_tim_ui` preview, with no `enabled`, .*`previous_enabled` is `true` .*`reason` is `skill_missing`/)
  assert.ok(install.indexOf("private staging directory outside the project") < install.indexOf(command))
  assert.match(install, /do not replace an existing entry/i)
  assert.match(install.slice(install.indexOf(command)), /after the attempt, preview again/i)
  assert.match(stepOf(text, 11), /installed in this checkout/)
  assert.match(text, /^Install only what step 10 authorizes\./m)
  assert.doesNotMatch(text, /Do not install anything except question 6/)
})

test("the security review is applied with the answered value, and an unsaved OFF stops later saves", async (t) => {
  const apply = stepOf(await procedure(t), 8)
  const request = (enabled) => `\`{"v":1,"op":"apply","feature":"security_review","enabled":${enabled},"expected_snapshot":"<snapshot>"}\``
  for (const [labels, enabled] of [["For Turn it on or Keep it on:", true], ["For Leave it off or Turn it off:", false]]) {
    assert.ok(apply.includes(`${labels} ${request(enabled)}`), `${labels} ${enabled}`)
  }
  assert.equal(apply.split('"feature":"security_review"').length, 3, "one request per answer")
  for (const phrase of ["apply with the answered boolean and the fresh snapshot, never a fixed value",
    "saved only when the result's `state` is `saved` or `unchanged` and its `enabled` equals the answer",
    "If an OFF answer was not saved that way, for any reason, preview `security_review` again, with no `enabled`, before any other feature is applied",
    "Continue only when that fresh preview's `previous_enabled` is `false`",
    "Otherwise apply no other feature in this run",
    "**Security review: not saved. Nothing after it was saved. Run onboarding again to finish.**",
    "Never undo what is already saved"]) assert.ok(apply.includes(phrase), phrase)
  assert.doesNotMatch(apply, /was not already `false`/, "a value read before the failed apply never allows a later save")
  assert.ok(apply.indexOf("that fresh preview's `previous_enabled` is `false`") < apply.indexOf("Next preview Smart Router again"),
    "the fresh check comes before any later feature is saved")
  assert.ok(apply.indexOf("apply no other feature in this run") < apply.indexOf("Next preview Smart Router again"),
    "the stop comes before any later feature is saved")
})

test("the closing status says when a worktree's security choice and its skills take effect", async (t) => {
  const report = stepOf(await procedure(t), 11)
  for (const phrase of ["The security review choice counts as saved only when step 8's `security_review` apply returned `saved` or `unchanged` with `enabled` equal to the answer, or step 7 found Nothing to change.",
    "When it is saved and `root` differs from `project`, add after the Security review line:",
    "When it is not saved, the only Security review line is **Security review: not saved.** followed by how to recover, for example **Security review: not saved. Run onboarding again.**",
    "add no readiness line and no timing line for it",
    "**Security review: saved in this branch. Reminders follow main, so this choice takes effect once the branch is merged into main; until then main's choice applies, also to this branch's pull request.**",
    "When step 10 installed Security Review skills and a fresh Security Review preview reports `ready`, add: **The security skills are installed in this checkout.**"]) {
    assert.ok(report.includes(phrase), phrase)
  }
  assert.ok(report.includes("Security review: Off — no security reminders."), "the readiness line stays")
  assert.doesNotMatch(report, /question 6 was answered/, "an answer alone is not a saved choice")
})

test("an OFF answer saved with its own request keeps the reminders off beside later features", async (t) => {
  const { execute, path } = await fixture(t)
  const preview = await security(execute, { op: "preview", enabled: false })
  const saved = await security(execute, { op: "apply", enabled: false, expected_snapshot: preview.snapshot })
  assert.deepEqual([saved.state, saved.enabled], ["saved", false])
  const router = await execute({ op: "preview", enabled: true })
  assert.equal((await execute({ op: "apply", enabled: true, expected_snapshot: router.snapshot })).state, "saved")
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).features,
    [{ security_review: { enabled: false } }, { smart_router: { enabled: true } }])
  const inspected = await security(execute, { op: "inspect" })
  assert.deepEqual([inspected.state, inspected.ship_check], ["off", false])
  assert.equal((await security(execute, { op: "preview" })).previous_enabled, false)
})

test("a preview proposes ON without a saved choice; only previous_enabled shows what is saved", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "vibe-home-")))
  t.after(() => rm(home, { recursive: true }))
  withHome(t, home)
  const { execute, write } = await fixture(t)
  await write({ version: 1, features: [{ security_review: { enabled: true } }] })
  assert.equal((await security(execute, { op: "preview" })).previous_enabled, true)
  await write({ version: 1, features: [] })
  const lost = await security(execute, { op: "preview" })
  assert.deepEqual([lost.previous_enabled, lost.enabled, lost.readiness.state], [null, true, "setup_needed"])
})

test("the old feature name is not accepted by the tool, only by stored settings", async (t) => {
  const { execute } = await fixture(t)
  assert.equal((await execute({ feature: "pull_requests", op: "preview" })).reason, "invalid_request")
})

test("the procedure pins the cleanup questions, the GitHub conditions, the apply order and cancel", async (t) => {
  const { skills } = await fixture(t)
  const text = await readFile(new URL("./references/procedure.md", `file://${skills.get("vibe-onboard-project").path}`), "utf8")
  for (const phrase of ["Turn off git guidance", "skips questions 3 and 4",
    "gh repo view --json nameWithOwner,deleteBranchOnMerge,viewerPermission", "`deleteBranchOnMerge` is `false`",
    "`viewerPermission` is `ADMIN`", "gh repo edit", "--delete-branch-on-merge", "the same `gh repo view` call",
    "GitHub auto-delete: already on.", "GitHub auto-delete: not changed (admin access is needed).",
    "GitHub auto-delete: not available (gh is missing or not logged in).",
    "GitHub auto-delete: not available (this remote is not on GitHub).", "GitHub auto-delete: not available (could not be read).", "It never removes unmerged work", "GitHub auto-delete: turned on.",
    "GitHub: turn on auto-delete of merged branches", "previous_worktree_cleanup", '"worktree_cleanup"',
    "A yes to question 4 counts as a change", "the Saving line comes before anything is applied",
    "a cancel at any question or a denied native file-edit permission means no GitHub change",
    "runs after the settings apply", "independent of a technical failure"]) {
    assert.ok(text.includes(phrase), phrase)
  }
  assert.doesNotMatch(text, /Two short questions\.|Up to four/)
})

const titles = (execute, input) => execute({ feature: "session_titles", ...input })

test("session_titles preview defaults on, writes nothing and takes readiness from titlesGuard", async (t) => {
  const { execute, path } = await fixture(t)
  const preview = await titles(execute, { op: "preview" })
  assert.deepEqual([preview.state, preview.enabled, preview.change], ["preview", true, "create"])
  assert.ok(!("agent_merge" in preview))
  assert.deepEqual(preview.readiness, { state: "setup_needed", reason: "events_unavailable" })
  assert.deepEqual((await titles(execute, { op: "preview", enabled: false })).readiness, { state: "off", reason: null })
  await assert.rejects(stat(path), { code: "ENOENT" })
})

test("session_titles apply saves only its entry after edit permission", async (t) => {
  const { execute, write, path, assertCalls } = await fixture(t)
  await write({ version: 1, features: [{ smart_router: { enabled: false } }] })
  const preview = await titles(execute, { op: "preview" })
  const saved = await titles(execute, { op: "apply", enabled: true, expected_snapshot: preview.snapshot })
  assert.deepEqual([saved.state, saved.enabled], ["saved", true])
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).features,
    [{ smart_router: { enabled: false } }, { session_titles: { enabled: true } }])
  assert.deepEqual(assertCalls.map(({ action, resources }) => ({ action, resources })),
    [{ action: "edit", resources: ["../.vibe-workflow/settings.json"] }])
})

test("onboarding off-on fences a title bind waiting on the host", async (t) => {
  const hooks = [], writes = []
  let release, entered
  const blocked = new Promise((done) => { release = done })
  const calling = new Promise((done) => { entered = done })
  const { execute, write, root } = await fixture(t, undefined, undefined, (ctx) => {
    ctx.location.project = { id: ctx.location.directory }
    ctx.tool.hook = async (name, fn) => { if (name === "execute.after") hooks.push(fn) }
    ctx.event = { subscribe: async function* () {} }
    ctx.storage = { get: async () => undefined, set: async (key) => { if (key.startsWith("session-titles/")) writes.push(key) },
      scan: async () => ({ entries: [] }) }
    ctx.session.get = async ({ sessionID }) => {
      entered()
      await blocked
      return { id: sessionID, title: "Untouched title", location: { directory: ctx.location.directory } }
    }
  })
  await write({ version: 1, features: [{ session_titles: { enabled: true } }] })
  const emit = async () => {
    for (const hook of hooks) await hook({ tool: "write", status: "completed", sessionID: "ses_fixture",
      input: { path: join(root, "docs/superpowers/specs/probe.md") } })
  }
  const pending = emit()
  try {
    await calling
    for (const enabled of [false, true]) {
      const preview = await titles(execute, { op: "preview", enabled })
      const saved = await titles(execute, { op: "apply", enabled, expected_snapshot: preview.snapshot })
      assert.equal(saved.state, "saved")
    }
  } finally { release() }
  await pending
  assert.deepEqual(writes, [])
  await emit()
  assert.deepEqual(writes, ["session-titles/ses_fixture"])
})

test("session_titles rejects git workflow booleans", async (t) => {
  const { execute } = await fixture(t)
  assert.equal((await titles(execute, { op: "preview", agent_merge: true })).reason, "invalid_request")
  assert.equal((await titles(execute, { op: "preview", worktree_cleanup: true })).reason, "invalid_request")
})

test("session_titles never runs the Smart Router setup check", async (t) => {
  const { mkdtemp } = await import("node:fs/promises")
  const bin = await mkdtemp(join(tmpdir(), "vibe-spy-")), log = join(bin, "calls")
  t.after(() => rm(bin, { recursive: true }))
  await writeFile(join(bin, "python3"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  t.after(() => { process.env.PATH = path })
  const { execute } = await fixture(t)
  const calls = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean)
  const preview = await titles(execute, { op: "preview" })
  await titles(execute, { op: "apply", enabled: true, expected_snapshot: preview.snapshot })
  assert.deepEqual(await calls(), [])
  await execute({ op: "preview" })
  assert.equal((await calls()).length, 1, "the spy sees the Smart Router check")
})

const security = (execute, input) => execute({ feature: "security_review", ...input })
const withHome = (t, home) => {
  const saved = process.env.HOME
  process.env.HOME = home
  t.after(() => { process.env.HOME = saved })
}

test("security_review preview defaults on, writes nothing and reports partner readiness", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "vibe-home-")))
  t.after(() => rm(home, { recursive: true }))
  withHome(t, home)
  const { execute, path, tool } = await fixture(t)
  assert.match(tool.get("vibe_workflow_onboard").description, /security review/)
  const preview = await security(execute, { op: "preview" })
  assert.deepEqual([preview.state, preview.enabled, preview.change], ["preview", true, "create"])
  assert.ok(!("agent_merge" in preview))
  assert.deepEqual(preview.readiness, { state: "setup_needed", reason: "partner_skills_missing", missing: [...SECURITY_PARTNERS] })
  assert.deepEqual((await security(execute, { op: "preview", enabled: false })).readiness, { state: "off", reason: null })
  await assert.rejects(stat(path), { code: "ENOENT" })
})

test("security_review readiness counts only the current worktree's partner skills", async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "vibe-home-")))
  t.after(() => rm(home, { recursive: true }))
  async function install(directory) {
    for (const name of SECURITY_PARTNERS) {
      const path = join(directory, ".agents", "skills", name)
      await mkdir(path, { recursive: true })
      await writeFile(join(path, "SKILL.md"), `---\nname: ${name}\n---\n`)
    }
  }
  await install(home)
  withHome(t, home)
  const { execute, root } = await fixture(t, undefined, inLinked)
  await install(root)
  const preview = await security(execute, { op: "preview" })
  assert.deepEqual(preview.readiness.missing, [...SECURITY_PARTNERS])
  await install(preview.root)
  assert.deepEqual((await security(execute, { op: "preview" })).readiness, { state: "ready", reason: null, missing: [] })
})

test("security_review apply saves only its entry after edit permission", async (t) => {
  const { execute, write, path, assertCalls } = await fixture(t)
  await write({ version: 1, features: [{ smart_router: { enabled: false } }] })
  const preview = await security(execute, { op: "preview" })
  const saved = await security(execute, { op: "apply", enabled: true, expected_snapshot: preview.snapshot })
  assert.deepEqual([saved.state, saved.enabled], ["saved", true])
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).features,
    [{ smart_router: { enabled: false } }, { security_review: { enabled: true } }])
  assert.deepEqual(assertCalls.map(({ action, resources }) => ({ action, resources })),
    [{ action: "edit", resources: ["../.vibe-workflow/settings.json"] }])
})

test("security_review rejects git workflow booleans", async (t) => {
  const { execute } = await fixture(t)
  assert.equal((await security(execute, { op: "preview", agent_merge: true })).reason, "invalid_request")
  assert.equal((await security(execute, { op: "preview", worktree_cleanup: true })).reason, "invalid_request")
})

test("security_review never runs the Smart Router setup check", async (t) => {
  const { mkdtemp } = await import("node:fs/promises")
  const bin = await mkdtemp(join(tmpdir(), "vibe-spy-")), log = join(bin, "calls")
  t.after(() => rm(bin, { recursive: true }))
  await writeFile(join(bin, "python3"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 1\n`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  t.after(() => { process.env.PATH = path })
  const { execute } = await fixture(t)
  const calls = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean)
  const preview = await security(execute, { op: "preview" })
  await security(execute, { op: "apply", enabled: true, expected_snapshot: preview.snapshot })
  assert.deepEqual(await calls(), [])
})

test("inspect for security_review returns the ship check and rejects other keys and features", async (t) => {
  const { execute, write } = await fixture(t)
  const inspect = (input) => execute({ op: "inspect", ...input })
  const shipCheck = async () => (await inspect({ feature: "security_review" })).ship_check
  assert.deepEqual(await inspect({ feature: "security_review" }),
    { client: "opencode", state: "not_onboarded", reason: null, enabled: null, ship_check: false })
  await write({ version: 1, features: [{ smart_router: { enabled: true } }] })
  assert.equal(await shipCheck(), true)
  await write({ version: 1, features: [{ smart_router: { enabled: true } }, { security_review: { enabled: false } }] })
  assert.deepEqual([(await inspect({ feature: "security_review" })).state, await shipCheck()], ["off", false])
  await write({ version: 1, features: [{ smart_router: { enabled: true } }, { security_review: { enabled: true } }] })
  assert.deepEqual(await inspect({ feature: "security_review" }),
    { client: "opencode", state: "on", reason: null, enabled: true, ship_check: true })
  assert.equal((await inspect({ feature: "security_review", enabled: true })).reason, "invalid_request")
  assert.equal((await inspect({ feature: "smart_router" })).reason, "invalid_request")
  assert.equal((await inspect({ feature: "session_titles" })).reason, "invalid_request")
})

test("security_review ship check reads the main checkout, not a worktree", async (t) => {
  const { execute, write, root } = await fixture(t, async () => {}, inLinked)
  const folder = join(root, "linked", ".vibe-workflow")
  await mkdir(folder)
  await write({ version: 1, features: [{ security_review: { enabled: false } }] })
  await writeFile(join(folder, "settings.json"), JSON.stringify({ version: 1, features: [{ security_review: { enabled: true } }] }))
  assert.deepEqual(await execute({ feature: "security_review", op: "inspect" }),
    { client: "opencode", state: "off", reason: null, enabled: false, ship_check: false })
})

test("security_review ship check falls back to any legacy preference saved on main, on or off", async (t) => {
  const { execute, write } = await fixture(t)
  const inspect = () => execute({ op: "inspect", feature: "security_review" })
  const cases = [
    [{ smart_router: { enabled: false } }, "not_onboarded", true],
    [{ git_workflow: { enabled: true, agent_merge: false, worktree_cleanup: false } }, "not_onboarded", true],
    [{ git_workflow: { enabled: false, agent_merge: false, worktree_cleanup: false } }, "not_onboarded", true],
    [{ session_titles: { enabled: true } }, "not_onboarded", true],
    [{ session_titles: { enabled: false } }, "not_onboarded", true],
  ]
  for (const [feature, state, ship] of cases) {
    await write({ version: 1, features: [feature] })
    const result = await inspect()
    assert.deepEqual([result.state, result.ship_check], [state, ship], JSON.stringify(feature))
  }
})

test("security_review ship check fails closed when main settings are invalid or unreadable", async (t) => {
  const { execute, path, root } = await fixture(t)
  const inspect = () => execute({ op: "inspect", feature: "security_review" })
  await mkdir(join(root, ".vibe-workflow"), { recursive: true })
  await writeFile(path, "{not json")
  assert.deepEqual(await inspect(), { client: "opencode", state: "blocked", reason: "project_settings_invalid", enabled: null, ship_check: false })
  await rm(path)
  await mkdir(path)
  assert.deepEqual(await inspect(), { client: "opencode", state: "blocked", reason: "project_settings_invalid", enabled: null, ship_check: false })
})

test("security_review ship check uses main's preference over a linked worktree's", async (t) => {
  const { execute, write, root } = await fixture(t, async () => {}, inLinked)
  const folder = join(root, "linked", ".vibe-workflow")
  await mkdir(folder)
  const inspect = () => execute({ op: "inspect", feature: "security_review" })
  await writeFile(join(folder, "settings.json"), JSON.stringify({ version: 1, features: [{ smart_router: { enabled: true } }] }))
  assert.equal((await inspect()).ship_check, false)
  await write({ version: 1, features: [{ smart_router: { enabled: false } }] })
  await writeFile(join(folder, "settings.json"), JSON.stringify({ version: 1, features: [{ security_review: { enabled: false } }] }))
  assert.equal((await inspect()).ship_check, true)
})

// Rewrites `path` just before it is read a second time, so a decision built from two reads would mix two versions.
function changeBeforeSecondRead(t, path, next) {
  const real = fsp.lstat
  let reads = 0
  fsp.lstat = async (target, ...rest) => {
    if (target === path && ++reads === 2) await writeFile(path, JSON.stringify(next))
    return real(target, ...rest)
  }
  syncBuiltinESMExports()
  const restore = () => { fsp.lstat = real; syncBuiltinESMExports() }
  t.after(restore)
  return { restore, reads: () => reads }
}

test("security_review inspect decides from one read of main's settings, even when the file changes", async (t) => {
  const { execute, write, path } = await fixture(t)
  const router = { smart_router: { enabled: true } }
  const off = { version: 1, features: [router, { security_review: { enabled: false } }] }
  const on = { version: 1, features: [router, { security_review: { enabled: true } }] }
  const legacy = { version: 1, features: [router] }
  for (const [first, second, expected] of [
    [off, on, { state: "off", enabled: false, ship_check: false }],
    [on, off, { state: "on", enabled: true, ship_check: true }],
    [legacy, off, { state: "not_onboarded", enabled: null, ship_check: true }],
    [{ version: 1, features: [] }, legacy, { state: "not_onboarded", enabled: null, ship_check: false }],
  ]) {
    await write(first)
    const change = changeBeforeSecondRead(t, path, second)
    const result = await execute({ op: "inspect", feature: "security_review" })
    change.restore()
    assert.deepEqual(result, { client: "opencode", reason: null, ...expected }, JSON.stringify(first))
    assert.equal(change.reads(), 1, "main's settings file is read once")
  }
})

test("a legacy feature counts for the ship check only when its saved entry is valid", async (t) => {
  const { execute, write } = await fixture(t)
  const shipCheck = async () => (await execute({ op: "inspect", feature: "security_review" })).ship_check
  await write({ version: 1, features: [{ smart_router: { enabled: "yes" } }, { pull_requests: { enabled: true } }] })
  assert.equal(await shipCheck(), false)
  await write({ version: 1, features: [{ smart_router: { enabled: "yes" } }, { session_titles: { enabled: false } }] })
  assert.equal(await shipCheck(), true)
  await write({ version: 1, features: [{ git_workflow: { enabled: true, agent_merge: "no" } }] })
  assert.equal(await shipCheck(), false)
})

test("only apply with enabled true lets the setup check fetch scores", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vibe-setup-argv-")))
  t.after(() => rm(root, { recursive: true }))
  await mkdir(join(root, "scripts"))
  await writeFile(join(root, "package.json"), '{"type":"module"}')
  for (const name of ["index.js", "src/project.js", "src/onboarding.js", "src/pr-advice.js", "src/advice.js", "src/primary-checkout-note.js", "src/skill-advice.js", "src/session-facts.js", "src/session-evidence.js", "src/session-titles.js", "src/merged-worktrees.js", "src/council.js", "src/agy-limit-events.js", "src/agy-notes.js", "src/agy-session-move.js", "src/chatgpt-limit-events.js", "src/claude-limit-events.js", "src/google-limit-events.js", "src/security-partners.js", "src/rating-reminder.js", "src/routes.js", "src/dispatch-note.js", "src/agy-client.js", "src/layout-watcher.js", "src/cli-providers.js", "src/orchestrator-endpoint.js", "src/launcher.js", "src/headless-gate.js", "src/headless-picks.js", "src/headless-rpc.js", "src/request-check.js", "skills/vibe-onboard-project/SKILL.md",
    "skills/vibe-prepare-my-workspace/SKILL.md", "skills/vibe-pull-requests/SKILL.md", "skills/vibe-council/SKILL.md", "skills/vibe-project-layout/SKILL.md", "skills/vibe-security-review/SKILL.md", "skills/smart-router/SKILL.md"]) {
    await mkdir(join(root, name, ".."), { recursive: true })
    await copyFile(new URL(`../../${name}`, import.meta.url), join(root, name))
  }
  await writeFile(join(root, "scripts", "select.py"), `import json, sys
from pathlib import Path
with open(Path(__file__).parent.parent / "argv.log", "a") as log:
    log.write(" ".join(sys.argv[3:]) + "\\n")
print(json.dumps(dict(state="ready", reason=None)))
`)
  execFileSync("git", ["init", "-q", root])
  const tool = new Map()
  const ctx = { location: { directory: root }, options: { state_dir: join(root, "state") },
    tool: { transform: async (apply) => apply({ add: (entry) => tool.set(entry.name, entry) }) },
    skill: { transform: async (apply) => apply({ add: () => {} }) },
    permission: { assert: async () => {} }, session: { hook: async () => {} } }
  const cleanup = await (await import(pathToFileURL(join(root, "index.js")))).default.setup(ctx)
  t.after(() => cleanup?.())
  const run = async (input) => JSON.parse((await tool.get("vibe_workflow_onboard").execute({ v: 1, ...input },
    { sessionID: "s", messageID: "m", id: "c", agent: "build", signal: new AbortController().signal })).content)
  const preview = await run({ op: "preview" })
  assert.equal(preview.readiness.state, "ready")
  await run({ op: "apply", enabled: true, expected_snapshot: preview.snapshot })
  const lines = (await readFile(join(root, "argv.log"), "utf8")).trim().split("\n")
  assert.deepEqual(lines, ["--check-setup", "--check-setup --allow-fetch"])
})

// Registers the tool directly, the way index.js does, and keeps the { input, answer } it returns. The endpoint
// answer and the native tool come from this one registration, so they can be compared.
async function registration(t, { permission = async () => {}, session = { agent: "build" }, agents = {}, sessionGet } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "vibe-onboard-answer-")))
  t.after(() => rm(root, { recursive: true }))
  execFileSync("git", ["init", "-q", root])
  const tool = new Map(), assertCalls = []
  const ctx = {
    location: { directory: root }, options: { state_dir: join(root, "private-router") },
    tool: { transform: async (apply) => apply({ add: (entry) => tool.set(entry.name, entry) }) },
    skill: { transform: async (apply) => apply({ add() {} }), list: async () => ({ data: [] }) },
    permission: { assert: async (request) => { assertCalls.push(request); await permission(request) } },
    session: { hook: async () => {}, get: sessionGet ?? (async () => session) },
    agent: { get: async ({ agentID }) => agents[agentID] ?? null },
  }
  const saving = (feature) => createProjectSettings(root, feature, { worktree: true })
  const gitWorkflow = createProjectSettings(root, "git_workflow", { atProject: true })
  const securityReview = createProjectSettings(root, "security_review", { atProject: true })
  const creativeTim = createProjectSettings(root, "creative_tim_ui", { atProject: true })
  const projects = {
    smart_router: saving("smart_router"),
    git_workflow: saving("git_workflow"),
    session_titles: saving("session_titles"),
    security_review: saving("security_review"),
    creative_tim_ui: { ...saving("creative_tim_ui"), inspect: creativeTim.inspect },
    frontend_skills: { inspectCheckout: createProjectSettings(root, "smart_router").inspectWithOthers,
      inspectProject: securityReview.inspectWithOthers },
  }
  const ready = async () => ({ state: "ready", reason: null })
  const onboarding = await registerOnboarding(ctx, projects, async () => ({ state: "ready", reason: null }), ready, ready,
    () => gitWorkflow.inspect(), async () => ({ state: "not_onboarded", reason: null, enabled: null, ship_check: false }),
    async () => ({ state: "not_onboarded", reason: null, enabled: null, ship_check: false }))
  return { onboarding, tool, assertCalls, path: join(root, ".vibe-workflow", "settings.json") }
}

const endpointCall = (sessionID = "ses_1") => ({ sessionID, signal: new AbortController().signal, fromEndpoint: true })
const nativeCall = () => ({ sessionID: "ses_1", messageID: "msg_1", id: "call_1", agent: "build", signal: new AbortController().signal })

test("endpoint answers match the native tool byte for byte for preview and inspect", async (t) => {
  const { onboarding, tool } = await registration(t)
  const requests = [
    { v: 1, op: "preview", enabled: true },
    { v: 1, op: "preview", feature: "git_workflow" },
    { v: 1, op: "inspect", feature: "git_workflow" },
    { v: 1, op: "inspect", feature: "security_review" },
    { v: 1, op: "inspect", feature: "creative_tim_ui" },
    { v: 1, op: "preview", feature: "frontend_skills" },
  ]
  for (const request of requests) {
    const text = await onboarding.answer(request, endpointCall())
    assert.equal(typeof text, "string", JSON.stringify(request))
    assert.equal(text, (await tool.get("vibe_workflow_onboard").execute(request, nativeCall())).content, JSON.stringify(request))
  }
})

test("endpoint apply asks edit permission for the session agent with no tool source, then saves", async (t) => {
  const { onboarding, assertCalls, path } = await registration(t, { agents: { build: { permissions: [] } } })
  const preview = JSON.parse(await onboarding.answer({ v: 1, op: "preview", enabled: true }, endpointCall()))
  const saved = JSON.parse(await onboarding.answer({ v: 1, op: "apply", enabled: true, expected_snapshot: preview.snapshot }, endpointCall()))
  assert.equal(saved.state, "saved")
  assert.deepEqual(assertCalls, [{ sessionID: "ses_1", agent: "build", action: "edit", resources: [".vibe-workflow/settings.json"],
    save: [".vibe-workflow/settings.json"] }])
  assert.equal(Object.hasOwn(assertCalls[0], "source"), false)
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).features, [{ smart_router: { enabled: true } }])
})

test("endpoint apply under a full edit deny is blocked before any prompt or write", async (t) => {
  const deny = { action: "edit", resource: "*", effect: "deny" }
  for (const setup of [{ agents: { build: { permissions: [deny] } } }, { session: { agent: "build", permissions: [deny] } }]) {
    const { onboarding, assertCalls, path } = await registration(t, setup)
    const preview = JSON.parse(await onboarding.answer({ v: 1, op: "preview", enabled: true }, endpointCall()))
    const blocked = JSON.parse(await onboarding.answer({ v: 1, op: "apply", enabled: true, expected_snapshot: preview.snapshot }, endpointCall()))
    assert.deepEqual([blocked.state, blocked.reason], ["blocked", "project_permission_denied"])
    assert.deepEqual(assertCalls, [])
    await assert.rejects(stat(path), { code: "ENOENT" })
  }
})

test("a rejected endpoint permission prompt blocks as denied, and native apply still rethrows it", async (t) => {
  const denial = new Error("fixture endpoint edit denied")
  const { onboarding, tool, path } = await registration(t, { permission: async () => { throw denial } })
  const preview = JSON.parse(await onboarding.answer({ v: 1, op: "preview", enabled: true }, endpointCall()))
  const apply = { v: 1, op: "apply", enabled: true, expected_snapshot: preview.snapshot }
  const blocked = JSON.parse(await onboarding.answer(apply, endpointCall()))
  assert.deepEqual([blocked.state, blocked.reason], ["blocked", "project_permission_denied"])
  await assert.rejects(tool.get("vibe_workflow_onboard").execute(apply, nativeCall()), denial)
  await assert.rejects(stat(path), { code: "ENOENT" })
})

test("an endpoint permission prompt that aborts the signal is reported as cancelled", async (t) => {
  const controller = new AbortController()
  const { onboarding, path } = await registration(t, { permission: async () => { controller.abort(); throw new Error("cancelled") } })
  const preview = JSON.parse(await onboarding.answer({ v: 1, op: "preview", enabled: true }, endpointCall()))
  const cancelled = JSON.parse(await onboarding.answer({ v: 1, op: "apply", enabled: true, expected_snapshot: preview.snapshot },
    { sessionID: "ses_1", signal: controller.signal, fromEndpoint: true }))
  assert.deepEqual([cancelled.state, cancelled.reason], ["blocked", "project_settings_cancelled"])
  await assert.rejects(stat(path), { code: "ENOENT" })
})

test("an endpoint permission prompt that resolves after an abort is reported as cancelled", async (t) => {
  const controller = new AbortController()
  const { onboarding, path } = await registration(t, { permission: async () => { controller.abort() } })
  const preview = JSON.parse(await onboarding.answer({ v: 1, op: "preview", enabled: true }, endpointCall()))
  const cancelled = JSON.parse(await onboarding.answer({ v: 1, op: "apply", enabled: true, expected_snapshot: preview.snapshot },
    { sessionID: "ses_1", signal: controller.signal, fromEndpoint: true }))
  assert.deepEqual([cancelled.state, cancelled.reason], ["blocked", "project_settings_cancelled"])
  await assert.rejects(stat(path), { code: "ENOENT" })
})

test("endpoint apply without a readable session is project_permission_unavailable", async (t) => {
  const failing = [async () => { throw new Error("no session") }, async () => null]
  for (const sessionGet of failing) {
    const { onboarding, assertCalls, path } = await registration(t, { sessionGet })
    const preview = JSON.parse(await onboarding.answer({ v: 1, op: "preview", enabled: true }, endpointCall()))
    const blocked = JSON.parse(await onboarding.answer({ v: 1, op: "apply", enabled: true, expected_snapshot: preview.snapshot }, endpointCall()))
    assert.deepEqual([blocked.state, blocked.reason], ["blocked", "project_permission_unavailable"])
    assert.deepEqual(assertCalls, [])
    await assert.rejects(stat(path), { code: "ENOENT" })
  }
  const { onboarding, assertCalls } = await registration(t)
  const preview = JSON.parse(await onboarding.answer({ v: 1, op: "preview", enabled: true }, endpointCall()))
  const noSession = JSON.parse(await onboarding.answer({ v: 1, op: "apply", enabled: true, expected_snapshot: preview.snapshot },
    { signal: new AbortController().signal, fromEndpoint: true }))
  assert.equal(noSession.reason, "project_permission_unavailable")
  assert.deepEqual(assertCalls, [])
})
