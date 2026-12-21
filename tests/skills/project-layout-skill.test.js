import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"

const root = new URL("../../skills/vibe-project-layout/", import.meta.url)
const read = (name) => readFile(new URL(name, root), "utf8")
const files = ["SKILL.md", "references/procedure.md", "references/layouts.md"]
const hasAll = (text, phrases) => {
  for (const phrase of phrases) assert.ok(text.includes(phrase), `missing: ${phrase}`)
}

test("skill frontmatter matches the registration pattern and links both references", async () => {
  const text = await read("SKILL.md")
  assert.match(text, /^---\nname: vibe-project-layout\ndescription: [^\n]+\n---\n[\s\S]+/)
  hasAll(text, ["references/procedure.md", "references/layouts.md"])
})

test("procedure carries the placement, restructure and recording rules", async () => {
  hasAll(await read("references/procedure.md"), [
    "Placement order", "recorded layout", "nearest comparable", "has its own layout", "git mv", "safe-refactor",
    "source-to-destination map", "approved", "AGENTS.md", "about ten lines", "never a file listing", "dead files",
  ])
})

test("procedure offers to record a missing layout once", async () => {
  hasAll(await read("references/procedure.md"), ["offer once, at the end of the task, to record"])
})

test("procedure treats a direct request for one move as its own approval", async () => {
  hasAll(await read("references/procedure.md"), ["asks for directly needs no further approval"])
})

test("procedure moves files itself when safe-refactor is not installed", async () => {
  hasAll(await read("references/procedure.md"), ["`safe-refactor` skill when it is installed;", "otherwise make them yourself"])
})

test("procedure uses the examples only when the earlier steps are silent", async () => {
  hasAll(await read("references/procedure.md"), ["only when 1 to 3 are silent: there, group by module"])
})

test("procedure records the layout under a fixed heading and asks before creating a file", async () => {
  hasAll(await read("references/procedure.md"), ["`## Project layout` heading", "has no agent instructions file, ask before creating one."])
})

test("procedure raises folder hints as one proposal at the end of the task", async () => {
  hasAll(await read("references/procedure.md"), ["proposal at the end of the task"])
})

test("every example tree has its own heading marked as an example", async () => {
  const text = await read("references/layouts.md")
  const trees = (text.match(/^```/gm) || []).length / 2
  assert.equal((text.match(/^## .*\(example, not rule\)$/gm) || []).length, trees)
})

test("the monorepo and plugin examples carry their placement decisions", async () => {
  hasAll(await read("references/layouts.md"), [
    "A new test goes in its package's `tests/`", "A shipped asset goes inside the package that ships it",
    "assets/         # shipped non-code files",
  ])
})

test("no skill file names writing-plans or carries a machine path", async () => {
  for (const name of files) {
    const text = await read(name)
    assert.ok(!text.includes("writing-plans"), `${name}: writing-plans`)
    assert.ok(!/\/Users\/|\/home\//.test(text), `${name}: machine path`)
  }
})

test("layouts has at most five example trees and the convention-owned folders", async () => {
  const text = await read("references/layouts.md")
  const trees = (text.match(/^```/gm) || []).length / 2
  assert.ok(trees >= 1 && trees <= 5, `trees: ${trees}`)
  hasAll(text, ["app/", "tests/", "skills/<id>/SKILL.md"])
})

test("procedure registers a new file in every list that names its neighbours", async () => {
  hasAll(await read("references/procedure.md"), [
    "Then register it.", "also name the new one", "no list names it",
  ])
})

test("the recorded layout carries the lists a new file joins and the paths a tool pins", async () => {
  hasAll(await read("references/procedure.md"), ["which lists a new file must be added to", "each path a tool pins"])
})

test("the entry allows a direct move and does not contradict the procedure", async () => {
  const text = await read("SKILL.md")
  hasAll(text, ["move nothing the user did not ask for directly"])
  assert.ok(!text.includes("move nothing\nwithout a plan the user approved"), "unconditional ban remains")
})

test("a direct move has its own steps and every other move needs the map", async () => {
  hasAll(await read("references/procedure.md"), [
    "use `git mv`, fix its references, run the tests", "Every other move needs the approved map",
  ])
})

test("the move step is observable: installed means listed, and git mv applies to both paths", async () => {
  hasAll(await read("references/procedure.md"), [
    "Load and follow the `safe-refactor` skill", "in your available skills list", "plain `mv` outside a git repository",
  ])
})

test("a restructure starts with a test baseline", async () => {
  hasAll(await read("references/procedure.md"), ["Run the project's tests before any move and note what already fails."])
})

test("the map ends with the change to the recorded layout", async () => {
  hasAll(await read("references/procedure.md"), ["recorded layout: no change", "in the same change (commit or pull request)"])
})

test("a declined offer to record the layout is not repeated and the condition is observable", async () => {
  hasAll(await read("references/procedure.md"), [
    "do not offer again in this session", "no `## Project layout` or other layout section",
  ])
})

test("layouts tells the agent to add a shipped asset to a per-file list and reads as a sentence", async () => {
  const text = await read("references/layouts.md")
  hasAll(text, ["Add it to that list when the list names files one by one.", "an example, not a rule."])
})

test("the stop rule does not treat a baseline failure as a surprise", async () => {
  const text = await read("references/procedure.md")
  hasAll(text, ["a failing test the baseline did not show"])
  assert.doesNotMatch(text, /failing test\s+that predates the move/)
})

test("the approved moves are named before the hand-off says to make them yourself", async () => {
  hasAll(await read("references/procedure.md"), ["Carry out the approved moves."])
})

test("a move outside a git repository or of an untracked file uses plain mv", async () => {
  hasAll(await read("references/procedure.md"), [
    "Outside a git repository, or for an untracked file, use plain `mv`.",
    "(plain `mv` outside a git repository, or for an untracked file)",
  ])
})

test("a direct move also fixes the lists that name the moved file", async () => {
  hasAll(await read("references/procedure.md"), ["Its references include any list that names it."])
})

test("description triggers on large files, reuse, crowded folders and audits", async () => {
  const text = await read("SKILL.md")
  const description = text.split("\n")[2]
  hasAll(description, [">300 lines UI", ">600 lines code", ">1000 lines tests", "component", "helper", "crowded", "Agent Harness", "audit"])
  assert.doesNotMatch(description.slice("description: ".length), /: /, "description must not contain an unquoted colon")
  hasAll(text, ["move nothing the user did not ask for directly or approve in a plan."])
})

test("file health guidance covers reuse, size targets and gradual convergence", async () => {
  hasAll(await read("references/procedure.md"), [
    "## File health, size caps, and reuse", "One job per file", "Check if it already exists first",
    "components/", "ui/", "hooks/", "data/", "lib/", "shared/",
    "300 lines", "600 lines", "1,000 lines", "recorded layout overrides",
    "lockfiles", "generated", "minified", "snapshots", "migrations", "data", "JSON",
    "Even when a request names a large file", "would cross", "existing domain or role folders first",
    "minimal wiring", "Smallest change never means growing an already-oversized file inline",
    "line count", "follow-up split",
  ])
})

test("planning considers sizes and reuse before deciding files", async () => {
  hasAll(await read("references/procedure.md"), [
    "During planning", "before finalizing", "line counts", "reusable components/helpers",
    "small safe extractions", "separate follow-up", "heavy",
  ])
})

test("crowded mixed folders prompt one proposal without silent moves", async () => {
  const text = (await read("references/procedure.md")).split("## Hints, not rules")[1].split("## ")[0]
  hasAll(text, ["15–20", "distinct jobs", "one", "proposal at the end of the task", "Do not move files"])
})

test("on-request audit is read-only and waits for approval", async () => {
  const text = (await read("references/procedure.md")).split("## Project layout and Agent Harness audit (on request)")[1]?.split("\n## ")[0]
  assert.ok(text, "missing audit section")
  hasAll(text, ["read-only", "tree", "recorded layout", "test baseline", "oversized files", "multiple jobs",
    "duplicated", "components/helpers", "crowded mixed folders", "prioritized plan", "quick", "larger moves",
    "source-to-destination map", "user approval"])
})

test("layout recording allows project-specific file-size caps", async () => {
  const text = (await read("references/procedure.md")).split("## Recording the layout")[1]
  hasAll(text, ["project-specific file-size caps"])
})

test("web example explains beginner folder roles", async () => {
  const text = (await read("references/layouts.md")).split("## Frontend or full-stack web app (example, not rule)")[1]?.split("\n## ")[0]
  assert.ok(text, "missing web example")
  hasAll(text, ["pages/", "screens", "components/", "reusable UI", "data/", "saving", "loading", "API", "state",
    "lib/", "pure helpers", "tests/", "docs/"])
})
