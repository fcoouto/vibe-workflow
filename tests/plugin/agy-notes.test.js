import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ENTRY_KEY, SUBAGENT_GUARD, agyWorkflowNotes, bridgeNote, canEdit, createAgyNotes, routerNote } from "../../src/agy-notes.js"
import { cliProvider } from "../../src/cli-providers.js"
const AGY_CLI = cliProvider("agy-client")
import { primaryCheckoutNote } from "../../src/primary-checkout-note.js"
import { CREATIVE_TIM_FOUNDATION, CREATIVE_TIM_REVIEW, FRONTEND_CONTEXT } from "../../src/skill-advice.js"

const AGY = { id: "gemini-4-neon", providerID: "agy-client" }
const OPENAI = { id: "gpt-x", providerID: "openai" }
const session = (over = {}) => ({ id: "ses_1", agent: "build", model: AGY, permissions: [], ...over })
const rule = (effect, resource = "*", action = "edit") => ({ action, resource, effect })
const prompt = { text: "hi" }
const puts = (h) => h.calls.filter(([name]) => name === "put").map(([, input]) => input)
const names = (h) => h.calls.map(([name]) => name)

// A fake host. `info` merges into every session the host reports; `agents` maps agent IDs to agents. Entry calls
// are recorded in `calls`, and each notesFor input in `seen`.
// `defaultModel` is what ctx.model.default answers, in the OpenCode 2.6.3 `{ location, data }` envelope when given so.
function harness({ info = {}, agents = {}, notes = ["<note1>", "<note2>"], getSession, agentGet, put, remove,
  instructions = true, deadlineMs, ownDirectory, defaultModel } = {}) {
  const calls = []
  const seen = []
  const entry = {
    put: put ?? (async (input) => { calls.push(["put", input]) }),
    remove: remove ?? (async (input) => { calls.push(["remove", input]) }),
  }
  const ctx = {
    session: {
      get: getSession ?? (async ({ sessionID }) => session({ id: sessionID, ...info })),
      ...(instructions && { instructions: { entry } }),
    },
    agent: { get: agentGet ?? (async ({ agentID }) => agents[agentID]) },
    ...(defaultModel !== undefined && { model: { default: async () => defaultModel } }),
    ...(ownDirectory !== undefined && { location: { directory: ownDirectory } }),
  }
  const agy = createAgyNotes(ctx, { deadlineMs, notesFor: async (input) => {
    seen.push(input)
    return typeof notes === "function" ? notes(input) : notes
  } })
  return { agy, calls, seen }
}

test("the entry key is fixed", () => {
  assert.equal(ENTRY_KEY, "vibe-workflow.notes")
})

test("puts one entry for an agy-client session", async () => {
  const h = harness()
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [["put", { sessionID: "ses_1", key: ENTRY_KEY, value: "<note1>\n\n<note2>" }]])
  assert.deepEqual(h.seen, [{ sessionID: "ses_1", agentID: "build", canEdit: true, topLevel: true, cli: AGY_CLI, directory: null, parentID: null }])
})

test("notesFor receives topLevel true without parentID and false with one", async () => {
  const top = harness()
  await top.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(top.seen[0].topLevel, true)
  const child = harness({ info: { parentID: "ses_0" } })
  await child.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(child.seen[0].topLevel, false)
})

test("a null session with an agy-client prompt model gives topLevel false", async () => {
  const h = harness({ getSession: async () => null })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt: { text: "hi", model: AGY } })
  assert.deepEqual(h.seen, [{ sessionID: "ses_1", agentID: undefined, canEdit: true, topLevel: false, cli: AGY_CLI, directory: null, parentID: null }])
})

test("close stops later prompts from reaching the host", async () => {
  const h = harness()
  h.agy.close()
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.seen, [])
})

test("close during a prompt stops its write", async () => {
  let h
  h = harness({ notes: () => { h.agy.close(); return ["<note>"] } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(h.seen.length, 1)
  assert.deepEqual(h.calls, [])
})

test("routerNote names the launcher path, model authorization, and Council roster rule", () => {
  assert.equal(routerNote("/state/orchestrator/vibe-select"), "vibe-workflow: Smart Router is on. Before you delegate, " +
    "load the smart-router skill and follow it. Your human partner asks you to set `subagent`'s `model` and variant; " +
    "use the checked Council roster for Council seats. Launch subagents only with OpenCode's subagent tool, never your built-in " +
    "subagent. Smart Router command: /state/orchestrator/vibe-select")
  assert.equal(SUBAGENT_GUARD, "vibe-workflow: Never use your built-in subagent.")
})

test("uses the prompt's model when the prompt sets one", async () => {
  const h = harness({ info: { model: OPENAI } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt: { text: "hi", model: AGY } })
  assert.deepEqual(names(h), ["put"])
})

test("a non-AGY prompt model removes the entry even on an AGY session", async () => {
  const h = harness({ info: { model: AGY } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt: { text: "hi", model: OPENAI } })
  assert.deepEqual(h.calls, [["remove", { sessionID: "ses_1", key: ENTRY_KEY }]])
})

test("prompt model with no session info still puts the entry", async () => {
  const h = harness({ getSession: async () => null })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt: { text: "hi", model: AGY } })
  assert.deepEqual(names(h), ["put"])
  assert.deepEqual(h.seen, [{ sessionID: "ses_1", agentID: undefined, canEdit: true, topLevel: false, cli: AGY_CLI, directory: null, parentID: null }])
})

test("uses the session's model when the prompt has none", async () => {
  const h = harness({ info: { model: AGY } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(names(h), ["put"])
})

test("removes the entry on a non-AGY prompt", async () => {
  const h = harness({ info: { model: OPENAI } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [["remove", { sessionID: "ses_1", key: ENTRY_KEY }]])
  assert.deepEqual(h.seen, [])
})

test("removes the entry when no note applies", async () => {
  const h = harness({ notes: [] })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [["remove", { sessionID: "ses_1", key: ENTRY_KEY }]])
})

test("removes the entry it put once the notes go empty", async () => {
  let current = ["<note1>"]
  const h = harness({ notes: () => current })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  current = []
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(names(h), ["put", "remove"])
})

test("does not repeat a remove on repeated non-AGY prompts", async () => {
  const h = harness({ info: { model: OPENAI } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(names(h), ["remove"])
})

test("canEdit: a full edit deny, or a full deny on every action, stops the notes", () => {
  assert.equal(canEdit([rule("deny")]), false)
  assert.equal(canEdit([rule("deny", "*", "*")]), false)
})

test("canEdit: a later full allow wins over an earlier deny, and a later full deny over an allow", () => {
  assert.equal(canEdit([rule("deny"), rule("allow")]), true)
  assert.equal(canEdit([rule("allow"), rule("deny")]), false)
})

test("canEdit: a deny on a narrower resource or another action does not decide", () => {
  assert.equal(canEdit([rule("deny", "*.md")]), true)
  assert.equal(canEdit([rule("deny", "*", "write")]), true)
})

test("canEdit: ask and no rules both count as can edit", () => {
  assert.equal(canEdit([rule("ask")]), true)
  assert.equal(canEdit([]), true)
  assert.equal(canEdit(undefined), true)
})

test("the agent's rules come before the session's, and the last matching rule wins", async () => {
  const agentDenies = harness({ agents: { build: { permissions: [rule("deny")] } }, info: { permissions: [rule("allow")] } })
  await agentDenies.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(agentDenies.seen[0].canEdit, true)
  const sessionDenies = harness({ agents: { build: { permissions: [rule("allow")] } }, info: { permissions: [rule("deny")] } })
  await sessionDenies.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(sessionDenies.seen[0].canEdit, false)
})

// OpenCode 2.6.3 leaves session.model unset on a session that runs the configured default model.
test("a session with no session.model takes its provider from the default model and writes its notes on AGY", async () => {
  const h = harness({ info: { model: undefined }, defaultModel: { location: { directory: "/p" }, data: { providerID: AGY.providerID, id: "gemini-4-hydrogen" } } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(names(h), ["put"])
  assert.equal(h.seen.length, 1)
})

test("a session with no session.model on a non-AGY default model removes the entry", async () => {
  const h = harness({ info: { model: undefined }, defaultModel: { data: { providerID: OPENAI.providerID, id: OPENAI.id } } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [["remove", { sessionID: "ses_1", key: ENTRY_KEY }]])
  assert.deepEqual(h.seen, [])
})

test("a missing session never falls back to the default model, and removes its entry", async () => {
  const h = harness({ getSession: async () => null, defaultModel: { data: { providerID: AGY.providerID, id: "gemini-4-hydrogen" } } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(names(h), ["remove"])
  assert.deepEqual(h.seen, [])
})

test("an agent's deny in the OpenCode 2.6.3 envelope turns the edit note off", async () => {
  const h = harness({ info: { model: undefined, agent: "build" },
    agents: { build: { location: { directory: "/p" }, data: { permissions: [rule("deny")] } } },
    defaultModel: { data: { providerID: AGY.providerID, id: "gemini-4-hydrogen" } } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(h.seen[0].canEdit, false)
})

test("a session without an agent reads no agent rules", async () => {
  const agents = []
  const h = harness({ info: { agent: undefined, permissions: [rule("deny")] }, agentGet: async (input) => { agents.push(input); return { permissions: [rule("allow")] } } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(agents, [])
  assert.equal(h.seen[0].canEdit, false)
})

test("a failing agent lookup adds no agent rules, and the session's still apply", async () => {
  const h = harness({ info: { permissions: [rule("deny")] }, agentGet: async () => { throw Error("gone") } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(h.seen[0].canEdit, false)
  const bare = harness({ agentGet: async () => { throw Error("gone") } })
  await bare.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(bare.seen[0].canEdit, true)
})

test("does not put again when the text is unchanged, and puts again when it changes", async () => {
  let current = ["<note1>"]
  const h = harness({ notes: () => current })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(puts(h).length, 1)
  current = ["<note2>"]
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(puts(h).map((input) => input.value), ["<note1>", "<note2>"])
})

test("forget drops the remembered text, so the next prompt puts again", async () => {
  const h = harness()
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  h.agy.forget("ses_1")
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(puts(h).length, 2)
})

test("remembers at most 256 sessions", async () => {
  const h = harness()
  for (let n = 0; n < 257; n++) await h.agy.onPrompt({ sessionID: `ses_${n}`, prompt })
  assert.equal(puts(h).length, 257)
  await h.agy.onPrompt({ sessionID: "ses_256", prompt })
  assert.equal(puts(h).length, 257)
  await h.agy.onPrompt({ sessionID: "ses_0", prompt })
  assert.equal(puts(h).length, 258)
})

test("never throws when the host calls fail", async () => {
  const noInstructions = harness({ instructions: false })
  await noInstructions.agy.onPrompt({ sessionID: "ses_1", prompt })
  const noSession = harness({ getSession: async () => { throw Error("gone") } })
  await noSession.agy.onPrompt({ sessionID: "ses_1", prompt })
  const broken = harness({ notes: () => { throw Error("boom") } })
  await broken.agy.onPrompt({ sessionID: "ses_1", prompt })
  const bareInput = harness()
  await bareInput.agy.onPrompt({ sessionID: "ses_1" })
  await bareInput.agy.onPrompt(undefined)
  bareInput.agy.forget(undefined)
  let rejected = 0
  const refusing = harness({ put: async () => { rejected += 1; if (rejected === 1) throw Error("refused") } })
  await refusing.agy.onPrompt({ sessionID: "ses_1", prompt })
  await refusing.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(rejected, 2, "a refused put is not remembered, so the next prompt tries again")
})

// The timeouts fail a hung test with a message; node:test has no default per-test timeout.
test("onPrompt returns by the deadline when session.get never settles", { timeout: 5000 }, async () => {
  const h = harness({ deadlineMs: 20, getSession: () => new Promise(() => {}) })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.calls, [])
})

test("onPrompt returns by the deadline when entry.put never settles, and the next prompt puts again", { timeout: 5000 }, async () => {
  const written = []
  let attempts = 0
  const h = harness({ deadlineMs: 20, put: (input) => {
    attempts += 1
    if (attempts === 1) return new Promise(() => {})
    written.push(input)
    return Promise.resolve()
  } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(attempts, 2)
  assert.deepEqual(written.map((input) => input.value), ["<note1>\n\n<note2>"])
})

test("a put that resolves after its deadline is not remembered, so the next prompt puts again", { timeout: 5000 }, async () => {
  const resolvers = []
  let attempts = 0
  const h = harness({ deadlineMs: 20, put: () => {
    attempts += 1
    return new Promise((resolve) => { resolvers.push(resolve) })
  } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  resolvers.shift()()
  await new Promise((resolve) => setImmediate(resolve))
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.equal(attempts, 2)
})

test("notesFor receives the session's folder and parent", async () => {
  const h = harness({ info: { location: { directory: "/p" }, parentID: "ses_0" } })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(h.seen, [{ sessionID: "ses_1", agentID: "build", canEdit: true, topLevel: false, cli: AGY_CLI, directory: "/p", parentID: "ses_0" }])
})

test("a session in another location copy is left alone, on every model", async () => {
  for (const info of [{ model: AGY, location: { directory: "/wt" } }, { model: OPENAI, location: { directory: "/wt" } }]) {
    const h = harness({ ownDirectory: "/repo", info })
    await h.agy.onPrompt({ sessionID: "ses_1", prompt })
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.seen, [])
  }
})

test("a location copy reached through a symlink counts as the same location", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-notes-"))
  const link = `${dir}-link`
  await symlink(dir, link)
  try {
    const h = harness({ ownDirectory: link, info: { location: { directory: dir } } })
    await h.agy.onPrompt({ sessionID: "ses_1", prompt })
    assert.equal(puts(h).length, 1)
  } finally {
    await rm(link, { force: true })
    await rm(dir, { recursive: true, force: true })
  }
})

test("refresh rewrites the entry for a session without a prompt object", async () => {
  let current = ["<note1>"]
  const h = harness({ notes: () => current })
  await h.agy.onPrompt({ sessionID: "ses_1", prompt })
  current = ["<note2>"]
  await h.agy.refresh("ses_1")
  assert.deepEqual(puts(h).map((input) => input.value), ["<note1>", "<note2>"])
})

const LAUNCHER = "/state/orchestrator/vibe-select"
const LAUNCH_ONLY = "vibe-workflow: Launch subagents only with OpenCode's subagent tool, never your built-in subagent."
const COMMANDS = ` When a skill calls vibe_workflow_onboard or vibe_council_roster, run: ${LAUNCHER} onboard '<json>' or ${LAUNCHER} council '<json>'.`

test("bridgeNote gives the Smart Router command only when it is on and has a launcher", () => {
  assert.equal(bridgeNote(LAUNCHER, { routerOn: true }), routerNote(LAUNCHER) + COMMANDS)
  assert.equal(bridgeNote(LAUNCHER, { routerOn: true, onboarded: true }), routerNote(LAUNCHER) + COMMANDS)
  assert.equal(bridgeNote(LAUNCHER), LAUNCH_ONLY + COMMANDS)
  assert.equal(bridgeNote(LAUNCHER, { routerOn: false, onboarded: false }), LAUNCH_ONLY + COMMANDS)
})

test("bridgeNote adds the model rule when onboarded, with or without Smart Router", () => {
  const rule = bridgeNote(LAUNCHER, { onboarded: true })
  assert.ok(rule.startsWith(LAUNCH_ONLY + " "))
  assert.match(rule, /subagent tool's `model` and variant/)
  assert.match(rule, /checked Council roster for Council seats/)
  assert.ok(rule.endsWith(COMMANDS))
  assert.match(bridgeNote(null, { routerOn: true, onboarded: true }), /subagent tool's `model` and variant/)
})

test("bridgeNote never names the Smart Router command without a launcher", () => {
  for (const launcher of [null, undefined, ""]) {
    const text = bridgeNote(launcher, { routerOn: true, onboarded: true })
    assert.ok(!text.includes("Smart Router command"), String(launcher))
    assert.ok(text.startsWith(LAUNCH_ONLY), String(launcher))
    assert.ok(!text.includes("vibe_workflow_onboard"), String(launcher))
  }
  assert.equal(bridgeNote(null), LAUNCH_ONLY)
})

const ALL = { topLevel: true, onboarded: true, gitWorkflow: { state: "on", agent_merge: true, worktree_cleanup: true },
  shipCheck: true, creativeTim: true }
const CREATIVE_TIM_LOAD = "vibe-workflow: Load creative-tim-ui before designing or editing any UI/UX, or pause and ask if unavailable; " +
  "install nothing and configure no registry.\n" + CREATIVE_TIM_FOUNDATION
const FAMILY = /gemini|claude|gpt|opus|sonnet/i
const LAYOUT_RULE = "Layout: keep files small (300 UI/600 code/1000 test; recorded overrides), reuse shared UI/helpers first; " +
  "on oversized files put new code in a domain/role or sibling file with thin wiring and flag split; no silent moves."
const TEST_RULE = "vibe-workflow: Before you call a change done, run the task's named test command, or the affected tests of " +
  "the changed modules plus their callers; run the full suite only when the task names it."

test("every AGY session gets the frontend context; un-onboarded top-level gets its question tool; Creative Tim and the test rule follow their settings", () => {
  assert.deepEqual(agyWorkflowNotes(), [FRONTEND_CONTEXT])
  assert.deepEqual(agyWorkflowNotes({ topLevel: true, onboarded: false, gitWorkflow: { state: "on" }, shipCheck: true }),
    [FRONTEND_CONTEXT, "vibe-workflow: Ask with ask_question for choices and approvals."])
  assert.deepEqual(agyWorkflowNotes({ topLevel: true, onboarded: false, questionTool: "prompt_user" }),
    [FRONTEND_CONTEXT, "vibe-workflow: Ask with prompt_user for choices and approvals."])
  for (const invalid of ["", "   ", null]) {
    assert.deepEqual(agyWorkflowNotes({ topLevel: true, onboarded: false, questionTool: invalid }), [FRONTEND_CONTEXT], String(invalid))
    assert.ok(!agyWorkflowNotes({ ...ALL, questionTool: invalid }).join("\n\n").includes("Ask with "), String(invalid))
  }
  assert.deepEqual(agyWorkflowNotes({ creativeTim: true }), [FRONTEND_CONTEXT, CREATIVE_TIM_LOAD])
  const sized = agyWorkflowNotes({ onboarded: true })
  assert.equal(sized.length, 2)
  assert.equal(sized[1], TEST_RULE + "\n" + LAYOUT_RULE)
  assert.ok(!agyWorkflowNotes({ onboarded: false }).join("\n").includes(LAYOUT_RULE))
})

test("a subagent gets the frontend context, Creative Tim and the test rule, never the coordinator rules", () => {
  const child = agyWorkflowNotes({ ...ALL, topLevel: false })
  assert.equal(child.length, 3)
  assert.equal(child[0], FRONTEND_CONTEXT)
  assert.equal(child[2], TEST_RULE + "\n" + LAYOUT_RULE)
  const text = child.join("\n\n")
  assert.equal(text.split(CREATIVE_TIM_FOUNDATION).length, 2)
  for (const coordinator of ["ask_question", "[BLOCKED]", "vibe-security-review", "vibe-project-layout", "## Execution Strategy", CREATIVE_TIM_REVIEW]) {
    assert.ok(!text.includes(coordinator), coordinator)
  }
})

test("a top-level session gets the project policy separated by newlines with its sized rules", () => {
  const notes = agyWorkflowNotes(ALL)
  const policy = notes.at(-1)
  assert.ok(policy.includes("\n"), "policy lines are newline-separated")
  const text = notes.join("\n\n")
  assert.ok(text.includes("Writing-plans: vibe-project-layout (300/600/1000 caps, reuse first, splits/moves as task);"))
  assert.ok(text.includes(LAYOUT_RULE))
  for (const part of ["ask_question", "builder check", "money/credentials/prod/data/irreversible", "up to five",
    "vibe-project-layout", "fix without 2nd review", "## Execution Strategy", "Executing-plans:", "Subagent-driven:",
    "pre-approved", "Approve the plan with one orchestrator", "UI polish", "impeccable", "hardens input/display/network first",
    "ci <jobs>", "unmodified", "clean tree before/after", "git bisect", "touched-module tests", "load vibe-pull-requests", "gh pr ready --undo",
    "[BLOCKED]", "vibe-security-review", "Require UI implementers to load creative-tim-ui", CREATIVE_TIM_REVIEW,
    "overrides these defaults"]) {
    assert.ok(text.includes(part), part)
  }
  assert.ok(agyWorkflowNotes({ ...ALL, questionTool: "prompt_user" }).join("\n\n").includes("Ask with prompt_user"))
})

test("the git workflow lines follow agent_merge and worktree_cleanup live and omit broken older-worktree sweep", () => {
  const merge = agyWorkflowNotes(ALL).join("\n\n")
  const hold = agyWorkflowNotes({ ...ALL, gitWorkflow: { state: "on", agent_merge: false, worktree_cleanup: false } }).join("\n\n")
  assert.ok(merge.includes("run required independent review yourself without asking"))
  assert.ok(hold.includes("run required independent review yourself without asking"))
  assert.ok(merge.includes("merge [READY] PRs whose evidence is current yourself without asking"))
  assert.ok(!hold.includes("merge [READY] PRs whose evidence is current yourself"))
  assert.ok(hold.includes("Stop at [READY] and tell the user it awaits their merge"))
  assert.ok(!merge.includes("Stop at [READY]"))
  assert.ok(!merge.includes("sweeping older idle merged worktrees"))
  assert.ok(!hold.includes("sweeping older idle merged worktrees"))
  assert.ok(merge.includes("after a confirmed merge, remove this worktree (session_move out first)"))
  assert.ok(hold.includes("Keep the worktree after merge"))
  assert.ok(!merge.includes("Keep the worktree after merge"))
})

test("the workflow, parallel, ship and Creative Tim lines appear only while their settings are on", () => {
  const off = agyWorkflowNotes({ ...ALL, gitWorkflow: { state: "off" }, shipCheck: false, creativeTim: false }).join("\n\n")
  for (const gated of ["[BLOCKED]", "## Execution Strategy", "Executing-plans:", "Subagent-driven:",
    "vibe-security-review", "Require UI implementers to load creative-tim-ui", CREATIVE_TIM_REVIEW]) {
    assert.ok(!off.includes(gated), `unexpected when off: ${gated}`)
  }
  assert.ok(!agyWorkflowNotes({ ...ALL, gitWorkflow: null }).join("\n\n").includes("[BLOCKED]"))
  const on = agyWorkflowNotes(ALL).join("\n\n")
  assert.ok(on.includes("[BLOCKED]") && on.includes("vibe-security-review") && on.includes(CREATIVE_TIM_REVIEW))
})

test("the sized gate uses the given queue path, and the default is the shipped runner", () => {
  assert.ok(agyWorkflowNotes({ ...ALL, queuePath: "/opt/q/run_queued.py" }).join("\n\n")
    .includes("python3 -B '/opt/q/run_queued.py' --deadline-minutes"))
  assert.ok(agyWorkflowNotes(ALL).join("\n\n").includes("/scripts/run_queued.py' --deadline-minutes"))
})

test("the same settings give byte-identical notes", () => {
  assert.deepEqual(agyWorkflowNotes(ALL), agyWorkflowNotes({ ...ALL }))
  assert.equal(bridgeNote(LAUNCHER, { routerOn: true, onboarded: true }), bridgeNote(LAUNCHER, { routerOn: true, onboarded: true }))
  assert.equal(primaryCheckoutNote("/p"), primaryCheckoutNote("/p"))
})

test("bridge and workflow notes name no model family", () => {
  const texts = [bridgeNote(LAUNCHER, { routerOn: true, onboarded: true }), bridgeNote(null, { onboarded: true }),
    ...agyWorkflowNotes(ALL), ...agyWorkflowNotes({ ...ALL, topLevel: false })]
  for (const text of texts) assert.doesNotMatch(text, FAMILY)
})

test("a close while the folder is checked stops the prompt before any agent read", async () => {
  const agentReads = []
  let agy
  const ctx = {
    // Reading the folder closes the copy, as a plugin cleanup can while the prompt is still in progress.
    location: { get directory() { agy.close(); return "/repo" } },
    session: { get: async ({ sessionID }) => session({ id: sessionID, location: { directory: "/repo" } }),
      instructions: { entry: { put: async () => {}, remove: async () => {} } } },
    agent: { get: async ({ agentID }) => { agentReads.push(agentID); return { permissions: [] } } },
  }
  agy = createAgyNotes(ctx, { notesFor: async () => ["<note>"] })
  await agy.onPrompt({ sessionID: "ses_1", prompt })
  assert.deepEqual(agentReads, [])
})

test("the worst-case entry stays under 6500 characters with Smart Router on or off, and without Creative Tim under 4500", () => {
  const entry = (options, routerOn) => [primaryCheckoutNote("/Users/example/very/long/project/checkout/path"),
    bridgeNote("/Users/example/.local/state/vibe-workflow/smart-router/orchestrator/vibe-select", { routerOn, onboarded: true }),
    ...agyWorkflowNotes(options)].join("\n\n")
  for (const routerOn of [true, false]) {
    const worst = entry(ALL, routerOn).length
    assert.ok(worst < 6500, `routerOn ${routerOn}: worst case is ${worst} characters`)
    const withoutCreativeTim = entry({ ...ALL, creativeTim: false }, routerOn).length
    assert.ok(withoutCreativeTim < 4500, `routerOn ${routerOn}: without Creative Tim the entry is ${withoutCreativeTim} characters`)
  }
})
