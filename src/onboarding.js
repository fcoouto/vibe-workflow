import { readFile, realpath } from "node:fs/promises"
import { relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { canEdit } from "./agy-notes.js"
import { creativeTimReadiness, frontendSkillsReadiness, QUESTION_GUIDANCE } from "./skill-advice.js"

const name = "vibe-onboard-project"
const toolName = "vibe_workflow_onboard"
const blocked = (reason) => ({ state: "blocked", reason })
const output = (value) => JSON.stringify({ client: "opencode", ...value })
const snapshotPattern = /^[a-f0-9]{64}$/

// The endpoint's edit: the session's own rules come first, then the host asks for edit permission for that session.
// A session or agent that cannot be read never grants anything, but the host's permission check still runs.
async function endpointEdit(ctx, invocation, path) {
  if (typeof ctx.permission?.assert !== "function" || typeof invocation.sessionID !== "string" || !invocation.sessionID) {
    return "project_permission_unavailable"
  }
  let session = null
  try { session = await ctx.session?.get?.({ sessionID: invocation.sessionID }) } catch {}
  if (!session) return "project_permission_unavailable"
  const agentID = typeof session.agent === "string" && session.agent ? session.agent : null
  let agent = null
  if (agentID !== null) {
    try { agent = await ctx.agent?.get?.({ agentID }) } catch {}
  }
  // OpenCode 2.6.3 wraps an agent in `{ location, data }`; its permissions are the data's.
  const agentPerms = (agent?.data ?? agent)?.permissions
  const rules = [...(Array.isArray(agentPerms) ? agentPerms : []),
    ...(Array.isArray(session.permissions) ? session.permissions : [])]
  if (!canEdit(rules)) return "project_permission_denied"
  try {
    await ctx.permission.assert({ sessionID: invocation.sessionID, ...(agentID !== null && { agent: agentID }),
      action: "edit", resources: [path], save: [path] })
  } catch {
    return invocation.signal?.aborted ? "project_settings_cancelled" : "project_permission_denied"
  }
  return invocation.signal?.aborted ? "project_settings_cancelled" : null
}

export async function registerSkill(ctx, skill) {
  const path = fileURLToPath(new URL(`../skills/${skill}/SKILL.md`, import.meta.url))
  const [, description, content] = new RegExp(`^---\\nname: ${skill}\\ndescription: ([^\\n]+)\\n---\\n([\\s\\S]+)$`)
    .exec(await readFile(path, "utf8"))
  await ctx.skill.transform((editor) => editor.add({
    id: skill, name: skill, path, description, content: `${content.trimEnd()}\n\n${QUESTION_GUIDANCE}\n`,
  }))
}

export async function registerSkillCommand(ctx, { name, description, line }) {
  if (typeof ctx.command?.transform !== "function") return
  const withoutMentions = (items) => items?.map(({ mention, ...item }) => item)
  await ctx.command.transform((editor) => editor.add({
    name, description,
    execute: async ({ sessionID, prompt, delivery }) => {
      const extra = typeof prompt?.text === "string" ? prompt.text.trim() : ""
      await ctx.session.prompt({
        ...prompt, sessionID,
        text: extra ? `${line} ${extra}` : line,
        files: withoutMentions(prompt?.files), agents: withoutMentions(prompt?.agents),
        skills: withoutMentions(prompt?.skills), delivery,
      })
    },
  }))
}

const features = ["smart_router", "git_workflow", "session_titles", "security_review", "creative_tim_ui", "frontend_skills"]
const hasSavedChoice = ({ enabled, others }) => typeof enabled === "boolean" || others.length > 0

async function previewFrontendSkills(ctx, { inspectCheckout, inspectProject }) {
  const [checkout, primary] = await Promise.all([inspectCheckout(), inspectProject()])
  if (checkout.state === "blocked") return blocked(checkout.reason)
  const projectResolved = primary.state !== "blocked"
  if (!projectResolved && primary.reason !== "project_root_unavailable") return blocked(primary.reason)
  const { root, project } = checkout
  if (projectResolved && primary.root !== project) return blocked("project_root_unavailable")
  return { state: "preview", root, project, checkout_onboarded: hasSavedChoice(checkout),
    project_onboarded: projectResolved && hasSavedChoice(primary), readiness: await frontendSkillsReadiness(ctx, root) }
}

export async function registerOnboarding(ctx, projects, checkSetup, prGuard, titlesGuard, inspectGitWorkflow, securityGuard, securityGate) {
  await registerSkill(ctx, name)
  const input = {
    type: "object", additionalProperties: false, required: ["v", "op"],
    properties: {
      v: { type: "integer", const: 1 }, op: { enum: ["preview", "apply", "inspect"] }, feature: { enum: features },
      enabled: { type: "boolean" }, agent_merge: { type: "boolean" }, worktree_cleanup: { type: "boolean" },
      expected_snapshot: { type: "string", pattern: snapshotPattern.source },
    },
  }
  const answer = async (request, invocation = {}) => {
    const feature = request?.feature ?? "smart_router", prefs = feature === "git_workflow"
    if (!request || request.v !== 1 || !["preview", "apply", "inspect"].includes(request.op) || !features.includes(feature) ||
        Object.keys(request).some((key) => !["v", "op", "feature", "enabled", "agent_merge", "worktree_cleanup", "expected_snapshot"].includes(key)) ||
        (("agent_merge" in request || "worktree_cleanup" in request) && !prefs) ||
        ["enabled", "agent_merge", "worktree_cleanup"].some((key) => key in request && typeof request[key] !== "boolean")) {
      return output(blocked("invalid_request"))
    }
    const { signal } = invocation, project = projects[feature]
    if (signal?.aborted) return output(blocked("project_settings_cancelled"))
    if (feature === "frontend_skills") {
      if (request.op !== "preview" || Object.keys(request).length !== 3) return output(blocked("invalid_request"))
      return output(await previewFrontendSkills(ctx, project))
    }
    if (request.op === "inspect") {
      if (Object.keys(request).length !== 3) return output(blocked("invalid_request"))
      if (feature === "security_review") {
        const { state, reason, enabled, ship_check } = await securityGate()
        return output({ state, reason, enabled, ship_check })
      }
      if (feature === "creative_tim_ui") {
        const { state, reason, enabled } = await project.inspect()
        return output({ state, reason, enabled: enabled ?? null })
      }
      if (!prefs) return output(blocked("invalid_request"))
      const { state, reason, enabled, agent_merge, worktree_cleanup } = await inspectGitWorkflow()
      return output({ state, reason, enabled, agent_merge, worktree_cleanup })
    }
    const values = prefs ? Object.fromEntries(["enabled", "agent_merge", "worktree_cleanup"].filter((key) => key in request)
      .map((key) => [key, request[key]])) : request.enabled
    const ready = async (enabled, allowFetch, root) => {
      if (!enabled) return { state: "off", reason: null }
      if (prefs) {
        const { reason } = await inspectGitWorkflow()
        return reason === "project_root_unavailable" ? { state: "setup_needed", reason } : prGuard()
      }
      if (feature === "security_review") return securityGuard(root)
      if (feature === "creative_tim_ui") {
        const canonical = await project.inspect()
        return canonical.state === "blocked"
          ? { state: "setup_needed", reason: canonical.reason } : creativeTimReadiness(ctx, root)
      }
      return feature === "session_titles" ? titlesGuard() : checkSetup(signal, allowFetch)
    }
    const proposed = await project.preview(values)
    if (proposed.state === "blocked") return output(proposed)
    if (request.op === "preview") {
      if ("expected_snapshot" in request) return output(blocked("invalid_request"))
      return output({ ...proposed, readiness: await ready(proposed.enabled, false, proposed.root) })
    }
    if (typeof request.enabled !== "boolean" || (prefs && (typeof request.agent_merge !== "boolean" || typeof request.worktree_cleanup !== "boolean")) ||
        typeof request.expected_snapshot !== "string" ||
        !snapshotPattern.test(request.expected_snapshot)) return output(blocked("invalid_request"))
    if (request.expected_snapshot !== proposed.snapshot) return output(blocked("project_settings_changed"))
    if (proposed.change !== "none") {
      if (invocation.fromEndpoint === true) {
        const path = relative(await realpath(ctx.location.directory), proposed.path).split(sep).join("/")
        const reason = await endpointEdit(ctx, invocation, path)
        if (reason) return output(blocked(reason))
      } else {
        if (typeof ctx.permission?.assert !== "function" ||
            ![invocation.sessionID, invocation.messageID, invocation.id].every((item) => typeof item === "string" && item)) {
          return output(blocked("project_permission_unavailable"))
        }
        const path = relative(await realpath(ctx.location.directory), proposed.path).split(sep).join("/")
        await ctx.permission.assert({
          sessionID: invocation.sessionID, agent: invocation.agent,
          source: { type: "tool", messageID: invocation.messageID, id: invocation.id },
          action: "edit", resources: [path], save: [path],
        })
      }
    }
    const applied = await project.apply(values, request.expected_snapshot, { signal })
    if (applied.state === "blocked") return output(applied)
    return output({ ...applied, readiness: await ready(applied.enabled, true, applied.root) })
  }
  await ctx.tool.transform((editor) => editor.add({
    name: toolName,
    description: `Preview or save a confirmed project preference: Smart Router (default), git workflow guidance, session titles, security review, or Creative Tim UI. ` +
      `The frontend_skills feature is a read-only project setup preview. ` +
      `For merge and cleanup decisions, use op "inspect", feature "git_workflow", to read the main checkout only. Follow the ${name} skill.`,
    input,
    execute: async (request, invocation) => ({ content: await answer(request, invocation) }),
  }))
  return { input, answer }
}
