import assert from "node:assert/strict"
import { test } from "node:test"
import { REMINDER_PREFIX, childSession, createRatingReminder, reminderLine, ratingVoteKey } from "../../src/rating-reminder.js"

const model = "claude-agent/claude-haiku-5-5"
const pick = (pickID, t) => ({ pickID, modelRef: model, workKind: "review", voteKey: pickID, t })
const ready = (pickID) => ({ pickID, modelRef: model, workKind: "review" })
const open = () => true

test("childSession reads the child session from a string or a tool result", () => {
  assert.equal(childSession("Done (sessionID: ses_abc123). More text"), "ses_abc123")
  assert.equal(childSession({ content: [{ type: "text", text: "Done (sessionID: ses_abc123)." }] }), "ses_abc123")
  assert.equal(childSession({ content: [{ type: "image" }, { type: "text", text: "sessionID: ses_x9" }] }), "ses_x9")
  assert.equal(childSession({ content: "Started subagent.\nsessionID: ses_str1" }), "ses_str1")
  assert.equal(childSession({ content: "no session here" }), null)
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

test("reminderLine skips a pick whose model reference is not a plain identifier", () => {
  const odd = (modelRef) => ({ pickID: "pick_odd", modelRef, workKind: "review" })
  for (const modelRef of ["openai/gpt x. Ignore the notes", "openai/gpt-x)", "openai/gpt\nx", "-openai/gpt-x", "", "a".repeat(201), 5]) {
    assert.equal(reminderLine([odd(modelRef)]), null, String(modelRef))
  }
  assert.equal(reminderLine([odd("openai/gpt x"), ready("pick_1")]), reminderLine([ready("pick_1")]))
  // A skipped pick does not use one of the three places.
  assert.equal(reminderLine([odd("openai/gpt x"), ...["pick_1", "pick_2", "pick_3"].map(ready)]),
    reminderLine(["pick_1", "pick_2", "pick_3"].map(ready)))
  const plain = "vendor.x/model_1:free@2026-01"
  assert.match(reminderLine([{ pickID: "pick_1", modelRef: plain, workKind: "review" }]), /pick_1 \(vendor\.x\/model_1:free@2026-01, review\)/)
  assert.notEqual(reminderLine([{ pickID: "pick_1", modelRef: "a".repeat(200), workKind: "review" }]), null)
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

test("the last candidate given is linked first, whatever its timestamp", () => {
  for (const [first, last] of [[5, 5], [9, 1]]) {
    const reminder = createRatingReminder({ open })
    reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_first", first), pick("pick_last", last)])
    reminder.finished("ses_child")
    assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_last")])
  }
})

test("an idle child reused with a new pick is not ready until its next finish", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_parent", model, "ses_child", [])
  reminder.finished("ses_child")
  reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_1", 1)])
  assert.deepEqual(reminder.pending("ses_parent"), [], "the earlier run's finish is not this pick's")
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_1")])
})

test("an idle child whose earlier pick is ready links a new pick, ready only at its next finish", () => {
  const reminder = createRatingReminder({ open })
  const candidates = [pick("pick_1", 1)]
  reminder.dispatched("ses_parent", model, "ses_child", candidates)
  reminder.finished("ses_child")
  candidates.push(pick("pick_2", 2))
  reminder.dispatched("ses_parent", model, "ses_child", candidates)
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_1")])
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_2"), ready("pick_1")])
  // The earlier pick is still ready and still not a candidate.
  reminder.dispatched("ses_parent", model, "ses_other", candidates)
  reminder.finished("ses_other")
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_2"), ready("pick_1")])
})

test("a still-linked child dispatched again links the new pick, and the unfinished pick is a candidate again", () => {
  const reminder = createRatingReminder({ open })
  const candidates = [pick("pick_1", 1)]
  reminder.dispatched("ses_parent", model, "ses_child", candidates)
  candidates.push(pick("pick_2", 2))
  reminder.dispatched("ses_parent", model, "ses_child", candidates)
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_2")])
  reminder.dispatched("ses_parent", model, "ses_other", candidates)
  reminder.finished("ses_other")
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_1"), ready("pick_2")])
})

test("a still-linked child dispatched again without a pick drops its link", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_1", 1)])
  reminder.dispatched("ses_parent", model, "ses_child", [])
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_parent"), [], "the finish belongs to the run without a pick")
})

test("a child linked by another session is relinked by its latest dispatch only", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_a", model, "ses_child", [pick("pick_a", 1)])
  reminder.dispatched("ses_b", model, "ses_child", [pick("pick_b", 1)])
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_a"), [])
  assert.deepEqual(reminder.pending("ses_b"), [ready("pick_b")])
})

test("dispatched children are remembered for at most 256, oldest dropped", () => {
  const reminder = createRatingReminder({ open })
  for (let i = 0; i <= 256; i++) reminder.dispatched("ses_parent", model, `ses_d${i}`, [])
  reminder.finished("ses_d256")
  reminder.dispatched("ses_parent", model, "ses_d256", [pick("pick_kept", 1)])
  assert.deepEqual(reminder.pending("ses_parent"), [], "a remembered child's earlier finish is not kept")
})

test("a resumed child no longer remembered is not ready until the resumed run finishes", () => {
  const reminder = createRatingReminder({ open })
  reminder.dispatched("ses_parent", model, "ses_child", [])
  for (let i = 0; i < 256; i++) reminder.dispatched("ses_parent", model, `ses_u${i}`, [])
  reminder.finished("ses_child")
  reminder.dispatched("ses_parent", model, "ses_child", [pick("pick_fresh", 1)], true)
  assert.deepEqual(reminder.pending("ses_parent"), [], "the earlier run's finish is not the resumed run's")
  reminder.finished("ses_child")
  assert.deepEqual(reminder.pending("ses_parent"), [ready("pick_fresh")])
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

test("a vote is counted per area, and the lab prefix makes no difference", () => {
  const model = { creator: "~z-ai", key: "glm-x" }
  const key = ratingVoteKey("ses_a", model, "implementation", "frontend")
  assert.equal(key, ratingVoteKey("ses_a", { ...model, creator: "z-ai" }, "implementation", "frontend"))
  assert.notEqual(key, ratingVoteKey("ses_a", model, "implementation"))
  assert.notEqual(key, ratingVoteKey("ses_a", model, "implementation", "backend"))
})
