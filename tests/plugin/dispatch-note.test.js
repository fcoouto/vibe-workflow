import assert from "node:assert/strict"
import { test } from "node:test"
import { createDispatchNotes, DISPATCH_NOTE } from "../../src/dispatch-note.js"

const HOUR = 3600 * 1000

function clock(start = 1_000_000) {
  let now = start
  return { now: () => now, advance: (ms) => { now += ms } }
}

test("the dispatch note is the user-approved wording", () => {
  assert.equal(DISPATCH_NOTE, "vibe-workflow: no Smart Router pick in this session matches this fresh subagent's model. " +
    "Before a fresh delegation, call smart_router_select; for a model the user named, pass it in constraints.included_models. " +
    "Resuming a child keeps its model.")
})

test("an unmatched fresh model gets the note once per session and model", () => {
  const notes = createDispatchNotes()
  assert.equal(notes.noteFor("ses_a", "openai/gpt-x"), DISPATCH_NOTE)
  assert.equal(notes.noteFor("ses_a", "openai/gpt-x"), null)
  assert.equal(notes.noteFor("ses_a", "openai/other"), DISPATCH_NOTE)
  assert.equal(notes.noteFor("ses_b", "openai/gpt-x"), DISPATCH_NOTE)
})

test("an offered model matches and gets no note", () => {
  const notes = createDispatchNotes()
  notes.offered("ses_a", ["openai/gpt-x", "claude-agent/other"])
  assert.equal(notes.noteFor("ses_a", "openai/gpt-x"), null)
  assert.equal(notes.noteFor("ses_a", "claude-agent/other"), null)
  assert.equal(notes.noteFor("ses_a", "openai/missing"), DISPATCH_NOTE)
  assert.equal(notes.noteFor("ses_b", "openai/gpt-x"), DISPATCH_NOTE, "offers are per session")
})

test("a council seat matches and gets no note", () => {
  const notes = createDispatchNotes()
  notes.seats("ses_a", ["agy-acp/gemini-4-neon"])
  assert.equal(notes.noteFor("ses_a", "agy-acp/gemini-4-neon"), null)
  assert.equal(notes.noteFor("ses_a", "agy-acp/other"), DISPATCH_NOTE)
})

test("a null ref counts as one unmatched model", () => {
  const notes = createDispatchNotes()
  notes.offered("ses_a", ["openai/gpt-x"])
  assert.equal(notes.noteFor("ses_a", null), DISPATCH_NOTE)
  assert.equal(notes.noteFor("ses_a", null), null)
})

test("an offered or seat model past the ttl no longer matches", () => {
  const c = clock()
  const notes = createDispatchNotes({ now: c.now, ttl: HOUR })
  notes.offered("ses_a", ["openai/gpt-x"])
  notes.seats("ses_a", ["agy-acp/gemini"])
  c.advance(HOUR)
  assert.equal(notes.noteFor("ses_a", "openai/gpt-x"), null, "still live at the ttl")
  assert.equal(notes.noteFor("ses_a", "agy-acp/gemini"), null, "still live at the ttl")
  c.advance(1)
  assert.equal(notes.noteFor("ses_a", "openai/gpt-x"), DISPATCH_NOTE)
  assert.equal(notes.noteFor("ses_a", "agy-acp/gemini"), DISPATCH_NOTE)
})

test("forget drops one session and clear drops all", () => {
  const notes = createDispatchNotes()
  notes.offered("ses_a", ["openai/gpt-x"])
  notes.offered("ses_b", ["openai/gpt-x"])
  notes.forget("ses_a")
  assert.equal(notes.noteFor("ses_a", "openai/gpt-x"), DISPATCH_NOTE)
  assert.equal(notes.noteFor("ses_b", "openai/gpt-x"), null)
  notes.clear()
  assert.equal(notes.noteFor("ses_b", "openai/gpt-x"), DISPATCH_NOTE)
})

test("the session bound evicts the oldest session", () => {
  const notes = createDispatchNotes({ maxSessions: 2 })
  notes.offered("ses_1", ["openai/a"])
  notes.offered("ses_2", ["openai/b"])
  notes.offered("ses_3", ["openai/c"])
  assert.equal(notes.noteFor("ses_2", "openai/b"), null)
  assert.equal(notes.noteFor("ses_3", "openai/c"), null)
  assert.equal(notes.noteFor("ses_1", "openai/a"), DISPATCH_NOTE, "the oldest session lost its offer")
})

test("the per-session bound evicts the oldest offered ref", () => {
  const notes = createDispatchNotes({ maxRefs: 2 })
  notes.offered("ses_a", ["openai/a", "openai/b", "openai/c"])
  assert.equal(notes.noteFor("ses_a", "openai/b"), null)
  assert.equal(notes.noteFor("ses_a", "openai/c"), null)
  assert.equal(notes.noteFor("ses_a", "openai/a"), DISPATCH_NOTE, "the oldest ref lost its offer")
})
