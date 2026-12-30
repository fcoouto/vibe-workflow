import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { checkRequest } from "../../src/request-check.js"

// Copies of the select and feedback schemas in index.js, with the rubric resolved to literal enums and the
// descriptions dropped (checkRequest ignores them). Task 5 checks these against the live schemas.
const input = {
  type: "object", additionalProperties: false, required: ["v", "work_kind", "task"],
  properties: {
    v: { type: "integer", const: 2 },
    work_kind: { type: "string", enum: ["implementation", "review", "investigation", "planning", "testing", "writing"] },
    task: {
      type: "object", additionalProperties: false, required: ["files", "spec", "risk"],
      properties: {
        files: { enum: ["1-2", "3+", "cross-system"] },
        spec: { enum: ["exact", "prose", "open"] },
        risk: { enum: ["reversible", "shared", "critical"] },
        context_tokens: { type: "integer", minimum: 0 },
        estimate_agentic_effort_hours: { type: "number", minimum: 0, maximum: 100 },
      },
    },
    area: { type: "string", enum: ["frontend", "backend", "data", "infra"] },
    needs_images: { type: "boolean" },
    constraints: { type: "object", additionalProperties: false, properties: {
      excluded_models: { type: "array", items: { type: "string" } },
      included_models: { type: "array", minItems: 1, maxItems: 256, items: { type: "string", minLength: 1, maxLength: 256 } } } },
    reviewing: { type: "string" },
  },
}
const feedbackInput = { type: "object", additionalProperties: false, required: ["pick_id", "model_ref", "rating"],
  properties: { pick_id: { type: "string" }, model_ref: { type: "string" },
    rating: { type: "integer", minimum: 0, maximum: 5 }, comment: { type: "string", maxLength: 280 } } }

const full = () => ({ v: 2, work_kind: "review", task: { files: "1-2", spec: "exact", risk: "shared" } })
const withTask = (over) => ({ ...full(), task: { ...full().task, ...over } })
const OWN_KEYS = ["__proto__", "constructor", "toString"]

test("accepts a full select request", () => {
  const value = { v: 2, work_kind: "review", task: { files: "1-2", spec: "exact", risk: "shared", estimate_agentic_effort_hours: 0.5 },
    constraints: { excluded_models: ["a/b"] }, reviewing: "agy-client/x" }
  assert.equal(checkRequest(input, value), true)
})

test("rejects v 1", () => {
  assert.equal(checkRequest(input, { ...full(), v: 1 }), false)
})

test("rejects an unknown work_kind", () => {
  assert.equal(checkRequest(input, { ...full(), work_kind: "deploy" }), false)
})

test("rejects an extra top-level key", () => {
  assert.equal(checkRequest(input, { ...full(), extra: 1 }), false)
})

test("rejects a missing task.risk", () => {
  assert.equal(checkRequest(input, { v: 2, work_kind: "review", task: { files: "1-2", spec: "exact" } }), false)
})

test("rejects an estimate above the maximum", () => {
  assert.equal(checkRequest(input, withTask({ estimate_agentic_effort_hours: 101 })), false)
})

test("rejects a fractional context_tokens", () => {
  assert.equal(checkRequest(input, withTask({ context_tokens: 1.5 })), false)
})

test("rejects an unsafe integer context_tokens", () => {
  assert.equal(checkRequest(input, withTask({ context_tokens: 2 ** 53 })), false)
})

test("rejects non-finite estimates", () => {
  assert.equal(checkRequest(input, withTask({ estimate_agentic_effort_hours: NaN })), false)
  assert.equal(checkRequest(input, withTask({ estimate_agentic_effort_hours: Infinity })), false)
})

test("rejects an empty included_models list", () => {
  assert.equal(checkRequest(input, { ...full(), constraints: { included_models: [] } }), false)
})

test("rejects an included_models list with 257 entries", () => {
  const models = Array.from({ length: 257 }, (_, i) => `p/m${i}`)
  assert.equal(checkRequest(input, { ...full(), constraints: { included_models: models } }), false)
})

test("rejects an included_models entry of 257 characters", () => {
  assert.equal(checkRequest(input, { ...full(), constraints: { included_models: ["x".repeat(257)] } }), false)
})

test("counts maxLength in code points", () => {
  assert.equal(checkRequest(input, { ...full(), constraints: { included_models: ["😀".repeat(256)] } }), true)
  assert.equal(checkRequest(input, { ...full(), constraints: { included_models: ["😀".repeat(257)] } }), false)
})

test("rejects own __proto__, constructor and toString keys", () => {
  for (const key of OWN_KEYS) {
    const top = JSON.parse(`{"v":2,"work_kind":"review","task":{"files":"1-2","spec":"exact","risk":"shared"},${JSON.stringify(key)}:1}`)
    const nested = JSON.parse(`{"v":2,"work_kind":"review","task":{"files":"1-2","spec":"exact","risk":"shared",${JSON.stringify(key)}:1}}`)
    assert.ok(Object.hasOwn(top, key) && Object.hasOwn(nested.task, key), key)
    assert.equal(checkRequest(input, top), false, key)
    assert.equal(checkRequest(input, nested), false, key)
  }
})

test("accepts a feedback request", () => {
  assert.equal(checkRequest(feedbackInput, { pick_id: "ab", model_ref: "p/m", rating: 3, comment: "ok" }), true)
})

test("rejects a feedback rating above 5", () => {
  assert.equal(checkRequest(feedbackInput, { pick_id: "ab", model_ref: "p/m", rating: 6 }), false)
})

test("rejects a feedback comment of 281 characters", () => {
  assert.equal(checkRequest(feedbackInput, { pick_id: "ab", model_ref: "p/m", rating: 3, comment: "x".repeat(281) }), false)
})

test("rejects a feedback request without pick_id", () => {
  assert.equal(checkRequest(feedbackInput, { model_ref: "p/m", rating: 3 }), false)
})

test("rejects arrays, null and strings at the top", () => {
  for (const value of [[], null, "text"]) assert.equal(checkRequest(input, value), false, JSON.stringify(value))
})

test("fails closed on an unknown keyword", () => {
  assert.equal(checkRequest({ type: "string", format: "uri" }, "https://example.com"), false)
})

test("accepts only real booleans for a boolean type", () => {
  assert.equal(checkRequest({ type: "boolean" }, true), true)
  assert.equal(checkRequest({ type: "boolean" }, false), true)
  for (const value of [1, "true", null]) assert.equal(checkRequest({ type: "boolean" }, value), false, JSON.stringify(value))
})

test("accepts only null for a null type", () => {
  assert.equal(checkRequest({ type: "null" }, null), true)
  for (const value of [undefined, false, ""]) assert.equal(checkRequest({ type: "null" }, value), false, JSON.stringify(value))
})

test("pattern accepts 64 lowercase hex and rejects 63 hex or uppercase", () => {
  const schema = { type: "string", pattern: "^[a-f0-9]{64}$" }
  assert.equal(checkRequest(schema, "a".repeat(64)), true)
  assert.equal(checkRequest(schema, "a".repeat(63)), false)
  assert.equal(checkRequest(schema, "A".repeat(64)), false)
})

test("pattern fails closed on a non-string pattern or an invalid regex, even for a non-string value", () => {
  assert.equal(checkRequest({ pattern: 123 }, "x"), false)
  assert.equal(checkRequest({ pattern: 123 }, 42), false)
  assert.equal(checkRequest({ pattern: "[" }, "x"), false)
  assert.equal(checkRequest({ pattern: "[" }, 42), false)
})

test("anyOf accepts a branch that matches and rejects when none does", () => {
  const schema = { anyOf: [{ type: "null" }, { type: "string", pattern: "^[a-z0-9_-]{1,32}$" }] }
  assert.equal(checkRequest(schema, null), true)
  assert.equal(checkRequest(schema, "high"), true)
  for (const value of ["", "BAD", 42]) assert.equal(checkRequest(schema, value), false, JSON.stringify(value))
})

test("anyOf with no branches rejects every value", () => {
  for (const value of [null, "x", 1, {}]) assert.equal(checkRequest({ anyOf: [] }, value), false, JSON.stringify(value))
})

test("anyOf does not let an own __proto__ or constructor key through an object branch", () => {
  const schema = { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, properties: { a: { type: "string" } } }] }
  assert.equal(checkRequest(schema, { a: "x" }), true)
  for (const key of ["__proto__", "constructor"]) {
    const value = JSON.parse(`{"a":"x",${JSON.stringify(key)}:1}`)
    assert.ok(Object.hasOwn(value, key), key)
    assert.equal(checkRequest(schema, value), false, key)
  }
})

// The schemas the two tools register, read from a setup run; `description` is text the checker ignores.
async function registeredSchemas() {
  const root = await mkdtemp(join(tmpdir(), "schema-fixtures-"))
  try {
    const tools = new Map()
    const ctx = { location: { directory: root }, options: { state_dir: join(root, "state") },
      tool: { transform: async (callback) => callback({ add: (tool) => tools.set(tool.name, tool) }) },
      skill: { transform: async (callback) => callback({ add() {}, get() {}, update() {} }) },
      session: { hook: async () => {}, get: async () => undefined } }
    const cleanup = await (await import("../../index.js")).default.setup(ctx)
    await cleanup?.()
    return tools
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
const withoutDescriptions = (value) => Array.isArray(value) ? value.map(withoutDescriptions)
  : value !== null && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "description").map(([key, item]) => [key, withoutDescriptions(item)]))
    : value

test("fixtures match the live schemas", async () => {
  const tools = await registeredSchemas()
  assert.deepEqual(withoutDescriptions(tools.get("smart_router_select").input), input)
  assert.deepEqual(withoutDescriptions(tools.get("smart_router_feedback").input), feedbackInput)
  const onboard = tools.get("vibe_workflow_onboard").input
  const council = tools.get("vibe_council_roster").input
  const snapshot = "a".repeat(64)
  const validOnboard = [{ v: 1, op: "preview" }, { v: 1, op: "apply", enabled: true, expected_snapshot: snapshot },
    { v: 1, op: "inspect", feature: "git_workflow" }, { v: 1, op: "preview", feature: "frontend_skills" }]
  const invalidOnboard = [{ v: 2, op: "preview" }, { v: 1, op: "deploy" }, { v: 1, op: "preview", extra: true },
    { v: 1, op: "apply", enabled: true, expected_snapshot: "A".repeat(64) }, { v: 1, op: "preview", enabled: "yes" },
    { v: 1, op: "preview", feature: "agy_cli" }, { v: 1, op: "preview", agent_merge: 1 }, ["preview"], null]
  for (const value of validOnboard) assert.equal(checkRequest(onboard, value), true, JSON.stringify(value))
  for (const value of invalidOnboard) assert.equal(checkRequest(onboard, value), false, JSON.stringify(value))
  const seat = { seat: "Ada", model: "openai/gpt-x", variant: null }
  const validCouncil = [{ v: 1 }, { v: 1, count: 3 }, { v: 1, seats: [seat] },
    { v: 1, seats: [{ ...seat, variant: "high" }] }]
  const invalidCouncil = [{ v: 2 }, { v: 1, count: 6 }, { v: 1, seats: [] }, { v: 1, extra: true },
    { v: 1, seats: [{ seat: "Ada", model: "openai/gpt-x" }] }, { v: 1, seats: [{ ...seat, variant: "HIGH" }] },
    { v: 1, seats: [{ ...seat, model: "ab" }] }, { v: 1, seats: [{ ...seat, seat: "Ada?" }] }]
  for (const value of validCouncil) assert.equal(checkRequest(council, value), true, JSON.stringify(value))
  for (const value of invalidCouncil) assert.equal(checkRequest(council, value), false, JSON.stringify(value))
})
