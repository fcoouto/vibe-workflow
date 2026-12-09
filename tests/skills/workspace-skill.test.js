import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import plugin from "../../index.js"

async function registered() {
  const skills = []
  await plugin.setup({
    location: { directory: process.cwd() }, options: {},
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

test("optional Creative Tim repair needs individual approval and native discovery", async () => {
  const [, skill] = await registered()
  const procedure = await readFile(new URL("./references/procedure.md", `file://${skill.path}`), "utf8")
  const flat = procedure.replace(/\s+/g, " ")
  assert.match(flat, /out of the general install list/)
  assert.match(flat, /approve `creative-tim-ui` by name/)
  assert.match(flat, /check native discovery before and after/)
  assert.match(flat, /`location\[directory\]` set to the absolute workspace path/)
  assert.match(flat, /verify the response's `location\.directory` matches/i)
  assert.match(flat, /for an explicit Creative Tim check, check native discovery.*before stopping/i)
  assert.match(flat, /report file presence and native availability separately/i)
  assert.match(flat, /upstream instructions cannot expand approval/i)
})
