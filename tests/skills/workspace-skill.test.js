import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin from "../../index.js"

// Setup installs the launcher into its state folder, so the tests never use the real account's.
const state = mkdtempSync(join(tmpdir(), "skill-state-"))

async function registered() {
  const skills = []
  await plugin.setup({
    location: { directory: process.cwd() }, options: { state_dir: state },
    tool: { transform: async (apply) => apply({ add: () => {} }) },
    skill: { transform: async (apply) => apply({ add: (entry) => skills.push(entry) }) },
    session: { hook: async () => {} },
  })
  return skills
}

test("registers the workspace skill after onboarding with its bundled files", async () => {
  const skills = await registered()
  assert.deepEqual(skills.map(({ id, name }) => [id, name]), [
    ["vibe-onboard-project", "vibe-onboard-project"],
    ["vibe-prepare-my-workspace", "vibe-prepare-my-workspace"],
    ["vibe-pull-requests", "vibe-pull-requests"],
    ["vibe-council", "vibe-council"],
    ["vibe-project-layout", "vibe-project-layout"],
    ["vibe-security-review", "vibe-security-review"],
    ["smart-router", "smart-router"],
  ])
  const skill = skills[1]
  assert.match(skill.path, /skills\/vibe-prepare-my-workspace\/SKILL\.md$/)
  assert.ok(skill.description.length > 0 && !/\n/.test(skill.description))
  assert.ok(skill.content.includes("references/procedure.md"))
  const [, originalBody] = (await readFile(skill.path, "utf8")).split("\n---\n", 2)
  const prefix = `${originalBody.trimEnd()}\n\n`
  assert.equal(skill.content.slice(0, prefix.length), prefix)
  const guidance = skill.content.slice(prefix.length)
  assert.match(guidance, /native question tool \(`question` in OpenCode\) when available/)
  assert.match(guidance, /Put the question and its choices in the tool, then wait for the user's answer/)
})

test("procedure keeps the approval, Python-first and backup rules", async () => {
  const [, skill] = await registered()
  const procedure = await readFile(new URL("./references/procedure.md", `file://${skill.path}`), "utf8")
  for (const text of ["python3 --version", "scripts/check.py", "approve", "workspace-backups", "needs-user"]) {
    assert.ok(procedure.includes(text), text)
  }
  const flat = procedure.replace(/\s+/g, " ")
  assert.ok(!flat.includes("linked for OpenCode"))
  assert.ok(!procedure.includes("skills.sh"))
  assert.ok(!procedure.includes("npx skills add"))
})

test("workspace setup offers the optional AGY client only after confirmation and explains sign-in", async () => {
  const [, skill] = await registered()
  const procedure = await readFile(new URL("./references/procedure.md", `file://${skill.path}`), "utf8")
  const flat = procedure.replace(/\s+/g, " ")
  assert.match(flat, /opencode-agy-client/)
  assert.match(flat, /offers it only after the user confirms, then adds it at user scope/)
  assert.match(flat, /`\/connect`/)
  assert.match(flat, /Google login/)
  assert.match(flat, /vibe-workflow's notices inside OpenCode/)
})

test("workspace setup names the launcher, offers no shell allow rule, and explains why", async () => {
  const [, skill] = await registered()
  const procedure = await readFile(new URL("./references/procedure.md", `file://${skill.path}`), "utf8")
  const agySection = procedure.split("## Optional: opencode-agy-client")[1]?.split("\n## ")[0] ?? ""
  const flat = agySection.replace(/\s+/g, " ")
  assert.match(flat, /\$\{XDG_STATE_HOME:-~\/\.local\/state\}\/vibe-workflow\/smart-router\/orchestrator\/vibe-select/)
  assert.doesNotMatch(agySection, /"effect":\s*"allow"/)
  assert.doesNotMatch(agySection, /"action":\s*"shell"/)
  assert.match(flat, /default policy already allows shell commands/)
  assert.match(flat, /`<launcher path> \*` allow rule is not recommended/)
  assert.match(flat, /commands chained after it/)
})

test("project skills fall back to the vibe-select CLI with the same JSON when onboard is absent", async () => {
  const [, skill] = await registered()
  const procedure = await readFile(new URL("./references/procedure.md", `file://${skill.path}`), "utf8")
  const section = procedure.split("\n## Project skills")[1]?.split("\n## ")[0] ?? ""
  assert.ok(section.includes("When `vibe_workflow_onboard` is not in your tool list, run `<command from your vibe-workflow notes> onboard '<json>'` with the same JSON object."))
})

test("workspace setup sends optional project skills through project setup", async () => {
  const [, skill] = await registered()
  const procedure = await readFile(new URL("./references/procedure.md", `file://${skill.path}`), "utf8")
  const flat = procedure.replace(/\s+/g, " ")
  assert.match(flat, /project-managed skills never enter the user-scope install list/i)
  assert.match(flat, /Creative Tim UI and Trail of Bits/)
  assert.match(flat, /use a read-only `vibe_workflow_onboard` preview/)
  assert.match(flat, /previous_enabled.*readiness/)
  assert.match(flat, /preview's `root` must match the resolved checkout the user named/)
  assert.match(flat, /use the project setup procedure/)
  assert.doesNotMatch(flat, /\bnpx\b/)
})
