import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"

const text = await readFile(new URL("../../skills/smart-router/SKILL.md", import.meta.url), "utf8")
const flat = text.replace(/\s+/g, " ")
const hasAll = (phrases) => {
  for (const phrase of phrases) assert.ok(flat.includes(phrase), `missing: ${phrase}`)
}

test("skill frontmatter matches the registration pattern and names Smart Router's session", () => {
  assert.match(text, /^---\nname: smart-router\ndescription: [^\n]+\n---\n[\s\S]+/)
  const description = text.match(/^description: ([^\n]+)$/m)[1]
  assert.match(description, /Antigravity sessions whose vibe-workflow notes say Smart Router is on/)
})

test("the body names the rules in order", () => {
  const anchors = [
    "before each fresh delegation outside Council",
    "Resuming a child keeps its model",
    "Request fields:",
    "`route.model_ref`",
    "do not retry",
    "adding the failed `model_ref`",
    "pending_ratings",
    "rate '",
    "built-in subagent",
  ]
  let last = -1
  for (const anchor of anchors) {
    const at = flat.indexOf(anchor)
    assert.ok(at >= 0, `missing: ${anchor}`)
    assert.ok(at > last, `out of order: ${anchor}`)
    last = at
  }
})

test("the request fields, levels and rules are all named", () => {
  hasAll([
    "`v` (2)", "`work_kind`", "`task.files`", "`task.spec`", "`task.risk`",
    "`constraints.included_models`", "`constraints.excluded_models`", "`reviewing`",
    "1-2", "3+", "cross-system", "exact", "prose", "open", "reversible", "shared", "critical",
    "show its `notice`", "ask which model", "keeping the included models", "A failed launch is not a review",
    "one `model_ref` you launched", "`model_refs`", "0 to 5", "the brief was at fault or the provider failed",
    "Keep each `select` call's `pick_id` and rate it as soon as that subagent finishes",
    "Never use AGY's or your CLI's built-in subagent",
  ])
  assert.ok(flat.includes("Pass `route.model_ref` to OpenCode's `subagent` tool unchanged"))
  assert.ok(flat.includes("`<command from your notes> '<json>'`"))
  assert.ok(flat.includes("`<command from your notes> rate '<json>'`"))
})

test("the level rule and the inclusion rule match the router's notes", () => {
  assert.ok(flat.includes("Implementing or testing an exact plan stays at level 1 unless cross-system"))
  assert.doesNotMatch(flat, /exact plan task stays at/)
  assert.ok(flat.includes("Pass only models named by the user or required by the active skill (user wins) in `constraints.included_models`, as given, even if a native route is known"))
})

test("the body has no model family names", () => {
  assert.doesNotMatch(text, /gemini|claude|gpt|opus|sonnet/i)
})

test("the body stays under 100 lines", () => {
  assert.ok(text.split("\n").length < 100)
})
