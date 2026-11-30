import assert from "node:assert/strict"
import { test } from "node:test"
import { REMINDER_PREFIX, childSession, createRatingReminder, reminderLine } from "../../src/rating-reminder.js"

const model = "claude-agent/claude-haiku-5-5"
const pick = (pickID, t) => ({ pickID, modelRef: model, workKind: "review", t })
const ready = (pickID) => ({ pickID, modelRef: model, workKind: "review" })
const open = () => true

test("childSession reads the child session from a string or a tool result", () => {
  assert.equal(childSession("Done (sessionID: ses_abc123). More text"), "ses_abc123")
  assert.equal(childSession({ content: [{ type: "text", text: "Done (sessionID: ses_abc123)." }] }), "ses_abc123")
  assert.equal(childSession({ content: [{ type: "image" }, { type: "text", text: "sessionID: ses_x9" }] }), "ses_x9")
  assert.equal(childSession("no session here"), null)
  assert.equal(childSession({ content: [{ type: "image" }] }), null)
  assert.equal(childSession({}), null)
  assert.equal(childSession(null), null)
  assert.equal(childSession(undefined), null)
})

test("reminderLine uses the exact constraint text for one pick", () => {
  assert.equal(REMINDER_PREFIX, "vibe-workflow: ready to rate: ")
  assert.equal(reminderLine([ready("pick_1")]),
    "vibe-workflow: ready to rate: pick_1 (claude-agent/claude-haiku-5-5, review). Rate each finished subagent's work once with smart_router_feedback.")
})

test("reminderLine shows at most three picks, joined by semicolons", () => {
  const items = ["pick_1", "pick_2", "pick_3", "pick_4"].map(ready)
  assert.equal(reminderLine(items),
    "vibe-workflow: ready to rate: pick_1 (claude-agent/claude-haiku-5-5, review); pick_2 (claude-agent/claude-haiku-5-5, review); pick_3 (claude-agent/claude-haiku-5-5, review). Rate each finished subagent's work once with smart_router_feedback.")
  assert.equal(reminderLine([]), null)
})

test("a linked child that finishes makes its pick pending", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_1", 1)])
  assert.deepEqual(reminder.pending("ses_parent"), [])
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_1")])
})

test("a finish that arrives before its dispatch marks the pick ready at dispatch", () => {
  const reminder = createRatingReminder({ open })
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_parent"), [])
  reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_1", 1)])
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_1")])
})

test("two dispatches of one model link the two candidates, newest first, and list the latest finish first", () => {
  const reminder = createRatingReminder({ open })
  const candidates = [pick("pick_old", 1), pick("pick_new", 2)]
  reminder.dispatched("ses_parent", model, "ses_a", candidates)
  reminder.dispatched("ses_parent", model, "ses_b", candidates)
  reminder.finished("ses_a")
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_new")])
  reminder.finished("ses_b")
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_old"), ready("pick_new")])
})

test("a dispatch with no candidates links nothing", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_parent", model, "ses_child", [])
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_parent"), [])
})

test("picks finished before dispatch list in finish order, not dispatch order", () => {
  const reminder = createRatingReminder({ open })
  const candidates = [pick("pick_a", 1), pick("pick_b", 2)]
  reminder.finished("ses_a")
  reminder.finished("ses_b")
  reminder.dispatched("ses_parent", model, "ses_b", candidates)
  reminder.dispatched("ses_parent", model, "ses_a", candidates)
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_b"), ready("pick_a")])
})

test("a pick is hidden while open is false", () => {
  let visible = false
  const reminder = createRatingReminder({ open: () => visible })
  reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_1", 1)])
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_parent"), [])
  visible = true
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_1")])
})

test("a throwing open hides that pick without throwing", () => {
  const reminder = createRatingReminder({ open: (_, pickID) => {
    if (pickID === "pick_bad") throw new Error("boom")
    return true
  } })
  reminder.dispatched("ses_bad", model, "ses_bad_child", [pick("pick_bad", 1)])
  reminder.finished("ses_bad_child")
  reminder.dispatched("ses_good", model, "ses_good_child", [pick("pick_good", 1)])
  reminder.finished("ses_good_child")
  assert.deepEqual(reminder.pending("ses_bad"), [])
  assert.deepEqual(reminder.pending("ses_good"), [ready("pick_good")])
})

test("settled removes the pick from pending", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_1", 1)])
  reminder.finished("ses_child")
  reminder.settled("ses_parent", "pick_1")
  assert.deepEqual(reminder.pending("ses_parent"), [])
})

test("pending is isolated per session", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_1", 1)])
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_other"), [])
})

test("forgetSession drops that session's picks", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_1", 1)])
  reminder.finished("ses_child")
  reminder.forgetSession("ses_parent")
  assert.deepEqual(reminder.pending("ses_parent"), [])
})

test("clear empties every session and forgets early finishes", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_a", model, "ses_child", [pick("pick_1", 1)])
  reminder.finished("ses_child")
  reminder.finished("ses_early")
  reminder.clear()
  assert.deepEqual(reminder.pending("ses_a"), [])
  reminder.dispatched("ses_b", model, "ses_early", [pick("pick_2", 1)])
  assert.deepEqual(reminder.pending("ses_b"), [])
})

test("a session keeps at most 64 links and drops the oldest", () => {
  const reminder = createRatingReminder({ open })
  for (let i = 0; i < 65; i++) {
    reminder.dispatched("ses_parent", model, `ses_c${i}`, [pick(`pick_${i}`, i)])
    reminder.finished(`ses_c${i}`)
  }
  const ids = reminder.pending("ses_parent").map((item) => item.pickID)
  assert.equal(ids.length, 64)
  assert.equal(ids[0], "pick_64")
  assert.equal(ids.includes("pick_0"), false)
})

test("at most 128 sessions are kept and the oldest is dropped", () => {
  const reminder = createRatingReminder({ open })
  for (let i = 0; i <= 128; i++) {
    reminder.dispatched(`ses_p${i}`, model, `ses_c${i}`, [pick(`pick_${i}`, 1)])
    reminder.finished(`ses_c${i}`)
  }
  assert.deepEqual(reminder.pending("ses_p0"), [])
  assert.deepEqual(reminder.pending("ses_p128"), [ready("pick_128")])
})

test("early finishes are remembered for at most 256 children, oldest dropped", () => {
  const reminder = createRatingReminder({ open })
  for (let i = 0; i <= 256; i++) reminder.finished(`ses_e${i}`)
  reminder.dispatched("ses_x0", model, "ses_e0", [pick("pick_e0", 1)])
  assert.deepEqual(reminder.pending("ses_x0"), [])
  reminder.dispatched("ses_x256", model, "ses_e256", [pick("pick_e256", 1)])
  assert.deepEqual(reminder.pending("ses_x256"), [ready("pick_e256")])
})
