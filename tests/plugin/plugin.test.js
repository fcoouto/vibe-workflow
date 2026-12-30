import assert from "node:assert/strict"
import { test } from "node:test"
import { ChildProcess, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync } from "node:fs"
import { chmod, mkdtemp, mkdir, writeFile, readFile, readdir, copyFile, realpath, rm, stat, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { makeRoutable } from "../../src/routes.js"
import { NOTICES as AGY_NOTICES } from "../../src/agy-client.js"
import { DISPATCH_NOTE } from "../../src/dispatch-note.js"
import { bridgeNote, ENTRY_KEY, routerNote } from "../../src/agy-notes.js"
import { FRONTEND_CONTEXT } from "../../src/skill-advice.js"
import { LAYOUT_NOTE } from "../../src/layout-watcher.js"

// Spawned selectors inherit this, so a real CLI can never reach the network.
process.env.VCW_TEST_HOME = mkdtempSync(join(tmpdir(), "vcw-test-home-"))
process.env.XDG_STATE_HOME = await realpath(process.env.VCW_TEST_HOME)
const agyAvailableCtx = () => ({
  plugin: { list: async () => [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client", version: "0.9.0" } }] },
  integration: {
    connection: {
      active: async () => ({ type: "credential", method: "external" }),
      resolve: async () => ({ type: "external", methodID: "oauth-personal" }),
    },
  },
})

// Shapes as OpenCode 2.2.6 returns them: Model.Info with ms timestamps, inside a { location, data } envelope.
const info = (over = {}) => ({ id: "gpt-x", modelID: "gpt-x", providerID: "openai", type: "chat", family: "gpt",
  name: "GPT X", package: "@ai-sdk/openai", settings: {}, headers: {}, capabilities: { tools: true },
  variants: [{ id: "high" }], time: { released: 1767225600000 }, cost: { input: 0, output: 0 },
  status: "active", enabled: true, limit: { context: 100000, output: 32000 }, ...over })
const listed = (...data) => ({ location: { directory: "/project" }, data })
const agyInfo = () => info({ id: "gemini-4-neon", modelID: "gemini-4-neon", providerID: "agy-client" })
// The host surface for each AGY state, as agy-client reports it through OpenCode.
function agyHost(state) {
  const version = state === "too_old" ? "0.8.0" : "0.9.0"
  const active = () => {
    if (state === "signed_out") return null
    if (state === "metered") return { type: "credential", method: "api-key" }
    return { type: "credential", method: "external" }
  }
  return {
    plugin: { list: async () => state === "missing" ? [] : [{ id: "opencode-agy-client", source: { type: "package", target: "opencode-agy-client", version } }] },
    integration: { connection: { active: async () => active(),
      resolve: async () => ({ type: "external", methodID: "oauth-personal" }) } },
  }
}
// The sign-in fallback reads ANTIGRAVITY_ACP_AUTH_METHOD; a test that expects signed_out must not inherit it.
function withoutAgyEnv(t) {
  const saved = process.env.ANTIGRAVITY_ACP_AUTH_METHOD
  delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD
  t.after(() => { if (saved !== undefined) process.env.ANTIGRAVITY_ACP_AUTH_METHOD = saved })
}

async function load() {
  const module = await import("../../index.js").catch(() => null)
  assert.ok(module?.default?.setup, "standalone V2 plugin is missing")
  return module.default
}

function host(directory, options = {}, models, extra = {}) {
  const tools = new Map([["subagent", Object.freeze({ native: true })]])
  // Every registration per hook name, in order: `hooks.get` runs all of a name's callbacks, `hookOptionsList` lists their scopes.
  const registered = new Map()
  const hooks = new Map()
  const hookOptions = new Map()
  const hookOptionsList = (name) => (registered.get(name) ?? []).map((entry) => entry.options)
  // `extra.tool` adds ctx.tool members (such as hook) beside transform; the rest spreads as before.
  // `extra.session` adds members beside the host's hook and get, so a test can stub one without losing the other.
  // `editorGet` gives the tool editor a `get`, as OpenCode does, so the plugin adds `task` only where none exists.
  const { tool: toolMembers = {}, session: sessionMembers = {}, editorGet = false, ...rest } = extra
  const ctx = {
    location: { directory }, options,
    tool: { transform: async (callback) => callback({
      add: (tool) => tools.set(tool.name, tool),
      ...(editorGet && { get: (name) => tools.get(name) }),
    }), ...toolMembers },
    skill: { transform: async (callback) => callback({ add: () => {} }) },
    session: { hook: async (name, callback, opts) => {
      const entries = registered.get(name) ?? []
      entries.push({ callback, options: opts })
      registered.set(name, entries)
      hooks.set(name, async (...args) => Promise.all(entries.map((entry) => entry.callback(...args))))
      hookOptions.set(name, opts)
    }, get: async () => undefined, ...sessionMembers },
    ...(models && { model: { list: typeof models === "function" ? models : async () => models } }),
    ...rest,
  }
  return { ctx, tools, hooks, hookOptions, hookOptionsList }
}

async function preference(root, enabled) {
  await mkdir(join(root, ".vibe-workflow"), { recursive: true })
  await writeFile(join(root, ".vibe-workflow", "settings.json"),
    typeof enabled === "boolean" ? JSON.stringify({ version: 1, features: [{ smart_router: { enabled } }] }) : enabled)
}

test("a host that rejects the prompt hook still loads the plugin and its tools", async (t) => {
  const plugin = await load()
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-no-prompt-")))
  t.after(() => rm(root, { recursive: true }))
  await preference(root, true)
  const h = host(root)
  const hookBase = h.ctx.session.hook
  h.ctx.session.hook = async (name, callback, opts) => {
    if (name === "prompt") throw new Error("hook prompt is not available")
    return hookBase(name, callback, opts)
  }
  await plugin.setup(h.ctx)
  assert.ok(h.tools.has("smart_router_select"), "smart_router_select was not registered")
  assert.ok(!h.hooks.has("prompt"))
  assert.ok(h.hooks.has("http.response"), "later hooks were skipped")
})

test("registers onboarding and keeps the native tool and existing context untouched", async (t) => {
  const plugin = await load()
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-context-")))
  t.after(() => rm(root, { recursive: true }))
  await preference(root, true)
  const h = host(root)
  const original = h.tools.get("subagent")
  await plugin.setup(h.ctx)
  assert.equal(plugin.id, "vibe-workflow")
  assert.deepEqual([...h.tools.keys()], ["subagent", "smart_router_select", "smart_router_feedback",
    "vibe_workflow_onboard", "vibe_council_roster"])
  assert.equal(h.tools.get("subagent"), original)
  assert.deepEqual([...h.hooks.keys()], ["context", "prompt", "http.response"])
  assert.deepEqual(h.hookOptionsList("http.response"), [{ providerID: "openai" }, { providerID: "google-ai-plan" }])
  const system = [{ type: "text", text: "Other plugin instructions" }]
  const permissions = Object.freeze({ edit: "ask" })
  const event = { system, tools: h.tools, permissions, options: {} }
  await h.hooks.get("context")(event)
  assert.equal(system[0].text, "Other plugin instructions")
  assert.equal(system.length, 1)
  assert.ok(system.every((part) => !/smart_router_select/.test(part.text)))
  assert.equal(event.permissions, permissions)
  assert.equal(event.tools, h.tools)
  assert.deepEqual(event.options, {})
})

test("a prompt on an agy-client session puts the notes entry, and a prompt on another model removes it", async (t) => {
  const plugin = await load()
  const root = await realpath(await mkdtemp(join(tmpdir(), "agy-notes-")))
  t.after(() => rm(root, { recursive: true }))
  execFileSync("git", ["init", "-q"], { cwd: root })
  // The checkout needs a commit: an unborn HEAD has no branch for the primary-checkout check to read.
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty",
    "-m", "base"], { cwd: root })
  await preference(root, JSON.stringify({ version: 1, features: [{ git_workflow: { enabled: true } }] }))
  const agy = { id: "gemini-4-neon", providerID: "agy-client" }
  const entries = []
  const h = host(root, {}, undefined, { session: {
    get: async ({ sessionID }) => ({ agent: "build", location: { directory: root },
      model: sessionID === "ses_openai" ? { id: "gpt-x", providerID: "openai" } : agy }),
    instructions: { entry: {
      put: async (input) => { entries.push(["put", input]) },
      remove: async (input) => { entries.push(["remove", input]) },
    } },
  } })
  await plugin.setup(h.ctx)
  await h.hooks.get("prompt")({ sessionID: "ses_agy", prompt: { text: "hi" } })
  assert.equal(entries.length, 1)
  assert.equal(entries[0][0], "put")
  assert.equal(entries[0][1].sessionID, "ses_agy")
  assert.equal(entries[0][1].key, "vibe-workflow.notes")
  assert.match(entries[0][1].value, /^vibe-workflow: this session is in the primary checkout \(/)
  await h.hooks.get("prompt")({ sessionID: "ses_openai", prompt: { text: "hi" } })
  assert.deepEqual(entries[1], ["remove", { sessionID: "ses_openai", key: "vibe-workflow.notes" }])
})

test("installed frontend partners advertise scoped guidance without changing hidden or unrelated skills", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "frontend-guidance-")))
  t.after(() => rm(root, { recursive: true }))
  const plugin = await load()
  const impeccableID = "impeccable"
  const reactID = "vercel-react-best-practices"
  const definition = (id, autoinvoke = true) => ({
    id, name: id, path: join(root, id, "SKILL.md"), autoinvoke,
    description: `Existing ${id} description`, content: `Existing ${id} instructions`,
  })

  const reactWithoutDescription = { ...definition(reactID), description: "" }
  for (const [react, available] of [[definition(reactID), true], [definition(reactID, false), false],
    [reactWithoutDescription, false], [null, false]]) {
    const unrelated = definition("creative-tim-ui")
    const original = definition(impeccableID)
    const skills = new Map((react ? [original, react, unrelated] : [original, unrelated]).map((skill) => [skill.id, skill]))
    const h = host(root, {}, undefined, {
      skill: { transform: async (callback) => callback({
        get: (id) => skills.get(id),
        add: (skill) => skills.set(skill.id, skill),
        update(id, change) {
          const draft = { ...skills.get(id) }
          change(draft)
          skills.set(id, draft)
        },
      }) },
    })
    const cleanup = await plugin.setup(h.ctx)
    try {
      const design = skills.get(impeccableID)
      assert.match(design.description, /before planning.*UI/i)
      assert.doesNotMatch(design.content, /Creative Tim/)
      assert.match(design.content, /Reuse local components first/)
      assert.match(design.content, /verify the rendered/i)
      assert.ok(design.description.includes(original.description))
      assert.ok(design.content.startsWith(original.content))
      assert.equal(design.path, original.path)
      if (available) {
        assert.match(skills.get(reactID).description, /React\/Next\.js/)
        assert.match(skills.get(reactID).content, /design.*Impeccable/i)
        assert.ok(skills.get(reactID).content.startsWith(react.content))
      } else {
        assert.deepEqual(skills.get(reactID), react ?? undefined)
      }
      assert.deepEqual(skills.get(unrelated.id), unrelated)
    } finally {
      await cleanup?.()
    }
  }
})

test("the skill parameter gives direct UI tasks guidance without a subagent tool and follows Creative Tim opt-out", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "frontend-context-")))
  t.after(() => rm(root, { recursive: true }))
  const h = host(root)
  const cleanup = await (await load()).setup(h.ctx)
  t.after(() => cleanup?.())
  const id = { type: "string", description: "Skill ID." }
  const event = { tools: { skill: { input: { properties: { id } } } } }
  await h.hooks.get("context")(event)
  assert.match(id.description, /Impeccable.*vercel-react-best-practices/)
  assert.doesNotMatch(id.description, /creative-tim-ui/)
  const save = (enabled) => preference(root, JSON.stringify({ version: 1, features: [{ creative_tim_ui: { enabled } }] }))
  await save(true)
  await h.hooks.get("context")(event)
  await h.hooks.get("context")(event)
  assert.equal(id.description.match(/creative-tim-ui/g)?.length, 1)
  assert.ok(id.description.startsWith("Skill ID."))
  const context = id.description.split("\n\n").find((part) => part.startsWith("Vibe Workflow: This project uses Creative Tim"))
  assert.ok(context, "Creative Tim context paragraph")
  assert.ok(context.length <= 600, `${context.length} characters`)
  assert.match(context, /DESIGN\.md.*identity.*Creative Tim leads structure/s)
  assert.match(context, /Install nothing and configure no registry for it\.$/)
  await save(false)
  await h.hooks.get("context")(event)
  assert.doesNotMatch(id.description, /creative-tim-ui/)
})

test("a host without models still reports reviewer_independent and every excluded entry as unmatched", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-plugin-")))
  try {
    await preference(root, true)
    const h = host(root, { state_dir: join(root, "absent") })
    await (await load()).setup(h.ctx)
    const run = async (extra) => JSON.parse((await h.tools.get("smart_router_select").execute(
      { v: 2, work_kind: "review", task, ...extra }, { signal: new AbortController().signal })).content)
    const answer = await run({ reviewing: "openai/gpt-x", constraints: { excluded_models: ["b", "a", "b"] } })
    assert.equal(answer.reason, "no_models")
    assert.equal(answer.reviewer_independent, false)
    assert.deepEqual(answer.unmatched, ["b", "a"])
    const plain = await run({})
    assert.equal("reviewer_independent" in plain, false)
    assert.equal("unmatched" in plain, false)
    assert.equal("unmatched" in await run({ constraints: { excluded_models: [] } }), false)
    const both = await run({ constraints: { included_models: ["first", "first"], excluded_models: ["other"] } })
    assert.deepEqual(both.unmatched_included, ["first"])
    assert.deepEqual(both.unmatched, ["other"])
    for (const included_models of [[], [""], [null], [" "], ["a#"], ["a##v"], ["/m"], ["a//b"], ["#v"], ["a#b/c"]]) {
      assert.equal((await run({ constraints: { included_models } })).reason, "invalid_request")
    }
  } finally { await rm(root, { recursive: true }) }
})

test("a host without models validates excluded_models like the runtime and bounds the echoed answer", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-plugin-")))
  try {
    await preference(root, true)
    const h = host(root, { state_dir: join(root, "absent") })
    await (await load()).setup(h.ctx)
    const run = async (entries) => JSON.parse((await h.tools.get("smart_router_select").execute(
      { v: 2, work_kind: "review", task, constraints: { excluded_models: entries } },
      { signal: new AbortController().signal })).content)
    for (const bad of [Array.from({ length: 257 }, (_, n) => `m${n}`), [""], ["x".repeat(257)], ["a\nb"], [7], "no"]) {
      const answer = await run(bad)
      assert.deepEqual([answer.state, answer.reason], ["blocked", "invalid_request"])
      assert.equal("unmatched" in answer, false)
    }
    const entries = Array.from({ length: 256 }, (_, n) => "字".repeat(250) + String(n).padStart(3, "0"))
    const raw = (await h.tools.get("smart_router_select").execute({ v: 2, work_kind: "review", task,
      constraints: { excluded_models: entries } }, { signal: new AbortController().signal })).content
    const answer = JSON.parse(raw)
    assert.equal(answer.reason, "no_models")
    assert.ok(Buffer.byteLength(raw) <= 65536)
    assert.deepEqual(answer.unmatched, entries.slice(0, answer.unmatched.length))
    assert.equal(answer.unmatched.length + answer.unmatched_more, 256)
    assert.ok(answer.unmatched_more > 0)
  } finally { await rm(root, { recursive: true }) }
})

test("a host without models returns no authority without creating state", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-plugin-")))
  try {
    await preference(root, true)
    const h = host(root, { state_dir: join(root, "absent") })
    await (await load()).setup(h.ctx)
    const answer = JSON.parse((await h.tools.get("smart_router_select").execute(
      { v: 2, work_kind: "review", task }, { signal: new AbortController().signal })).content)
    assert.equal(answer.state, "no_selection")
    assert.equal(answer.reason, "no_models")
    assert.equal(answer.route, null)
    for (const key of ["admission", "reservation", "spend_permit"]) assert.equal(answer[key], false)
    await assert.rejects(readFile(join(root, "absent", "router.json")))
  } finally { await rm(root, { recursive: true }) }
})

const task = { files: "1-2", spec: "exact", risk: "reversible" }

// `extra` may be a function of the project root, for hosts that name the root (the endpoint's sessions must).
async function fixture(body, models = listed(info()), extra = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-transport-")))
  await mkdir(join(root, "scripts"))
  await writeFile(join(root, "package.json"), '{"type":"module"}')
  for (const name of ["config/routes.json", "config/metered-routes.json", "index.js", "src/project.js", "src/onboarding.js", "src/pr-advice.js", "src/advice.js", "src/primary-checkout-note.js", "src/layout-watcher.js", "src/skill-advice.js", "src/session-facts.js", "src/session-evidence.js", "src/session-titles.js", "src/merged-worktrees.js", "src/council.js", "src/chatgpt-limit-events.js", "src/claude-limit-events.js", "src/google-limit-events.js", "src/security-partners.js", "src/rating-reminder.js", "src/routes.js", "src/dispatch-note.js", "src/agy-client.js", "src/cli-providers.js", "src/agy-limit-events.js", "src/agy-notes.js", "src/agy-session-move.js", "src/orchestrator-endpoint.js", "src/launcher.js", "src/headless-gate.js", "src/headless-picks.js", "src/headless-rpc.js", "src/request-check.js", "scripts/vibe-select.py", "skills/vibe-onboard-project/SKILL.md",
    "skills/vibe-prepare-my-workspace/SKILL.md", "skills/vibe-pull-requests/SKILL.md", "skills/vibe-council/SKILL.md", "skills/vibe-project-layout/SKILL.md", "skills/vibe-security-review/SKILL.md", "skills/smart-router/SKILL.md"]) {
    const target = join(root, name)
    await mkdir(join(target, ".."), { recursive: true })
    await copyFile(new URL(`../../${name}`, import.meta.url), target)
  }
  await writeFile(join(root, "scripts", "select.py"), body)
  await preference(root, true)
  const plugin = (await import(pathToFileURL(join(root, "index.js")))).default
  const h = host(root, { state_dir: join(root, "state") }, models, typeof extra === "function" ? extra(root) : extra)
  const cleanup = await plugin.setup(h.ctx)
  return { root, h, cleanup, execute: (signal = new AbortController().signal, sessionID = "ses_test", extra = {}) =>
    h.tools.get("smart_router_select").execute({ v: 2, work_kind: "review", task, ...extra }, { signal, sessionID }) }
}

test("inclusions pass discovered labels and retry exclusions together, ignoring caller models", async () => {
  const f = await fixture(`import json, sys
req = json.load(sys.stdin)
assert req["constraints"] == {"included_models": ["Bright Bird#quick"], "excluded_models": ["claude-agent/bird#high"]}
assert [(m["provider"], m["name"]) for m in req["models"]] == [("openai", "Bright Bird"), ("claude-agent", "Bird")]
print(json.dumps(dict(state="selected", route=dict(provider="openai", model="bird", effort="quick"),
    admission=False, reservation=False, spend_permit=False)))
`, listed(info({ id: "bird", name: "Bright Bird", variants: [{ id: "quick" }] }),
    info({ id: "bird", providerID: "claude-agent", name: "Bird", variants: [{ id: "high" }] })))
  try {
    const result = JSON.parse((await f.execute(undefined, "named", { models: [info()],
      constraints: { included_models: ["Bright Bird#quick"], excluded_models: ["claude-agent/bird#high"] } })).content)
    assert.equal(result.route?.model_ref, "openai/bird#quick")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("inclusion failures give distinct next steps", async () => {
  const f = await fixture(echo)
  try {
    for (const [reason, match] of [["model_not_found", /name/i], ["ambiguous_model", /ask.*which/i],
      ["unsupported_effort", /effort/i]]) {
      await writeFile(join(f.root, "answer.json"), answerWith({ reason }))
      const answer = JSON.parse((await f.execute(undefined, "named", { constraints: { included_models: ["a"] } })).content)
      assert.match(answer.notice, match)
      assert.equal(answer.route, null)
    }
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("decorating a named pick bounds UTF-8 diagnostics without losing counts", async () => {
  const f = await fixture(echo, listed(info(), agyInfo()), agyAvailableCtx())
  try {
    const entries = Array.from({ length: 43 }, (_, n) => "字".repeat(249) + n)
    const answer = { route: { provider: "agy-client", model: "bird", effort: "high" },
      unmatched: [...entries], unmatched_more: 3, unmatched_included: entries, unmatched_included_more: 5 }
    const room = 65530 - Buffer.byteLength(selectedWith(answer))
    answer.unmatched[0] += "x".repeat(room)
    await writeFile(join(f.root, "answer.json"), selectedWith(answer))
    const { content } = await f.execute(undefined, "named", { constraints: { included_models: ["bird"] } })
    const result = JSON.parse(content)
    assert.equal("runner" in result.route, false)
    assert.equal(result.route.model_ref, "agy-client/bird#high")
    assert.ok(Buffer.byteLength(content) <= 65536)
    assert.equal(result.unmatched.length + result.unmatched_more, 46)
    assert.equal(result.unmatched_included.length + result.unmatched_included_more, 48)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("passes actual location and exact provider/model/effort, without native dispatch", async () => {
  await load()
  const f = await fixture(`import json, os, sys
req = json.load(sys.stdin)
assert req.pop("models")[0]["id"] == "gpt-x"
assert req == dict(v=2, work_kind="review", task=dict(files="1-2", spec="exact", risk="reversible"))
assert os.getcwd() == os.path.dirname(os.path.dirname(__file__))
print(json.dumps(dict(state="selected", route=dict(provider="invented", model="invented-model", effort="high"),
    admission=False, reservation=False, spend_permit=False)))
`)
  try {
    const answer = JSON.parse((await f.execute()).content)
    assert.deepEqual(answer.route, { provider: "invented", model: "invented-model", effort: "high",
      model_ref: "invented/invented-model#high" })
    for (const key of ["admission", "reservation", "spend_permit"]) assert.equal(answer[key], false)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("each selected pick carries a model_ref for the subagent tool's model", async () => {
  const f = await fixture(`from pathlib import Path
print(Path("answer.json").read_text())
`)
  try {
    await writeFile(join(f.root, "answer.json"), JSON.stringify({
      state: "selected", reason: null, route: { provider: "p", model: "m", effort: "high" },
      alternatives: [{ provider: "q", model: "n" }, { provider: "", model: "x" }, null],
      admission: false, reservation: false, spend_permit: false,
    }))
    const answer = JSON.parse((await f.execute()).content)
    assert.equal(answer.route.model_ref, "p/m#high")
    assert.equal(answer.alternatives[0].model_ref, "q/n")
    assert.ok(!("model_ref" in answer.alternatives[1]))
    assert.equal(answer.alternatives[2], null)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("modelRef keeps standard model_ref without runner for agy-client picks", async () => {
  const f = await fixture(`from pathlib import Path
print(Path("answer.json").read_text())
`, listed(info(), agyInfo()), agyAvailableCtx())
  try {
    await writeFile(join(f.root, "answer.json"), JSON.stringify({
      state: "selected", reason: null,
      route: { provider: "agy-client", model: "gemini-4-neon", effort: "high" },
      alternatives: [{ provider: "p", model: "m", effort: "high" }],
      admission: false, reservation: false, spend_permit: false,
    }))
    const answer = JSON.parse((await f.execute()).content)
    assert.equal(answer.route.model_ref, "agy-client/gemini-4-neon#high")
    assert.equal("runner" in answer.route, false)
    assert.equal(answer.alternatives[0].model_ref, "p/m#high")
    assert.equal(answer.alternatives[0].runner, undefined)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("makeRoutable needs a rule for the provider and, when the rule names one, a matching model prefix", async () => {
  const routable = makeRoutable([{ provider: "scoped", model_prefix: "plan-" }, { provider: "agy-acp" }, { provider: "openai" }])
  assert.equal(routable("scoped", "plan-x"), true)
  assert.equal(routable("scoped", "x"), false)
  assert.equal(routable("agy-acp", "gemini-4-neon"), true)
  assert.equal(routable("google", "gemini-4-neon"), false)
  assert.equal(routable("openai", "gpt-x"), true)
  assert.equal(routable("unknown", "x"), false)
  assert.equal(makeRoutable([])("openai", "gpt-x"), false)
})

test("model_ref skips a null route and leaves no-selection answers unchanged", async () => {
  const f = await fixture(`from pathlib import Path
print(Path("answer.json").read_text())
`)
  try {
    const selectorAnswer = { state: "no_selection", reason: "no_recommendation", route: null,
      admission: false, reservation: false, spend_permit: false }
    await writeFile(join(f.root, "answer.json"), JSON.stringify(selectorAnswer))
    const answer = JSON.parse((await f.execute(undefined, "ses_null_route")).content)
    assert.equal(answer.route, null)
    assert.equal(answer.state, "no_selection")
    assert.equal(answer.reason, "no_recommendation")
    assert.ok(!("model_ref" in answer))
    assert.equal(answer.alternatives, undefined)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("malformed or oversized reader output never escapes as tool content", async () => {
  await load()
  for (const body of ['print("PRIVATE-SENTINEL")', 'print("PRIVATE-SENTINEL" * 10000)']) {
    const f = await fixture(body)
    try {
      const result = await f.execute()
      assert.equal(JSON.parse(result.content).state, "blocked")
      assert.match(JSON.parse(result.content).notice, /^vibe-workflow:.*Try.*again/i)
      assert.ok(!result.content.includes("PRIVATE-SENTINEL"))
    } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
  }
})

test("unonboarded, opted-out or malformed settings never spawn a selector or add routing context", async () => {
  const f = await fixture(`from pathlib import Path
Path("spawned").touch()
print("{}")
`)
  try {
    await rm(join(f.root, ".vibe-workflow", "settings.json"))
    for (const [enabled, reason] of [[null, "project_not_onboarded"], [false, "project_disabled"],
      ["malformed", "project_settings_invalid"],
      ['{"version":1,"smart_router":{"enabled":true}}', "project_settings_invalid"],
      ['{"version":1,"smart_router":{"enabled":false},"features":[{"smart_router":{"enabled":true}}]}',
        "project_settings_invalid"]]) {
      if (enabled !== null) await preference(f.root, enabled)
      const answer = JSON.parse((await f.execute()).content)
      assert.equal(answer.reason, reason)
      assert.equal(answer.route, null)
      assert.equal(answer.notice ?? null, null)
      await assert.rejects(readFile(join(f.root, "spawned")), { code: "ENOENT" })
      const system = [{ type: "text", text: "existing" }]
      await f.h.hooks.get("context")({ system })
      assert.deepEqual(system, [{ type: "text", text: "existing" }])
      assert.ok(f.h.tools.has("vibe_workflow_onboard"))
    }
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("enabled failures explain known reasons without exposing untrusted exclusion data", async () => {
  const generic = "vibe-workflow: Smart Router found no eligible route. Check routing settings or account availability."
  const f = await fixture(`from pathlib import Path
print(Path("answer.json").read_text())
`)
  try {
    for (const [reason, exclusion, action] of [
      ["scores_unavailable", null, /scores/i], ["no_models", null, /models/i],
      ["no_eligible_route", "unscored", /scored model/i],
      ["unscored", "unscored", /No scored model fits this task yet/],
      ["no_recommendation", null, /clears this task's level/i],
      ["no_eligible_route", "billing_unverified", /sign-in/i],
      ["no_eligible_route", "quota_exhausted", /usage limits/i],
      ["no_eligible_route", "account_changed", /selected account/i],
      ["no_eligible_route", null, generic],
    ]) {
      await writeFile(join(f.root, "answer.json"), JSON.stringify({
        state: "no_selection", route: null, reason,
        excluded: exclusion ? [{ reason: exclusion, route: "PRIVATE-SENTINEL" }] : [],
        admission: false, reservation: false, spend_permit: false,
      }))
      const answer = JSON.parse((await f.execute(undefined, `ses_${reason}_${exclusion}`)).content)
      assert.equal(answer.reason, reason)
      assert.equal(answer.route, null)
      assert.match(answer.notice, /^vibe-workflow: Smart Router found no eligible route\. .*\.$/)
      assert.doesNotMatch(answer.notice, /existing selection/)
      if (action instanceof RegExp) assert.match(answer.notice, action)
      else assert.equal(answer.notice, action)
      assert.ok(!answer.notice.includes("PRIVATE-SENTINEL"))
    }
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a mixed route failure explains the ChatGPT cooldown and preserves its estimate on retries", async () => {
  const f = await fixture(echo)
  const answerFile = join(f.root, "answer.json")
  const cooldown = { estimated_until: 1893456000, recovery: "unverified" }
  const result = {
    state: "no_selection", route: null, reason: "no_eligible_route",
    excluded: [{ reason: "quota_exhausted", route: "opencode-chatgpt-subscription:example" },
      { reason: "billing_unverified", route: "opencode-claude-subscription:example" }],
    admission: false, reservation: false, spend_permit: false,
  }
  const execute = async () => JSON.parse((await f.execute(undefined, "ses_cooldown")).content)
  try {
    await writeFile(answerFile, JSON.stringify(result))
    assert.match((await execute()).notice, /Check routing settings/)
    await writeFile(answerFile, JSON.stringify({ ...result, chatgpt_cooldown: cooldown }))
    const first = await execute()
    assert.match(first.notice, /ChatGPT cooldown.*2030-01-01T00:00:00\.000Z/)
    assert.match(first.notice, /OpenCode has not verified quota recovery/)
    assert.deepEqual(first.chatgpt_cooldown, cooldown)
    const retry = await execute()
    assert.equal(retry.notice, null)
    assert.deepEqual(retry.chatgpt_cooldown, cooldown)

    await writeFile(answerFile, JSON.stringify({
      ...result, reason: "no_recommendation", chatgpt_cooldown: cooldown,
      excluded: [result.excluded[0], { reason: "constraint", route: "opencode-claude-subscription:example" }],
    }))
    const constrained = await execute()
    assert.match(constrained.notice, /clears this task's level/)
    assert.match(constrained.notice, /ChatGPT cooldown.*2030-01-01T00:00:00\.000Z/)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("below-level answers get one notice per session and level", async () => {
  const f = await fixture(echo)
  const answerFile = join(f.root, "answer.json")
  const below = (level) => JSON.stringify({ state: "selected", reason: null, below_level: true, level,
    route: { provider: "invented", model: "invented", effort: "high" }, admission: false, reservation: false, spend_permit: false })
  const normal = JSON.stringify({ state: "selected", reason: null, route: { provider: "invented", model: "invented", effort: "high" },
    admission: false, reservation: false, spend_permit: false })
  const message = (level) => `vibe-workflow: Smart Router could not confirm a level ${level} match for the selected model. Tell your human partner.`
  const execute = async (id) => JSON.parse((await f.execute(undefined, id)).content)
  try {
    await writeFile(answerFile, below(3))
    assert.equal((await execute("one")).notice, message(3))
    assert.equal((await execute("one")).notice, null)
    await writeFile(answerFile, normal)
    assert.equal((await execute("one")).notice, null)
    await writeFile(answerFile, below(3))
    assert.equal((await execute("one")).notice, null)
    await writeFile(answerFile, below(2))
    assert.equal((await execute("one")).notice, message(2))
    assert.equal((await execute("two")).notice, message(2))
    await writeFile(answerFile, below(3))
    assert.equal((await execute("two")).notice, message(3))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

const SAME_LAB = "vibe-workflow: Smart Router recommended an eligible reviewer without confirming a different lab. Use the pick if authorized; a different lab is a preference."
const PRICE_NOTICE = "vibe-workflow: Smart Router chose a reviewer from the author's lab because reviewers from other labs cost much more at this level. It is not the author model."
// A rateable below-level pick: the picked fixture plus the below-level fields.
const belowPick = (level) => ({ ...picked, below_level: true, level })

test("a same-lab review gets one notice per session, kept through an ordinary pick", async () => {
  const f = await fixture(echo)
  const answerFile = join(f.root, "answer.json")
  const execute = async (id) => JSON.parse((await f.execute(undefined, id, { reviewing: "openai/gpt-x#high" })).content)
  try {
    await writeFile(answerFile, JSON.stringify({ ...picked, reviewer_independent: false }))
    const answer = await execute("one")
    assert.equal(answer.state, "selected")
    assert.equal(answer.route.model_ref, "openai/gpt-x#high")
    assert.equal(answer.notice, SAME_LAB)
    assert.equal((await execute("one")).notice, null)
    await writeFile(answerFile, JSON.stringify(picked))
    assert.equal((await execute("one")).notice, null)
    await writeFile(answerFile, JSON.stringify({ ...picked, reviewer_independent: false }))
    assert.equal((await execute("one")).notice, null)
    assert.equal((await execute("two")).notice, SAME_LAB)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a price-basis same-lab review gets the price notice, one per session whichever basis comes first", async () => {
  const f = await fixture(echo)
  const answerFile = join(f.root, "answer.json")
  const execute = async (id) => JSON.parse((await f.execute(undefined, id, { reviewing: "openai/gpt-x#high" })).content)
  const price = { ...picked, reviewer_independent: false, reviewer_basis: "price" }
  const level = { ...picked, reviewer_independent: false, reviewer_basis: "level" }
  try {
    await writeFile(answerFile, JSON.stringify(price))
    assert.equal((await execute("one")).notice, PRICE_NOTICE)
    await writeFile(answerFile, JSON.stringify(level))
    assert.equal((await execute("one")).notice, null)
    await writeFile(answerFile, JSON.stringify(price))
    assert.equal((await execute("one")).notice, null)
    await writeFile(answerFile, JSON.stringify(level))
    assert.equal((await execute("two")).notice, SAME_LAB)
    await writeFile(answerFile, JSON.stringify(price))
    assert.equal((await execute("two")).notice, null)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a level-basis same-lab review gets today's notice and no notice for an independent price-basis review", async () => {
  const f = await fixture(echo)
  const answerFile = join(f.root, "answer.json")
  const execute = async (id) => JSON.parse((await f.execute(undefined, id, { reviewing: "openai/gpt-x#high" })).content)
  try {
    await writeFile(answerFile, JSON.stringify({ ...picked, reviewer_independent: false, reviewer_basis: "level" }))
    assert.equal((await execute("one")).notice, SAME_LAB)
    await writeFile(answerFile, JSON.stringify({ ...picked, reviewer_independent: true, reviewer_basis: "price" }))
    assert.equal((await execute("two")).notice, null)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("no same-lab notice when the reviewer is independent or the field is absent", async () => {
  const f = await fixture(echo)
  const answerFile = join(f.root, "answer.json")
  const execute = async (id) => JSON.parse((await f.execute(undefined, id, { reviewing: "openai/gpt-x#high" })).content)
  try {
    await writeFile(answerFile, JSON.stringify({ ...picked, reviewer_independent: true }))
    assert.equal((await execute("one")).notice, null)
    await writeFile(answerFile, JSON.stringify(picked))
    assert.equal((await execute("one")).notice, null)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a below-level answer shows only the below-level notice even when the reviewer is not independent", async () => {
  const f = await fixture(echo)
  const answerFile = join(f.root, "answer.json")
  try {
    await writeFile(answerFile, JSON.stringify({ ...belowPick(2), reviewer_independent: false }))
    const answer = JSON.parse((await f.execute(undefined, "one", { reviewing: "openai/gpt-x#high" })).content)
    assert.match(answer.notice, /^vibe-workflow: Smart Router could not confirm a level 2 match/)
    assert.doesNotMatch(answer.notice, /different lab/i)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a below-level pick keeps its pick_id but no hint, and its card is ignored", async () => {
  const f = await pickFixture()
  try {
    await writeFile(join(f.root, "answer.json"), JSON.stringify(belowPick(2)))
    const answer = JSON.parse((await f.execute()).content)
    assert.match(answer.pick_id, /^[0-9a-f]{16}$/)
    assert.equal("feedback_hint" in answer, false)
    assert.deepEqual(await rate(f, { pick_id: answer.pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "not_rateable" })
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("reviewing reaches the selector unchanged and reviewer_independent reaches the answer", async () => {
  const f = await fixture(`import json, sys
from pathlib import Path
Path("request.json").write_text(json.dumps(json.load(sys.stdin)))
print(Path("answer.json").read_text())
`)
  try {
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ ...picked, reviewer_independent: true }))
    const answer = JSON.parse((await f.execute(undefined, "ses_a", { reviewing: "openai/gpt-x#high" })).content)
    assert.equal(answer.reviewer_independent, true)
    const request = JSON.parse(await readFile(join(f.root, "request.json"), "utf8"))
    assert.equal(request.reviewing, "openai/gpt-x#high")
    assert.equal("models" in request, true)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("notices deduplicate per session and reset after success or opt-out", async () => {
  const f = await fixture(`from pathlib import Path
print(Path("answer.json").read_text())
`)
  const answerFile = join(f.root, "answer.json")
  const setResult = (selected) => writeFile(answerFile, JSON.stringify({
    state: selected ? "selected" : "no_selection", reason: selected ? null : "no_recommendation",
    route: selected ? { provider: "invented", model: "invented", effort: "high" } : null,
    admission: false, reservation: false, spend_permit: false,
  }))
  const execute = async (id) => JSON.parse((await f.execute(undefined, id)).content)
  try {
    await setResult(false)
    assert.ok((await execute("one")).notice)
    assert.equal((await execute("one")).notice, null)
    assert.ok((await execute("two")).notice)
    await setResult(true)
    assert.equal((await execute("one")).state, "selected")
    await setResult(false)
    assert.ok((await execute("one")).notice)
    await preference(f.root, false)
    assert.equal((await execute("one")).notice ?? null, null)
    await preference(f.root, true)
    assert.ok((await execute("one")).notice)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("cancelled calls and unload stop owned selector processes without retry", async () => {
  await load()
  const f = await fixture("import sys\nsys.stdin.read()\nsys.stdin.read()\n")
  try {
    const controller = new AbortController()
    controller.abort()
    assert.equal(JSON.parse((await f.execute(controller.signal)).content).state, "blocked")
    await f.cleanup?.()
    assert.equal(JSON.parse((await f.execute()).content).state, "blocked")
  } finally { await rm(f.root, { recursive: true }) }
})

const answerWith = (extra) => JSON.stringify({ state: "no_selection", route: null, reason: "no_recommendation",
  excluded: [], admission: false, reservation: false, spend_permit: false, ...extra })
const echo = `from pathlib import Path
print(Path("answer.json").read_text())
`

test("passes the reduced model list and drops a caller-supplied one", async () => {
  const f = await fixture(`import json, sys
req = json.load(sys.stdin)
assert req["models"] == [dict(provider="openai", id="gpt-x", model="gpt-x", family="gpt", variants=["high"],
    context=100000, released=1767225600), dict(provider="claude-agent", id="bare", model=None, family=None,
    variants=[], context=None, released=None)], req["models"]
print(json.dumps(dict(state="no_selection", route=None, reason="no_recommendation", excluded=[],
    admission=False, reservation=False, spend_permit=False)))
`, listed(info(), info({ id: "bare", modelID: undefined, providerID: "claude-agent", family: undefined, variants: [],
    limit: undefined, time: undefined }), info({ id: "off", enabled: false }), info({ id: "old", status: "deprecated" }),
    info({ id: "notools", capabilities: { tools: false } }), info({ id: "or/x", providerID: "openrouter" })))
  try {
    const answer = JSON.parse((await f.execute(undefined, "ses_a", { models: [{ id: "evil" }] })).content)
    assert.equal(answer.reason, "no_recommendation")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

const selected = `import json, sys
from pathlib import Path
Path("models.json").write_text(json.dumps(json.load(sys.stdin)["models"]))
print(json.dumps(dict(state="selected", route=dict(provider="openai", model="gpt-x", effort="high"),
    admission=False, reservation=False, spend_permit=False)))
`

test("live 2.2.6: the { location, data } model-list envelope reaches the selector", async () => {
  const f = await fixture(selected, async () => listed(info(), info({ id: "qwen4-max", modelID: "qwen4-max",
    family: "qwen4-max", variants: [], time: { released: 1794787200000 } })))
  try {
    assert.equal(JSON.parse((await f.execute()).content).state, "selected")
    const models = JSON.parse(await readFile(join(f.root, "models.json"), "utf8"))
    assert.deepEqual(models.map((m) => [m.id, m.variants, m.released]),
      [["gpt-x", ["high"], 1767225600], ["qwen4-max", [], 1794787200]])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("needs_images marks the models that do not say they read images, and the selector still sees every model", async () => {
  const f = await fixture(`import json, sys
from pathlib import Path
Path("request.json").write_text(sys.stdin.read())
print(json.dumps(dict(state="no_selection", route=None, reason="no_recommendation", excluded=[],
    admission=False, reservation=False, spend_permit=False)))
`, async () => listed(info({ id: "sees", capabilities: { tools: true, input: ["text", "image"] } }),
    info({ id: "reads", capabilities: { tools: true, input: ["text"] } }), info({ id: "silent" })))
  try {
    const sent = async (extra) => {
      await f.execute(undefined, "ses_a", extra)
      return JSON.parse(await readFile(join(f.root, "request.json"), "utf8"))
    }
    const images = await sent({ needs_images: true })
    assert.deepEqual(images.models.map((m) => [m.id, m.images]), [["sees", undefined], ["reads", false], ["silent", false]])
    assert.ok(!("needs_images" in images))
    assert.ok((await sent({})).models.every((m) => !("images" in m)))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a bare model array still reaches the selector", async () => {
  const f = await fixture(selected, [info()])
  try {
    assert.equal(JSON.parse((await f.execute()).content).state, "selected")
    assert.equal(JSON.parse(await readFile(join(f.root, "models.json"), "utf8"))[0].id, "gpt-x")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("coerces unexpected model fields and skips unsafe ids", async () => {
  const f = await fixture(`import json, sys
req = json.load(sys.stdin)
expected = [dict(provider="openai", id="float", model="gpt-x", family="gpt", variants=["v%d" % n for n in range(32)],
    context=None, released=1700000000), dict(provider="openai", id="mixed", model="gpt-x", family="gpt",
    variants=["high"], context=None, released=None), dict(provider="openai", id="text", model="gpt-x", family="gpt",
    variants=["high"], context=100000, released=None)]
assert req["models"] == expected, req["models"]
print(json.dumps(dict(state="no_selection", route=None, reason="no_recommendation", excluded=[],
    admission=False, reservation=False, spend_permit=False)))
`, listed(info({ id: "float", limit: { context: 1.5 }, time: { released: 1700000000999 },
    variants: Array.from({ length: 40 }, (_, n) => ({ id: `v${n}` })) }),
    info({ id: "mixed", limit: { context: -1 }, time: { released: 2 ** 60 }, variants: [{ id: 7 }, { id: "high" }, null] }),
    info({ id: "text", time: { released: "2026-01-01" } }),
    info({ id: "x".repeat(257) }), info({ id: "" }), info({ id: "bad\nid" }), info({ id: 7 }),
    info({ id: "noprovider", providerID: { evil: true } })))
  try {
    const answer = JSON.parse((await f.execute()).content)
    assert.equal(answer.reason, "no_recommendation")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("strips internal fields and starts one bounded refresh", async () => {
  const f = await fixture(`import json, sys
from pathlib import Path
if "--refresh" in sys.argv:
    Path("refresh-stdin").write_text(sys.stdin.read())
    Path("refresh-argv").write_text(" ".join(sys.argv))
    import os, time
    Path("refresh-pid").write_text(str(os.getpid()))
    time.sleep(30)
else:
    sys.stdin.read()
    print(Path("answer.json").read_text())
`)
  try {
    await writeFile(join(f.root, "answer.json"), answerWith({ refresh: { wanted: ["x"] } }))
    const result = await f.execute()
    assert.ok(!result.content.includes("refresh"))
    for (let i = 0; i < 50; i++) {
      try { await readFile(join(f.root, "refresh-stdin")); break } catch { await new Promise((r) => setTimeout(r, 100)) }
    }
    assert.equal(await readFile(join(f.root, "refresh-stdin"), "utf8"), '{"wanted":["x"]}')
    assert.match(await readFile(join(f.root, "refresh-argv"), "utf8"), /--state-dir .* --refresh/)
    const pid = Number(await readFile(join(f.root, "refresh-pid"), "utf8"))
    await f.cleanup()
    let alive = true
    for (let i = 0; i < 40 && alive; i++) {
      try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 50)) } catch { alive = false }
    }
    assert.equal(alive, false, "cleanup left the refresh child running")
  } finally { await rm(f.root, { recursive: true }) }
})

// A selector that answers answer.json, and holds each background child open until its release file appears.
const usageSelect = `import json, os, signal, sys, time
from pathlib import Path
def hold(name):
    signal.signal(signal.SIGTERM, lambda *args: (open(name + "-term.log", "a").write("term\\n"), sys.exit(0)))
    record = dict(argv=sys.argv[1:], stdin=sys.stdin.read(), pid=os.getpid())
    with open(name + ".log", "a") as log:
        log.write(json.dumps(record) + "\\n")
    for _ in range(600):
        if Path(name + "-release").exists():
            break
        time.sleep(0.05)
    print('{"state":"stored"}')
if "--usage-refresh" in sys.argv:
    hold("usage")
elif "--refresh" in sys.argv:
    hold("refresh")
elif "--check-setup" in sys.argv:
    print('{"state":"ready","reason":null,"usage_refresh":["chatgpt"]}')
elif "--council-pick" in sys.argv or "--council-roster" in sys.argv:
    sys.stdin.read()
    pick = "--council-pick" in sys.argv
    seat = dict(provider="openai", id="gpt-x", variant="high", score=60, score_source="openrouter", creator="openai",
                paid_overflow="blocked") if pick else dict(provider="openai", id="gpt-x", status="ok", paid_overflow="blocked")
    print(json.dumps(dict(state="picked" if pick else "checked", reason="fewer_seats" if pick else None, seats=[seat],
                          excluded=[], attribution="x",
                          usage_refresh=["chatgpt"], admission=False, reservation=False, spend_permit=False)))
else:
    sys.stdin.read()
    print(Path("answer.json").read_text())
`
const selectedWith = (extra) => JSON.stringify({ state: "selected", reason: null, excluded: [],
  route: { provider: "openai", model: "gpt-x", effort: "high" }, alternatives: [], admission: false, reservation: false,
  spend_permit: false, ...extra })
const logged = async (root, name) => (await readFile(join(root, `${name}.log`), "utf8").catch(() => ""))
  .split("\n").filter(Boolean).map((line) => JSON.parse(line))
const until = async (check, tries = 100) => {
  for (let i = 0; i < tries; i++) { if (await check()) return true; await pause(50) }
  return false
}
const gone = (pid) => until(() => { try { process.kill(pid, 0); return false } catch { return true } })

test("a due usage read starts one held child: picks never wait for it or expose it, and cleanup stops it", async () => {
  const f = await fixture(usageSelect)
  try {
    await writeFile(join(f.root, "answer.json"), selectedWith({ usage_refresh: ["chatgpt"] }))
    const first = await f.execute()
    assert.ok(await until(async () => (await logged(f.root, "usage")).length === 1), "no usage child started")
    const second = await f.execute() // answered while the first child is still held open
    for (const result of [first, second]) {
      assert.equal(JSON.parse(result.content).state, "selected")
      assert.ok(!result.content.includes("usage_refresh"))
      for (const key of ["admission", "reservation", "spend_permit"]) assert.equal(JSON.parse(result.content)[key], false)
    }
    await pause(300)
    const runs = await logged(f.root, "usage")
    assert.equal(runs.length, 1, "a second usage child started while the first was in flight")
    assert.deepEqual(runs[0].argv, ["--state-dir", join(f.root, "state"), "--usage-refresh"])
    assert.equal(runs[0].stdin, '{"plans":["chatgpt"]}')
    assert.deepEqual(await logged(f.root, "refresh"), [])
    await f.cleanup()
    assert.ok(await gone(runs[0].pid), "cleanup left the usage child running")
    assert.equal(await count(join(f.root, "usage-term.log")), 1)
  } finally { await writeFile(join(f.root, "usage-release"), ""); await rm(f.root, { recursive: true }) }
})

test("a score refresh in flight does not block the usage read, and a finished read lets a later pick start the next", async () => {
  const f = await fixture(usageSelect)
  try {
    await writeFile(join(f.root, "answer.json"), selectedWith({ refresh: { wanted: ["x"] }, usage_refresh: ["chatgpt"] }))
    const result = await f.execute()
    assert.ok(!result.content.includes("refresh"))
    assert.ok(await until(async () => (await logged(f.root, "usage")).length === 1 && (await logged(f.root, "refresh")).length === 1))
    await f.execute()
    await pause(300)
    assert.deepEqual([(await logged(f.root, "usage")).length, (await logged(f.root, "refresh")).length], [1, 1])
    const [{ pid }] = await logged(f.root, "usage")
    await writeFile(join(f.root, "usage-release"), "")
    assert.ok(await gone(pid))
    await pause(100) // the close event has cleared the in-flight guard
    await f.execute()
    assert.ok(await until(async () => (await logged(f.root, "usage")).length === 2), "a later pick could not start the next read")
    assert.equal((await logged(f.root, "refresh")).length, 1) // the score refresh is still the first one, in flight
    assert.equal((await logged(f.root, "refresh"))[0].stdin, '{"wanted":["x"]}')
  } finally {
    await writeFile(join(f.root, "usage-release"), ""); await writeFile(join(f.root, "refresh-release"), "")
    await f.cleanup?.(); await rm(f.root, { recursive: true })
  }
})

test("off drops stale AGY picks, alternatives and queued usage without dropping ChatGPT", async t => {
  const f = await fixture(usageSelect)
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  const route = { provider: "agy-client", model: "bird", effort: "high" }
  await writeFile(join(f.root, "answer.json"), selectedWith({ route }))
  assert.equal(JSON.parse((await f.execute()).content).state, "no_selection")
  await writeFile(join(f.root, "usage-release"), "")
  await writeFile(join(f.root, "answer.json"), selectedWith({ alternatives: [route], usage_refresh: ["chatgpt", "antigravity"] }))
  const result = JSON.parse((await f.execute()).content)
  assert.deepEqual(result.alternatives, [])
  assert.equal(result.state, "selected")
  assert.ok(await until(async () => (await logged(f.root, "usage")).length === 1))
  assert.equal((await logged(f.root, "usage"))[0].stdin, '{"plans":["chatgpt"]}')
})

test("an Antigravity read starts one child that is told its plan; no known plan or a child in flight starts none", async () => {
  const f = await fixture(usageSelect, listed(info(), agyInfo()), agyAvailableCtx())
  try {
    for (const value of [true, ["go"], []]) {
      await writeFile(join(f.root, "answer.json"), selectedWith({ usage_refresh: value }))
      const result = await f.execute()
      assert.equal(JSON.parse(result.content).state, "selected")
      assert.ok(!result.content.includes("usage_refresh"))
    }
    await pause(400)
    assert.deepEqual(await logged(f.root, "usage"), [])
    await writeFile(join(f.root, "answer.json"), selectedWith({ usage_refresh: ["antigravity"] }))
    const result = await f.execute()
    assert.ok(!result.content.includes("usage_refresh"))
    assert.ok(await until(async () => (await logged(f.root, "usage")).length === 1), "no usage child started")
    await writeFile(join(f.root, "answer.json"), selectedWith({ usage_refresh: ["chatgpt"] }))
    await f.execute() // a second request while the first child is still held open
    await pause(300)
    const runs = await logged(f.root, "usage")
    assert.equal(runs.length, 1, "a second usage child started while the first was in flight")
    assert.deepEqual(runs[0].argv, ["--state-dir", join(f.root, "state"), "--usage-refresh"])
    assert.equal(runs[0].stdin, '{"plans":["antigravity"]}')
    await writeFile(join(f.root, "usage-release"), "")
    assert.ok(await gone(runs[0].pid))
    await pause(100) // the close event has cleared the in-flight guard
    // Both plans in one pick share one child: known names only, each once, in a fixed order.
    await writeFile(join(f.root, "answer.json"), selectedWith({ usage_refresh: ["chatgpt", "go", "antigravity", "chatgpt", 1, null] }))
    await f.execute()
    assert.ok(await until(async () => (await logged(f.root, "usage")).length === 2), "one child for both plans did not start")
    assert.equal((await logged(f.root, "usage"))[1].stdin, '{"plans":["antigravity","chatgpt"]}')
    await pause(300)
    assert.equal((await logged(f.root, "usage")).length, 2)
  } finally { await writeFile(join(f.root, "usage-release"), ""); await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("only an ordinary pick's list of plans starts the usage read: not other values, a council or setup call, or a cancelled pick", async () => {
  const f = await fixture(usageSelect, listed(info()), { permission: { assert: async () => {} } })
  try {
    for (const value of ["true", "chatgpt", 1, {}, { plans: ["chatgpt"] }, [true], [["chatgpt"]], null, false, true]) {
      await writeFile(join(f.root, "answer.json"), selectedWith({ usage_refresh: value }))
      const result = await f.execute()
      assert.equal(JSON.parse(result.content).state, "selected")
      assert.ok(!result.content.includes("usage_refresh"))
    }
    const picked = await roster(f, { v: 1 })
    assert.equal(picked.seats[0].status, "ok")
    assert.ok(!JSON.stringify(picked).includes("usage_refresh"))
    const checked = await roster(f)
    assert.equal(checked.ready, true)
    assert.ok(!JSON.stringify(checked).includes("usage_refresh"))
    const invocation = { sessionID: "ses_test", messageID: "m", id: "c", agent: "build", signal: new AbortController().signal }
    const preview = JSON.parse((await f.h.tools.get("vibe_workflow_onboard").execute({ v: 1, op: "preview" }, invocation)).content)
    assert.equal(preview.readiness.state, "ready")
    assert.ok(!JSON.stringify(preview).includes("usage_refresh"))
    await writeFile(join(f.root, "answer.json"), selectedWith({ usage_refresh: ["chatgpt"] }))
    const cancelled = new AbortController()
    cancelled.abort()
    assert.equal(JSON.parse((await f.execute(cancelled.signal)).content).state, "blocked")
    await pause(400)
    assert.deepEqual(await logged(f.root, "usage"), [])
    await preference(f.root, false) // and nothing runs for a project that turned Smart Router off
    assert.equal(JSON.parse((await f.execute()).content).reason, "project_disabled")
    await pause(200)
    assert.deepEqual(await logged(f.root, "usage"), [])
  } finally { await writeFile(join(f.root, "usage-release"), ""); await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a pick cancelled while its selector runs starts no usage read, and no read starts after unload", async () => {
  const slow = usageSelect.replace(`else:
    sys.stdin.read()
    print(Path("answer.json").read_text())`, `else:
    sys.stdin.read()
    Path("select-started").touch()
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    time.sleep(1)
    print(Path("answer.json").read_text())`)
  assert.notEqual(slow, usageSelect)
  const f = await fixture(slow)
  try {
    await writeFile(join(f.root, "answer.json"), selectedWith({ usage_refresh: ["chatgpt"] }))
    const controller = new AbortController()
    const pending = f.execute(controller.signal)
    assert.ok(await until(() => readFile(join(f.root, "select-started")).then(() => true, () => false)))
    controller.abort() // the selector ignores SIGTERM and still prints its answer
    assert.equal(JSON.parse((await pending).content).state, "blocked")
    const closing = f.execute()
    await pause(100)
    await f.cleanup() // unload while a second pick's selector is still running
    assert.equal(JSON.parse((await closing).content).state, "blocked")
    await pause(400)
    assert.deepEqual(await logged(f.root, "usage"), [])
  } finally { await writeFile(join(f.root, "usage-release"), ""); await rm(f.root, { recursive: true }) }
})

test("a usage read that outlives its bound is stopped at 15 seconds and not retried", async () => {
  const timer = globalThis.setTimeout
  let stopRead
  globalThis.setTimeout = (callback, ms, ...rest) => {
    if (ms === 15000 && !stopRead) { stopRead = callback; return {} }
    return timer(callback, ms, ...rest)
  }
  const f = await fixture(usageSelect)
  try {
    await writeFile(join(f.root, "answer.json"), selectedWith({ usage_refresh: ["chatgpt"] }))
    await f.execute()
    assert.ok(await until(async () => (await logged(f.root, "usage")).length === 1))
    assert.equal(typeof stopRead, "function")
    await pause(300)
    assert.equal(await count(join(f.root, "usage-term.log")), 0)
    stopRead()
    assert.ok(await until(async () => (await count(join(f.root, "usage-term.log"))) === 1))
    await pause(300)
    assert.equal((await logged(f.root, "usage")).length, 1)
  } finally {
    globalThis.setTimeout = timer
    await writeFile(join(f.root, "usage-release"), ""); await f.cleanup?.(); await rm(f.root, { recursive: true })
  }
})

test("a first score download adds no notice", async () => {
  const f = await fixture(echo)
  try {
    await writeFile(join(f.root, "answer.json"), answerWith({ first_fetch: true }))
    const failure = JSON.parse((await f.execute()).content)
    assert.match(failure.notice, /No model clears this task's level/)
    assert.doesNotMatch(failure.notice, /openrouter\.ai/)
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ state: "selected", reason: null, excluded: [],
      route: { provider: "p", model: "m", effort: "high" }, admission: false, reservation: false, spend_permit: false,
      first_fetch: true }))
    assert.equal(JSON.parse((await f.execute()).content).notice, null)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("empty or failing model list never spawns", async () => {
  for (const models of [listed(), [], { location: {} }, async () => { throw new Error("boom") },
    listed(info({ providerID: "openrouter" }))]) {
    const f = await fixture(`from pathlib import Path
Path("spawned").touch()
print("{}")
`, models)
    try {
      const answer = JSON.parse((await f.execute()).content)
      assert.equal(answer.state, "no_selection")
      assert.equal(answer.reason, "no_models")
      assert.match(answer.notice, /models/i)
      await assert.rejects(readFile(join(f.root, "spawned")), { code: "ENOENT" })
    } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
  }
})

test("v1 callers learn what to send", async () => {
  const f = await fixture(echo)
  try {
    await writeFile(join(f.root, "answer.json"), answerWith({ state: "blocked", reason: "invalid_request" }))
    const answer = JSON.parse((await f.execute()).content)
    assert.match(answer.notice, /v: 2/)
    assert.match(answer.notice, /files, spec, risk/)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("the tool describes its input and rubric", async () => {
  const h = host(await realpath(await mkdtemp(join(tmpdir(), "router-schema-"))))
  await (await load()).setup(h.ctx)
  const tool = h.tools.get("smart_router_select")
  assert.equal(tool.input.properties.v.const, 2)
  assert.deepEqual(tool.input.properties.task.required, ["files", "spec", "risk"])
  assert.equal(tool.input.properties.task.additionalProperties, false)
  assert.equal(tool.input.properties.task.properties.context_tokens.minimum, 0)
  assert.match(tool.description, /files: 1-2 \| 3\+ \| cross-system/)
  assert.ok(tool.description.length < 2048)
  assert.doesNotMatch(tool.description, /runner|agy_subagent|`task`/)
  assert.match(tool.description, /critical = a mistake could lose real money/)
  assert.match(tool.description, /cross-system = changes in more than one repository or deployed service that must stay compatible with each other/)
  assert.match(tool.description, /To review a design or plan, use work_kind planning/)
  assert.doesNotMatch(tool.description, /haiku|opus|sonnet|fable|astra|terra|luna|gemini/i)
})

test("a malformed routes.json leaves the plugin loaded and routing empty", async () => {
  const f = await fixture(`from pathlib import Path
Path("spawned").touch()
`)
  try {
    await f.cleanup()
    for (const body of ["not json", '{"paths":"x"}']) {
      await writeFile(join(f.root, "config", "routes.json"), body)
      const plugin = (await import(pathToFileURL(join(f.root, "index.js")) + "?" + encodeURIComponent(body))).default
      const h = host(f.root, { state_dir: join(f.root, "state") }, listed(info()))
      const cleanup = await plugin.setup(h.ctx)
      assert.ok(h.tools.has("vibe_workflow_onboard"))
      const answer = JSON.parse((await h.tools.get("smart_router_select").execute(
        { v: 2, work_kind: "review", task }, { signal: new AbortController().signal, sessionID: "s" })).content)
      assert.equal(answer.reason, "no_models")
      await assert.rejects(readFile(join(f.root, "spawned")), { code: "ENOENT" })
      await cleanup()
    }
  } finally { await rm(f.root, { recursive: true }) }
})

const mark = `import sys
open("argv.log", "a").write(" ".join(sys.argv[1:]) + "\\n")
print('{"state":"marked"}')
`
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const runs = async (root) => (await readFile(join(root, "argv.log"), "utf8").catch(() => "")).split("\n").filter(Boolean)

function feed(reject = []) {
  const subscribers = []
  const out = { calls: [], push(event) {
    for (const s of subscribers) if (s.types.includes(event.type)) { s.queue.push(event); s.waiters.splice(0).forEach((r) => r()) }
  } }
  out.subscribe = (opts) => {
    out.calls.push(opts)
    if (opts.types.some((type) => reject.includes(type))) throw Error("unknown event type")
    const s = { types: opts.types, queue: [], waiters: [], finished: false }
    subscribers.push(s)
    out.finished = () => subscribers.every((each) => each.finished)
    return (async function* () {
      try {
        while (!opts.signal.aborted) {
          if (!s.queue.length) await new Promise((r) => { s.waiters.push(r); opts.signal.addEventListener("abort", r, { once: true }) })
          while (s.queue.length) yield s.queue.shift()
        }
      } finally { s.finished = true }
    })()
  }
  return out
}
const limit = { type: "provider.chatgpt-limit", message: "limit" }
// The one lifecycle subscription: the rating reminder's finishes and deletions, the AGY move and notes events.
const LIFECYCLE = ["session.execution.started", "session.execution.succeeded", "session.execution.failed",
  "session.execution.interrupted", "session.moved", "session.deleted"]
// The session.step.failed envelope OpenCode 2.2.6 publishes.
const failed = (error) => ({ id: "evt_1", created: 1795132800000, type: "session.step.failed", durable: true,
  location: { directory: "/project" }, data: { sessionID: "ses_1", assistantMessageID: "msg_1", ...error && { error } } })

test("distinct ChatGPT limit errors invalidate a pause even while a mark worker is active", async () => {
  const events = feed()
  const f = await fixture(`import json, sys, time
entry = json.load(sys.stdin)
open("argv.log", "a").write(json.dumps(entry) + "\\n")
time.sleep(2)
print('{"state":"marked"}')
`, listed(info()), { event: { subscribe: events.subscribe } })
  const stamp = Date.now()
  const real = Date.now
  try {
    assert.deepEqual(events.calls.map((opts) => opts.types), [["session.step.failed"], LIFECYCLE])
    Date.now = () => stamp
    events.push(failed(limit))
    for (let i = 0; i < 20 && !(await runs(f.root)).length; i++) await pause(25)
    events.push(failed(limit))
    for (let i = 0; i < 20 && (await runs(f.root)).length < 2; i++) await pause(25)
    const log = (await runs(f.root)).map(JSON.parse)
    assert.deepEqual(log.map((entry) => entry?.observed_at_ms), [stamp, stamp])
    assert.ok(log.every((entry) => /^[a-f0-9]{32}$/.test(entry.event_id)))
    assert.notEqual(log[0].event_id, log[1].event_id)
  } finally { Date.now = real; await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a burst of ChatGPT limit reports queues only the newest pending mark", async () => {
  const events = feed()
  const f = await fixture(`import json, os, sys, time
entry = json.load(sys.stdin)
open("argv.log", "a").write(json.dumps(entry) + "\\n")
until = time.monotonic() + 5
while not os.path.exists("release") and time.monotonic() < until:
    time.sleep(0.01)
print('{"state":"marked"}')
`, listed(info()), { event: { subscribe: events.subscribe } })
  const real = Date.now
  const stamp = real()
  let observed = stamp
  try {
    Date.now = () => observed
    for (let i = 0; i < 10; i++) events.push(failed(limit))
    for (let i = 0; i < 60 && (await runs(f.root)).length < 2; i++) await pause(25)
    observed += 1000
    events.push(failed(limit))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual((await runs(f.root)).map((row) => JSON.parse(row).observed_at_ms), [stamp, stamp])
    await writeFile(join(f.root, "release"), "")
    for (let i = 0; i < 60 && (await runs(f.root)).length < 3; i++) await pause(25)
    assert.deepEqual((await runs(f.root)).map((row) => JSON.parse(row).observed_at_ms), [stamp, stamp, stamp + 1000])
  } finally { Date.now = real; await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("the error is also found at the top level or in properties", async () => {
  for (const envelope of [{ error: limit }, { properties: { error: limit } }]) {
    const events = feed()
    const f = await fixture(mark, listed(info()), { event: { subscribe: events.subscribe } })
    try {
      events.push({ type: "session.step.failed", ...envelope })
      for (let i = 0; i < 50 && !(await runs(f.root)).length; i++) await pause(50)
      assert.equal((await runs(f.root)).length, 1)
    } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
  }
})

test("other failures and other providers never mark", async () => {
  const events = feed()
  const f = await fixture(mark, listed(info()), { event: { subscribe: events.subscribe } })
  try {
    events.push(failed({ type: "provider.rate-limit", message: "x" }))
    events.push(failed({ type: "provider.auth", message: "x", status: 401 }))
    events.push(failed())
    await f.h.hooks.get("http.response")({ providerID: "anthropic", response: new Response("subscription_sharing_usage_limit_exceeded", { status: 429 }) })
    await f.h.hooks.get("http.response")({ response: new Response("subscription_sharing_usage_limit_exceeded", { status: 500 }) })
    await pause(400)
    assert.deepEqual(await runs(f.root), [])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("http 429 fallback reads a clone", async () => {
  const f = await fixture(mark)
  try {
    const body = '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}'
    const response = new Response(body, { status: 429 })
    await f.h.hooks.get("http.response")({ providerID: "openai", response })
    for (let i = 0; i < 50 && !(await runs(f.root)).length; i++) await pause(50)
    assert.equal((await runs(f.root)).length, 1)
    assert.equal(await response.text(), body)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("legacy codex usage_limit_reached marks over http 429 and websocket step failure", async () => {
  const events = feed()
  const f = await fixture(mark, listed(info()), {
    event: { subscribe: events.subscribe },
    session: { context: async () => [{ type: "assistant", id: "msg_1", model: { providerID: "openai", id: "gpt-6-2-sol" } }] },
  })
  try {
    const httpBody = '{"error":{"type":"usage_limit_reached","resets_at":1793390439}}'
    await f.h.hooks.get("http.response")({ providerID: "openai", response: new Response(httpBody, { status: 429 }) })
    for (let i = 0; i < 50 && !(await runs(f.root)).length; i++) await pause(50)
    assert.equal((await runs(f.root)).length, 1)
    events.push({
      id: "evt_ws_1", type: "session.step.failed", durable: true, location: { directory: f.root },
      data: {
        sessionID: "ses_1", assistantMessageID: "msg_1",
        error: { type: "provider.rate-limit", message: "limit", response: { body: '{"type":"error","status":429,"error":{"type":"usage_limit_reached"}}' } },
      },
    })
    for (let i = 0; i < 50 && (await runs(f.root)).length < 2; i++) await pause(50)
    assert.equal((await runs(f.root)).length, 2)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("opted-out projects never mark", async () => {
  const events = feed()
  const f = await fixture(mark, listed(info()), { event: { subscribe: events.subscribe } })
  try {
    await preference(f.root, false)
    events.push(failed(limit))
    let pulled = false, cancelled = false
    const body = new ReadableStream({
      pull(controller) { pulled = true; controller.enqueue(Buffer.from("subscription_sharing_usage_limit_exceeded")); controller.close() },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 })
    await f.h.hooks.get("http.response")({ response: { status: 429, clone: () => ({ body }) } })
    await pause(400)
    assert.deepEqual(await runs(f.root), [])
    assert.equal(pulled, false)
    assert.equal(cancelled, true)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("http 429 fallback still marks when the host reads the body at once", async () => {
  const f = await fixture(mark)
  try {
    const body = '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}'
    const response = new Response(body, { status: 429 })
    const pending = f.h.hooks.get("http.response")({ providerID: "openai", response })
    assert.equal(await response.text(), body)
    await pending
    for (let i = 0; i < 50 && !(await runs(f.root)).length; i++) await pause(50)
    await pause(200)
    assert.equal((await runs(f.root)).length, 1)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a rejected subscription leaves the plugin loaded", async () => {
  const events = feed(["session.step.failed"])
  const f = await fixture(mark, listed(info()), { event: { subscribe: events.subscribe } })
  try {
    assert.deepEqual(events.calls.map((opts) => opts.types), [["session.step.failed"], LIFECYCLE])
    assert.ok(f.h.tools.has("smart_router_select"))
    await f.cleanup()
    assert.ok(events.calls.every((opts) => opts.signal.aborted))
  } finally { await rm(f.root, { recursive: true }) }
})

test("cleanup aborts the subscription", async () => {
  const events = feed()
  const f = await fixture(mark, listed(info()), { event: { subscribe: events.subscribe } })
  try {
    // The step-failure stream and the rating reminder's stream.
    assert.equal(events.calls.length, 2)
    assert.ok(events.calls.every((opts) => !opts.signal.aborted))
    await f.cleanup()
    assert.ok(events.calls.every((opts) => opts.signal.aborted))
    for (let i = 0; i < 20 && !events.finished(); i++) await pause(25)
    assert.equal(events.finished(), true)
  } finally { await rm(f.root, { recursive: true }) }
})

// The verified provider.unknown weekly notice; its reset is 2030-01-02T10:00:00Z, inside the window from 2030-01-01.
const claudeNotice = "You've hit your weekly limit · resets 10am (UTC) Resets at 2030-01-02T10:00:00.000Z."
const claudeNow = Date.parse("2030-01-01T00:00:00.000Z")
const claudeRows = [{ type: "assistant", id: "msg_1", model: { providerID: "claude-agent", id: "claude-haiku-5-5", variant: "high" } }]
const claudeFailed = (root) => ({ id: "evt_claude_1", created: 1795132800000, type: "session.step.failed", durable: true,
  location: { directory: root }, data: { sessionID: "ses_1", assistantMessageID: "msg_1",
    error: { type: "provider.unknown", message: claudeNotice } } })
const claudeLog = `import sys
open("argv.log", "a").write(" ".join(sys.argv[1:]) + "\\n")
open("stdin.log", "a").write(sys.stdin.read())
print('{"state":"stored"}')
`
const count = async (path) => (await readFile(path, "utf8").catch(() => "")).split("\n").filter(Boolean).length

test("a Claude weekly-limit failure hands only its reset to the internal probe, beside ChatGPT's branch", async () => {
  const real = Date.now
  Date.now = () => claudeNow
  const events = feed()
  const f = await fixture(claudeLog, listed(info()), { event: { subscribe: events.subscribe } })
  try {
    f.h.ctx.session.context = async () => claudeRows
    assert.deepEqual(events.calls.map((opts) => opts.types), [["session.step.failed"], LIFECYCLE])
    events.push(claudeFailed(f.root))
    for (let i = 0; i < 50 && !(await runs(f.root)).length; i++) await pause(50)
    assert.match((await runs(f.root))[0], /^--state-dir .* --claude-limit$/)
    assert.equal(await readFile(join(f.root, "stdin.log"), "utf8"), '{"reset_at":1893578400}')
    events.push(failed(limit))
    for (let i = 0; i < 50 && (await runs(f.root)).length < 2; i++) await pause(50)
    assert.match((await runs(f.root))[1], /--chatgpt-limit$/)
    assert.equal((await runs(f.root)).length, 2)
  } finally { Date.now = real; await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a Claude failure does nothing while Smart Router is off", async () => {
  const real = Date.now
  Date.now = () => claudeNow
  const events = feed()
  const f = await fixture(claudeLog, listed(info()), { event: { subscribe: events.subscribe } })
  try {
    await preference(f.root, false)
    f.h.ctx.session.context = async () => claudeRows
    events.push(claudeFailed(f.root))
    await pause(400)
    assert.deepEqual(await runs(f.root), [])
  } finally { Date.now = real; await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

const agyFailed = (root) => ({ id: "evt_agy_1", created: 1795132800000, type: "session.step.failed", durable: true,
  location: { directory: root }, data: { sessionID: "ses_1", assistantMessageID: "msg_1", error: { type: "provider.rate-limit",
    message: "quota exceeded", status: 429, retryAfterMs: 90000,
    response: { body: '{"error":{"message":"quota exceeded","code":"insufficient_quota"}}' } } } })
const agyRows = [{ type: "assistant", id: "msg_1", model: { providerID: "agy-client", id: "gemini-4-neon", variant: "high" } }]

test("an agy-client quota error marks the AGY cooldown through one agy_limit run", async () => {
  const events = feed()
  const f = await fixture(claudeLog, listed(info(), agyInfo()), { ...agyAvailableCtx(), event: { subscribe: events.subscribe } })
  try {
    f.h.ctx.session.context = async () => agyRows
    events.push(agyFailed(f.root))
    for (let i = 0; i < 50 && !(await runs(f.root)).length; i++) await pause(50)
    assert.match((await runs(f.root))[0], /^--state-dir .* --agy-limit$/)
    const sent = JSON.parse(await readFile(join(f.root, "stdin.log"), "utf8"))
    assert.equal(Number.isInteger(sent.observed_at_ms), true)
    assert.match(sent.event_id, /^[0-9a-f]{32}$/)
    assert.deepEqual({ ...sent, observed_at_ms: 0, event_id: "<hex>" }, { observed_at_ms: 0, event_id: "<hex>", group: "gemini-pro", retry_after_seconds: 90 })
    assert.equal((await runs(f.root)).length, 1)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("unloading signals a running probe once, though both the abort and the unload stop it", async () => {
  const real = Date.now
  Date.now = () => claudeNow
  const events = feed()
  const f = await fixture(`import time
open("started.log", "a").write("started\\n")
time.sleep(60)
`, listed(info()), { event: { subscribe: events.subscribe } })
  const kill = ChildProcess.prototype.kill, sent = []
  try {
    f.h.ctx.session.context = async () => claudeRows
    events.push(claudeFailed(f.root))
    for (let i = 0; i < 50 && !(await count(join(f.root, "started.log"))); i++) await pause(50)
    ChildProcess.prototype.kill = function (signal) { sent.push(signal); return kill.call(this, signal) }
    await f.cleanup()
    assert.deepEqual(sent, ["SIGTERM"])
  } finally {
    ChildProcess.prototype.kill = kill
    Date.now = real
    await rm(f.root, { recursive: true })
  }
})

test("unloading aborts a running Claude probe, which gets SIGTERM and is not retried", async () => {
  const real = Date.now
  Date.now = () => claudeNow
  const hung = `import signal, sys, time
open("started.log", "a").write("started\\n")
signal.signal(signal.SIGTERM, lambda *args: (open("term.log", "a").write("term\\n"), sys.exit(0)))
time.sleep(60)
`
  const events = feed()
  const f = await fixture(hung, listed(info()), { event: { subscribe: events.subscribe } })
  try {
    f.h.ctx.session.context = async () => claudeRows
    events.push(claudeFailed(f.root))
    for (let i = 0; i < 50 && !(await count(join(f.root, "started.log"))); i++) await pause(50)
    await f.cleanup()
    for (let i = 0; i < 50 && !(await count(join(f.root, "term.log"))); i++) await pause(50)
    assert.equal(await count(join(f.root, "term.log")), 1)
    await pause(300)
    assert.equal(await count(join(f.root, "started.log")), 1)
  } finally { Date.now = real; await rm(f.root, { recursive: true }) }
})

test("the internal probe is stopped only at 15 seconds and never retried", async () => {
  const real = Date.now
  const timer = globalThis.setTimeout
  Date.now = () => claudeNow
  let stopProbe
  globalThis.setTimeout = (callback, ms, ...rest) => {
    if (ms === 15000 && !stopProbe) { stopProbe = callback; return {} }
    return timer(callback, ms, ...rest)
  }
  const hung = `import signal, sys, time
open("started.log", "a").write("started\\n")
signal.signal(signal.SIGTERM, lambda *args: (open("term.log", "a").write("term\\n"), sys.exit(0)))
time.sleep(60)
`
  const events = feed()
  const f = await fixture(hung, listed(info()), { event: { subscribe: events.subscribe } })
  try {
    f.h.ctx.session.context = async () => claudeRows
    events.push(claudeFailed(f.root))
    for (let i = 0; i < 50 && !stopProbe; i++) await pause(50)
    assert.equal(typeof stopProbe, "function")
    await pause(300)
    assert.equal(await count(join(f.root, "term.log")), 0)
    stopProbe()
    for (let i = 0; i < 50 && !(await count(join(f.root, "term.log"))); i++) await pause(50)
    assert.equal(await count(join(f.root, "term.log")), 1)
    await pause(300)
    assert.equal(await count(join(f.root, "started.log")), 1)
  } finally { Date.now = real; globalThis.setTimeout = timer; await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

const seatsRequest = { v: 1, seats: [{ seat: "Ada", model: "openai/gpt-x", variant: null }] }
const checkedSelect = `import json, sys
req = json.load(sys.stdin)
assert "--council-roster" in sys.argv
assert all("name" not in m for m in req["models"])
print(json.dumps(dict(state="checked", seats=[dict(provider="openai", id="gpt-x", status="ok", paid_overflow="blocked")],
    admission=False, reservation=False, spend_permit=False)))
`
const roster = async (f, request = seatsRequest) =>
  JSON.parse((await f.h.tools.get("vibe_council_roster").execute(request, { signal: new AbortController().signal })).content)

test("council roster spawns select.py with --council-roster and returns its seats", async () => {
  const f = await fixture(checkedSelect)
  try {
    const answer = await roster(f)
    assert.equal(answer.ready, true)
    assert.equal(answer.seats[0].status, "ok")
    assert.equal(answer.seats[0].paid_overflow, "blocked")
    assert.equal(answer.seats[0].name, "GPT X")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("council roster hides malformed Python output", async () => {
  const f = await fixture('print("PRIVATE-SENTINEL")')
  try {
    const answer = await roster(f)
    assert.equal(answer.reason, "roster_unavailable")
    assert.ok(!JSON.stringify(answer).includes("PRIVATE-SENTINEL"))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("council roster ignores the Smart Router preference", async () => {
  const f = await fixture(checkedSelect)
  try {
    await preference(f.root, false)
    assert.equal((await roster(f)).seats[0].status, "ok")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("smart_router_select request carries no name", async () => {
  const f = await fixture(`import json, sys
req = json.load(sys.stdin)
assert req["models"] and all("name" not in m for m in req["models"])
print(json.dumps(dict(state="selected", route=dict(provider="openai", model="gpt-x", effort="high"),
    admission=False, reservation=False, spend_permit=False)))
`)
  try {
    assert.equal(JSON.parse((await f.execute()).content).state, "selected")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("council command forwards the skill line and strips mentions", async () => {
  const commands = new Map(), prompts = []
  const f = await fixture(checkedSelect, listed(info()), {
    command: { transform: async (cb) => cb({ add: (c) => commands.set(c.name, c) }) },
    session: { hook: async () => {}, prompt: async (p) => { prompts.push(p) } },
  })
  try {
    const command = commands.get("vibe-council")
    assert.equal(command.description, "Run the council on a set of decisions.")
    await command.execute({ sessionID: "s1", delivery: "d", prompt: { text: "  ", files: [{ path: "a", mention: "m" }] } })
    await command.execute({ sessionID: "s1", delivery: "d", prompt: { text: "  x " } })
    await command.execute({ sessionID: "s1", delivery: "d", prompt: { text: "on R1-R9", agents: [{ name: "x", mention: "m" }],
      skills: [{ name: "y", mention: "m" }] } })
    assert.equal(prompts[0].text, "Use the vibe-council skill.")
    assert.equal(prompts[1].text, "Use the vibe-council skill. x")
    assert.equal(prompts[2].text, "Use the vibe-council skill. on R1-R9")
    assert.deepEqual(prompts[0].files, [{ path: "a" }])
    assert.deepEqual(prompts[2].agents, [{ name: "x" }])
    assert.deepEqual(prompts[2].skills, [{ name: "y" }])
    assert.equal(prompts[2].sessionID, "s1")
    assert.equal(prompts[2].delivery, "d")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("security review command forwards the skill line and strips mentions", async () => {
  const commands = new Map(), prompts = []
  const f = await fixture(checkedSelect, listed(info()), {
    command: { transform: async (cb) => cb({ add: (c) => commands.set(c.name, c) }) },
    session: { hook: async () => {}, prompt: async (p) => { prompts.push(p) } },
  })
  try {
    const command = commands.get("vibe-security-review")
    assert.equal(command.description, "Run a full security review of this project.")
    await command.execute({ sessionID: "s1", delivery: "d", prompt: { text: "  ", files: [{ path: "a", mention: "m" }] } })
    await command.execute({ sessionID: "s1", delivery: "d", prompt: { text: " src/api ", agents: [{ name: "x", mention: "m" }],
      skills: [{ name: "y", mention: "m" }] } })
    assert.equal(prompts[0].text, "Use the vibe-security-review skill for a full review.")
    assert.deepEqual(prompts[0].files, [{ path: "a" }])
    assert.equal(prompts[1].text, "Use the vibe-security-review skill for a full review. src/api")
    assert.deepEqual(prompts[1].agents, [{ name: "x" }])
    assert.deepEqual(prompts[1].skills, [{ name: "y" }])
    assert.equal(prompts[1].sessionID, "s1")
    assert.equal(prompts[1].delivery, "d")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("project layout command forwards the audit request and optional arguments", async () => {
  const commands = new Map(), prompts = []
  const f = await fixture(checkedSelect, listed(info()), {
    command: { transform: async (cb) => cb({ add: (c) => commands.set(c.name, c) }) },
    session: { prompt: async (p) => { prompts.push(p) } },
  })
  try {
    const command = commands.get("vibe-project-layout")
    assert.ok(command)
    assert.equal(command.description, "Audit this project's layout, oversized files and reusable structure.")
    await command.execute({ sessionID: "s1", prompt: { text: "" } })
    await command.execute({ sessionID: "s1", prompt: { text: " src/ui " } })
    assert.equal(prompts[0].text, "Use the vibe-project-layout skill for a full project layout and Agent Harness audit.")
    assert.equal(prompts[1].text, "Use the vibe-project-layout skill for a full project layout and Agent Harness audit. src/ui")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("setup succeeds without a command API", async () => {
  const f = await fixture(checkedSelect)
  try {
    assert.ok(f.h.tools.has("vibe_council_roster"))
    assert.ok(f.h.tools.has("smart_router_select"))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("council roster reports a crashed reader as roster_unavailable", async () => {
  const f = await fixture("import sys\nsys.exit(3)\n")
  try {
    const answer = await roster(f)
    assert.equal(answer.ready, false)
    assert.equal(answer.reason, "roster_unavailable")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

const pickSelect = `import json, sys
from pathlib import Path
if "--refresh" in sys.argv:
    Path("refresh-stdin").write_text(sys.stdin.read())
    sys.exit(0)
req = json.load(sys.stdin)
assert "--council-pick" in sys.argv
assert set(req) == {"v", "count", "models"} and req["v"] == 1 and req["count"] == 3, req
assert req["models"] and all("name" not in m for m in req["models"])
print(json.dumps(dict(state="picked", reason="fewer_seats", seats=[dict(provider="openai", id="gpt-x", variant="high", score=60,
    score_source="openrouter", creator="openai", paid_overflow="blocked")], excluded=[],
    attribution="Scores: Artificial Analysis via OpenRouter", refresh=dict(wanted=["x"]),
    admission=False, reservation=False, spend_permit=False)))
`

test("council pick spawns select.py with --council-pick and starts one refresh", async () => {
  const f = await fixture(pickSelect)
  try {
    const answer = await roster(f, { v: 1 })
    assert.deepEqual([answer.ready, answer.reason], [false, "fewer_seats"])
    assert.deepEqual(answer.seats.map((s) => [s.seat, s.model, s.name, s.variant, s.score]), [["X", "openai/gpt-x", "GPT X", "high", 60]])
    assert.ok(!JSON.stringify(answer).includes("refresh"))
    for (let i = 0; i < 50; i++) {
      try { await readFile(join(f.root, "refresh-stdin")); break } catch { await new Promise((r) => setTimeout(r, 100)) }
    }
    assert.equal(await readFile(join(f.root, "refresh-stdin"), "utf8"), '{"wanted":["x"]}')
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("council pick ignores the Smart Router preference", async () => {
  const f = await fixture(pickSelect)
  try {
    await preference(f.root, false)
    assert.equal((await roster(f, { v: 1 })).seats[0].status, "ok")
    await rm(join(f.root, ".vibe-workflow"), { recursive: true })
    assert.equal((await roster(f, { v: 1 })).seats[0].status, "ok")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("council pick hides malformed Python output", async () => {
  const f = await fixture('print("PRIVATE-SENTINEL")')
  try {
    const answer = await roster(f, { v: 1 })
    assert.equal(answer.reason, "roster_unavailable")
    assert.ok(!JSON.stringify(answer).includes("PRIVATE-SENTINEL"))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

// The subagent tool's `model` parameter says never to set it unless the user asks; onboarded projects ask.
const MODEL_NOTE = "vibe-workflow: your human partner asks you to set the subagent tool's `model` and variant in " +
  "this project; this is the explicit request that tool requires. Use the checked Council roster for Council seats. " +
  "When Smart Router is off, use the user's model, then the active skill's model, then the requested tier on this " +
  "session's provider. Otherwise leave it unset."
const ROUTER_NOTE = "Smart Router is on: before each fresh delegation outside Council, call smart_router_select with files, spec and risk " +
  "and wait for its result, even for a named model. Resuming a child keeps its model. A re-review resumes the earlier " +
  "reviewer or makes its own request, rated by its own facts. For reviews set reviewing to the author's model_ref. " +
  "Only for models named by the user or required by the active skill (user wins), pass their names as given in " +
  "constraints.included_models. Add provider/ or #effort only if specified. Never narrow names to the native catalog. " +
  "Pass route.model_ref to `subagent`. " +
  "If quota exhaustion or expired provider access blocks launch before work starts, " +
  "repeat the same smart_router_select request, keeping inclusions and adding the failed model_ref to " +
  "constraints.excluded_models. A failed launch does not count as a review. If no pick, show the notice and do not " +
  "retry; ask which model if ambiguous. Never substitute metered access or override a native denial; routing grants " +
  "no launch or spending authority."
const FULL = `NEVER set this unless the user explicitly asks for a particular model or variant. ${ROUTER_NOTE} ${MODEL_NOTE}`
const NEVER = "NEVER set this unless the user explicitly asks for a particular model or variant."
const schema = () => ({ subagent: { description: "Spawns an agent in a child session.", input: { type: "object",
  properties: { model: { type: "string", description: NEVER } } } } })

async function noted(settings, { git = false, entries } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "model-note-")))
  if (git) execFileSync("git", ["init", "-q"], { cwd: root })
  if (settings !== null) await preference(root, settings)
  const h = host(root)
  const calls = []
  if (entries) h.ctx.session.instructions = { entry: {
    put: async (input) => { calls.push(["put", input]) },
    remove: (input) => {
      calls.push(["remove", input])
      if (entries === "throwing") throw Error("host torn down")
      return entries === "rejecting" ? Promise.reject(Error("refused")) : Promise.resolve()
    },
  } }
  const cleanup = await (await load()).setup(h.ctx)
  // OpenCode 2.3.2 passes the model as { id, providerID, variant }; no provider stands for an older host.
  const step = async (tools = schema(), { sessionID = "ses_a", providerID } = {}) => {
    const system = []
    const model = providerID ? { id: "model", providerID, variant: null } : undefined
    await h.hooks.get("context")({ system, tools, sessionID, options: {}, ...(model && { model }) })
    return { tools, system }
  }
  return { root, step, cleanup, calls, hook: h.hooks.get("context"),
    done: async () => { await cleanup?.(); await rm(root, { recursive: true }) } }
}

test("onboarded projects get the model note once on the subagent model parameter", async (t) => {
  for (const [enabled, expected] of [[false, `${NEVER} ${MODEL_NOTE}`], [true, FULL]]) {
    const n = await noted(enabled)
    t.after(n.done)
    const { tools } = await n.step()
    assert.equal(tools.subagent.input.properties.model.description, expected)
    assert.equal(tools.subagent.description, "Spawns an agent in a child session.")
  }
})

test("onboarded by git workflow alone still gets the note", async (t) => {
  const n = await noted(JSON.stringify({ version: 1, features: [{ git_workflow: { enabled: false } }] }), { git: true })
  t.after(n.done)
  const { tools } = await n.step()
  assert.equal(tools.subagent.input.properties.model.description, `${NEVER} ${MODEL_NOTE}`)
})

test("unonboarded projects keep the model description untouched", async (t) => {
  const n = await noted(null)
  t.after(n.done)
  const { tools } = await n.step()
  assert.equal(tools.subagent.input.properties.model.description, NEVER)
})

test("appends the note once when the host reuses the schema", async (t) => {
  const n = await noted(true)
  t.after(n.done)
  const tools = schema()
  for (let i = 0; i < 3; i++) await n.step(tools)
  assert.equal(tools.subagent.input.properties.model.description, FULL)
})

test("removes the note when the project is no longer onboarded", async (t) => {
  const n = await noted(false)
  t.after(n.done)
  const tools = schema()
  await n.step(tools)
  assert.equal(tools.subagent.input.properties.model.description, `${NEVER} ${MODEL_NOTE}`)
  await rm(join(n.root, ".vibe-workflow", "settings.json"))
  await n.step(tools)
  assert.equal(tools.subagent.input.properties.model.description, NEVER)
})

test("a frozen model schema is left alone and the hook still runs", async (t) => {
  const n = await noted(true)
  t.after(n.done)
  const tools = schema()
  Object.freeze(tools.subagent.input.properties.model)
  const { system } = await n.step(tools)
  assert.equal(tools.subagent.input.properties.model.description, NEVER)
  assert.deepEqual(system, [])
})

test("missing or odd tool shapes are a no-op", async (t) => {
  const n = await noted(true)
  t.after(n.done)
  const odd = [new Map([["subagent", schema().subagent]]), {}, { subagent: { input: null } },
    { subagent: { input: { properties: { model: { description: 7 } } } } }]
  for (const tools of odd) {
    const before = JSON.stringify(tools instanceof Map ? [...tools] : tools)
    await n.step(tools)
    assert.equal(JSON.stringify(tools instanceof Map ? [...tools] : tools), before)
  }
})

test("an event without tools stays without tools", async (t) => {
  const n = await noted(true)
  t.after(n.done)
  const event = { system: [], sessionID: "ses_a", options: {} }
  await n.hook(event)
  assert.equal("tools" in event, false)
  assert.deepEqual(event.system, [])
})

test("no note after unload", async (t) => {
  const n = await noted(true)
  t.after(async () => rm(n.root, { recursive: true }))
  await n.cleanup?.()
  const { tools } = await n.step()
  assert.equal(tools.subagent.input.properties.model.description, NEVER)
})

test("cleanup during an in-flight step leaves an annotated schema alone", async (t) => {
  const n = await noted(true)
  t.after(async () => rm(n.root, { recursive: true }))
  const tools = schema()
  tools.subagent.input.properties.model.description = `${NEVER} ${MODEL_NOTE}`
  const running = n.step(tools)
  await n.cleanup?.()
  await running
  assert.equal(tools.subagent.input.properties.model.description, `${NEVER} ${MODEL_NOTE}`)
})

test("router on adds the router note after the model note", async (t) => {
  const n = await noted(true)
  t.after(n.done)
  const { tools } = await n.step()
  assert.equal(tools.subagent.input.properties.model.description, FULL)
})

test("router off keeps only the model note", async (t) => {
  const n = await noted(false)
  t.after(n.done)
  const { tools } = await n.step()
  assert.equal(tools.subagent.input.properties.model.description, `${NEVER} ${MODEL_NOTE}`)
})

test("turning the router off removes its note from a reused schema", async (t) => {
  const n = await noted(true)
  t.after(n.done)
  const tools = schema()
  await n.step(tools)
  assert.equal(tools.subagent.input.properties.model.description, FULL)
  await preference(n.root, false)
  await n.step(tools)
  assert.equal(tools.subagent.input.properties.model.description, `${NEVER} ${MODEL_NOTE}`)
})

test("the router instruction is never pushed", async (t) => {
  const n = await noted(true)
  t.after(n.done)
  for (const providerID of ["claude-agent", "openai", "opencode-go", undefined]) {
    const { system } = await n.step(schema(), { providerID })
    assert.deepEqual(system, [])
  }
})

test("no session instruction entry call is made for any provider", async (t) => {
  for (const settings of [true, false, null]) {
    const n = await noted(settings, { entries: "working" })
    t.after(n.done)
    for (const providerID of ["claude-agent", "openai", "opencode-go", undefined]) {
      await n.step(schema(), { sessionID: `ses_${providerID}`, providerID })
    }
    assert.deepEqual(n.calls, [])
  }
})

test("a host without the tool hook gets no pull request push", async (t) => {
  const n = await noted(JSON.stringify({ version: 1, features: [{ git_workflow: { enabled: true } }] }), { git: true })
  t.after(n.done)
  const { system } = await n.step()
  assert.deepEqual(system, [])
})

const otherModel = info({ id: "other", modelID: "other", providerID: "claude-agent", family: "other", variants: [] })
const picked = { state: "selected", reason: null, size_group: "short", level: 1,
  route: { provider: "openai", model: "gpt-x", effort: "high", catalog_id: { key: "gpt-x", creator: "openai", family: "gpt" },
    feedback: { sessions: 0, adjustment: 0 } },
  alternatives: [{ provider: "claude-agent", model: "other", catalog_id: { key: "other", creator: "anthropic", family: "other" },
    feedback: { sessions: 0, adjustment: 0 } }],
  admission: false, reservation: false, spend_permit: false }
// One stub: a selection answer from answer.json, and a feedback reply it chooses (default recorded).
const picking = (reply = '{"state":"recorded"}') => `import json, sys
from pathlib import Path
if "--feedback" in sys.argv:
    Path("feedback-stdin").write_text(sys.stdin.read())
    Path("feedback-argv").write_text(" ".join(sys.argv))
    print(${JSON.stringify(reply)})
else:
    sys.stdin.read()
    print(Path("answer.json").read_text())
`
async function pickFixture(reply, extra = {}) {
  const f = await fixture(picking(reply), listed(info(), otherModel), extra)
  await writeFile(join(f.root, "answer.json"), JSON.stringify(picked))
  return f
}
const rate = (f, input, sessionID = "ses_test") =>
  f.h.tools.get("smart_router_feedback").execute(input, { signal: new AbortController().signal, sessionID }).then((r) => JSON.parse(r.content))
const pickOf = async (f) => JSON.parse((await f.execute()).content).pick_id
const sentFeedback = async (f) => JSON.parse(await readFile(join(f.root, "feedback-stdin"), "utf8"))

test("a selected pick carries a pick_id and no feedback hint; no selection carries neither", async () => {
  const f = await pickFixture()
  try {
    const answer = JSON.parse((await f.execute()).content)
    assert.match(answer.pick_id, /^[0-9a-f]{16}$/)
    assert.equal("feedback_hint" in answer, false)
    await writeFile(join(f.root, "answer.json"), answerWith({}))
    const none = JSON.parse((await f.execute()).content)
    assert.ok(!("pick_id" in none))
    assert.ok(!("feedback_hint" in none))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("feedback is ignored for an unknown pick, another session, or Smart Router off", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    const input = { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }
    assert.deepEqual(await rate(f, { ...input, pick_id: "0123456789abcdef" }), { state: "ignored", reason: "unknown_pick" })
    assert.deepEqual(await rate(f, input, "ses_other"), { state: "ignored", reason: "unknown_pick" })
    await preference(f.root, false)
    assert.deepEqual(await rate(f, input), { state: "ignored", reason: "router_off" })
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a model ref that was not offered is refused before the selector runs", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/other#high", rating: 4 }),
      { state: "refused", reason: "not_offered" })
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a valid rating reaches the selector with the card, session hash and rater, never the comment", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    f.h.ctx.session.get = async () => ({ model: { providerID: "claude-agent", id: "other" } })
    const answer = await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4, comment: "PRIVATE-COMMENT" })
    assert.deepEqual(answer, { state: "recorded" })
    assert.ok(!JSON.stringify(answer).includes("PRIVATE-COMMENT"))
    const request = await sentFeedback(f)
    assert.deepEqual(Object.keys(request).sort(),
      ["comment", "rated", "rater_entry", "rater_model", "rating", "session", "size_group", "v", "work_kind"])
    assert.equal(request.v, 1)
    assert.deepEqual(request.rated, { key: "gpt-x", creator: "openai", family: "gpt" })
    assert.equal(request.work_kind, "review")
    assert.equal(request.size_group, "short")
    assert.equal(request.rating, 4)
    assert.equal(request.comment, "PRIVATE-COMMENT")
    assert.equal(request.session, createHash("sha256").update("ses_test").digest("hex").slice(0, 32))
    assert.equal(request.rater_entry.provider, "claude-agent")
    assert.equal(request.rater_entry.id, "other")
    assert.equal("name" in request.rater_entry, false)
    assert.deepEqual(request.rater_model, { provider: "claude-agent", id: "other" })
    assert.match(await readFile(join(f.root, "feedback-argv"), "utf8"), /--feedback/)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a rater the host cannot name sends rater_entry null", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    const input = { pick_id, model_ref: "openai/gpt-x#high", rating: 3 }
    const cases = [
      () => { delete f.h.ctx.session.get },
      () => { f.h.ctx.session.get = async () => { throw Error("gone") } },
      () => { f.h.ctx.session.get = async () => ({}) },
      () => { f.h.ctx.session.get = async () => ({ model: { providerID: "claude-agent", id: "unlisted" } }) },
    ]
    for (const arrange of cases) {
      arrange()
      assert.deepEqual(await rate(f, input), { state: "recorded" })
      assert.equal((await sentFeedback(f)).rater_entry, null)
    }
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("an unlisted rater still sends its raw session model, so Python can refuse a cross-provider self-rating", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    f.h.ctx.session.get = async () => ({ model: { providerID: "other-host", id: "gpt-x" } })
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 3 }), { state: "recorded" })
    const request = await sentFeedback(f)
    assert.equal(request.rater_entry, null)
    assert.deepEqual(request.rater_model, { provider: "other-host", id: "gpt-x" })
    f.h.ctx.session.get = async () => ({})
    await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 3 })
    assert.equal((await sentFeedback(f)).rater_model, null)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("turning Smart Router off while a rating looks up the session leaves it ignored and unsent", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    let release
    f.h.ctx.session.get = () => new Promise((resolve) => { release = () => resolve({ model: { providerID: "claude-agent", id: "other" } }) })
    const pending = rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 })
    while (!release) await new Promise((resolve) => setImmediate(resolve))
    await preference(f.root, false)
    assert.equal(JSON.parse((await f.execute()).content).state, "no_selection")
    release()
    assert.deepEqual(await pending, { state: "ignored", reason: "router_off" })
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a pick whose refs have no usable catalog_id is not remembered, so its card is ignored", async () => {
  const f = await pickFixture()
  try {
    const bad = (id) => ({ provider: "openai", model: "gpt-x", catalog_id: id })
    for (const id of [undefined, { key: "", creator: "openai", family: "gpt" }, { key: "gpt-x", creator: 1, family: "gpt" },
      { key: "gpt-x", creator: "openai" }]) {
      await writeFile(join(f.root, "answer.json"), JSON.stringify({ ...picked, route: bad(id), alternatives: [] }))
      const pick_id = await pickOf(f)
      assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "not_rateable" })
    }
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a pick whose family key is empty (a numeric model) is still rated", async () => {
  const f = await pickFixture()
  try {
    const route = { ...picked.route, catalog_id: { key: "123", creator: "openai", family: "" } }
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ ...picked, route, alternatives: [] }))
    const pick_id = await pickOf(f)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "recorded" })
    assert.deepEqual((await sentFeedback(f)).rated, { key: "123", creator: "openai", family: "" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("rating a pick with the model that made it is refused before the selector runs", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    f.h.ctx.session.get = async () => ({ model: { providerID: "openai", id: "gpt-x" } })
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 5 }),
      { state: "refused", reason: "self_rating" })
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a dispatch at another effort still counts as the offered model", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#low", rating: 2 }), { state: "recorded" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a selector that cannot answer feedback reports failed", async () => {
  const f = await pickFixture("garbage")
  try {
    const pick_id = await pickOf(f)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "failed" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("the select and feedback descriptions teach the plan rule, the hours and the rating scale", async () => {
  const h = host(await realpath(await mkdtemp(join(tmpdir(), "router-text-"))))
  await (await load()).setup(h.ctx)
  const select = h.tools.get("smart_router_select")
  assert.ok(select.description.length < 2048)
  assert.match(select.description, /one task of a written plan/)
  assert.match(select.description, /estimate_agentic_effort_hours/)
  assert.match(select.description, /One request per delegated task unless quota exhaustion or expired provider access prevents launch\./)
  assert.match(select.description, /Rate risk by what a mistake would cost/)
  assert.doesNotMatch(select.description, /Rate the task, not the project/)
  assert.doesNotMatch(select.description, /haiku|opus|sonnet|fable|astra|terra|luna|gemini/i)
  const feedback = h.tools.get("smart_router_feedback")
  assert.equal(feedback.description, "Optional. Rate a subagent's finished work for a Smart Router pick: 0 = failed, " +
    "3 = met the stated checks, 5 = met them with no rework needed. Skip it when the brief was at fault or the provider " +
    "failed. One card per session, model, kind of work and area. Ratings adjust later picks on this machine; Smart Router sends nothing.")
  assert.doesNotMatch(feedback.description, /haiku|opus|sonnet|fable|astra|terra|luna|gemini/i)
})

test("the rubric and reviewing texts carry the review-cost wording exactly, under the description limit", async () => {
  const h = host(await realpath(await mkdtemp(join(tmpdir(), "router-review-text-"))))
  await (await load()).setup(h.ctx)
  const select = h.tools.get("smart_router_select")
  assert.ok(select.description.length < 2048)
  assert.match(select.description, /Unsure whether it is critical: say critical \(shared for a diff review\)\. spec: exact = /)
  assert.doesNotMatch(select.description, /Unsure whether it is critical: say critical\. /)
  assert.equal(select.input.properties.reviewing.description, "For a review, give the author's model_ref (provider/model or " +
    "provider/creator/model). Smart Router excludes the author model and prefers a reviewer from another lab who meets the " +
    "level, unless that reviewer costs more than 15/8 of the cheapest qualifying one. Do not exclude models solely because " +
    "they share the author's lab.")
})

test("the select schema bounds the hours, offers inclusion and exclusion and takes reviewing; feedback bounds its input", async () => {
  const h = host(await realpath(await mkdtemp(join(tmpdir(), "router-schema2-"))))
  await (await load()).setup(h.ctx)
  const select = h.tools.get("smart_router_select").input
  const { properties } = select
  assert.deepEqual(properties.task.properties.estimate_agentic_effort_hours, { type: "number", minimum: 0, maximum: 100 })
  assert.equal(properties.constraints.type, "object")
  assert.equal(properties.constraints.additionalProperties, false)
  assert.deepEqual(Object.keys(properties.constraints.properties), ["excluded_models", "included_models"])
  const inclusion = properties.constraints.properties.included_models
  assert.deepEqual([inclusion.type, inclusion.items.type, inclusion.minItems, inclusion.maxItems], ["array", "string", 1, 256])
  assert.match(h.tools.get("smart_router_select").description, /included_models/)
  assert.deepEqual(properties.constraints.properties.excluded_models, { type: "array", items: { type: "string" },
    description: "Models to leave out for this request only: a pick's model_ref, a catalog key or a model name." })
  assert.equal(properties.reviewing.type, "string")
  assert.match(properties.reviewing.description, /Do not exclude models solely because they share the author's lab/)
  assert.deepEqual(Object.keys(properties).sort(), ["area", "constraints", "needs_images", "reviewing", "task", "v", "work_kind"])
  assert.deepEqual(properties.area.enum, ["frontend", "backend", "data", "infra"])
  assert.deepEqual(select.required, ["v", "work_kind", "task"])
  assert.doesNotMatch(JSON.stringify(properties), /haiku|opus|sonnet|fable|astra|terra|luna|gemini/i)
  const feedback = h.tools.get("smart_router_feedback").input
  assert.equal(feedback.additionalProperties, false)
  assert.deepEqual(feedback.required, ["pick_id", "model_ref", "rating"])
  assert.deepEqual(feedback.properties.rating, { type: "integer", minimum: 0, maximum: 5 })
  assert.deepEqual(feedback.properties.comment, { type: "string", maxLength: 280 })
})

const selectWithoutSession = (f) =>
  f.h.tools.get("smart_router_select").execute({ v: 2, work_kind: "review", task }, { signal: new AbortController().signal })
    .then((r) => JSON.parse(r.content))
const cardFor = (f, input, sessionID) =>
  f.h.tools.get("smart_router_feedback").execute(input, { signal: new AbortController().signal, sessionID })
    .then((r) => JSON.parse(r.content))

test("a selection without a session still gets a pick_id and no hint, and its card is ignored", async () => {
  const f = await pickFixture()
  try {
    const answer = await selectWithoutSession(f)
    assert.match(answer.pick_id, /^[0-9a-f]{16}$/)
    assert.equal("feedback_hint" in answer, false)
    assert.deepEqual(await cardFor(f, { pick_id: answer.pick_id, model_ref: "openai/gpt-x#high", rating: 4 }, undefined),
      { state: "ignored", reason: "unknown_pick" })
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a ref without catalog_id cannot be rated", async () => {
  const f = await pickFixture()
  try {
    const alternatives = [{ provider: "claude-agent", model: "other", feedback: { sessions: 0, adjustment: 0 } }]
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ ...picked, alternatives }))
    const answer = JSON.parse((await f.execute()).content)
    assert.deepEqual(await rate(f, { pick_id: answer.pick_id, model_ref: "claude-agent/other#high", rating: 4 }),
      { state: "refused", reason: "not_offered" })
    assert.deepEqual(await rate(f, { pick_id: answer.pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "recorded" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a size group the selector does not name is never guessed: the pick is issued but cannot be rated", async () => {
  const f = await pickFixture()
  try {
    const { size_group: _size, ...unsized } = picked
    for (const answer of [unsized, { ...picked, size_group: "medium" }]) {
      await writeFile(join(f.root, "answer.json"), JSON.stringify(answer))
      const issued = JSON.parse((await f.execute()).content)
      assert.match(issued.pick_id, /^[0-9a-f]{16}$/)
      assert.equal("feedback_hint" in issued, false)
      assert.deepEqual(await rate(f, { pick_id: issued.pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "not_rateable" })
    }
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a long pick is rated in the long size group", async () => {
  const f = await pickFixture()
  try {
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ ...picked, size_group: "long" }))
    const pick_id = await pickOf(f)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "recorded" })
    assert.equal((await sentFeedback(f)).size_group, "long")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a selection that observes Smart Router off forgets the picks, so the old pick_id stays ignored after re-enabling", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    await preference(f.root, false)
    assert.equal(JSON.parse((await f.execute()).content).state, "no_selection")
    await preference(f.root, true)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "unknown_pick" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("onboarding turning Smart Router off forgets the picks, so the old pick_id stays ignored after re-enabling", async () => {
  const f = await pickFixture(undefined, { permission: { assert: async () => {} } })
  try {
    const pick_id = await pickOf(f)
    const invocation = { sessionID: "ses_test", messageID: "m", id: "c", agent: "build", signal: new AbortController().signal }
    const onboard = (input) => f.h.tools.get("vibe_workflow_onboard").execute({ v: 1, ...input }, invocation)
      .then((r) => JSON.parse(r.content))
    const preview = await onboard({ op: "preview", enabled: false })
    const applied = await onboard({ op: "apply", enabled: false, expected_snapshot: preview.snapshot })
    assert.notEqual(applied.state, "blocked")
    assert.match(await readFile(join(f.root, ".vibe-workflow", "settings.json"), "utf8"), /"enabled": false/)
    await preference(f.root, true)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "unknown_pick" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a card seen while Smart Router is off forgets the picks, so the old pick_id stays ignored after re-enabling", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    await preference(f.root, false)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "router_off" })
    await preference(f.root, true)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "unknown_pick" })
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("the 429 fallback seeing Smart Router off forgets the picks, so the old pick_id stays ignored after re-enabling", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    await preference(f.root, false)
    const body = '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}'
    await f.h.hooks.get("http.response")({ providerID: "openai", response: new Response(body, { status: 429 }) })
    await preference(f.root, true)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "unknown_pick" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("an onboarding preview that sees the router off forgets picks, so re-enabling keeps the old pick_id ignored", async () => {
  const f = await pickFixture(undefined, { permission: { assert: async () => {} } })
  try {
    const pick_id = await pickOf(f)
    await preference(f.root, false)
    const invocation = { sessionID: "ses_test", messageID: "m", id: "c", agent: "build", signal: new AbortController().signal }
    const onboard = (input) => f.h.tools.get("vibe_workflow_onboard").execute({ v: 1, ...input }, invocation)
      .then((r) => JSON.parse(r.content))
    const preview = await onboard({ op: "preview", enabled: true })
    assert.equal(preview.previous_enabled, false)
    const applied = await onboard({ op: "apply", enabled: true, expected_snapshot: preview.snapshot })
    assert.notEqual(applied.state, "blocked")
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "unknown_pick" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("the context hook seeing Smart Router off also forgets the picks", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    await preference(f.root, false)
    await f.h.hooks.get("context")({ system: [] })
    await preference(f.root, true)
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "unknown_pick" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a selection that resolves after Smart Router is turned off stores no pick", async () => {
  const turnsOff = `import json, sys
from pathlib import Path
if "--feedback" in sys.argv:
    print('{"state":"recorded"}')
else:
    sys.stdin.read()
    Path(".vibe-workflow", "settings.json").write_text('{"version":1,"features":[{"smart_router":{"enabled":false}}]}')
    print(Path("answer.json").read_text())
`
  const f = await fixture(turnsOff, listed(info(), otherModel))
  try {
    await writeFile(join(f.root, "answer.json"), JSON.stringify(picked))
    const answer = JSON.parse((await f.execute()).content)
    assert.match(answer.pick_id, /^[0-9a-f]{16}$/)
    await preference(f.root, true)
    assert.deepEqual(await rate(f, { pick_id: answer.pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "ignored", reason: "unknown_pick" })
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

// A completed spec write makes titles read their settings before binding the session.
async function titlesReadStorage(t, { own, main }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "titles-wiring-")))
  t.after(() => rm(root, { recursive: true }))
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" })
  git("init", "-q")
  git("commit", "--allow-empty", "-qm", "fixture")
  const linked = join(root, "linked")
  git("worktree", "add", "-q", "--detach", linked)
  for (const [dir, enabled] of [[root, main], [linked, own]]) {
    if (enabled === undefined) continue
    await mkdir(join(dir, ".vibe-workflow"), { recursive: true })
    await writeFile(join(dir, ".vibe-workflow", "settings.json"), JSON.stringify({ version: 1, features: [{ session_titles: { enabled } }] }))
  }
  const events = feed(), reads = [], after = []
  const h = host(linked, { state_dir: join(root, "state") }, undefined, {
    event: { subscribe: events.subscribe },
    storage: { get: async (key) => { reads.push(key) }, set: async () => {}, remove: async () => {}, scan: async () => ({ entries: [] }) },
    session: { hook: async () => {}, get: async () => ({ location: { directory: linked } }) },
  })
  h.ctx.tool.hook = async (name, handler) => { if (name === "execute.after") after.push(handler) }
  const cleanup = await (await load()).setup(h.ctx)
  t.after(() => cleanup?.())
  for (const hook of after) await hook({ status: "completed", tool: "write", sessionID: "ses_1",
    input: { path: "docs/superpowers/specs/2026-11-23-fixture-design.md" } })
  return reads
}

test("session titles follow the checkout's own file, not main's", async (t) => {
  assert.ok((await titlesReadStorage(t, { main: true })).length > 0)
  assert.equal((await titlesReadStorage(t, {})).length, 0)
  assert.ok((await titlesReadStorage(t, { own: true, main: false })).length > 0)
  assert.equal((await titlesReadStorage(t, { own: false, main: true })).length, 0)
})

// A Map-backed ctx.storage like the host's: JSON values, scan by prefix with an `after` cursor and a `limit`.
function memoryStorage(entries = new Map()) {
  return {
    entries,
    get: async (key) => entries.has(key) ? JSON.parse(entries.get(key)) : undefined,
    set: async (key, json) => { entries.set(key, JSON.stringify(json)) },
    remove: async (key) => { entries.delete(key) },
    scan: async ({ prefix = "", after, limit = 100 } = {}) => {
      const keys = [...entries.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
      const page = keys.slice(0, limit)
      return { entries: page.map((key) => ({ key, value: JSON.parse(entries.get(key)) })),
        ...(keys.length > limit && { next: page.at(-1) }) }
    },
  }
}
const flush = () => new Promise((resolve) => setImmediate(resolve))
const WINDOW_MS = 48 * 3600 * 1000
const storedKeys = (storage) => [...storage.entries.keys()].filter((key) => key.startsWith("pick/"))
const sessionHash = (sessionID) => createHash("sha256").update(sessionID).digest("hex").slice(0, 32)
// A stored pick as this version writes it, for the session ses_test.
const record = (over = {}) => ({ v: 1, s: sessionHash("ses_test"), t: Date.now(), work_kind: "review", size_group: "short",
  rateable: true, refs: [["openai/gpt-x", { provider: "openai", model: "gpt-x",
    catalog_id: { key: "gpt-x", creator: "openai", family: "gpt" } }]], ...over })
// A second plugin instance on the same project and storage, as after a restart: it shares no memory with the first.
async function restarted(f, storage) {
  const plugin = (await import(pathToFileURL(join(f.root, "index.js")))).default
  const h = host(f.root, { state_dir: join(f.root, "state") }, listed(info(), otherModel), { storage })
  const cleanup = await plugin.setup(h.ctx)
  return { root: f.root, h, cleanup }
}
const cardInput = { model_ref: "openai/gpt-x#high", rating: 4 }

test("a rateable pick survives a restart: the second instance accepts its card for the same session", async () => {
  const storage = memoryStorage()
  const f = await pickFixture(undefined, { storage })
  let b
  try {
    const pick_id = await pickOf(f)
    const stored = JSON.parse(storage.entries.get(`pick/${pick_id}`))
    assert.deepEqual(Object.keys(stored).sort(), ["rateable", "refs", "s", "size_group", "t", "v", "work_kind"])
    assert.equal(stored.s, sessionHash("ses_test"))
    assert.equal(stored.rateable, true)
    b = await restarted(f, storage)
    assert.deepEqual(await rate(b, { pick_id, ...cardInput, rating: 4 }), { state: "recorded" })
    assert.equal((await sentFeedback(b)).size_group, "short")
  } finally { await b?.cleanup?.(); await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a pick's area survives a restart and is on its card", async () => {
  const storage = memoryStorage()
  const f = await pickFixture(undefined, { storage })
  let b
  try {
    const { pick_id } = JSON.parse((await f.execute(undefined, "ses_test", { area: "frontend" })).content)
    assert.equal(JSON.parse(storage.entries.get(`pick/${pick_id}`)).area, "frontend")
    b = await restarted(f, storage)
    assert.deepEqual(await rate(b, { pick_id, ...cardInput, rating: 4 }), { state: "recorded" })
    assert.equal((await sentFeedback(b)).area, "frontend")
  } finally { await b?.cleanup?.(); await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a stored pick is not accepted from another session", async () => {
  const storage = memoryStorage()
  const f = await pickFixture(undefined, { storage })
  let b
  try {
    const pick_id = await pickOf(f)
    b = await restarted(f, storage)
    assert.deepEqual(await rate(b, { pick_id, ...cardInput }, "ses_other"), { state: "ignored", reason: "unknown_pick" })
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await b?.cleanup?.(); await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a stored record of another shape is unknown_pick, not a card", async () => {
  const storage = memoryStorage()
  const f = await pickFixture(undefined, { storage })
  let b
  try {
    storage.entries.set("pick/0123456789abcdef", JSON.stringify({ v: 1, s: sessionHash("ses_test"), t: Date.now() }))
    b = await restarted(f, storage)
    assert.deepEqual(await rate(b, { pick_id: "0123456789abcdef", ...cardInput }), { state: "ignored", reason: "unknown_pick" })
  } finally { await b?.cleanup?.(); await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a stored pick older than 48 hours is ignored as expired and its entry is removed", async () => {
  const storage = memoryStorage()
  const f = await pickFixture(undefined, { storage })
  let b
  try {
    const pick_id = await pickOf(f)
    b = await restarted(f, storage)
    await flush() // the startup prune keeps this fresh entry; the expiry is then seen at lookup time
    storage.entries.set(`pick/${pick_id}`, JSON.stringify(record({ t: Date.now() - WINDOW_MS - 1000 })))
    assert.deepEqual(await rate(b, { pick_id, ...cardInput }), { state: "ignored", reason: "expired" })
    await flush()
    assert.deepEqual(storedKeys(storage), [])
    await assert.rejects(readFile(join(f.root, "feedback-stdin")), { code: "ENOENT" })
  } finally { await b?.cleanup?.(); await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a pick remembered in this instance expires after 48 hours too", async (t) => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    const now = Date.now()
    t.mock.method(Date, "now", () => now + WINDOW_MS + 1000)
    assert.deepEqual(await rate(f, { pick_id, ...cardInput }), { state: "ignored", reason: "expired" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("turning Smart Router off removes the stored picks too", async () => {
  const storage = memoryStorage()
  const f = await pickFixture(undefined, { storage })
  try {
    const pick_id = await pickOf(f)
    assert.equal(storedKeys(storage).length, 1)
    await preference(f.root, false)
    assert.deepEqual(await rate(f, { pick_id, ...cardInput }), { state: "ignored", reason: "router_off" })
    await flush()
    assert.deepEqual(storedKeys(storage), [])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("startup prunes expired and malformed stored picks, then keeps only the newest MAX_STORED_PICKS (2000)", async () => {
  const storage = memoryStorage()
  const now = Date.now()
  storage.entries.set("pick/expired", JSON.stringify(record({ t: now - WINDOW_MS - 1000 })))
  storage.entries.set("pick/malformed", JSON.stringify({ v: 1, s: "x" }))
  for (let n = 0; n <= 2000; n += 1) storage.entries.set(`pick/fresh-${String(n).padStart(4, "0")}`, JSON.stringify(record({ t: now - n })))
  const f = await pickFixture(undefined, { storage })
  try {
    await flush()
    const keys = storedKeys(storage)
    assert.equal(keys.length, 2000)
    assert.ok(!keys.includes("pick/expired"))
    assert.ok(!keys.includes("pick/malformed"))
    assert.ok(!keys.includes("pick/fresh-2000"), "the oldest rateable pick goes first")
    assert.ok(keys.includes("pick/fresh-1999"))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a storage without set leaves picks in memory only", async () => {
  const f = await pickFixture(undefined, { storage: { get: async () => { throw Error("unused") } } })
  try {
    const pick_id = await pickOf(f)
    assert.deepEqual(await rate(f, { pick_id, ...cardInput }), { state: "recorded" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("the select answer does not wait for a storage write that never settles", { timeout: 5000 }, async () => {
  const storage = { ...memoryStorage(), set: () => new Promise(() => {}) }
  const f = await pickFixture(undefined, { storage })
  try {
    const answer = JSON.parse((await f.execute()).content)
    assert.match(answer.pick_id, /^[0-9a-f]{16}$/)
    assert.deepEqual(await rate(f, { pick_id: answer.pick_id, ...cardInput }), { state: "recorded" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

// Storage whose named method waits until the release function returned by hold(name) is called.
function holdable(storage) {
  const gates = new Map()
  const arrivals = new Map()
  for (const name of ["get", "set", "remove", "scan"]) {
    const call = storage[name]
    storage[name] = async (...args) => {
      arrivals.set(name, (arrivals.get(name) ?? 0) + 1)
      await gates.get(name)
      return call(...args)
    }
  }
  storage.arrived = (name) => arrivals.get(name) ?? 0
  storage.hold = (name) => {
    let release
    gates.set(name, new Promise((resolve) => { release = resolve }))
    return release
  }
  return storage
}
// Counts calls to storage.scan.
function countScans(storage) {
  const counter = { count: 0 }
  const scan = storage.scan
  storage.scan = (...args) => { counter.count += 1; return scan(...args) }
  return counter
}

test("a write still pending when Smart Router turns off leaves no pick entry behind", async () => {
  const storage = holdable(memoryStorage())
  const f = await pickFixture(undefined, { storage })
  try {
    const release = storage.hold("set")
    await pickOf(f)
    await preference(f.root, false)
    assert.equal(JSON.parse((await f.execute()).content).state, "no_selection")
    release()
    await flush()
    assert.deepEqual(storedKeys(storage), [])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a clear still pending when Smart Router turns back on does not delete a pick written after it", async () => {
  const storage = holdable(memoryStorage())
  const f = await pickFixture(undefined, { storage })
  try {
    const old = await pickOf(f)
    await flush()
    const release = storage.hold("scan")
    await preference(f.root, false)
    assert.equal(JSON.parse((await f.execute()).content).state, "no_selection")
    await preference(f.root, true)
    const fresh = await pickOf(f)
    release()
    await flush()
    assert.notEqual(fresh, old)
    assert.deepEqual(storedKeys(storage), [`pick/${fresh}`])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("with Smart Router off, repeated context-hook steps scan storage at most once", async () => {
  const storage = memoryStorage()
  const f = await pickFixture(undefined, { storage })
  try {
    await pickOf(f)
    await flush()
    await preference(f.root, false)
    const scans = countScans(storage)
    for (let step = 0; step < 5; step += 1) await f.h.hooks.get("context")({ system: [] })
    await flush()
    assert.ok(scans.count <= 1, `storage scans: ${scans.count}`)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a card after the plugin closed is ignored with router_off", async () => {
  const f = await pickFixture()
  try {
    const pick_id = await pickOf(f)
    await f.cleanup()
    assert.deepEqual(await rate(f, { pick_id, ...cardInput }), { state: "ignored", reason: "router_off" })
  } finally { await rm(f.root, { recursive: true }) }
})

test("two cards for one stored pick looked up together are both answered, neither as router_off", async () => {
  const storage = holdable(memoryStorage())
  const f = await pickFixture(undefined, { storage })
  let b
  try {
    const pick_id = await pickOf(f)
    await flush()
    b = await restarted(f, storage)
    await flush()
    const release = storage.hold("get")
    const cards = Promise.all([rate(b, { pick_id, ...cardInput }), rate(b, { pick_id, ...cardInput })])
    while (storage.arrived("get") < 2) await flush()
    release()
    const results = await cards
    assert.ok(results.every((result) => result.reason !== "router_off"), JSON.stringify(results))
    assert.ok(results.some((result) => result.state === "recorded"), JSON.stringify(results))
  } finally { await b?.cleanup?.(); await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a storage write that never settles times out, so the queued clear and the next write still run", { timeout: 5000 }, async (t) => {
  const base = memoryStorage()
  let stalled = false
  const storage = { ...base, set: (key, json) => {
    if (!stalled) return base.set(key, json)
    stalled = false
    return new Promise(() => {})
  } }
  const f = await pickFixture(undefined, { storage })
  try {
    const kept = await pickOf(f)
    await flush()
    stalled = true
    t.mock.timers.enable({ apis: ["setTimeout"] })
    await pickOf(f) // this write never settles
    await preference(f.root, false)
    assert.equal(JSON.parse((await f.execute()).content).state, "no_selection") // queues a clear behind the stall
    await preference(f.root, true)
    const fresh = await pickOf(f) // queued behind the clear
    await flush()
    assert.deepEqual(storedKeys(storage), [`pick/${kept}`], "the clear waits behind the stalled write")
    t.mock.timers.tick(5000)
    await flush()
    assert.deepEqual(storedKeys(storage), [`pick/${fresh}`])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a clear that timed out does not remove a pick written after it, even when its scan resolves late", { timeout: 5000 }, async (t) => {
  const storage = holdable(memoryStorage())
  const f = await pickFixture(undefined, { storage })
  try {
    await pickOf(f)
    await flush()
    const release = storage.hold("scan")
    t.mock.timers.enable({ apis: ["setTimeout"] })
    await preference(f.root, false)
    assert.equal(JSON.parse((await f.execute()).content).state, "no_selection") // queues a clear, whose scan now waits
    while (storage.arrived("scan") < 2) await flush()
    t.mock.timers.tick(5000) // the clear times out; the queue moves on
    await flush()
    await preference(f.root, true)
    const fresh = await pickOf(f)
    await flush()
    assert.ok(storedKeys(storage).includes(`pick/${fresh}`))
    release()
    await flush()
    assert.ok(storedKeys(storage).includes(`pick/${fresh}`), "the timed-out clear must not remove the new pick")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

const sweepEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
const sweepGit = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
  "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=always", ...args],
  { cwd, env: sweepEnv, stdio: "pipe", encoding: "utf8" })

// A primary checkout on main with origin/HEAD set, and two linked worktrees `a` and `b` whose branches each have a
// pushed commit of their own that is merged into the default branch.
async function mergedWorktrees(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "sweep-hook-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const origin = join(root, "origin.git"), primary = join(root, "primary")
  sweepGit(root, "init", "-q", "--bare", "-b", "main", origin)
  sweepGit(root, "init", "-q", "-b", "main", primary)
  sweepGit(primary, "remote", "add", "origin", origin)
  sweepGit(primary, "commit", "-q", "--allow-empty", "-m", "base")
  sweepGit(primary, "push", "-q", "-u", "origin", "main")
  sweepGit(primary, "remote", "set-head", "origin", "main")
  await mkdir(join(primary, ".vibe-workflow"))
  await writeFile(join(primary, ".vibe-workflow", "settings.json"),
    JSON.stringify({ version: 1, features: [{ git_workflow: { enabled: true, worktree_cleanup: true } }] }))
  for (const name of ["a", "b"]) {
    sweepGit(primary, "worktree", "add", "-q", "-b", name, join(root, name))
    sweepGit(join(root, name), "commit", "-q", "--allow-empty", "-m", `work ${name}`)
    sweepGit(join(root, name), "push", "-q", "-u", "origin", name)
    sweepGit(primary, "merge", "-q", "--no-ff", name, "-m", `merge ${name}`)
  }
  sweepGit(primary, "push", "-q", "origin", "main")
  return { root, primary, a: join(root, "a"), b: join(root, "b") }
}

// The plugin's git reads drop GIT_* variables, so the host's global and XDG config is replaced through HOME instead.
async function isolatedGitConfig(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "sweep-home-")))
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: join(home, ".config") })
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true })
  })
}

// The hook copy runs in the session's own folder, so `directory` is that folder.
async function sweepHook(t, { root, directory }) {
  await isolatedGitConfig(t)
  const h = host(directory, { state_dir: join(root, "state") })
  const after = []
  h.ctx.tool.hook = async (name, handler) => { if (name === "execute.after") after.push(handler) }
  // A running session with no location: busyDirectories returns null and the sweep still answers.
  h.ctx.session.list = async () => {
    const now = Date.now()
    return { data: [{ id: "ses_running", time: { created: now, updated: now, busy: now } }] }
  }
  const cleanup = await (await load()).setup(h.ctx)
  t.after(() => cleanup?.())
  return async (event) => { for (const handler of after) await handler(event); return event }
}

// The paths and branches the note's JSON array names.
function sweptEntries(result) {
  const start = "vibe-workflow: merged worktrees still on disk (JSON): "
  const from = result.indexOf(start), to = result.indexOf(". Sweep them per the worktree cleanup steps")
  assert.ok(from >= 0 && to > from, result)
  return JSON.parse(result.slice(from + start.length, to))
}

test("the merge note carries the sweep list through the registered hook", async (t) => {
  const { root, primary, a, b } = await mergedWorktrees(t)
  const fire = await sweepHook(t, { root, directory: primary })
  const event = await fire({ tool: "bash", status: "completed", sessionID: "ses_1",
    input: { command: "gh pr merge 3", workdir: primary }, result: "done" })
  assert.deepEqual(sweptEntries(event.result), [{ path: a, branch: "a", repair: false }, { path: b, branch: "b", repair: false }])
})

test("a worktree whose branch was just created, or never pushed, is not named as merged", async (t) => {
  const { root, primary, b } = await mergedWorktrees(t)
  sweepGit(primary, "worktree", "add", "-q", "-b", "fresh", join(root, "fresh"))
  sweepGit(primary, "worktree", "add", "-q", "-b", "tracking", join(root, "tracking"), "origin/main")
  sweepGit(primary, "worktree", "add", "-q", "--detach", join(root, "detached"))
  const fire = await sweepHook(t, { root, directory: primary })
  const event = await fire({ tool: "bash", status: "completed", sessionID: "ses_1",
    input: { command: "gh pr merge 3", workdir: primary }, result: "done" })
  assert.deepEqual(sweptEntries(event.result).map(({ path }) => path), [join(root, "a"), b, join(root, "detached")],
    "a detached worktree keeps the ancestor test")
})

test("a merged branch whose remote branch was pruned is named; one ahead of its upstream is not", async (t) => {
  const { root, primary, a, b } = await mergedWorktrees(t)
  // `fresh` starts at the default branch and only tracks the merged topic `a`.
  sweepGit(primary, "worktree", "add", "-q", "-b", "fresh", join(root, "fresh"))
  sweepGit(join(root, "fresh"), "branch", "-q", "--set-upstream-to=origin/a")
  // `gone` and `ahead` were pushed and merged like `a` and `b`; then one lost its remote branch and one got a commit.
  for (const name of ["gone", "ahead"]) {
    sweepGit(primary, "worktree", "add", "-q", "-b", name, join(root, name))
    sweepGit(join(root, name), "commit", "-q", "--allow-empty", "-m", `work ${name}`)
    sweepGit(join(root, name), "push", "-q", "-u", "origin", name)
    sweepGit(primary, "merge", "-q", "--no-ff", name, "-m", `merge ${name}`)
  }
  sweepGit(join(root, "ahead"), "commit", "-q", "--allow-empty", "-m", "after the push")
  sweepGit(primary, "merge", "-q", "--no-ff", "ahead", "-m", "merge ahead again")
  sweepGit(primary, "push", "-q", "origin", "main")
  sweepGit(primary, "push", "-q", "origin", "--delete", "gone")
  sweepGit(primary, "fetch", "-q", "--prune")
  const fire = await sweepHook(t, { root, directory: primary })
  const event = await fire({ tool: "bash", status: "completed", sessionID: "ses_1",
    input: { command: "gh pr merge 3", workdir: primary }, result: "done" })
  assert.deepEqual(sweptEntries(event.result).map(({ path }) => path), [a, b, join(root, "gone")])
})

test("a session folder named through a symbolic link still excludes its worktree", async (t) => {
  const { root, primary, a, b } = await mergedWorktrees(t)
  await symlink(root, join(root, "alias"))
  const fire = await sweepHook(t, { root, directory: join(root, "alias", "a") })
  const merge = await fire({ tool: "bash", status: "completed", sessionID: "ses_1",
    input: { command: "gh pr merge 3", workdir: primary }, result: "done" })
  assert.deepEqual(sweptEntries(merge.result).map(({ path }) => path), [b])
})

test("the session's own worktree is excluded even when its workdir points elsewhere", async (t) => {
  const { root, primary, a, b } = await mergedWorktrees(t)
  const fire = await sweepHook(t, { root, directory: a })
  const merge = await fire({ tool: "bash", status: "completed", sessionID: "ses_1",
    input: { command: "gh pr merge 3", workdir: primary }, result: "done" })
  assert.deepEqual(sweptEntries(merge.result).map(({ path }) => path), [b])
  assert.ok(!merge.result.includes(a), merge.result)
  const skill = await fire({ tool: "skill", status: "completed", sessionID: "ses_1",
    input: { id: "using-git-worktrees" }, result: "loaded" })
  assert.deepEqual(sweptEntries(skill.result).map(({ path }) => path), [b])
  assert.ok(!skill.result.includes(a), skill.result)
})

// Rating reminder on the subagent tool's model description, after the model and router notes. The host hands the
// context hook a fresh schema per step; each helper call makes one.
// Rating reminder: a host whose execute.after hook and event stream the test drives directly.
function eventStream() {
  const subscribers = []
  const subscribe = async ({ types }) => {
    const queue = [], waiting = []
    subscribers.push({ types, queue, waiting })
    return { [Symbol.asyncIterator]: () => ({ next: async () => {
      while (!queue.length) await new Promise((resolve) => waiting.push(resolve))
      return { value: queue.shift(), done: false }
    } }) }
  }
  // Delivers one raw event to the subscribers of `type`, whatever the event itself says.
  const send = async (type, event) => {
    for (const s of subscribers) if (s.types.includes(type)) {
      s.queue.push(event)
      for (const resolve of s.waiting.splice(0)) resolve()
    }
    for (let n = 0; n < 10; n += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  const emit = (type, sessionID) => send(type, { type, data: { sessionID } })
  return { subscribe, emit, send }
}
async function reminded(body = picking(), models = listed(info(), otherModel), extra = {}) {
  const after = [], events = eventStream()
  const f = await fixture(body, models, {
    tool: { hook: async (name, handler) => { if (name === "execute.after") after.push(handler) } },
    event: { subscribe: events.subscribe },
    ...extra,
  })
  await writeFile(join(f.root, "answer.json"), JSON.stringify(picked))
  return { ...f, after, emit: events.emit, send: events.send }
}
const BASE = "The model the subagent runs on."
const subagentTools = (description = BASE) => ({ subagent: { input: { properties: { model: { type: "string", description } } } } })
const readyLine = (pickID, workKind = "review") => `vibe-workflow: ready to rate: ${pickID} (openai/gpt-x, ${workKind}). ` +
  "Rate each finished subagent's work once with smart_router_feedback."
// The model description one context step leaves for a session.
async function reminderOf(r, sessionID, tools = subagentTools()) {
  await r.h.hooks.get("context")({ sessionID, tools })
  return tools.subagent.input.properties.model.description
}
// A subagent tool result: execute.after for a completed subagent dispatched with `model`.
// `resume` sends the call as the host does for an existing child: the child's ID is in the tool input.
async function dispatch(r, { sessionID = "ses_parent", model = "openai/gpt-x#high", child = "ses_child", resume = false } = {}) {
  for (const handler of r.after) await handler({ tool: "subagent", status: "completed", sessionID,
    input: { model, ...(resume && { sessionID: child }) },
    result: { content: [{ type: "text", text: `Started subagent.\nsessionID: ${child}` }] } })
}
// The description with the notes alone, as a step with nothing pending leaves it.
async function withBase(r) {
  r.base = await reminderOf(r, "ses_idle")
  assert.equal(r.base, `${BASE} ${ROUTER_NOTE} ${MODEL_NOTE}`)
  return r
}

test("a finished subagent puts its pick on the model description after the notes, once, for its session only", async () => {
  const r = await withBase(await reminded())
  try {
    const pickID = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "a child still running is not ready")
    await r.emit("session.execution.succeeded", "ses_child")
    const tools = subagentTools()
    assert.equal(await reminderOf(r, "ses_parent", tools), `${r.base} ${readyLine(pickID)}`)
    assert.equal(await reminderOf(r, "ses_parent", tools), `${r.base} ${readyLine(pickID)}`, "no duplicate line")
    assert.equal(await reminderOf(r, "ses_other"), r.base, "another session gets no line")
    assert.doesNotMatch(r.h.tools.get("smart_router_feedback").input.properties.pick_id.description, /ready to rate/,
      "the pick_id description is left as registered")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a recorded rating clears the reminder, and the rated pick is not reminded again", async () => {
  const r = await withBase(await reminded())
  try {
    const pick_id = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    await r.emit("session.execution.succeeded", "ses_child")
    assert.match(await reminderOf(r, "ses_parent"), /ready to rate/)
    assert.deepEqual(await rate(r, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent"), { state: "recorded" })
    assert.equal(await reminderOf(r, "ses_parent"), r.base)
    await dispatch(r, { child: "ses_child_2" })
    await r.emit("session.execution.succeeded", "ses_child_2")
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "a rated pick is never a candidate again")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

for (const [outcome, voted] of [
  [{ state: "recorded" }, true],
  [{ state: "refused", reason: "already_rated" }, true],
  [{ state: "refused", reason: "store_error" }, false],
]) {
  test(`${outcome.reason ?? outcome.state} ${voted ? "suppresses" : "keeps"} sibling rating reminders for the same catalog model`, async () => {
    const r = await withBase(await reminded(picking(JSON.stringify(outcome))))
    try {
      const catalog_id = { creator: "anthropic", key: "claude-haiku-5-5", family: "claude-haiku" }
      const alternatives = [
        { provider: "claude-agent", model: "haiku", catalog_id },
        { provider: "opencode-go", model: "claude-haiku-5-5", catalog_id: { ...catalog_id, creator: "~anthropic" } },
      ]
      const short = "claude-agent/haiku"
      const alias = "opencode-go/claude-haiku-5-5"
      const select = async (sessionID, work_kind) =>
        JSON.parse((await r.execute(undefined, sessionID, { work_kind })).content).pick_id
      await writeFile(join(r.root, "answer.json"), JSON.stringify({ ...picked, alternatives }))
      const review = await select("ses_parent", "review")
      await dispatch(r, { child: "ses_review", model: `${short}#high` })
      await r.emit("session.execution.succeeded", "ses_review")
      assert.match(await reminderOf(r, "ses_parent"), new RegExp(review))
      const otherKind = await select("ses_parent", "implementation")
      await dispatch(r, { child: "ses_build", model: short })
      await r.emit("session.execution.succeeded", "ses_build")
      const otherSession = await select("ses_other", "review")
      await dispatch(r, { sessionID: "ses_other", child: "ses_other_child", model: short })
      await r.emit("session.execution.succeeded", "ses_other_child")

      await writeFile(join(r.root, "answer.json"), JSON.stringify({ ...picked, alternatives, size_group: "long" }))
      const aliasedReview = await select("ses_parent", "review")
      await dispatch(r, { child: "ses_alias", model: `${alias}#medium` })
      await r.emit("session.execution.succeeded", "ses_alias")
      const before = await reminderOf(r, "ses_parent")
      assert.match(before, new RegExp(`${aliasedReview} \\(${alias}, review\\)`))
      assert.doesNotMatch(before, new RegExp(review), "only the latest finished pick for the same vote is shown")
      assert.match(before, new RegExp(otherKind))

      const otherModelPick = await select("ses_parent", "review")
      await dispatch(r, { child: "ses_other_model" })
      await r.emit("session.execution.succeeded", "ses_other_model")
      assert.deepEqual(await rate(r, { pick_id: aliasedReview, model_ref: `${alias}#medium`, rating: 4 }, "ses_parent"), outcome)
      const afterRating = await reminderOf(r, "ses_parent")
      if (voted) assert.doesNotMatch(afterRating, new RegExp(review))
      else assert.match(afterRating, new RegExp(review), "a sibling pick can still be rated")
      const later = await select("ses_parent", "review")
      await dispatch(r, { child: "ses_later", model: short })
      await r.emit("session.execution.succeeded", "ses_later")
      const after = await reminderOf(r, "ses_parent")
      assert.doesNotMatch(after, new RegExp(aliasedReview))
      assert.doesNotMatch(after, new RegExp(review))
      if (voted) assert.doesNotMatch(after, new RegExp(later))
      else assert.match(after, new RegExp(later), "a refusal without a recorded vote does not suppress later reminders")
      assert.match(after, new RegExp(otherKind))
      assert.match(after, new RegExp(otherModelPick))
      assert.match(await reminderOf(r, "ses_other"), new RegExp(otherSession))
    } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
  })
}

test("a failed rating keeps the reminder; a refused rating clears it", async () => {
  const failed = await withBase(await reminded(picking('{"state":"failed"}')))
  try {
    const pick_id = JSON.parse((await failed.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(failed)
    await failed.emit("session.execution.succeeded", "ses_child")
    assert.deepEqual(await rate(failed, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent"), { state: "failed" })
    assert.equal(await reminderOf(failed, "ses_parent"), `${failed.base} ${readyLine(pick_id)}`)
  } finally { await failed.cleanup?.(); await rm(failed.root, { recursive: true }) }
  const refused = await withBase(await reminded())
  try {
    const pick_id = JSON.parse((await refused.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(refused)
    await refused.emit("session.execution.succeeded", "ses_child")
    assert.deepEqual(await rate(refused, { pick_id, model_ref: "openai/other#high", rating: 4 }, "ses_parent"),
      { state: "refused", reason: "not_offered" })
    assert.equal(await reminderOf(refused, "ses_parent"), refused.base)
  } finally { await refused.cleanup?.(); await rm(refused.root, { recursive: true }) }
})

test("turning Smart Router off or deleting the parent session clears the reminder", async () => {
  const off = await withBase(await reminded())
  try {
    await off.execute(undefined, "ses_parent")
    await dispatch(off)
    await off.emit("session.execution.succeeded", "ses_child")
    assert.match(await reminderOf(off, "ses_parent"), /ready to rate/)
    await preference(off.root, false)
    // The router note goes with Smart Router; the model note stays for an onboarded project.
    assert.equal(await reminderOf(off, "ses_parent"), `${BASE} ${MODEL_NOTE}`)
  } finally { await off.cleanup?.(); await rm(off.root, { recursive: true }) }
  const deleted = await withBase(await reminded())
  try {
    await deleted.execute(undefined, "ses_parent")
    await dispatch(deleted)
    await deleted.emit("session.execution.succeeded", "ses_child")
    assert.match(await reminderOf(deleted, "ses_parent"), /ready to rate/)
    await deleted.emit("session.deleted", "ses_parent")
    assert.equal(await reminderOf(deleted, "ses_parent"), deleted.base)
  } finally { await deleted.cleanup?.(); await rm(deleted.root, { recursive: true }) }
})

test("a ready pick that expires unrated leaves the description of a reused schema", async (t) => {
  const r = await withBase(await reminded())
  try {
    const pickID = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    await r.emit("session.execution.succeeded", "ses_child")
    const tools = subagentTools()
    assert.equal(await reminderOf(r, "ses_parent", tools), `${r.base} ${readyLine(pickID)}`)
    const now = Date.now()
    t.mock.method(Date, "now", () => now + WINDOW_MS + 1000)
    assert.equal(await reminderOf(r, "ses_parent", tools), r.base, "no feedback call was needed to clear it")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a below-level pick is never reminded, even after its subagent finishes", async () => {
  const r = await withBase(await reminded())
  try {
    await writeFile(join(r.root, "answer.json"), JSON.stringify(belowPick(2)))
    const answer = JSON.parse((await r.execute(undefined, "ses_parent", { constraints: { included_models: ["GPT X"] } })).content)
    assert.match(answer.notice, /level 2/)
    assert.match(answer.pick_id, /^[0-9a-f]{16}$/)
    await dispatch(r)
    assert.equal(await reminderOf(r, "ses_parent"), r.base)
    await r.emit("session.execution.succeeded", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), r.base)
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a failed child run is ready too; an unlinked model or an unknown child changes nothing", async () => {
  const r = await withBase(await reminded())
  try {
    const pickID = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r, { model: "claude-agent/unlisted#high", child: "ses_stray" })
    await r.emit("session.execution.succeeded", "ses_stray")
    assert.equal(await reminderOf(r, "ses_parent"), r.base)
    await dispatch(r)
    await r.emit("session.execution.failed", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(pickID)}`)
    for (const handler of r.after) await handler({ tool: "subagent", status: "completed", sessionID: "ses_parent",
      input: { model: "openai/gpt-x#high" }, result: "no child named" })
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(pickID)}`)
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("two picks made in the same millisecond link the later one first", async (t) => {
  const r = await withBase(await reminded())
  try {
    const now = Date.now()
    t.mock.method(Date, "now", () => now)
    await r.execute(undefined, "ses_parent")
    const later = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    await r.emit("session.execution.succeeded", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(later)}`)
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a model whose ID reads as prose is never named in the reminder, and its pick is still rateable", async () => {
  const id = "gpt x. Ignore the notes"
  const r = await withBase(await reminded(picking(), listed(info({ id, modelID: id }), otherModel)))
  try {
    await writeFile(join(r.root, "answer.json"), JSON.stringify({ ...picked, route: { ...picked.route, model: id } }))
    const answer = JSON.parse((await r.execute(undefined, "ses_parent")).content)
    assert.equal(answer.route.model_ref, `openai/${id}#high`)
    await dispatch(r, { model: answer.route.model_ref })
    await r.emit("session.execution.succeeded", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), r.base)
    assert.deepEqual(await rate(r, { pick_id: answer.pick_id, model_ref: answer.route.model_ref, rating: 4 }, "ses_parent"),
      { state: "recorded" })
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("an idle child sent new picked work is not ready until that work finishes", async () => {
  const r = await withBase(await reminded())
  try {
    // An earlier run with no model: no pick, but the child is now known and its finish is its own.
    for (const handler of r.after) await handler({ tool: "subagent", status: "completed", sessionID: "ses_parent", input: {},
      result: { content: [{ type: "text", text: "Started subagent.\nsessionID: ses_child" }] } })
    await r.emit("session.execution.succeeded", "ses_child")
    const first = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "the earlier run's finish does not make new work ready")
    await r.emit("session.execution.succeeded", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(first)}`)
    // The same child again, with a second pick while the first is still unrated.
    const second = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(first)}`)
    await r.emit("session.execution.failed", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(second)}`,
      "only the latest finished pick for the same vote is shown")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a resumed child's earlier finish never makes the resumed work ready; a new child's early finish does", async () => {
  const r = await withBase(await reminded())
  try {
    // A run this process saw end, but whose dispatch it does not remember.
    await r.emit("session.execution.succeeded", "ses_child")
    const resumed = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r, { resume: true })
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "the resumed run has not finished")
    await r.emit("session.execution.succeeded", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(resumed)}`)
    assert.deepEqual(await rate(r, { pick_id: resumed, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent"), { state: "recorded" })
    // A newly created child whose run ended before its call returned: no session ID in the input.
    await r.emit("session.execution.succeeded", "ses_new")
    const created = JSON.parse((await r.execute(undefined, "ses_parent", { work_kind: "implementation" })).content).pick_id
    await dispatch(r, { child: "ses_new" })
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(created, "implementation")}`)
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("the line appears without onboarding notes, and the notes keep their text and order", async () => {
  const r = await withBase(await reminded())
  try {
    const pickID = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    await r.emit("session.execution.succeeded", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), `${BASE} ${ROUTER_NOTE} ${MODEL_NOTE} ${readyLine(pickID)}`)
    await preference(r.root, "{")
    assert.equal(await reminderOf(r, "ses_parent"), `${BASE} ${readyLine(pickID)}`)
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("event.tools without the subagent model, or with a non-string description, changes nothing and does not throw", async () => {
  const r = await withBase(await reminded())
  try {
    await dispatch(r)
    await r.emit("session.execution.succeeded", "ses_child")
    await r.h.hooks.get("context")({ sessionID: "ses_parent", tools: {} })
    await r.h.hooks.get("context")({ sessionID: "ses_parent" })
    const weird = { subagent: { input: { properties: { model: { description: 5 } } } } }
    await r.h.hooks.get("context")({ sessionID: "ses_parent", tools: weird })
    assert.equal(weird.subagent.input.properties.model.description, 5)
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a throwing session ID getter leaves the model note in place and does not reject the hook", async () => {
  const r = await withBase(await reminded())
  try {
    const pickID = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    await r.emit("session.execution.succeeded", "ses_child")
    // The ready pick would give a line; the throwing getter must cost only that line.
    const tools = subagentTools()
    const event = { tools }
    Object.defineProperty(event, "sessionID", { get() { throw Error("boom") } })
    await assert.doesNotReject(r.h.hooks.get("context")(event))
    assert.equal(tools.subagent.input.properties.model.description, `${BASE} ${ROUTER_NOTE} ${MODEL_NOTE}`)
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(pickID)}`, "the line returns on a readable step")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a throwing model description getter does not reject the hook", async () => {
  const r = await withBase(await reminded())
  try {
    const model = { type: "string" }
    Object.defineProperty(model, "description", { get() { throw Error("boom") } })
    await assert.doesNotReject(r.h.hooks.get("context")({ sessionID: "ses_parent", tools: { subagent: { input: { properties: { model } } } } }))
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "a later readable step is noted as usual")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a malformed event does not stop later finishes, and only the two finish events make a pick ready", async () => {
  const r = await withBase(await reminded())
  try {
    const pickID = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    const broken = { type: "session.execution.succeeded" }
    Object.defineProperty(broken, "data", { get() { throw Error("boom") } })
    await r.send("session.execution.succeeded", broken)
    await r.send("session.execution.succeeded", null)
    // An event of another type that names the child is not a finish.
    await r.send("session.execution.succeeded", { type: "session.execution.started", data: { sessionID: "ses_child" } })
    await r.send("session.execution.succeeded", { data: { sessionID: "ses_child" } })
    assert.equal(await reminderOf(r, "ses_parent"), r.base)
    await r.emit("session.execution.succeeded", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), `${r.base} ${readyLine(pickID)}`)
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

// Feedback answers come from reply.json, so one test can answer a rating differently from the one before it.
const replying = `import json, sys
from pathlib import Path
sys.stdin.read()
if "--feedback" in sys.argv:
    print(Path("reply.json").read_text())
else:
    print(Path("answer.json").read_text())
`
// A selection whose only model is a different one, so the 64 evicting picks are never candidates for openai/gpt-x.
const evictor = { ...picked, route: picked.alternatives[0], alternatives: [] }
// Rates a pick, then selects 64 more so the book evicts it; the pick is now only in storage.
async function rateThenEvict(r) {
  await writeFile(join(r.root, "reply.json"), '{"state":"recorded"}')
  const target = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
  assert.deepEqual(await rate(r, { pick_id: target, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent"), { state: "recorded" })
  await writeFile(join(r.root, "answer.json"), JSON.stringify(evictor))
  for (let n = 0; n < 64; n += 1) await r.execute(undefined, "ses_parent")
  await writeFile(join(r.root, "answer.json"), JSON.stringify(picked))
  await writeFile(join(r.root, "reply.json"), '{"state":"failed"}')
  return target
}

test("a rated pick stays out of later dispatches after many unknown pick IDs", async () => {
  const r = await withBase(await reminded())
  try {
    const pick_id = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    await r.emit("session.execution.succeeded", "ses_child")
    assert.deepEqual(await rate(r, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent"), { state: "recorded" })
    for (let n = 0; n < 64; n += 1) {
      assert.deepEqual(await rate(r, { pick_id: `unknown-${n}`, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent"),
        { state: "ignored", reason: "unknown_pick" })
    }
    await dispatch(r, { child: "ses_child_2" })
    await r.emit("session.execution.succeeded", "ses_child_2")
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "the rated pick must not be reminded again")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a rated pick stays out of later dispatches after its session is deleted", async () => {
  const r = await withBase(await reminded())
  try {
    const pick_id = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await dispatch(r)
    await r.emit("session.execution.succeeded", "ses_child")
    assert.deepEqual(await rate(r, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent"), { state: "recorded" })
    await r.emit("session.deleted", "ses_parent")
    await dispatch(r, { child: "ses_child_2" })
    await r.emit("session.execution.succeeded", "ses_child_2")
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "a deleted session's rated pick must not come back")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a dispatch that completes after its session was deleted links nothing, and the pick is still rateable", async () => {
  const r = await withBase(await reminded())
  try {
    const pick_id = JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id
    await r.emit("session.deleted", "ses_parent")
    // The subagent call was still outstanding when the session went; its callback and the child's finish come late.
    await dispatch(r)
    await r.emit("session.execution.succeeded", "ses_child")
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "a deleted session's unrated pick must not be linked")
    assert.deepEqual(await rate(r, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent"), { state: "recorded" })
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a pick reloaded from storage is never a dispatch candidate, even when its repeat rating fails", async () => {
  const r = await withBase(await reminded(replying, undefined, { storage: memoryStorage() }))
  try {
    const target = await rateThenEvict(r)
    assert.deepEqual(await rate(r, { pick_id: target, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent"), { state: "failed" })
    await dispatch(r, { child: "ses_child_2" })
    await r.emit("session.execution.succeeded", "ses_child_2")
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "a reloaded pick must not be reminded")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a pick reloaded from storage is never a dispatch candidate while its repeat rating is in flight", async () => {
  const r = await withBase(await reminded(replying, undefined, { storage: memoryStorage() }))
  try {
    const target = await rateThenEvict(r)
    // Hold the rating after the reload has put the pick back in the book, before the card is sent.
    let release
    const hold = new Promise((resolve) => { release = resolve })
    r.h.ctx.session.get = async () => { await hold; return undefined }
    const pending = rate(r, { pick_id: target, model_ref: "openai/gpt-x#high", rating: 4 }, "ses_parent")
    for (let n = 0; n < 20; n += 1) await new Promise((resolve) => setImmediate(resolve))
    await dispatch(r, { child: "ses_child_2" })
    await r.emit("session.execution.succeeded", "ses_child_2")
    assert.equal(await reminderOf(r, "ses_parent"), r.base, "an in-flight reload must not be reminded")
    release()
    assert.deepEqual(await pending, { state: "failed" })
    assert.equal(await reminderOf(r, "ses_parent"), r.base)
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

// A selector for the Google plan: the mark sleeps past the hook's inline budget, so only a settle can see it recorded.
const googleSelect = `import json, sys, time
from pathlib import Path
if "--google-limit-clear" in sys.argv:
    Path("clear.log").write_text(sys.stdin.read())
    print('{"state":"cleared"}')
elif "--google-limit" in sys.argv:
    entry = json.loads(sys.stdin.read())
    time.sleep(2.2)
    Path("mark.log").write_text(json.dumps(entry))
    print('{"state":"marked"}')
elif "--council-roster" in sys.argv:
    sys.stdin.read()
    Path("select.log").write_text("mark" if Path("mark.log").exists() else "none")
    print(json.dumps(dict(state="checked", seats=[dict(provider="openai", id="gpt-x", status="ok", paid_overflow="blocked")],
        admission=False, reservation=False, spend_permit=False)))
else:
    sys.stdin.read()
    Path("select.log").write_text("mark" if Path("mark.log").exists() else "none")
    print(Path("answer.json").read_text())
`
const googleLimited = () => new Response(JSON.stringify({ error: { message:
  "You've reached your monthly Google AI Ultra allowance in third-party apps. It resets in 2h 30m." } }), { status: 402 })

test("only google-ai-plan models reach the selector, never pay-per-use google models", async () => {
  const f = await fixture(selected, listed(info({ id: "gemini-4-neon", modelID: "gemini-4-neon", providerID: "google-ai-plan" }),
    info({ id: "gemini-api", modelID: "gemini-api", providerID: "google" })))
  try {
    await writeFile(join(f.root, "answer.json"), answerWith({}))
    await f.execute()
    const models = JSON.parse(await readFile(join(f.root, "models.json"), "utf8"))
    assert.deepEqual(models.map((m) => [m.provider, m.id]), [["google-ai-plan", "gemini-4-neon"]])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("models() drops plain google and invalid models, and keeps agy-client only while AGY is available", async () => {
  const f = await fixture(selected, listed(
    info({ id: "gemini-4-neon", providerID: "agy-client" }),
    info({ id: "invalid#low" }),
    info({ id: "gemini-4-neon", modelID: "gemini-4-neon", providerID: "google" }),
    info({ id: "gemini-4-neon", modelID: "gemini-4-neon", providerID: "google-ai-plan",
      variants: [{ id: "high" }, { id: "low#high" }] })), agyAvailableCtx())
  try {
    await f.execute()
    const models = JSON.parse(await readFile(join(f.root, "models.json"), "utf8"))
    assert.deepEqual(models.map((m) => [m.provider, m.id]), [["agy-client", "gemini-4-neon"], ["google-ai-plan", "gemini-4-neon"]])
    assert.deepEqual(models[1].variants, ["high"])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("agy-client models are offered when available", async () => {
  const f = await fixture(selected, listed(info(), agyInfo()), agyHost("available"))
  try {
    await f.execute()
    const models = JSON.parse(await readFile(join(f.root, "models.json"), "utf8"))
    assert.deepEqual(models.map((m) => [m.provider, m.id]), [["openai", "gpt-x"], ["agy-client", "gemini-4-neon"]])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("agy-client models are dropped for missing, signed_out, metered and too_old", async (t) => {
  withoutAgyEnv(t)
  for (const state of ["missing", "signed_out", "metered", "too_old"]) {
    const f = await fixture(selected, listed(info(), agyInfo()), agyHost(state))
    try {
      await f.execute()
      const models = JSON.parse(await readFile(join(f.root, "models.json"), "utf8"))
      assert.deepEqual(models.map((m) => m.provider), ["openai"], state)
    } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
  }
})

test("orchestrator agy-client models never reach the selector", async () => {
  const f = await fixture(selected, listed(info(), info({ id: "gemini-4-orchestrator", modelID: "gemini-4-orchestrator",
    providerID: "agy-client" }), agyInfo()), agyHost("available"))
  try {
    await f.execute()
    const models = JSON.parse(await readFile(join(f.root, "models.json"), "utf8"))
    assert.deepEqual(models.map((m) => m.id), ["gpt-x", "gemini-4-neon"])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a named agy-client model that cannot run says why, for each unavailable AGY state", async (t) => {
  withoutAgyEnv(t)
  for (const state of ["missing", "signed_out", "metered", "too_old"]) {
    const f = await fixture(echo, listed(info()), agyHost(state))
    try {
      await writeFile(join(f.root, "answer.json"), answerWith({ reason: "model_not_found" }))
      const answer = JSON.parse((await f.execute(undefined, `ses_named_${state}`,
        { constraints: { included_models: ["agy-client/gemini-4-neon"] } })).content)
      assert.equal(answer.state, "no_selection")
      assert.equal(answer.reason, `agy_${state}`)
      assert.equal(answer.route, null)
      assert.equal(answer.notice, AGY_NOTICES[state])
    } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
  }
})

test("a pick on agy-client has a plain model_ref and no runner", async () => {
  const f = await fixture(echo, listed(info(), agyInfo()), agyHost("available"))
  try {
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ state: "selected", reason: null,
      route: { provider: "agy-client", model: "gemini-4-hydrogen", effort: "high" },
      admission: false, reservation: false, spend_permit: false }))
    const answer = JSON.parse((await f.execute()).content)
    assert.equal(answer.route.model_ref, "agy-client/gemini-4-hydrogen#high")
    assert.equal("runner" in answer.route, false)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

// Waits, in real time and bounded, until `check` holds: the host's own I/O runs between the fake clock's steps.
async function until2(check) {
  const deadline = Date.now() + 10000
  while (!check() && Date.now() < deadline) await flush()
  assert.ok(check(), "the wait did not reach its step")
}
// Each step advances the fake clock by one poll, once a wait has listed models again, until every pick settles.
async function stepPolls(t, picks, lists) {
  let settled = 0, stepped = lists()
  for (const pick of picks) pick.then(() => { settled++ }, () => { settled++ })
  const deadline = Date.now() + 10000
  while (settled < picks.length && Date.now() < deadline) {
    await flush()
    if (lists() > stepped) { stepped = lists(); t.mock.timers.tick(2000) }
  }
  assert.equal(settled, picks.length, "the picks did not finish")
  return Promise.all(picks)
}

test("cold start waits for agy-client models, every 2 s and at most 20 s", async (t) => {
  let lists = 0
  const late = () => listed(info(), ++lists >= 3 ? agyInfo() : info({ id: "gpt-y" }))
  const f = await fixture(selected, late, agyHost("available"))
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await stepPolls(t, [f.execute()], () => lists)
  assert.equal(lists, 3)
  const models = JSON.parse(await readFile(join(f.root, "models.json"), "utf8"))
  assert.ok(models.some((m) => m.provider === "agy-client"))
})

test("a cold start gives up after 20 s with no agy-client models, and a later pick does not wait again", async (t) => {
  let lists = 0
  const f = await fixture(selected, () => { lists++; return listed(info()) }, agyHost("available"))
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await stepPolls(t, [f.execute()], () => lists)
  assert.equal(lists, 11)
  const models = JSON.parse(await readFile(join(f.root, "models.json"), "utf8"))
  assert.deepEqual(models.map((m) => m.provider), ["openai"])
})

test("cold-start wait happens once: a later pick does not wait again", async (t) => {
  let lists = 0
  const f = await fixture(selected, () => { lists++; return listed(info()) }, agyHost("available"))
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  await stepPolls(t, [f.execute()], () => lists)
  assert.equal(lists, 11, "the first pick waits the full 20 s, one read per 2 s")
  const before = lists
  await stepPolls(t, [f.execute(undefined, "ses_second")], () => lists)
  assert.equal(lists - before, 1, "the second pick reads the list once and does not wait")
})

test("concurrent picks share one cold-start wait", async (t) => {
  let lists = 0
  const f = await fixture(selected, () => { lists++; return listed(info()) }, agyHost("available"))
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  // The first pick's wait is pending before the second pick reads, so the second joins it rather than starting its own.
  const first = f.execute(undefined, "ses_a")
  await until2(() => lists >= 1)
  const second = f.execute(undefined, "ses_b")
  await until2(() => lists >= 2)
  t.mock.timers.tick(2000) // the shared wait's first poll; stepPolls then steps on each new listing
  const answers = await stepPolls(t, [first, second], () => lists)
  assert.equal(lists, 12, "two first reads and one shared wait of 10 polls, not two waits")
  for (const { content } of answers) assert.equal(JSON.parse(content).state, "selected")
})

test("a cold start stops at once when the tool's signal aborts", async (t) => {
  let lists = 0
  const f = await fixture(selected, () => { lists++; return listed(info()) }, agyHost("available"))
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const controller = new AbortController()
  const pending = f.execute(controller.signal)
  await until2(() => lists >= 1)
  t.mock.timers.tick(2000)
  await until2(() => lists >= 2)
  controller.abort()
  await pending
  t.mock.timers.tick(20000)
  await flush()
  assert.equal(lists, 2)
})

test("owner abort does not cut a concurrent caller's cold-start wait", { timeout: 5000 }, async (t) => {
  let lists = 0
  const f = await fixture(selected, () => { lists++; return listed(info()) }, agyHost("available"))
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const controller = new AbortController()
  const owner = f.execute(controller.signal, "ses_owner")
  await until2(() => lists >= 1)
  const joiner = f.execute(undefined, "ses_joiner")
  await until2(() => lists >= 2)
  t.mock.timers.tick(2000) // the shared wait's first poll
  await flush()
  controller.abort() // the owner gives up; the joiner is still waiting
  t.mock.timers.tick(2000) // the shared wait's next poll, which must still run
  const answers = await stepPolls(t, [owner, joiner], () => lists)
  assert.equal(lists, 12, "two first reads and the shared wait's full 10 polls, not a wait cut by the owner")
  assert.equal(JSON.parse(answers[1].content).state, "selected")
})

test("cold-start wait stops when every waiter aborts, and a later pick may wait for the rest", { timeout: 5000 }, async (t) => {
  let lists = 0
  const f = await fixture(selected, () => { lists++; return listed(info()) }, agyHost("available"))
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const controller = new AbortController()
  const owner = f.execute(controller.signal, "ses_only")
  await until2(() => lists >= 1)
  t.mock.timers.tick(2000)
  await until2(() => lists >= 2)
  controller.abort() // the only waiter leaves: the shared wait stops, with the 20 s window not yet spent
  await owner
  t.mock.timers.tick(20000)
  await flush()
  assert.equal(lists, 2, "nothing polls once the last waiter has gone")
  await stepPolls(t, [f.execute(undefined, "ses_later")], () => lists)
  assert.equal(lists, 11, "a later pick reads once, then waits the remaining 8 polls")
})

test("plugin unload clears a pending cold-start timer", { timeout: 5000 }, async (t) => {
  let lists = 0
  const f = await fixture(selected, () => { lists++; return listed(info()) }, agyHost("available"))
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = f.execute()
  await until2(() => lists >= 1) // the wait's first poll is pending
  await f.cleanup()
  await pending // unload settles the pick without any timer firing
  t.mock.timers.tick(20000)
  await flush()
  assert.equal(lists, 1, "no poll reads the list after unload")
})

test("pause returns at once for an already-aborted signal: no timer is set after the caller aborts mid-read", { timeout: 5000 }, async (t) => {
  let lists = 0
  const controller = new AbortController()
  const f = await fixture(selected, () => {
    lists++
    if (lists === 2) controller.abort() // the caller gives up while the poll's read is in flight
    return listed(info())
  }, agyHost("available"))
  t.after(async () => { await f.cleanup?.(); await rm(f.root, { recursive: true }) })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const timers = t.mock.method(globalThis, "setTimeout")
  const pending = f.execute(controller.signal)
  await until2(() => lists >= 1)
  const armed = timers.mock.callCount() // the first poll's timer
  t.mock.timers.tick(2000)
  await pending
  assert.equal(timers.mock.callCount(), armed, "no timer is armed after the caller has aborted")
  assert.equal(lists, 2)
})

test("a missing, signed-out, metered or too old agy-client never makes a pick wait", async (t) => {
  withoutAgyEnv(t)
  for (const state of ["missing", "signed_out", "metered", "too_old"]) {
    let lists = 0
    const f = await fixture(echo, () => { lists++; return listed(info()) }, agyHost(state))
    try {
      await writeFile(join(f.root, "answer.json"), answerWith({}))
      await f.execute(undefined, `ses_no_wait_${state}`)
      assert.equal(lists, 1, state)
    } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
  }
})

test("rating a pick never waits for agy-client models", async () => {
  let lists = 0
  const f = await fixture(picking(), () => {
    lists++
    return listed(info(), otherModel, ...(lists === 1 ? [agyInfo()] : []))
  }, agyHost("available"))
  try {
    await writeFile(join(f.root, "answer.json"), JSON.stringify(picked))
    const pick_id = await pickOf(f)
    assert.equal(lists, 1)
    f.h.ctx.session.get = async () => ({ model: { providerID: "claude-agent", id: "other" } })
    assert.deepEqual(await rate(f, { pick_id, model_ref: "openai/gpt-x#high", rating: 4 }), { state: "recorded" })
    assert.equal(lists, 2)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("the Smart Router note and the tool description name no runner, agy_subagent or task tool", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-note-")))
  t.after(() => rm(root, { recursive: true }))
  await preference(root, true)
  const h = host(root)
  const cleanup = await (await load()).setup(h.ctx)
  t.after(() => cleanup?.())
  const model = { description: "Model." }
  await h.hooks.get("context")({ tools: { subagent: { input: { properties: { model } } } } })
  assert.match(model.description, /Pass route\.model_ref to `subagent`\./)
  for (const text of [model.description, h.tools.get("smart_router_select").description]) {
    assert.doesNotMatch(text, /runner|agy_subagent|`task`|agent: Vibe|read_only/)
  }
})

test("no agy_subagent or task tool is registered", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-no-agy-tools-")))
  t.after(() => rm(root, { recursive: true }))
  const h = host(root, {}, undefined, { editorGet: true })
  const cleanup = await (await load()).setup(h.ctx)
  t.after(() => cleanup?.())
  assert.equal(h.tools.has("agy_subagent"), false)
  assert.equal(h.tools.has("task"), false)
})

test("no /vibe-agy-cli command", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "router-no-agy-cmd-")))
  t.after(() => rm(root, { recursive: true }))
  const commands = new Map()
  const h = host(root, {}, undefined, {
    command: { transform: async (cb) => cb({ add: (entry) => commands.set(entry.name, entry) }) },
  })
  const cleanup = await (await load()).setup(h.ctx)
  t.after(() => cleanup?.())
  assert.equal(commands.has("vibe-agy-cli"), false)
})

test("a google-ai-plan 402 records a pause that the next pick waits for", async () => {
  const f = await fixture(googleSelect)
  try {
    await writeFile(join(f.root, "answer.json"), answerWith({}))
    await f.h.hooks.get("http.response")({ providerID: "google-ai-plan", response: googleLimited() })
    await f.execute()
    assert.equal(await readFile(join(f.root, "select.log"), "utf8"), "mark")
    const mark = JSON.parse(await readFile(join(f.root, "mark.log"), "utf8"))
    assert.deepEqual([mark.kind, mark.retry_after_seconds], ["quota", 9000])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a council roster waits for a google-ai-plan pause recorded just before it", async () => {
  const f = await fixture(googleSelect)
  try {
    await f.h.hooks.get("http.response")({ providerID: "google-ai-plan", response: googleLimited() })
    await roster(f)
    assert.equal(await readFile(join(f.root, "select.log"), "utf8"), "mark")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a google-ai-plan 200 clears an active pause through the worker, and an unpaused 200 spawns nothing", async () => {
  const f = await fixture(googleSelect)
  try {
    const hook = f.h.hooks.get("http.response")
    const recovered = () => ({ providerID: "google-ai-plan", response: new Response("{}", { status: 200 }) })
    await hook(recovered())
    await pause(100)
    assert.equal(await count(join(f.root, "clear.log")), 0)
    await mkdir(join(f.root, "state"), { recursive: true })
    const seconds = Math.floor(Date.now() / 1000)
    await writeFile(join(f.root, "state", "google-limit.json"), JSON.stringify({ version: 1, cleared: false, kind: "quota",
      source: "google", marked_at: seconds - 60, until: seconds + 3600, observed_at_ms: Date.now() - 60000,
      event_id: "a".repeat(32), binding: ["b".repeat(32), "c".repeat(32)] }))
    await hook(recovered())
    assert.ok(await until(async () => (await readFile(join(f.root, "clear.log"), "utf8").catch(() => "")).length > 0))
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(f.root, "clear.log"), "utf8"))).sort(), ["event_id", "observed_at_ms"])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

// A primary checkout with an `app/` subfolder and a linked worktree, the git workflow saved in the primary checkout,
// and the plugin loaded there. `run` sends one context event for a session in `directory`.
async function editNoteFixture(t, { enabled = true } = {}) {
  const { primaryCheckoutNote } = await import("../../src/primary-checkout-note.js")
  const root = await realpath(await mkdtemp(join(tmpdir(), "edit-note-")))
  t.after(() => rm(root, { recursive: true }))
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" })
  git("init", "-q")
  git("commit", "--allow-empty", "-qm", "fixture")
  const linked = join(root, "linked")
  git("worktree", "add", "-q", "--detach", linked)
  await mkdir(join(root, "app"))
  await mkdir(join(root, ".vibe-workflow"))
  await writeFile(join(root, ".vibe-workflow", "settings.json"),
    JSON.stringify({ version: 1, features: [{ git_workflow: { enabled } }] }))
  const h = host(root, { state_dir: join(root, "state") })
  let record = null, reads = 0
  h.ctx.session.get = async () => { reads++; if (record instanceof Error) throw record; return record }
  const cleanup = await (await load()).setup(h.ctx)
  t.after(() => cleanup?.())
  const tools = { edit: { description: "Edit." }, write: { description: "Write." }, patch: { description: "Patch." } }
  const run = async (directory, { parentID, event } = {}) => {
    record = directory instanceof Error ? directory : { location: { directory }, ...(parentID && { parentID }) }
    await h.hooks.get("context")(event ?? { sessionID: "ses_1", system: [], tools })
    return Object.fromEntries(Object.entries(tools).map(([name, entry]) => [name, entry.description]))
  }
  return { root, linked, run, note: primaryCheckoutNote, countReads: () => { const start = reads; return () => reads - start } }
}
const editBare = { edit: `Edit.\n\n${LAYOUT_NOTE}`, write: `Write.\n\n${LAYOUT_NOTE}`, patch: `Patch.\n\n${LAYOUT_NOTE}` }
const editNoted = (text) => ({ edit: `Edit.\n\n${text}\n\n${LAYOUT_NOTE}`, write: `Write.\n\n${text}\n\n${LAYOUT_NOTE}`, patch: `Patch.\n\n${text}\n\n${LAYOUT_NOTE}` })

test("edit tools carry the primary checkout note in the primary checkout", async (t) => {
  const f = await editNoteFixture(t)
  assert.deepEqual(await f.run(f.root), editNoted(f.note(f.root)))
  assert.deepEqual(await f.run(f.root), editNoted(f.note(f.root)))
})

test("a subfolder gets the note and a subagent gets its variant", async (t) => {
  const f = await editNoteFixture(t)
  assert.deepEqual(await f.run(join(f.root, "app")), editNoted(f.note(f.root)))
  assert.deepEqual(await f.run(f.root, { parentID: "ses_parent" }), editNoted(f.note(f.root, { subagent: true })))
})

test("moving to a worktree removes the note", async (t) => {
  const f = await editNoteFixture(t)
  await f.run(f.root)
  assert.deepEqual(await f.run(f.linked), editBare)
})

test("no note when the workflow is off", async (t) => {
  const f = await editNoteFixture(t, { enabled: false })
  assert.deepEqual(await f.run(f.root), editBare)
})

test("layout awareness and native warnings follow onboarding and rebuild shared descriptions", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "layout-plugin-")))
  t.after(() => rm(root, { recursive: true }))
  const after = []
  const h = host(root, {}, undefined, {
    tool: { hook: async (name, handler) => { if (name === "execute.after") after.push(handler) } },
  })
  const cleanup = await (await load()).setup(h.ctx)
  t.after(() => cleanup?.())
  await writeFile(join(root, "View.tsx"), "line\n".repeat(350))
  const tools = Object.fromEntries(["edit", "write", "patch"].map((name) => [name, { description: name }]))
  const context = () => h.hooks.get("context")({ sessionID: "ses_layout", tools })
  const runEdit = async () => {
    const event = { tool: "edit", status: "completed", sessionID: "ses_layout",
      input: { path: "View.tsx" }, result: { content: "edited" } }
    for (const handler of after) await handler(event)
    return event.result.content
  }
  await context()
  for (const tool of Object.values(tools)) assert.ok(!tool.description.includes(LAYOUT_NOTE))
  assert.equal(await runEdit(), "edited")
  await preference(root, true)
  await context()
  await context()
  for (const tool of Object.values(tools)) assert.equal(tool.description.split(LAYOUT_NOTE).length - 1, 1)
  assert.match(await runEdit(), /View\.tsx.*350 lines/)
  assert.equal(await runEdit(), "edited")
  await preference(root, "{invalid")
  await context()
  for (const tool of Object.values(tools)) assert.ok(!tool.description.includes(LAYOUT_NOTE))
})

test("CLI oversized notes follow completed turns and clear on clean, aborted, moved and deleted sessions", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "layout-cli-")))
  t.after(() => rm(root, { recursive: true }))
  await preference(root, true)
  await writeFile(join(root, "View.tsx"), "line\n".repeat(350))
  const events = eventStream(), entries = new Map()
  let rows = [], sequence = 0
  const h = host(root, {}, undefined, {
    event: { subscribe: events.subscribe },
    session: {
      get: async () => ({ location: { directory: root }, model: { id: "model", providerID: "agy-client" } }),
      context: async () => rows,
      instructions: { entry: {
        put: async ({ sessionID, value }) => entries.set(sessionID, value),
        remove: async ({ sessionID }) => entries.delete(sessionID),
      } },
    },
  })
  const cleanup = await (await load()).setup(h.ctx)
  t.after(() => cleanup?.())
  const id = "ses_layout"
  const prompt = async () => {
    await h.hooks.get("prompt")({ sessionID: id, prompt: { text: "next" } })
    return entries.get(id) ?? ""
  }
  const completeEdit = async () => {
    rows = [{ type: "user" }, { type: "assistant", id: `msg_${++sequence}`, model: { providerID: "agy-client" },
      content: [{ type: "tool", name: "edit", executed: true, state: { status: "completed", input: { path: "View.tsx" } } }] }]
    await events.emit("session.execution.started", id)
    await events.emit("session.execution.succeeded", id)
    assert.match(await prompt(), /Oversized files.*View\.tsx.*350L\/300 UI/)
    assert.match(await prompt(), /Oversized files.*View\.tsx/)
  }
  await completeEdit()
  rows = [{ type: "user" }]
  await events.emit("session.execution.started", id)
  await events.emit("session.execution.succeeded", id)
  assert.doesNotMatch(await prompt(), /Oversized files/)
  for (const type of ["session.execution.failed", "session.execution.interrupted", "session.moved", "session.deleted"]) {
    // A fresh session resets once-per-file warning state.
    await events.emit("session.deleted", id)
    await completeEdit()
    await events.emit(type, id)
    assert.doesNotMatch(await prompt(), /Oversized files/, type)
  }
})

test("odd context events do not throw", async (t) => {
  const f = await editNoteFixture(t)
  await assert.doesNotReject(f.run(f.root, { event: {} }))
  await assert.doesNotReject(f.run(f.root, { event: { sessionID: "ses_1" } }))
  await assert.doesNotReject(f.run(new Error("gone")))
  const badTools = { sessionID: "ses_1" }
  Object.defineProperty(badTools, "tools", { get() { throw new Error("bad tools") } })
  await assert.doesNotReject(f.run(f.root, { event: badTools }))
})

test("a request without edit tools reads no session", async (t) => {
  const f = await editNoteFixture(t)
  const counted = f.countReads()
  await f.run(f.root, { event: { sessionID: "ses_1", system: [], tools: { bash: { description: "Run." } } } })
  assert.equal(counted(), 0)
})


// Fresh-dispatch note: the execute.after hooks run for a completed subagent call; returns the result they leave.
async function afterSubagent(r, { sessionID = "ses_parent", input = {}, child = "ses_child", status = "completed" } = {}) {
  const event = { tool: "subagent", status, sessionID, input,
    result: { content: [{ type: "text", text: `Started subagent.\nsessionID: ${child}` }] } }
  for (const handler of r.after) await handler(event)
  return event.result
}
const dispatchNoted = (result) => result.content.at(-1).text === `\n\n${DISPATCH_NOTE}`

test("a fresh subagent with no matching pick gets the dispatch note once per model; a resume, an error and no model do not repeat it", async () => {
  const r = await reminded()
  try {
    assert.ok(dispatchNoted(await afterSubagent(r, { input: { model: "claude-agent/unlisted#high" } })))
    assert.ok(!dispatchNoted(await afterSubagent(r, { input: { model: "claude-agent/unlisted#high" }, child: "ses_again" })), "once per model")
    assert.ok(!dispatchNoted(await afterSubagent(r, { input: { model: "claude-agent/other#high", sessionID: "ses_child" } })), "a resume")
    assert.ok(!dispatchNoted(await afterSubagent(r, { input: { model: "claude-agent/failed#high" }, status: "error" })), "an error")
    assert.ok(dispatchNoted(await afterSubagent(r, { input: {} })), "no model counts as one model")
    assert.ok(!dispatchNoted(await afterSubagent(r, { input: { model: "" } })), "an empty model is the same missing model")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a fresh subagent on an offered pick model, unrateable pick included, gets no dispatch note", async () => {
  const r = await reminded()
  try {
    // A pick with no catalog_id on its route: unrateable, yet its models still count as offered.
    await writeFile(join(r.root, "answer.json"), JSON.stringify({ ...picked, route: { provider: "openai", model: "gpt-x", effort: "high" },
      size_group: null }))
    assert.match(JSON.parse((await r.execute(undefined, "ses_parent")).content).pick_id, /^[0-9a-f]{16}$/)
    assert.ok(!dispatchNoted(await afterSubagent(r, { input: { model: "openai/gpt-x#high" } })), "the route")
    assert.ok(!dispatchNoted(await afterSubagent(r, { input: { model: "claude-agent/other#high" } })), "an alternative")
    assert.ok(dispatchNoted(await afterSubagent(r, { input: { model: "openai/gpt-y#high" } })), "a model no pick offered")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

test("a council seat that the roster checked gets no fresh dispatch note", async () => {
  const after = []
  const f = await fixture(checkedSelect, listed(info()), { tool: { hook: async (name, handler) => { if (name === "execute.after") after.push(handler) } } })
  try {
    const answer = JSON.parse((await f.h.tools.get("vibe_council_roster").execute(seatsRequest,
      { signal: new AbortController().signal, sessionID: "ses_council" })).content)
    assert.equal(answer.seats[0].status, "ok")
    const event = { tool: "subagent", status: "completed", sessionID: "ses_council", input: { model: "openai/gpt-x#high" },
      result: { content: [{ type: "text", text: "Started subagent.\nsessionID: ses_child" }] } }
    for (const handler of after) await handler(event)
    assert.ok(!dispatchNoted(event.result))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a council roster answer while Smart Router is off records no seat", async () => {
  const after = []
  const f = await fixture(checkedSelect, listed(info()), { tool: { hook: async (name, handler) => { if (name === "execute.after") after.push(handler) } } })
  try {
    await preference(f.root, false)
    await f.h.tools.get("vibe_council_roster").execute(seatsRequest, { signal: new AbortController().signal, sessionID: "ses_council" })
    await preference(f.root, true)
    const event = { tool: "subagent", status: "completed", sessionID: "ses_council", input: { model: "openai/gpt-x#high" },
      result: { content: [{ type: "text", text: "Started subagent.\nsessionID: ses_child" }] } }
    for (const handler of after) await handler(event)
    assert.ok(dispatchNoted(event.result), "the seat was not recorded")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("turning Smart Router off gives no dispatch note and forgets the offered models", async () => {
  const r = await reminded()
  try {
    await writeFile(join(r.root, "answer.json"), JSON.stringify(picked))
    await r.execute(undefined, "ses_parent")
    await preference(r.root, false)
    assert.ok(!dispatchNoted(await afterSubagent(r, { input: { model: "claude-agent/unlisted#high" } })), "off gives no note")
    await preference(r.root, true)
    assert.ok(dispatchNoted(await afterSubagent(r, { input: { model: "openai/gpt-x#high" } })), "the offer was forgotten while off")
  } finally { await r.cleanup?.(); await rm(r.root, { recursive: true }) }
})

// --- Orchestrator endpoint and the Smart Router note (build 2, task 5) ---

const AGY_MODEL = { id: "gemini-4-neon", providerID: "agy-client" }
// The session the endpoint and the notes read: an agy-client session on this project, with `over` merged in.
const agySession = (root, over = {}) => async ({ sessionID }) => ({ id: sessionID, agent: "build",
  location: { directory: root }, model: AGY_MODEL, ...over })
// Extra host members for a fixture: opencode-agy-client listed but signed out, so no AGY model is ever awaited.
function orchestrated(root, { session = {}, ...extra } = {}) {
  return { ...agyHost("signed_out"), ...extra, session: { get: agySession(root), ...session } }
}
const noteEntries = (entries) => ({ entry: {
  put: async (input) => { entries.push(["put", input]) },
  remove: async (input) => { entries.push(["remove", input]) },
} })
const endpointFolder = (root) => join(root, "state", "orchestrator", "endpoints")
const listEndpoints = (root) => readdir(endpointFolder(root)).then((names) => names.filter((name) => !name.startsWith(".")),
  () => [])
// The endpoint file of an instance, once its background start has written it (the file is written after listen).
async function endpointOf(root) {
  for (let tries = 0; tries < 500; tries += 1) {
    const [name] = await listEndpoints(root)
    if (name) return JSON.parse(await readFile(join(endpointFolder(root), name), "utf8"))
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail("the endpoint never started")
}
// Starts the endpoint the way a session does: a top-level AGY prompt is what asks for it. Then reads its file.
async function startedEndpoint(instance, sessionID = "ses_test") {
  await instance.h.hooks.get("prompt")({ sessionID, prompt: { text: "hi" } })
  return endpointOf(instance.root)
}
// One request to the endpoint, the way vibe-select sends it: the bearer token and the session in the body.
async function ask(info, route, sessionID, request) {
  const response = await fetch(`http://127.0.0.1:${info.port}/v1/${route}`, { method: "POST",
    headers: { Authorization: `Bearer ${info.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sessionID, request }) })
  return { status: response.status, body: await response.text() }
}
const selectVia = async (info, sessionID, request = { v: 2, work_kind: "review", task }) =>
  JSON.parse((await ask(info, "select", sessionID, request)).body)
const rateVia = async (info, sessionID, card) => JSON.parse((await ask(info, "rate", sessionID, card)).body)

test("starts the endpoint on the first AGY prompt only when opencode-agy-client is installed", async (t) => {
  withoutAgyEnv(t)
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestrator-install-")))
  t.after(() => rm(root, { recursive: true }))
  await preference(root, true)
  const plugin = await load()
  const installed = { id: "opencode-agy-client", source: { type: "package", version: "0.9.0" } }
  const cases = [
    ["missing", { list: async () => [] }, false],
    ["a bare list", { list: async () => [installed] }, true],
    ["a data envelope", { list: async () => ({ data: [installed] }) }, true],
    ["a throwing list", { list: async () => { throw Error("gone") } }, false],
  ]
  for (const [name, plugins, started] of cases) {
    const h = host(root, { state_dir: join(root, "state") }, undefined, { ...orchestrated(root), plugin: plugins })
    const cleanup = await plugin.setup(h.ctx)
    try {
      assert.deepEqual(await listEndpoints(root), [], `${name}: no endpoint at setup`)
      await h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
      if (started) await endpointOf(root)
      else assert.deepEqual(await listEndpoints(root), [], name)
    } finally { await cleanup?.() }
  }
})

test("top-level AGY prompt with Smart Router on puts the router note", async (t) => {
  withoutAgyEnv(t)
  const entries = []
  const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { session: { instructions: noteEntries(entries) } }))
  try {
    await startedEndpoint(f)
    await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    const put = entries.filter(([name]) => name === "put").at(-1)
    assert.equal(put[1].key, ENTRY_KEY)
    assert.ok(put[1].value.includes(routerNote(join(f.root, "state", "orchestrator", "vibe-select"))), put[1].value)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("an AGY child session gets no router note and does not start the endpoint", async (t) => {
  withoutAgyEnv(t)
  const entries = []
  const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { session: {
    get: async (input) => agySession(root, input.sessionID === "ses_child" ? { parentID: "ses_parent" } : {})(input),
    instructions: noteEntries(entries) } }))
  try {
    await f.h.hooks.get("prompt")({ sessionID: "ses_child", prompt: { text: "hi" } })
    assert.deepEqual(await listEndpoints(f.root), [], "a child prompt starts nothing")
    assert.ok(entries.every(([, input]) => !String(input.value).includes("Smart Router")), JSON.stringify(entries))
    await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    assert.ok(entries.at(-1)[1].value.includes("Smart Router command"), JSON.stringify(entries))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("an AGY child session is refused by the endpoint and its handler does not run", async (t) => {
  withoutAgyEnv(t)
  const childAware = (root) => async (input) =>
    agySession(root, input.sessionID === "ses_child" ? { parentID: "ses_parent" } : {})(input)
  // The stub leaves a marker when it runs, so a handler that ran is visible on disk.
  const marking = `import sys
from pathlib import Path
Path("invoked").write_text("1")
sys.stdin.read()
print(Path("answer.json").read_text())
`
  const f = await fixture(marking, listed(info(), otherModel), (root) => orchestrated(root, { session: { get: childAware(root) } }))
  try {
    await writeFile(join(f.root, "answer.json"), JSON.stringify(picked))
    const info = await startedEndpoint(f)
    const refused = await ask(info, "select", "ses_child", { v: 2, work_kind: "review", task })
    assert.equal(refused.status, 403)
    assert.equal(JSON.parse(refused.body).reason, "foreign_session")
    await assert.rejects(readFile(join(f.root, "invoked")), "the child's select reached the handler")
    const answered = await ask(info, "select", "ses_test", { v: 2, work_kind: "review", task })
    assert.equal(answered.status, 200)
    await readFile(join(f.root, "invoked"))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a prompt after cleanup writes no router note and starts no endpoint", async (t) => {
  withoutAgyEnv(t)
  const entries = []
  const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { session: { instructions: noteEntries(entries) } }))
  try {
    await startedEndpoint(f)
    await f.cleanup()
    const before = entries.length
    await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    assert.deepEqual(await listEndpoints(f.root), [], "a prompt after cleanup started an endpoint")
    assert.deepEqual(entries.slice(before), [], "a prompt after cleanup wrote a note entry")
  } finally { await rm(f.root, { recursive: true }) }
})

test("Smart Router off swaps the router note for the launcher bridge on the next prompt", async (t) => {
  withoutAgyEnv(t)
  const entries = []
  const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { session: { instructions: noteEntries(entries) } }))
  try {
    const launcher = join(f.root, "state", "orchestrator", "vibe-select")
    await startedEndpoint(f)
    await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    assert.ok(entries.at(-1)[1].value.includes("Smart Router command"))
    await preference(f.root, false)
    await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    const value = entries.at(-1)[1].value
    assert.equal(entries.at(-1)[0], "put")
    assert.ok(!value.includes("Smart Router command"), value)
    assert.ok(value.includes(`${launcher} onboard`), value)
    assert.ok(value.includes(bridgeNote(launcher, { routerOn: false, onboarded: true })), value)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("no router note when startEndpoint resolves null, and the tools still answer", async (t) => {
  withoutAgyEnv(t)
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestrator-blocked-")))
  t.after(() => rm(root, { recursive: true }))
  await preference(root, true)
  // A file where the state folder belongs: the endpoint cannot create its folders, so its start resolves null.
  const blocker = join(root, "blocked")
  await writeFile(blocker, "")
  const entries = []
  const h = host(root, { state_dir: blocker }, undefined, orchestrated(root, { session: { instructions: noteEntries(entries) } }))
  const cleanup = await (await load()).setup(h.ctx)
  try {
    await new Promise((resolve) => setTimeout(resolve, 100))
    await h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    assert.ok(entries.every(([, input]) => !String(input.value).includes("Smart Router command")), JSON.stringify(entries))
    const answer = JSON.parse((await h.tools.get("smart_router_select").execute({ v: 2, work_kind: "review", task },
      { signal: new AbortController().signal, sessionID: "ses_top" })).content)
    assert.equal(answer.reason, "no_models")
  } finally { await cleanup?.() }
})

test("endpoint select matches the tool, apart from pick_id and pending_ratings", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    // The endpoint goes first: a pick the tool made would be listed as pending.
    const fromEndpoint = await selectVia(info, "ses_test")
    const fromTool = JSON.parse((await f.execute()).content)
    assert.equal(typeof fromEndpoint.pick_id, "string")
    assert.equal(typeof fromTool.pick_id, "string")
    assert.deepEqual(fromEndpoint.pending_ratings, [])
    assert.equal("pending_ratings" in fromTool, false)
    for (const answer of [fromTool, fromEndpoint]) {
      delete answer.pick_id
      delete answer.pending_ratings
    }
    assert.deepEqual(fromEndpoint, fromTool)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("endpoint select with Smart Router off answers project_disabled", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    await preference(f.root, false)
    const answer = await selectVia(info, "ses_test")
    assert.equal(answer.state, "no_selection")
    assert.equal(answer.reason, "project_disabled")
    assert.deepEqual(answer.pending_ratings, [])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("endpoint refuses a 257-character reviewing with 400 and takes one of 256", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    const refused = await ask(info, "select", "ses_test", { v: 2, work_kind: "review", task, reviewing: "x".repeat(257) })
    assert.equal(refused.status, 400)
    assert.equal(JSON.parse(refused.body).reason, "invalid_request")
    const taken = await ask(info, "select", "ses_test", { v: 2, work_kind: "review", task, reviewing: "x".repeat(256) })
    assert.equal(taken.status, 200)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("pending_ratings lists earlier open picks of this session only", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    const first = await selectVia(info, "ses_a")
    assert.deepEqual(first.pending_ratings, [])
    const second = await selectVia(info, "ses_a")
    assert.deepEqual(second.pending_ratings, [{ pick_id: first.pick_id, model_refs: ["openai/gpt-x", "claude-agent/other"],
      work_kind: "review" }])
    assert.deepEqual((await selectVia(info, "ses_b")).pending_ratings, [])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("pending_ratings leaves out a below-level pick and an expired pick", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ ...picked, below_level: true, level: 2 }))
    await selectVia(info, "ses_a")
    await writeFile(join(f.root, "answer.json"), JSON.stringify(picked))
    // The below-level pick is not rateable, so the next answer lists nothing even though it is open in memory.
    const ok = await selectVia(info, "ses_a")
    assert.deepEqual(ok.pending_ratings, [])
    const after = await selectVia(info, "ses_a")
    assert.deepEqual(after.pending_ratings.map((rating) => rating.pick_id), [ok.pick_id])
    const real = Date.now()
    t.mock.method(Date, "now", () => real + 49 * 3600 * 1000)
    assert.deepEqual((await selectVia(info, "ses_a")).pending_ratings, [])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("pending_ratings leaves out a deleted session's picks", async (t) => {
  withoutAgyEnv(t)
  const events = eventStream()
  const f = await pickFixture(undefined, (root) => orchestrated(root, { event: { subscribe: events.subscribe } }))
  try {
    const info = await startedEndpoint(f)
    await selectVia(info, "ses_a")
    await events.emit("session.deleted", "ses_a")
    assert.deepEqual((await selectVia(info, "ses_a")).pending_ratings, [])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("pending_ratings leaves out a pick reloaded from storage, which this instance did not select", async (t) => {
  withoutAgyEnv(t)
  const storage = memoryStorage()
  // A failing card keeps the pick unsettled, so only "not local" can leave it out of the second instance's list.
  const first = await pickFixture('{"state":"failed"}', (root) => orchestrated(root, { storage }))
  let cleanupSecond
  try {
    const stored = await selectVia(await startedEndpoint(first), "ses_a")
    await first.cleanup?.()
    const plugin = (await import(pathToFileURL(join(first.root, "index.js")))).default
    const h = host(first.root, { state_dir: join(first.root, "state") }, listed(info(), otherModel), orchestrated(first.root, { storage }))
    cleanupSecond = await plugin.setup(h.ctx)
    const second = await startedEndpoint({ root: first.root, h })
    assert.equal((await rateVia(second, "ses_a", { pick_id: stored.pick_id, model_ref: "openai/gpt-x", rating: 3 })).state, "failed")
    assert.deepEqual((await selectVia(second, "ses_a")).pending_ratings, [])
  } finally { await cleanupSecond?.(); await first.cleanup?.(); await rm(first.root, { recursive: true }) }
})

test("pending_ratings keeps the newest 8 picks, newest first", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    const ids = []
    for (let n = 0; n < 10; n += 1) ids.push((await selectVia(info, "ses_a")).pick_id)
    const eleventh = await selectVia(info, "ses_a")
    assert.deepEqual(eleventh.pending_ratings.map((rating) => rating.pick_id), ids.slice(2).reverse())
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("endpoint rate settles the pick, and a rating from another session is ignored", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    const first = await selectVia(info, "ses_a")
    const card = { pick_id: first.pick_id, model_ref: "openai/gpt-x", rating: 3 }
    assert.deepEqual(await rateVia(info, "ses_b", card), { state: "ignored", reason: "unknown_pick" })
    const second = await selectVia(info, "ses_a")
    assert.deepEqual(second.pending_ratings.map((rating) => rating.pick_id), [first.pick_id])
    assert.equal((await rateVia(info, "ses_a", card)).state, "recorded")
    const third = await selectVia(info, "ses_a")
    assert.deepEqual(third.pending_ratings.map((rating) => rating.pick_id), [second.pick_id])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a failed rating card keeps its pick listed", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture('{"state":"failed"}', (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    const first = await selectVia(info, "ses_a")
    assert.equal((await rateVia(info, "ses_a", { pick_id: first.pick_id, model_ref: "openai/gpt-x", rating: 3 })).state, "failed")
    assert.deepEqual((await selectVia(info, "ses_a")).pending_ratings.map((rating) => rating.pick_id), [first.pick_id])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("unload removes the endpoint file and closes the listener", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    assert.equal((await listEndpoints(f.root)).length, 1)
    await f.cleanup()
    assert.deepEqual(await listEndpoints(f.root), [])
    await assert.rejects(fetch(`http://127.0.0.1:${info.port}/v1/select`, { method: "POST" }))
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("endpoint bounds excluded_models, pick_id and model_ref that the tools leave open", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    const crowded = { v: 2, work_kind: "review", task, constraints: { excluded_models: Array.from({ length: 257 }, (_, n) => `m${n}`) } }
    assert.equal((await ask(info, "select", "ses_test", crowded)).status, 400)
    const blank = { v: 2, work_kind: "review", task, constraints: { excluded_models: [""] } }
    assert.equal((await ask(info, "select", "ses_test", blank)).status, 400)
    const long = { pick_id: "x".repeat(257), model_ref: "openai/gpt-x", rating: 3 }
    assert.equal((await ask(info, "rate", "ses_test", long)).status, 400)
    const longRef = { pick_id: "ab", model_ref: "x".repeat(257), rating: 3 }
    assert.equal((await ask(info, "rate", "ses_test", longRef)).status, 400)
    assert.equal((await ask(info, "rate", "ses_test", { pick_id: "", model_ref: "a", rating: 3 })).status, 400)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("an oversized pending_ratings list is trimmed from the oldest end and the answer stays within the limit", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    const info = await startedEndpoint(f)
    // Each pick names about 100 models, so eight picks list far more than one answer may carry.
    const alternatives = Array.from({ length: 100 }, (_, n) => ({ provider: "claude-agent",
      model: `m${n}-${"x".repeat(100)}`, catalog_id: { key: `k${n}-${"y".repeat(100)}`, creator: "c", family: "f" } }))
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ ...picked, alternatives }))
    const ids = []
    for (let n = 0; n < 8; n += 1) ids.push((await selectVia(info, "ses_a")).pick_id)
    const response = await ask(info, "select", "ses_a", { v: 2, work_kind: "review", task })
    assert.equal(response.status, 200)
    assert.ok(Buffer.byteLength(response.body) <= 65536, `${Buffer.byteLength(response.body)} bytes`)
    const answer = JSON.parse(response.body)
    const kept = answer.pending_ratings.map((rating) => rating.pick_id)
    assert.ok(kept.length >= 1 && kept.length < 8, `kept ${kept.length}`)
    assert.deepEqual(kept, ids.slice(-kept.length).reverse())
    assert.equal(answer.alternatives.length, 100)
    // The tool's answer carries no pending list, and it stays within the limit too.
    const fromTool = (await f.execute()).content
    assert.equal("pending_ratings" in JSON.parse(fromTool), false)
    assert.ok(Buffer.byteLength(fromTool) <= 65536)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("no endpoint at setup even when opencode-agy-client is listed", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.deepEqual(await listEndpoints(f.root), [])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("plugin.list empty during setup, populated later: the first top-level AGY prompt starts the endpoint", async (t) => {
  withoutAgyEnv(t)
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestrator-late-list-")))
  t.after(() => rm(root, { recursive: true }))
  await preference(root, true)
  const plugin = await load()
  const installed = { id: "opencode-agy-client", source: { type: "package", version: "0.9.0" } }
  // OpenCode lists no plugins while setup runs; the list fills in afterwards.
  let setupDone = false
  const entries = []
  const h = host(root, { state_dir: join(root, "state") }, undefined, { ...orchestrated(root,
    { session: { instructions: noteEntries(entries) } }), plugin: { list: async () => setupDone ? [installed] : [] } })
  const cleanup = await plugin.setup(h.ctx)
  setupDone = true
  try {
    await h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    await endpointOf(root)
    const put = entries.filter(([name]) => name === "put").at(-1)
    assert.ok(put[1].value.includes("Smart Router command"), put[1].value)
  } finally { await cleanup?.() }
})

test("a failed start is retried on the next prompt", async (t) => {
  withoutAgyEnv(t)
  const root = await realpath(await mkdtemp(join(tmpdir(), "orchestrator-retry-")))
  t.after(() => rm(root, { recursive: true }))
  await preference(root, true)
  // A file where the state folder belongs: the first start fails and resolves null.
  const state = join(root, "state")
  await writeFile(state, "")
  const plugin = await load()
  const entries = []
  const h = host(root, { state_dir: state }, undefined, orchestrated(root, { session: { instructions: noteEntries(entries) } }))
  const cleanup = await plugin.setup(h.ctx)
  try {
    await h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    assert.ok(entries.every(([, input]) => !String(input.value).includes("Smart Router command")), JSON.stringify(entries))
    await rm(state)
    await h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    await endpointOf(root)
    assert.ok(entries.at(-1)[1].value.includes("Smart Router command"), JSON.stringify(entries))
  } finally { await cleanup?.() }
})

test("concurrent prompts start one endpoint", async (t) => {
  withoutAgyEnv(t)
  const f = await pickFixture(undefined, (root) => orchestrated(root))
  try {
    await Promise.all([1, 2, 3, 4].map((n) => f.h.hooks.get("prompt")({ sessionID: `ses_${n}`, prompt: { text: "hi" } })))
    assert.equal((await listEndpoints(f.root)).length, 1)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

// --- Task 5: unconditional endpoint start, live policy notes, move cache reset and auto-continue ---

const gitInit = (cwd) => {
  execFileSync("git", ["init", "-q"], { cwd })
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty",
    "-m", "base"], { cwd })
}
const putsOf = (entries) => entries.filter(([name]) => name === "put")

test("a top-level AGY prompt starts the endpoint with Smart Router off, and gets the bridge note", async (t) => {
  withoutAgyEnv(t)
  for (const [name, setup] of [["off", (root) => preference(root, false)],
    ["unonboarded", (root) => rm(join(root, ".vibe-workflow"), { recursive: true, force: true })]]) {
    const entries = []
    const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { session: { instructions: noteEntries(entries) } }))
    try {
      await setup(f.root)
      await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
      await endpointOf(f.root)
      const launcher = join(f.root, "state", "orchestrator", "vibe-select")
      const value = putsOf(entries).at(-1)[1].value
      assert.ok(value.includes(FRONTEND_CONTEXT), `${name}: ${value}`)
      assert.ok(value.includes(bridgeNote(launcher, { routerOn: false, onboarded: name === "off" })), `${name}: ${value}`)
      assert.ok(!value.includes("Smart Router command"), `${name}: ${value}`)
    } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
  }
})

test("an AGY child prompt with Smart Router off starts nothing and gets no bridge note", async (t) => {
  withoutAgyEnv(t)
  const entries = []
  const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { session: {
    get: async (input) => agySession(root, input.sessionID === "ses_child" ? { parentID: "ses_parent" } : {})(input),
    instructions: noteEntries(entries) } }))
  try {
    await preference(f.root, false)
    await f.h.hooks.get("prompt")({ sessionID: "ses_child", prompt: { text: "hi" } })
    assert.deepEqual(await listEndpoints(f.root), [], "a child prompt started the endpoint")
    const value = putsOf(entries).at(-1)[1].value
    assert.ok(value.includes(FRONTEND_CONTEXT), value)
    assert.ok(!value.includes(join(f.root, "state")), value)
    assert.ok(!value.includes("Smart Router"), value)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a top-level AGY prompt reads its session once, and the primary-checkout note reuses that read", async (t) => {
  withoutAgyEnv(t)
  const entries = []
  const reads = []
  const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { session: {
    instructions: noteEntries(entries),
    get: async (input) => { reads.push(input.sessionID); return agySession(root)(input) },
  } }))
  try {
    gitInit(f.root)
    await preference(f.root, JSON.stringify({ version: 1, features: [{ smart_router: { enabled: true } },
      { git_workflow: { enabled: true } }] }))
    reads.length = 0
    await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    assert.deepEqual(reads, ["ses_top"])
    assert.match(putsOf(entries).at(-1)[1].value, /^vibe-workflow: this session is in the primary checkout \(/)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("without opencode-agy-client no endpoint starts, and a top-level AGY session still gets the bridge and workflow notes", async (t) => {
  withoutAgyEnv(t)
  const entries = []
  const f = await fixture(echo, listed(info()), (root) => ({ ...orchestrated(root, { session: { instructions: noteEntries(entries) } }),
    plugin: { list: async () => [] } }))
  try {
    await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.deepEqual(await listEndpoints(f.root), [], "an endpoint started without the AGY client")
    const value = putsOf(entries).at(-1)[1].value
    assert.ok(value.includes(FRONTEND_CONTEXT), value)
    assert.ok(value.includes(bridgeNote(null, { routerOn: false, onboarded: true })), value)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("the onboard and council routes answer a top-level AGY session and refuse child and non-AGY sessions", async (t) => {
  withoutAgyEnv(t)
  const sessions = { ses_denied: { permissions: [{ action: "edit", resource: "*", effect: "deny" }] },
    ses_child: { parentID: "ses_parent" }, ses_openai: { model: { providerID: "openai", id: "gpt-x" } } }
  const f = await fixture(picking(), listed(info(), otherModel), (root) => orchestrated(root, {
    permission: { assert: async () => {} },
    session: { get: async ({ sessionID }) => agySession(root, sessions[sessionID])({ sessionID }) } }))
  try {
    gitInit(f.root)
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ state: "checked", seats: [{ provider: "openai", id: "gpt-x",
      status: "ok", paid_overflow: "blocked" }], admission: false, reservation: false, spend_permit: false }))
    const info = await startedEndpoint(f)
    const inspected = await ask(info, "onboard", "ses_test", { v: 1, op: "inspect", feature: "git_workflow" })
    assert.equal(inspected.status, 200)
    assert.equal(typeof JSON.parse(inspected.body).state, "string", inspected.body)
    const preview = await ask(info, "onboard", "ses_test", { v: 1, op: "preview", enabled: false })
    assert.equal(preview.status, 200)
    const previewed = JSON.parse(preview.body)
    assert.equal(previewed.state, "preview")
    const denied = JSON.parse((await ask(info, "onboard", "ses_denied", { v: 1, op: "apply", enabled: false,
      expected_snapshot: previewed.snapshot })).body)
    assert.deepEqual([denied.state, denied.reason], ["blocked", "project_permission_denied"])
    const saved = await ask(info, "onboard", "ses_test", { v: 1, op: "apply", enabled: false, expected_snapshot: previewed.snapshot })
    assert.equal(saved.status, 200)
    assert.notEqual(JSON.parse(saved.body).state, "blocked", saved.body)
    assert.match(await readFile(join(f.root, ".vibe-workflow", "settings.json"), "utf8"), /"enabled":\s*false/)
    const seated = await ask(info, "council", "ses_test", { v: 1, seats: [{ seat: "Reviewer", model: "openai/gpt-x", variant: null }] })
    assert.equal(seated.status, 200)
    assert.equal(JSON.parse(seated.body).ready, true)
    for (const [route, body] of [["onboard", { v: 1, op: "preview" }], ["council", { v: 1, seats: [{ seat: "Reviewer",
      model: "openai/gpt-x", variant: null }] }]]) {
      for (const sessionID of ["ses_child", "ses_openai"]) {
        const refused = await ask(info, route, sessionID, body)
        assert.equal(refused.status, 403, `${route} ${sessionID}`)
      }
    }
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

// OpenCode 2.6.3 leaves session.model unset on a session that runs the configured default model; the endpoint must still
// see it as AGY.
test("a default-model AGY session with no session.model reaches the endpoint's onboard and council routes", async (t) => {
  withoutAgyEnv(t)
  const f = await fixture(picking(), listed(info(), otherModel), (root) => orchestrated(root, {
    model: { list: async () => listed(info(), otherModel),
      default: async () => ({ location: { directory: root }, data: { providerID: "agy-client", id: "gemini-4-hydrogen" } }) },
    session: { get: async ({ sessionID }) => ({ ...(await agySession(root)({ sessionID })), model: undefined }) } }))
  try {
    gitInit(f.root)
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ state: "checked", seats: [{ provider: "openai", id: "gpt-x",
      status: "ok", paid_overflow: "blocked" }], admission: false, reservation: false, spend_permit: false }))
    const info = await startedEndpoint(f)
    const inspected = await ask(info, "onboard", "ses_test", { v: 1, op: "inspect", feature: "git_workflow" })
    assert.equal(inspected.status, 200, inspected.body)
    const seated = await ask(info, "council", "ses_test", { v: 1, seats: [{ seat: "Reviewer", model: "openai/gpt-x", variant: null }] })
    assert.equal(seated.status, 200, seated.body)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("an agent's deny in its OpenCode 2.6.3 envelope refuses the onboard apply", async (t) => {
  withoutAgyEnv(t)
  const f = await fixture(picking(), listed(info(), otherModel), (root) => orchestrated(root, {
    permission: { assert: async () => {} },
    agent: { get: async () => ({ location: { directory: root }, data: { permissions: [{ action: "edit", resource: "*", effect: "deny" }] } }) },
    session: { get: async ({ sessionID }) => agySession(root, sessionID === "ses_envelope" ? { agent: "reviewer" } : {})({ sessionID }) } }))
  try {
    gitInit(f.root)
    await writeFile(join(f.root, "answer.json"), JSON.stringify({ state: "checked", seats: [], admission: false, reservation: false, spend_permit: false }))
    const info = await startedEndpoint(f)
    const preview = JSON.parse((await ask(info, "onboard", "ses_test", { v: 1, op: "preview", enabled: false })).body)
    assert.equal(preview.state, "preview")
    const denied = JSON.parse((await ask(info, "onboard", "ses_envelope", { v: 1, op: "apply", enabled: false,
      expected_snapshot: preview.snapshot })).body)
    assert.deepEqual([denied.state, denied.reason], ["blocked", "project_permission_denied"])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("changing the project settings updates the AGY notes on the next prompt", async (t) => {
  withoutAgyEnv(t)
  const entries = []
  const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { session: { instructions: noteEntries(entries),
    get: async (input) => agySession(root, input.sessionID === "ses_child" ? { parentID: "ses_parent" } : {})(input) } }))
  try {
    gitInit(f.root)
    await preference(f.root, JSON.stringify({ version: 1, features: [{ smart_router: { enabled: true } },
      { git_workflow: { enabled: true, agent_merge: true, worktree_cleanup: true } }, { security_review: { enabled: true } },
      { creative_tim_ui: { enabled: true } }] }))
    await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    const on = putsOf(entries).at(-1)[1].value
    assert.ok(on.includes("Merge: merge [READY] PRs whose evidence is current"), on)
    assert.ok(on.includes("Cleanup: before [READY]"), on)
    assert.ok(on.includes("Security: run vibe-security-review's ship check"), on)
    assert.ok(on.includes("vibe-workflow: Load creative-tim-ui before designing"), on)
    await preference(f.root, JSON.stringify({ version: 1, features: [{ smart_router: { enabled: true } },
      { git_workflow: { enabled: true, agent_merge: false, worktree_cleanup: false } }, { security_review: { enabled: false } },
      { creative_tim_ui: { enabled: false } }] }))
    await f.h.hooks.get("prompt")({ sessionID: "ses_top", prompt: { text: "hi" } })
    const off = putsOf(entries).at(-1)[1].value
    assert.ok(off.includes("Merge off. Stop at [READY]"), off)
    assert.ok(off.includes("Cleanup off. Keep the worktree after merge."), off)
    assert.ok(!off.includes("Security: run vibe-security-review's ship check"), off)
    assert.ok(!off.includes("vibe-workflow: Load creative-tim-ui before designing"), off)
    // A child CLI subagent gets the negative-only built-in-subagent guard, never LAUNCH_ONLY or coordinator policy.
    await f.h.hooks.get("prompt")({ sessionID: "ses_child", prompt: { text: "hi" } })
    const child = putsOf(entries).at(-1)[1].value
    assert.ok(child.includes("vibe-workflow: Never use your built-in subagent."), child)
    assert.ok(!child.includes("Launch subagents only"), child)
    assert.ok(!child.includes("Project policy"), child)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("session.moved clears the note cache, so the primary checkout's note is written again on return", async (t) => {
  withoutAgyEnv(t)
  const events = feed()
  const entries = []
  let where = ""
  const f = await fixture(echo, listed(info()), (root) => {
    where = root
    return orchestrated(root, { event: { subscribe: events.subscribe }, session: { instructions: noteEntries(entries),
      get: async ({ sessionID }) => agySession(root, { location: { directory: where } })({ sessionID }) } })
  })
  try {
    gitInit(f.root)
    await preference(f.root, JSON.stringify({ version: 1, features: [{ smart_router: { enabled: true } },
      { git_workflow: { enabled: true } }] }))
    const primaryNotes = () => putsOf(entries).filter(([, input]) => input.value.includes("this session is in the primary checkout")).length
    await f.h.hooks.get("prompt")({ sessionID: "ses_moved", prompt: { text: "hi" } })
    assert.equal(primaryNotes(), 1)
    const worktree = join(f.root, "wt")
    await mkdir(worktree)
    where = worktree
    events.push({ type: "session.moved", data: { sessionID: "ses_moved", location: { directory: worktree } } })
    await pause(50)
    await f.h.hooks.get("prompt")({ sessionID: "ses_moved", prompt: { text: "hi" } })
    where = f.root
    events.push({ type: "session.moved", data: { sessionID: "ses_moved", location: { directory: f.root } } })
    await pause(50)
    await f.h.hooks.get("prompt")({ sessionID: "ses_moved", prompt: { text: "hi" } })
    assert.equal(primaryNotes(), 2)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a session moved here after its session move turn gets one auto-continue on this copy", async (t) => {
  withoutAgyEnv(t)
  const events = feed()
  const sent = []
  // The move call names this copy's folder, as the host records it.
  const turn = (root) => [{ type: "user", id: "msg_user" }, { type: "assistant", id: "msg_move", model: { providerID: "agy-client", id: "gemini-4-neon" },
    parts: [{ type: "tool", id: "prt_move", name: "session move", executed: true, state: { status: "completed", input: { directory: root } } }] }]
  const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { event: { subscribe: events.subscribe },
    session: { get: agySession(root), context: async () => turn(root), synthetic: async (input) => { sent.push(input) } } }))
  try {
    events.push({ type: "session.moved", data: { sessionID: "ses_auto", location: { directory: f.root } } })
    events.push({ type: "session.moved", data: { sessionID: "ses_elsewhere", location: { directory: join(f.root, "elsewhere") } } })
    for (let i = 0; i < 100 && sent.length < 1; i += 1) await pause(20)
    events.push({ type: "session.execution.succeeded", data: { sessionID: "ses_auto" } })
    await pause(400)
    assert.equal(sent.length, 1, JSON.stringify(sent))
    assert.deepEqual(sent[0], { sessionID: "ses_auto", text: `[Session moved to ${f.root}. Continue from where you left off.]`,
      description: "vibe-workflow session move continue", delivery: "queue", resume: true })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

// A one-shot latch: `promise` resolves once `open()` runs.
function latch() {
  let open
  const promise = new Promise((resolve) => { open = resolve })
  return { promise, open }
}

test("a session move that lands during setup keeps the notes its early refresh writes, before the resume turn", async (t) => {
  withoutAgyEnv(t)
  const events = feed()
  const timeline = []
  const reached = latch()
  const release = latch()
  let held = true
  let root = ""
  const turn = (dir) => [{ type: "user", id: "msg_user" }, { type: "assistant", id: "msg_move", model: { providerID: "agy-client", id: "gemini-4-neon" },
    parts: [{ type: "tool", id: "prt_move", name: "session move", executed: true, state: { status: "completed", input: { directory: dir } } }] }]
  // Holds the first tool registration: it runs after the move subscription and before the git and notes readers exist.
  const opening = fixture(echo, listed(info()), (dir) => {
    root = dir
    return orchestrated(dir, { event: { subscribe: events.subscribe },
      session: { instructions: noteEntries(timeline), get: agySession(dir), context: async () => turn(dir),
        synthetic: async (input) => { timeline.push(["synthetic", input]) } },
      tool: { transform: async (callback) => {
        if (held) { held = false; reached.open(); await release.promise }
        callback({ add: () => {} })
      } } })
  })
  // Bounded generously: fixture() copies and imports the plugin before setup runs, which can be slow under a parallel run.
  const reachedInTime = await new Promise((resolve) => {
    const timer = setTimeout(resolve, 30000, false)
    reached.promise.then(() => { clearTimeout(timer); resolve(true) })
  })
  assert.ok(reachedInTime, "setup reached the held registration")
  events.push({ type: "session.moved", data: { sessionID: "ses_setup", location: { directory: root } } })
  events.push({ type: "session.execution.succeeded", data: { sessionID: "ses_setup" } })
  // Longer than the settle window, so the resume's notes refresh runs while setup is still held.
  await pause(400)
  release.open()
  const f = await opening
  try {
    for (let i = 0; i < 100 && !timeline.some(([name]) => name === "synthetic"); i += 1) await pause(20)
    const at = timeline.findIndex(([name]) => name === "synthetic")
    assert.notEqual(at, -1, JSON.stringify(timeline))
    const before = timeline.slice(0, at)
    assert.ok(before.some(([name, input]) => name === "put" && input.value.includes(FRONTEND_CONTEXT)), JSON.stringify(before))
    assert.ok(!before.some(([name]) => name === "remove"), "the early refresh wiped the notes")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a prompt reads its session once when the session reports no location", async (t) => {
  withoutAgyEnv(t)
  const gets = []
  const entries = []
  const f = await fixture(echo, listed(info()), (root) => orchestrated(root, { session: {
    instructions: noteEntries(entries),
    get: async ({ sessionID }) => { gets.push(sessionID); return { id: sessionID, agent: "build", model: AGY_MODEL } },
  } }))
  try {
    gitInit(f.root)
    await preference(f.root, JSON.stringify({ version: 1, features: [{ smart_router: { enabled: true } }, { git_workflow: { enabled: true } }] }))
    gets.length = 0
    await f.h.hooks.get("prompt")({ sessionID: "ses_nolocation", prompt: { text: "hi" } })
    assert.equal(putsOf(entries).length, 1, "the prompt still writes its notes")
    assert.deepEqual(gets, ["ses_nolocation"])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

// The headless RPC: registered at setup when the host has rpc.register, and the launcher is installed for every account.
const HEADLESS_PICK = `import json, sys
if "--feedback" in sys.argv:
    json.load(sys.stdin)
    print(json.dumps({"state": "recorded"}))
else:
    request = json.load(sys.stdin)
    print(json.dumps({"state": "selected", "route": {"provider": "openai", "model": "gpt-x", "effort": "high",
        "catalog_id": {"key": "gpt-x", "creator": "openai", "family": "gpt"}}, "alternatives": [], "size_group": "short",
        "admission": False, "reservation": False, "spend_permit": False, "argv": sys.argv[1:],
        "providers": [entry["provider"] for entry in request["models"]]}))
`

test("setup registers the headless RPC when the host has rpc.register, and loads without it", async () => {
  const registered = []
  const rpc = { register: async (definition, handlers) => { registered.push({ definition, handlers }) } }
  const f = await fixture(HEADLESS_PICK, listed(info()), { rpc })
  try {
    assert.equal(registered.length, 1)
    assert.equal(registered[0].definition.id, "vibe-workflow")
    assert.deepEqual(Object.keys(registered[0].definition.methods), ["select", "rate"])
    assert.deepEqual(Object.keys(registered[0].handlers), ["select", "rate"])
    assert.equal(registered[0].definition.methods.select.input.properties.request.properties.work_kind.type, "string")
    // OpenCode 2.6.7 imports a plain JSON Schema with patterns refused, and a plugin cannot change that: any of these
    // keywords makes every call fail with rpc.invalid_input. The handlers check those rules themselves.
    const refused = new Set(["pattern", "patternProperties", "if", "not", "contains", "dependentRequired",
      "dependentSchemas", "unevaluatedItems", "unevaluatedProperties", "$dynamicRef"])
    const found = []
    const walk = (node, path) => {
      if (Array.isArray(node)) return node.forEach((item, index) => walk(item, `${path}[${index}]`))
      if (node === null || typeof node !== "object") return
      for (const [key, value] of Object.entries(node)) {
        if (refused.has(key) && !path.endsWith(".properties")) found.push(`${path}.${key}`)
        walk(value, `${path}.${key}`)
      }
    }
    walk(registered[0].definition, "definition")
    assert.deepEqual(found, [])
    assert.deepEqual([...f.h.tools.keys()], ["subagent", "smart_router_select", "smart_router_feedback",
      "vibe_workflow_onboard", "vibe_council_roster"])
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
  const bare = await fixture(HEADLESS_PICK, listed(info()))
  try {
    assert.ok(bare.h.tools.has("smart_router_select"))
  } finally { await bare.cleanup?.(); await rm(bare.root, { recursive: true }) }
})

test("the launcher is installed at setup with no CLI-provider plugin listed", async () => {
  const f = await fixture(HEADLESS_PICK, listed(info()), { plugin: { list: async () => [] } })
  try {
    const launcher = join(f.root, "state", "orchestrator", "vibe-select")
    assert.equal((await readFile(launcher, "utf8")), await readFile(new URL("../../scripts/vibe-select.py", import.meta.url), "utf8"))
    assert.equal((await stat(launcher)).mode & 0o7777, 0o700)
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a headless select runs the runner with --headless over routable models only, and the pick is rateable", async () => {
  const registered = []
  const storage = memoryStorage()
  const other = [info({ id: "vendor/z", modelID: "vendor/z", providerID: "openrouter" }),
    info({ id: "mistral-large", modelID: "mistral-large", providerID: "mistral" })]
  const f = await fixture(HEADLESS_PICK, listed(info(), ...other),
    { storage, rpc: { register: async (definition, handlers) => { registered.push(handlers) } } })
  try {
    const gate = join(f.root, "state", "headless.json")
    await writeFile(gate, JSON.stringify({ v: 1, enabled: true, paid_tiers: false }))
    await chmod(gate, 0o600)
    const request = { v: 2, work_kind: "implementation", task }
    const answer = JSON.parse((await registered[0].select({ request }, { signal: new AbortController().signal })).answer)
    assert.equal(answer.state, "selected")
    assert.deepEqual(answer.argv.slice(-1), ["--headless"])
    assert.deepEqual(answer.providers, ["openai"])
    assert.equal(answer.route.model_ref, "openai/gpt-x#high")
    assert.match(answer.pick_id, /^[0-9a-f]{16}$/)
    assert.deepEqual([...storage.entries.keys()].filter((key) => key.startsWith("headless-pick/")), [`headless-pick/${answer.pick_id}`])
    assert.deepEqual(storedKeys(storage), [])
    const rated = await registered[0].rate({ request: { pick_id: answer.pick_id, model_ref: "openai/gpt-x#high", rating: 4 } },
      { signal: new AbortController().signal })
    assert.deepEqual(JSON.parse(rated.answer), { state: "recorded" })
    // The bucket pick is consumed by its rating: a second rating finds nothing.
    assert.deepEqual(JSON.parse((await registered[0].rate({ request: { pick_id: answer.pick_id,
      model_ref: "openai/gpt-x#high", rating: 4 } }, { signal: new AbortController().signal })).answer),
    { state: "ignored", reason: "unknown_pick" })
    assert.deepEqual([...storage.entries.keys()].filter((key) => key.startsWith("headless-pick/")), [])
    // An id that is not a pick id never reaches storage.
    assert.deepEqual(JSON.parse((await registered[0].rate({ request: { pick_id: `pick/${answer.pick_id}`,
      model_ref: "openai/gpt-x#high", rating: 4 } }, { signal: new AbortController().signal })).answer),
    { state: "refused", reason: "invalid_request" })
    // A program names an area of its own, but only one that is safe in a file name.
    const inArea = async (area) => JSON.parse((await registered[0].select({ request: { ...request, area } },
      { signal: new AbortController().signal })).answer)
    assert.equal((await inArea("page-build")).state, "selected")
    for (const area of ["Page/Build", "../x", ""]) {
      assert.deepEqual(await inArea(area), { state: "refused", reason: "invalid_request" })
    }
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("interactive and headless picks never cross over, in either direction", async () => {
  const registered = []
  const storage = memoryStorage()
  const f = await fixture(HEADLESS_PICK, listed(info()),
    { storage, rpc: { register: async (definition, handlers) => { registered.push(handlers) } } })
  try {
    const gate = join(f.root, "state", "headless.json")
    await writeFile(gate, JSON.stringify({ v: 1, enabled: true, paid_tiers: false }))
    await chmod(gate, 0o600)
    const signal = new AbortController().signal
    const headless = async (method, input) => JSON.parse((await registered[0][method](input, { signal })).answer)
    // Interactive pick, stored by index.js under pick/, rated through the headless rate.
    const interactive = JSON.parse((await f.execute()).content).pick_id
    assert.deepEqual(storedKeys(storage), [`pick/${interactive}`])
    const card = { model_ref: "openai/gpt-x#high", rating: 4 }
    for (const extra of [{}, { session_id: "ses_test" }]) {
      assert.deepEqual(await headless("rate", { request: { pick_id: interactive, ...card }, ...extra }),
        { state: "ignored", reason: "unknown_pick" })
    }
    // Headless pick rated through the interactive feedback tool.
    const bucket = (await headless("select", { request: { v: 2, work_kind: "implementation", task } })).pick_id
    assert.match(bucket, /^[0-9a-f]{16}$/)
    assert.deepEqual(await rate(f, { pick_id: bucket, ...card }), { state: "ignored", reason: "unknown_pick" })
    assert.deepEqual(await headless("rate", { request: { pick_id: bucket, ...card } }), { state: "recorded" })
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})

test("a headless paid pass needs a settled AGY status: a failed read keeps it shut, a real sign-out does not", async (t) => {
  withoutAgyEnv(t)
  const script = `import json, sys
request = json.load(sys.stdin)
open("runs.log", "a").write(" ".join(sys.argv[1:]) + "\\n")
if "api" in sys.argv:
    print(json.dumps({"state": "selected", "route": {"provider": "anthropic", "model": "claude-api-x", "effort": "high",
        "catalog_id": {"key": "claude-api-x", "creator": "anthropic", "family": "claude"}}, "alternatives": [],
        "size_group": "short", "admission": False, "reservation": False, "spend_permit": False}))
else:
    print(json.dumps({"state": "no_selection", "reason": "no_eligible_route", "route": None, "paid_eligible": True,
        "admission": False, "reservation": False, "spend_permit": False}))
`
  const models = listed(info(), info({ id: "claude-api-x", modelID: "claude-api-x", providerID: "anthropic" }))
  const thrown = { ...agyHost("available"), integration: { connection: {
    active: async () => { throw new Error("host down") }, resolve: async () => ({}) } } }
  for (const [name, host, paid] of [["a failed status read", thrown, false], ["a real sign-out", agyHost("signed_out"), true]]) {
    const registered = []
    const f = await fixture(script, models, { ...host, rpc: { register: async (definition, handlers) => { registered.push(handlers) } } })
    try {
      const gate = join(f.root, "state", "headless.json")
      await writeFile(gate, JSON.stringify({ v: 1, enabled: true, paid_tiers: true }))
      await chmod(gate, 0o600)
      const answer = JSON.parse((await registered[0].select({ request: { v: 2, work_kind: "implementation", task } },
        { signal: new AbortController().signal })).answer)
      const runs = (await readFile(join(f.root, "runs.log"), "utf8")).trim().split("\n")
      assert.equal(runs.some((line) => line.includes("--metered")), paid, name)
      assert.equal(answer.state, paid ? "selected" : "no_selection", name)
    } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
  }
})

test("a headless select lists api models before a long aggregator list reaches the 512 cap", async () => {
  const registered = []
  const aggregator = Array.from({ length: 600 }, (_, index) =>
    info({ id: `vendor/m-${index}`, modelID: `vendor/m-${index}`, providerID: "openrouter" }))
  const apiModel = info({ id: "claude-api-x", modelID: "claude-api-x", providerID: "anthropic" })
  const script = `import json, sys
request = json.load(sys.stdin)
common = {"admission": False, "reservation": False, "spend_permit": False, "argv": sys.argv[1:],
    "providers": [entry["provider"] for entry in request["models"]]}
if "api" in sys.argv:
    print(json.dumps({"state": "selected", "route": {"provider": "anthropic", "model": "claude-api-x", "effort": "high",
        "catalog_id": {"key": "claude-api-x", "creator": "anthropic", "family": "claude"}}, "alternatives": [],
        "size_group": "short", **common}))
else:
    print(json.dumps({"state": "no_selection", "reason": "no_eligible_route", "route": None, "paid_eligible": True, **common}))
`
  const f = await fixture(script, listed(...aggregator, info(), apiModel),
    { storage: memoryStorage(), rpc: { register: async (definition, handlers) => { registered.push(handlers) } } })
  try {
    const gate = join(f.root, "state", "headless.json")
    await writeFile(gate, JSON.stringify({ v: 1, enabled: true, paid_tiers: true }))
    await chmod(gate, 0o600)
    const answer = JSON.parse((await registered[0].select({ request: { v: 2, work_kind: "implementation", task } },
      { signal: new AbortController().signal })).answer)
    assert.deepEqual(answer.argv.slice(-3), ["--headless", "--metered", "api"])
    assert.ok(answer.providers.includes("anthropic"), "the api model was cut by the cap")
  } finally { await f.cleanup?.(); await rm(f.root, { recursive: true }) }
})
