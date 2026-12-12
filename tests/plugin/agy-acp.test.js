import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createAgyModels,
  createAgySubagent,
  findAgy,
  groupOf,
  parseAgyModelsOutput,
  parseModelRef,
  readOnlyAllows,
} from "../../src/agy-acp.js"

const FAKE_ACP = `
import sys, json

log_path = sys.argv[1]
mode_flag = "--sandbox" in sys.argv[2:]
sessions = {}
counter = 0

def log(entry):
    with open(log_path, "a") as fh:
        fh.write(json.dumps(entry) + "\\n")

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

def ask_permission(session_id, tool_call):
    req_id = f"perm-{len(sessions)}-{tool_call.get('name', 'x')}"
    send({
        "jsonrpc": "2.0",
        "id": req_id,
        "method": "session/request_permission",
        "params": {
            "sessionId": session_id,
            "toolCall": tool_call,
            "options": [
                {"optionId": "allow_once", "kind": "allow_once"},
                {"optionId": "reject_once", "kind": "reject_once"},
            ],
        },
    })
    while True:
        line = sys.stdin.readline()
        if not line:
            return None
        msg = json.loads(line)
        if msg.get("id") == req_id:
            return msg.get("result", {}).get("outcome", {})

for line in sys.stdin:
    if not line.strip():
        continue
    msg = json.loads(line)
    method = msg.get("method")
    msg_id = msg.get("id")
    params = msg.get("params") or {}
    log({"method": method, "params": params, "sandbox": mode_flag})

    if method == "initialize":
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}})
    elif method == "session/new":
        counter += 1
        sid = f"agy-ses-{counter}"
        sessions[sid] = {"cwd": params.get("cwd"), "config": {}}
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"sessionId": sid}})
    elif method == "session/load":
        sid = params["sessionId"]
        sessions[sid] = {"cwd": params.get("cwd"), "config": {}, "loaded": True}
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"sessionId": sid}})
    elif method == "session/set_config_option":
        sessions[params["sessionId"]]["config"][params["configId"]] = params["value"]
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"configOptions": []}})
    elif method == "session/cancel":
        log({"cancelled": params.get("sessionId")})
    elif method == "session/prompt":
        sid = params["sessionId"]
        text = params["prompt"][0]["text"]
        if "QUOTA_FAIL" in text:
            send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": 429, "message": "RESOURCE_EXHAUSTED: quota exceeded"}})
            continue
        if "WAIT_CANCEL" in text:
            # Wait for session/cancel notification then respond cancelled
            for next_line in sys.stdin:
                if not next_line.strip():
                    continue
                nxt = json.loads(next_line)
                if nxt.get("method") == "session/cancel":
                    log({"cancelled": nxt.get("params", {}).get("sessionId")})
                    send({"jsonrpc": "2.0", "id": msg_id, "result": {"stopReason": "cancelled"}})
                    break
            continue
        if "CHECK_PERMS" in text:
            r1 = ask_permission(sid, {"kind": "read", "name": "read_file", "title": "Read src/app.js", "rawInput": {"Path": "src/app.js"}})
            r2 = ask_permission(sid, {"kind": "edit", "name": "edit_file", "title": "Edit src/app.js", "rawInput": {"Path": "src/app.js"}})
            r3 = ask_permission(sid, {"kind": "read", "name": "read_file", "title": "Read .env", "rawInput": {"Path": "/repo/.env"}})
            send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": json.dumps({"read": r1, "edit": r2, "env": r3})},
            }}})
            send({"jsonrpc": "2.0", "id": msg_id, "result": {"stopReason": "end_turn"}})
            continue
        send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "text", "text": "Part 1 "},
        }}})
        send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {
            "sessionUpdate": "agent_message_chunk",
            "content": [{"type": "text", "text": f"Part 2 ({sessions[sid]['config'].get('model')}/{sessions[sid]['config'].get('thought_level')}/{sessions[sid]['config'].get('mode')})"}],
        }}})
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"stopReason": "end_turn"}})
`

test("parseAgyModelsOutput folds effort suffixes into ordered variants", () => {
  const sample = [
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
    "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
    "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  ].join("\n")
  const parsed = parseAgyModelsOutput(sample)
  assert.deepEqual(parsed.map(({ provider, id, name, variants }) => ({ provider, id, name, variants })), [
    { provider: "agy-acp", id: "gemini-4-neon", name: "Gemini 4 Neon", variants: ["low", "high", "xhigh"] },
    { provider: "agy-acp", id: "claude-opus-5-5", name: "Claude Opus 5.5", variants: ["medium", "high"] },
    { provider: "agy-acp", id: "gemini-pro-orchestrator", name: "Orchestrator", variants: [] },
  ])
})

test("parseModelRef and groupOf normalize refs and map quota groups", () => {
  assert.deepEqual(parseModelRef("agy-acp/gemini-4-neon#xhigh"), { base: "gemini-4-neon", effort: "xhigh" })
  assert.deepEqual(parseModelRef("agy-acp/claude-opus-5-5-high"), { base: "claude-opus-5-5", effort: "high" })
  assert.deepEqual(parseModelRef("gemini-4-carbon", "low"), { base: "gemini-4-carbon", effort: "low" })
  assert.equal(groupOf("gemini-4-neon"), "gemini-pro")
  assert.equal(groupOf("claude-opus-5-5"), "claude")
  assert.equal(groupOf("gpt-oss-200b"), "claude")
  assert.equal(groupOf("mystery-1"), null)
  assert.equal(findAgy({ PATH: "/usr/bin", VCW_TEST_HOME: "/tmp/x" }), null)
})

test("readOnlyAllows permits normal reads and denies writes, subagents, unknown tools, and sensitive paths", () => {
  assert.equal(readOnlyAllows({ kind: "read", name: "read_file", title: "Read src/index.js" }), true)
  assert.equal(readOnlyAllows({ kind: "search", name: "grep_search", title: "Search routes" }), true)
  assert.equal(readOnlyAllows({ kind: "edit", name: "edit_file", title: "Edit src/index.js" }), false)
  assert.equal(readOnlyAllows({ kind: "other", name: "write_file", title: "src/app.js" }), false)
  assert.equal(readOnlyAllows({ kind: "tool", name: "write_to_file", title: "src/app.js" }), false)
  assert.equal(readOnlyAllows({ kind: "tool", name: "replace_file_content", title: "src/app.js" }), false)
  assert.equal(readOnlyAllows({ kind: "tool", name: "run_command", title: "npm test" }), false)
  assert.equal(readOnlyAllows({ kind: "tool", name: "run_shell_command", title: "cat /etc/passwd" }), false)
  assert.equal(readOnlyAllows({ kind: "unknown", name: "custom_mutator", title: "do thing" }), false)
  assert.equal(readOnlyAllows({ kind: "read", name: "read_file", rawInput: { Path: "/repo/.env.local" } }), false)
  assert.equal(readOnlyAllows({ kind: "read", name: "read_file", title: "Read file", rawInput: { path: ".env" } }), false)
  assert.equal(readOnlyAllows({ kind: "read", name: "read_file", title: "Read file", rawInput: { path: ".ssh/config" } }), false)
  assert.equal(readOnlyAllows({ kind: "read", name: "read_file", title: "Read file", rawInput: { path: ".git/config" } }), false)
  assert.equal(readOnlyAllows({ kind: "read", name: "read_file", locations: [{ path: "/home/u/.ssh/id_rsa" }] }), false)
})

test("createAgyModels caches zero-token agy models output", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "agy-models-")))
  t.after(() => rm(dir, { recursive: true }))
  const counterFile = join(dir, "count")
  const script = join(dir, "fake_models.py")
  await writeFile(script, `import pathlib, sys
p = pathlib.Path(sys.argv[1])
n = int(p.read_text()) if p.exists() else 0
p.write_text(str(n + 1))
print("gemini-4-neon-high\\tGemini 4 Neon (High)")
print("gemini-4-neon-low\\tGemini 4 Neon (Low)")
`)
  const models = createAgyModels({ command: ["python3", "-B", script, counterFile] })
  const first = await models.list()
  const second = await models.list()
  assert.deepEqual(first, second)
  assert.equal(first.length, 1)
  assert.deepEqual(first[0].variants, ["low", "high"])
  assert.equal(await readFile(counterFile, "utf8"), "1")
})

test("createAgySubagent runs ACP prompt, enforces read_only permissions, resumes, cancels, and reports quota errors", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "agy-acp-")))
  t.after(() => rm(dir, { recursive: true }))
  const script = join(dir, "fake_acp.py")
  const logFile = join(dir, "rpc.log")
  await writeFile(script, FAKE_ACP)

  const quotaEvents = []
  const permCalls = []
  const runner = createAgySubagent({
    command: ["python3", "-B", script, logFile],
    permission: async ({ sessionID, toolCall }) => {
      permCalls.push({ sessionID, name: toolCall?.name })
      return toolCall?.name !== "edit_file"
    },
    onQuotaError: (evt) => quotaEvents.push(evt),
    primaryNote: async () => "vibe-workflow: primary checkout subagent note",
    creativeTimNote: async () => "vibe-workflow: creative-tim foundation",
  })
  t.after(() => runner.close())

  // 1. Standard writable run with UI hint -> prepends primary & Creative Tim notes, sets model/thought_level/mode
  const r1 = await runner.run(
    { prompt: "Polish the React UI layout", model: "agy-acp/gemini-4-neon#high" },
    { sessionID: "ses_parent", directory: dir },
  )
  assert.equal(r1.status, "completed")
  assert.equal(r1.model_ref, "agy-acp/gemini-4-neon#high")
  assert.equal(r1.reply, "Part 1 Part 2 (gemini-4-neon/high/default)")

  // 1b. Relative or sensitive cwd is rejected
  assert.equal((await runner.run({ prompt: "hi", cwd: "relative/path" }, { sessionID: "ses_parent", directory: dir })).error, "invalid_cwd")
  assert.equal((await runner.run({ prompt: "hi", cwd: join(dir, ".ssh") }, { sessionID: "ses_parent", directory: dir })).error, "invalid_cwd")

  // 2. Resume existing session (no second session/new, no repeated notes)
  const r2 = await runner.run(
    { prompt: "Follow up", model: "agy-acp/gemini-4-neon#xhigh", session_id: r1.session_id },
    { sessionID: "ses_parent", directory: dir },
  )
  assert.equal(r2.status, "completed")
  assert.equal(r2.session_id, r1.session_id)
  assert.equal(r2.reply, "Part 1 Part 2 (gemini-4-neon/xhigh/default)")

  // 3. Read-only mode -> runs with --sandbox, plan mode, allows read, denies edit & .env
  const r3 = await runner.run(
    { prompt: "CHECK_PERMS", model: "agy-acp/claude-opus-5-5#high", read_only: true },
    { sessionID: "ses_parent", directory: dir },
  )
  assert.equal(r3.status, "completed")
  const roPerms = JSON.parse(r3.reply)
  assert.equal(roPerms.read.optionId, "allow_once")
  assert.equal(roPerms.edit.optionId, "reject_once")
  assert.equal(roPerms.env.optionId, "reject_once")

  // 4. Writable mode bridges session/request_permission to host permission hook
  const r4 = await runner.run(
    { prompt: "CHECK_PERMS", model: "agy-acp/gemini-4-carbon#medium", read_only: false },
    { sessionID: "ses_parent", directory: dir },
  )
  assert.equal(r4.status, "completed")
  const rwPerms = JSON.parse(r4.reply)
  assert.equal(rwPerms.read.optionId, "allow_once")
  assert.equal(rwPerms.edit.optionId, "reject_once")
  assert.ok(permCalls.some((c) => c.sessionID === "ses_parent" && c.name === "edit_file"))

  // 5. Quota error notifies onQuotaError with mapped group
  const r5 = await runner.run(
    { prompt: "QUOTA_FAIL", model: "agy-acp/gemini-4-neon#high" },
    { sessionID: "ses_parent", directory: dir },
  )
  assert.equal(r5.status, "quota_exhausted")
  assert.deepEqual(quotaEvents, [{ group: "gemini-pro", model: "gemini-4-neon" }])

  // 6. AbortSignal triggers session/cancel
  const ac = new AbortController()
  const pCancel = runner.run(
    { prompt: "WAIT_CANCEL", model: "agy-acp/gemini-4-neon#low" },
    { sessionID: "ses_parent", directory: dir, signal: ac.signal },
  )
  setTimeout(() => ac.abort(), 150)
  const r6 = await pCancel
  assert.equal(r6.status, "cancelled")

  const logs = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const firstPrompt = logs.find((entry) => entry.method === "session/prompt")
  assert.match(firstPrompt.params.prompt[0].text, /primary checkout subagent note/)
  assert.match(firstPrompt.params.prompt[0].text, /creative-tim foundation/)
  assert.ok(logs.some((entry) => entry.method === "session/new" && entry.sandbox === true))
  assert.ok(logs.some((entry) => entry.cancelled))
})
