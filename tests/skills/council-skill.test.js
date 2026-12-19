import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"

const root = new URL("../../skills/vibe-council/", import.meta.url)
const read = (name) => readFile(new URL(name, root), "utf8")
const hasAll = (text, phrases) => {
  for (const phrase of phrases) assert.ok(text.includes(phrase), `missing: ${phrase}`)
}

test("skill frontmatter matches the registration pattern and links the procedure", async () => {
  const text = await read("SKILL.md")
  assert.match(text, /^---\nname: vibe-council\ndescription: [^\n]+\n---\n[\s\S]+/)
  assert.ok(text.includes("references/procedure.md"))
})

test("procedure carries the process, roster and failure rules", async () => {
  hasAll(await read("references/procedure.md"), [
    "vibe_council_roster", 'agent: "explore"', "#<variant>", "docs/vibe-workflow/council-sessions/<date>_<title>/",
    "shasum -a 256", '{"v":1}', '"count"', "fewer_seats", "Scores: Artificial Analysis via OpenRouter",
    "no vote", "did not vote", "Round 2", "worktree", "paid overflow", "call `vibe_council_roster` again",
    "| Seat | Model ID | Name | Variant | Paid overflow | Lab | Score |",
  ])
})

test("the roster step falls back to the vibe-select CLI with the same JSON when the tool is absent", async () => {
  hasAll(await read("references/procedure.md"), [
    "When `vibe_council_roster` is not in your tool list, run `<command from your vibe-workflow notes> council '<json>'` with the same JSON object.",
  ])
})

test("AGY seats build the subagent model from the roster model and variant, not a model_ref", async () => {
  const text = await read("references/procedure.md")
  assert.ok(!text.includes("model_ref"), "procedure still names model_ref")
  hasAll(text, ["`<model>#<variant>`", "just `<model>` when variant is null"])
})

test("the README says councils keep the scores fresh", async () => {
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8")
  const notice = readme.split(/\n\s*\n|\n- /).find((part) => /\bcouncil\b/i.test(part) && /\bscores\b/i.test(part) && /\brefresh/i.test(part))
  assert.match((notice ?? "").replace(/\s+/g, " "), /refresh(es)? them in the background about weekly/)
})

test("no council file hard-sets a seat", async () => {
  for (const name of ["SKILL.md", "references/procedure.md", "references/brief-template.md", "references/record-template.md"]) {
    const text = await read(name)
    for (const id of ["gpt-6-astra", "claude-agent/opus", "claude-fable-5-2"]) assert.ok(!text.includes(id), `${name}: ${id}`)
  }
  const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8")
  for (const id of ["gpt-6-astra", "claude-agent/opus", "claude-fable-5-2"]) assert.ok(!readme.includes(id), `README.md: ${id}`)
})

test("brief template carries the member rules", async () => {
  hasAll(await read("references/brief-template.md"), [
    "Answer independently", "optimistic", "KEEP | CHANGE", "Compounding", "Top 3",
    "500 words", "Forbidden paths", "15 tool calls",
  ])
})

test("records live under docs/vibe-workflow/council-sessions and carry no hash in the folder name", async () => {
  for (const name of ["SKILL.md", "references/procedure.md", "references/brief-template.md", "references/record-template.md"]) {
    const text = await read(name)
    assert.ok(!text.includes("docs/vibe-council"), `${name}: old path`)
    assert.ok(!text.includes("<hash12>") && !text.includes("draft_"), `${name}: hash folder`)
  }
  hasAll(await read("references/record-template.md"), ["docs/vibe-workflow/council-sessions/<date>_<title>/"])
  for (const name of ["../../README.md", "../../PRODUCT.md"]) {
    const text = await readFile(new URL(name, root), "utf8")
    assert.ok(text.includes("docs/vibe-workflow/council-sessions/<date>_<title>/"), `${name}: new path`)
    assert.ok(!text.includes("docs/vibe-council"), `${name}: old path`)
  }
})

test("record template carries the record fields", async () => {
  hasAll(await read("references/record-template.md"), ["SHA-256", "paid overflow", "User decision",
    "| Seat | Model ID | Name | Variant | Paid overflow | Lab | Score |", "Scores: Artificial Analysis via OpenRouter"])
})
