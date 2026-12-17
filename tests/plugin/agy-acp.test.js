import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { test } from "node:test"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import plugin from "../../index.js"
import { createAgyRuns, messageID, ownerIdentity, renderResult } from "../../src/agy-runs.js"
import {
  createAgyModels,
  createAgySubagent,
  findAgy,
  groupOf,
  hostChecks,
  parseAgyModelsOutput,
  parseModelRef,
  sharedAgySessionMaps,
} from "../../src/agy-acp.js"

const state = await realpath(await mkdtemp(join(tmpdir(), "agy-test-state-")))
process.env.XDG_STATE_HOME = state
const grant = join(state, "vibe-workflow/agy-cli/enabled.json")
await mkdir(join(grant, ".."), { recursive: true, mode: 0o700 })
test.beforeEach(() => writeFile(grant, "true\n", { mode: 0o600 }))
test.after(() => rm(state, { recursive: true }))

const FAKE_ACP = `
import os, select, sys, json

log_path = sys.argv[1]
history_dir = os.path.dirname(log_path)
mode_flag = "--sandbox" in sys.argv[2:]
sessions = {}
counter = 0
prefix = next((arg.split("=", 1)[1] for arg in sys.argv[2:] if arg.startswith("--session-prefix=")), "")

def log(entry):
    with open(log_path, "a") as fh:
        fh.write(json.dumps(entry) + "\\n")

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

def history_path(sid):
    return os.path.join(history_dir, "history-" + sid + ".json")

def read_history(sid):
    if not os.path.exists(history_path(sid)):
        return []
    with open(history_path(sid)) as fh:
        return json.load(fh)

def remember(sid, text):
    entries = read_history(sid)
    entries.append(text)
    with open(history_path(sid), "w") as fh:
        json.dump(entries, fh)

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
        if msg.get("method") == "session/cancel":
            return {}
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

    if "result" in msg:
        log({"late":msg["result"]})
    elif method == "initialize":
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}}})
    elif method == "session/new":
        counter += 1
        sid = f"agy-ses-{prefix}{counter}"
        sessions[sid] = {"cwd": params.get("cwd"), "config": {}}
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"sessionId": sid}})
    elif method == "session/load":
        sid = params["sessionId"]
        if sid.startswith("slowload-"):
            continue
        if sid.startswith("missing-"):
            send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32002, "message": "Session not found"}})
            continue
        sessions[sid] = {"cwd": params.get("cwd"), "config": {}, "loaded": True}
        for entry in read_history(sid):
            send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {
                "sessionUpdate": "user_message_chunk",
                "content": {"type": "text", "text": entry},
            }}})
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"sessionId": sid}})
    elif method == "session/set_config_option":
        sessions[params["sessionId"]]["config"][params["configId"]] = params["value"]
        send({"jsonrpc": "2.0", "id": msg_id, "result": {"configOptions": []}})
    elif method == "session/cancel":
        log({"cancelled": params.get("sessionId")})
    elif method == "session/close":
        sessions.pop(params["sessionId"], None)
        send({"jsonrpc": "2.0", "id": msg_id, "result": {}})
    elif method == "session/prompt":
        sid = params["sessionId"]
        text = params["prompt"][0]["text"]
        remember(sid, text)
        def update(**data):
            send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": data}})
        if "OpenCode restarted" in text and read_history(sid):
            # A continuation resumes the session's first prompt, as AGY resumes its interrupted work.
            text = read_history(sid)[0]
        if "WAIT_FILE " in text:
            marker = text.split("WAIT_FILE ", 1)[1].split()[0]
            cancelled = False
            while not os.path.exists(marker):
                ready, _, _ = select.select([sys.stdin], [], [], 0.05)
                if not ready:
                    continue
                next_line = sys.stdin.readline()
                if not next_line:
                    break
                if not next_line.strip():
                    continue
                nxt = json.loads(next_line)
                if nxt.get("method") == "session/cancel":
                    log({"cancelled": nxt.get("params", {}).get("sessionId")})
                    cancelled = True
                    break
            if cancelled:
                send({"jsonrpc": "2.0", "id": msg_id, "result": {"stopReason": "cancelled"}})
            else:
                update(sessionUpdate="agent_message_chunk", content={"type": "text", "text": "waited"})
                send({"jsonrpc": "2.0", "id": msg_id, "result": {"stopReason": "end_turn"}})
            continue
        if "TITLE_EDIT" in text:
            path = sessions[sid]["cwd"] + "/work.js"
            call = {"toolCallId":"file", "kind":"edit", "locations":[{"path":path}],
                    "rawInput":{"Path":path, "Target":"x", "Replacement":"y"}}
            if "NO_PERMISSION" not in text:
                decision = ask_permission(sid, call)
                if decision.get("optionId") == "allow_once":
                    with open(path, "a") as out:
                        out.write("y")
            if "NO_RESULT" not in text:
                for _ in range(2):
                    update(sessionUpdate="tool_call_update", toolCallId="file",
                        status="failed" if "FAIL_EDIT" in text else "completed",
                        **({"name":"run_command"} if "WRONG_NAME" in text else {}),
                        **({"locations":[{"path":"other"}]} if "MISMATCH" in text else {}))
            update(sessionUpdate="agent_message_chunk", content="result")
            send({"jsonrpc":"2.0","id":msg_id,"result":{"stopReason":"cancelled" if "CANCEL" in text else "end_turn"}})
            continue
        if "PROBE " in text:
            tool = json.loads(text.split("PROBE ", 1)[1])
            update(sessionUpdate="agent_message_chunk", content="working")
            for request in tool if isinstance(tool, list) else [tool]:
                decision = ask_permission(sid, request)
            if decision.get("optionId") == "allow_once":
                update(sessionUpdate="agent_message_chunk", content="allow_once")
            stop = "max_tokens" if "INTERRUPT_PROBE " in text else "end_turn"
            send({"jsonrpc":"2.0","id":msg_id,"result":{"stopReason":stop}})
            continue
        if "PARTIAL" in text:
            update(sessionUpdate="agent_message_chunk", content="draft")
            send({"jsonrpc":"2.0", "id":msg_id, "result":{"stopReason": text.split()[-1]}})
            continue
        if "LONG_REPLY" in text:
            count, size = map(int, text.split()[-2:])
            for _ in range(count):
                update(sessionUpdate="agent_message_chunk", content="x" * size)
            update(sessionUpdate="agent_message_chunk", content="done")
            send({"jsonrpc":"2.0","id":msg_id,"result":{"stopReason":"end_turn"}})
            continue
        if "UNRELATED_ERROR" in text:
            send({"jsonrpc":"2.0","id":msg_id,"error":{"code":-32603,"message":"private detail","data":{"input":"rate limit 429"}}})
            continue
        if "ACCESS_EXPIRED" in text:
            if "AFTER_WORK" in text:
                update(sessionUpdate="agent_message_chunk", content="working")
            send({"jsonrpc":"2.0","id":msg_id,"error":{"code":-32603,"message":"Access token expired: private detail"}})
            continue
        if "QUOTA_FAIL" in text:
            if "AFTER_WORK" in text:
                update(sessionUpdate="tool_call", toolCallId="edit", kind="edit", status="completed")
            send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": 429, "message": "RESOURCE_EXHAUSTED: quota exceeded"}})
            continue
        if "NO_TEXT" in text or "BLANK_TEXT" in text or "FAILED_TOOL" in text:
            if "FAILED_TOOL" in text:
                update(sessionUpdate="agent_message_chunk", content={"type":"text", "text":"I'll check the file."})
                update(sessionUpdate="tool_call", toolCallId="cmd", kind="execute", status="in_progress")
                ask_permission(sid, {"kind":"execute", "name":"run_command", "rawInput":{"CommandLine":"ls"}})
                if "ALT_EVENT" in text:
                    update(type="tool_call", toolCallId="cmd", status="failed")
                else:
                    update(sessionUpdate="tool_call_update", toolCallId="cmd", status="failed")
            if "BLANK_TEXT" in text:
                update(sessionUpdate="agent_message_chunk", content={"type":"text", "text":"  \\n"})
            if "RECOVER" in text:
                update(sessionUpdate="agent_message_chunk", content={"type":"text", "text":"Use >= at the threshold."})
            send({"jsonrpc":"2.0", "id":msg_id, "result":{"stopReason":"end_turn"}})
            continue
        if "WAIT_CANCEL" in text:
            # Wait for session/cancel notification then respond cancelled
            for next_line in sys.stdin:
                if not next_line.strip():
                    continue
                nxt = json.loads(next_line)
                if nxt.get("method") == "session/cancel":
                    log({"cancelled": nxt.get("params", {}).get("sessionId")})
                    if "NO_REPLY" not in text:
                        send({"jsonrpc": "2.0", "id": msg_id, "result": {"stopReason": "cancelled"}})
                    break
            continue
        if "EDIT_FIRST" in text:
            path = sessions[sid]["cwd"] + "/tests/run/test_adapters.py"
            decision = ask_permission(sid, {"kind":"edit", "locations":[{"path":path}],
                "rawInput":{"Path":path, "Target":"private text", "Replacement":"new text"}})
            log({"edit":decision})
            if decision.get("optionId") == "allow_once":
                update(sessionUpdate="agent_message_chunk", content="allow_once")
            elif "SECOND_BLOCK" in text:
                ask_permission(sid, {"kind":"other"})
            send({"jsonrpc":"2.0", "id":msg_id, "result":{"stopReason":"end_turn"}})
            continue
        if "CHECK_PERMS" in text:
            r1 = ask_permission(sid, {"kind": "read", "name": "read_file", "title": "Read src/app.js", "rawInput": {"Path": "src/app.js"}})
            r2 = ask_permission(sid, {"kind": "edit", "name": "edit_file", "title": "Edit file", "rawInput": {"TargetFile": "src/app.js", "Content": "private text"}})
            r3 = ask_permission(sid, {"kind": "read", "name": "read_file", "title": "Read .env", "rawInput": {"Path": "/repo/.env"}})
            shell = ask_permission(sid, {"kind": "execute", "name": "run_command", "title": "Run", "rawInput": {"CommandLine": "git status"}})
            other = ask_permission(sid, {"kind": "other", "name": "custom"})
            send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": {
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": json.dumps({"read": r1, "edit": r2, "env": r3, "shell": shell, "other": other})},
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

test("malformed AGY refs never silently dispatch the default model or effort", async (t) => {
  const { directory, command, log } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  for (const model of ["bird#unknown", "bird#low#high", "bird#", "agy-acp/", "other/bird", "bird-low#high"]) {
    const result = await runner.run({ prompt: "read", model }, { directory, sessionID: "parent" })
    assert.equal(result.error, "invalid_model", model)
  }
  const conflict = await runner.run({ prompt: "read", model: "bird#low", effort: "high" }, { directory, sessionID: "parent" })
  assert.equal(conflict.error, "invalid_model")
  await assert.rejects(readFile(log), { code: "ENOENT" })
})

async function permissionProbe(t, decide, options = {}) {
  const calls = []
  const run = await noticeHarness(t, undefined, async request => {
    if (request.action === "subagent") return
    calls.push(request)
    await decide?.(request)
  }, options)
  const probe = async (tool, read_only = false) => {
    calls.length = 0
    return run({ prompt: `PROBE ${JSON.stringify(tool)}`, read_only })
  }
  return { probe, calls }
}

test("paths through a file are asked about like native requests", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const { directory } = fixture
  await writeFile(join(directory, "private-marker"), "")
  let deny = true
  const { probe, calls } = await permissionProbe(t, () => { if (deny) throw new Error("denied") }, { fixture })
  const read = Path => ({ kind: "read", rawInput: { Path } })
  const blocked = read("private-marker/child")
  assert.deepEqual(hostChecks(blocked, directory, directory).checks,
    [{ action: "read", resources: ["private-marker/child"], save: ["*"] }])
  const denied = await probe(blocked, true)
  assert.deepEqual(calls.map(c => [c.agent, c.action, c.resources]), [["explore", "read", ["private-marker/child"]]])
  assert.equal(denied.error, "agy_permission_denied")
  assert.ok(!("reason" in denied))
  deny = false
  assert.match((await probe({ ...blocked, kind: "edit" })).reply, /allow_once/)
  assert.deepEqual(calls.map(c => [c.agent, c.action, c.resources]), [["general", "edit", ["private-marker/child"]]])
  assert.equal((await probe(read(""))).error, "agy_permission_invalid")
})

test("a path that becomes a file during approval keeps the same decision", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const parent = join(fixture.directory, "parent")
  await mkdir(parent)
  const run = await noticeHarness(t, undefined, async request => {
    if (request.resources[0] !== "parent/child") return
    await rm(parent, { recursive: true })
    await writeFile(parent, "")
  }, { fixture })
  const read = { kind: "read", rawInput: { Path: "parent/child" } }
  const changed = await run({ prompt: `PROBE ${JSON.stringify(read)}` })
  assert.match(changed.reply, /allow_once/)
  const interrupted = await run({ prompt: `INTERRUPT_PROBE ${JSON.stringify(read)}` })
  assert.equal(interrupted.error, "agy_incomplete_reply")
  for (const result of [changed, interrupted]) assert.ok(!("reason" in result))
})

test("batch edits are single file decisions even when AGY sends multiple replacements", { timeout: 10000 }, async t => {
  let deny = false
  const { probe, calls } = await permissionProbe(t, () => { if (deny) throw new Error("private denial") })
  const Path = "tests/run/test_adapters.py"
  const edit = { Target: "private text", Replacement: "private text ../other" }
  for (const count of [2, 3]) {
    const tool = { kind: "edit", locations: [{ path: Path }], rawInput: { Path, Edits: Array(count).fill(edit) } }
    deny = false
    assert.match((await probe(tool)).reply, /allow_once/)
    assert.deepEqual(calls.map(c => [c.agent, c.action, c.resources]), [["general", "edit", [Path]]])
    deny = true
    const result = await probe(tool)
    assert.equal(result.error, "agy_permission_denied")
    assert.equal(result.operation, "edit")
    assert.doesNotMatch(JSON.stringify([calls, result]), /private/)
  }
  for (const rawInput of [{ Path, Edits: [] }, { Edits: [edit] }, { Path, Edits: [{ ...edit, Path: "other" }] },
    { Path, Edits: [edit, null] }, { Path, Edits: [{ Target: "missing" }] }]) {
    assert.equal((await probe({ kind: "edit", rawInput, locations: [{ path: Path }] })).error, "agy_permission_invalid")
    assert.equal(calls.length, 0)
  }
})

test("forwarded operations use native action resources and reject ambiguous input", { timeout: 10000 }, async t => {
  const { probe, calls } = await permissionProbe(t)
  for (const [tool, action, resource] of [
    [{ kind: "read", rawInput: { Path: "src/../file", ByteOffset: 4, StartLine: 1 } }, "read", "file"],
    [{ kind: "edit", rawInput: { TargetFile: "file", CodeContent: "private", Overwrite: true } }, "edit", "file"],
    [{ kind: "delete", rawInput: { Path: "file" } }, "edit", "file"],
    [{ kind: "search", name: "grep_search", rawInput: { SearchPath: "src", Query: "a.*" } }, "grep", "a.*"],
    [{ kind: "search", name: "find_by_name", rawInput: { SearchDirectory: "src", Pattern: "*.js" } }, "glob", "*.js"],
    [{ kind: "fetch", rawInput: { Url: "https://example.org/a" } }, "webfetch", "https://example.org/a"],
    [{ kind: "other", name: "search_web", rawInput: { Query: "tutorial" } }, "websearch", "tutorial"],
    [{ kind: "execute", rawInput: { CommandLine: "git status", Cwd: "." } }, "shell", "git status"],
    [{ kind: "execute", rawInput: { CommandLine: "pwd", WaitMsBeforeAsync: 500, toolSummary: "private" } }, "shell", "pwd"],
  ]) {
    assert.match((await probe(tool)).reply, /allow_once/, action)
    assert.deepEqual(calls.map(c => [c.action, c.resources]), [[action, [resource]]])
  }
  for (const tool of [{ kind: "execute", rawInput: { CommandLine: "pwd", command: "ls" } },
    { kind: "edit", title: "edit private file" }, { kind: "fetch", rawInput: { Url: "private" } },
    { kind: "read", name: "run_command", rawInput: { Path: "a" } }]) {
    assert.equal((await probe(tool)).error, "agy_permission_invalid")
    assert.equal(calls.length, 0)
  }
  const unsupported = await probe({ kind: "private", name: "private" })
  assert.equal(unsupported.error, "agy_permission_unsupported")
  assert.equal(unsupported.operation, "unknown")
  assert.doesNotMatch(JSON.stringify(unsupported), /private/)
  assert.equal((await probe({ kind: "other", name: "custom" }, true)).error, "agy_permission_unsupported")
  assert.equal((await probe({ kind: "read", name: "run_command", rawInput: { Path: "a" } }, true)).error, "agy_permission_invalid")
  assert.equal(calls.length, 0)
})

test("shell execution metadata leaves permission decisions to OpenCode", { timeout: 10000 }, async t => {
  let deny = false
  const { probe, calls } = await permissionProbe(t, c => {
    if (deny && c.action === "shell") throw new Error("denied")
  })
  const tool = extra => ({ kind: "execute", name: "run_command", rawInput: { CommandLine: "pwd", ...extra } })
  const timing = { NotificationTimeoutSeconds: 120, WaitMsBeforeAsync: 500, toolSummary: "private" }
  assert.match((await probe(tool(timing))).reply, /allow_once/)
  assert.deepEqual(calls.map(c => [c.agent, c.action, c.resources]), [["general", "shell", ["pwd"]]])
  assert.equal(calls[0].save, undefined)

  const background = tool({ ...timing, Cwd: "/outside", IsDaemon: true, RunPersistent: false, BypassSandbox: false,
    SafeToAutoRun: true, Blocking: false, Timeout: 0, RetryDelayMs: 10, PollIntervalMilliseconds: 5, MaxWaitMinutes: 0.5 })
  deny = true
  assert.equal((await probe(background)).error, "agy_permission_denied")
  assert.deepEqual(calls.map(c => [c.action, c.resources]), [["external_directory", ["/outside/*"]], ["shell", ["pwd"]]])
  assert.equal((await probe(background, true)).error, "agy_permission_denied")
  assert.deepEqual(calls.map(c => [c.agent, c.action, c.resources]), [
    ["explore", "external_directory", ["/outside/*"]], ["explore", "shell", ["pwd"]],
  ])
  assert.equal(calls[1].save, undefined)

  for (const extra of [{ NotificationTimeoutSeconds: "120" }, { TimeoutMs: { Path: "file" } }, { items: 5 },
    { Blocking: "false" }, { BypassSandbox: 0 }, { Path: "other" }, { Cwd: ".", workdir: "." }]) {
    assert.equal((await probe(tool(extra))).error, "agy_permission_invalid")
    assert.equal(calls.length, 0)
  }
  assert.equal(hostChecks(tool({ TimeoutMs: Infinity }), state, state).error, "agy_permission_invalid")
})

test("external permissions cover all targets before access and stop at denial", { timeout: 10000 }, async t => {
  let deny = false
  const { probe, calls } = await permissionProbe(t, c => {
    if (deny && c.action === "external_directory") throw new Error("denied")
  }, { worktree: "/" })
  const move = { kind: "move", rawInput: { from: "file", to: "/outside/new", Description: "rename" } }
  await probe(move)
  assert.deepEqual(calls.map(c => [c.action, c.resources]), [
    ["external_directory", ["/outside/*"]], ["edit", ["file", "/outside/new"]],
  ])
  await probe({ kind: "execute", rawInput: { command: "pwd", cwd: "/outside" } })
  assert.deepEqual(calls.map(c => [c.action, c.resources]), [
    ["external_directory", ["/outside/*"]], ["shell", ["pwd"]],
  ])
  await probe({ kind: "execute", rawInput: { CommandLine: "pwd" }, locations: [{ path: "/outside/work" }] })
  assert.deepEqual(calls.map(c => c.resources), [["/outside/*"], ["pwd"]])
  await probe({ kind: "glob", rawInput: { Pattern: "/outside/*.js" } })
  assert.deepEqual(calls.map(c => c.resources), [["/outside/*"], ["/outside/*.js"]])
  for (const Pattern of ["../*.js", ".."]) {
    assert.match((await probe({ kind: "glob", rawInput: { Pattern } }, true)).reply, /allow_once/)
    assert.deepEqual(calls.map(c => c.action), ["external_directory", "glob"])
  }
  deny = true
  assert.equal((await probe({ kind: "read", rawInput: { Path: "/outside/file" } }, true)).error, "agy_permission_denied")
  assert.deepEqual(calls.map(c => c.action), ["external_directory"])
  assert.equal((await probe(move)).error, "agy_permission_denied")
  assert.deepEqual(calls.map(c => c.action), ["external_directory"])
  for (const mismatch of [false, true]) {
    const fixture = await fakeCommand(t)
    const other = await permissionProbe(t, undefined, { fixture, worktree: join(fixture.directory, ".."), mismatch })
    await other.probe({ kind: "read", rawInput: { Path: "../sibling" } })
    assert.deepEqual(other.calls.map(c => c.action), mismatch ? ["external_directory", "read"] : ["read"])
  }
})

test("linked workspaces resolve relative parents and normalize the worktree boundary", async t => {
  const { directory } = await fakeCommand(t)
  const real = await fakeCommand(t)
  const alias = join(directory, "workspace")
  await symlink(real.directory, alias)
  const read = Path => ({ kind: "read", rawInput: { Path } })
  const sibling = hostChecks(read("../other"), alias, alias, directory)
  assert.equal(sibling.checks[0].action, "external_directory")
  assert.ok(sibling.checks.at(-1).resources.includes(join(real.directory, "../other")))
  const local = hostChecks(read(join(real.directory, "file")), alias, alias, directory)
  assert.deepEqual(local.checks, [{ action: "read", resources: ["file"], save: ["*"] }])
  assert.equal(hostChecks(read("/outside/file"), directory, directory, "/./").checks[0].action, "external_directory")
})

test("malformed locations and nested shell metadata never authorize a tool", async t => {
  const { directory } = await fakeCommand(t)
  for (const tool of [
    { kind: "execute", rawInput: { command: "pwd" }, locations: [{}] },
    { kind: "execute", rawInput: { command: "pwd", description: { Path: "other" } } },
    { kind: "edit", rawInput: false, locations: [{ path: "file" }] },
  ]) assert.equal(hostChecks(tool, directory, directory).error, "agy_permission_invalid")
})

test("links authorize named and resolved paths, never redirected approvals", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const { directory } = fixture
  const link = join(directory, "link")
  for (const dir of ["a", "b"]) {
    await mkdir(join(directory, dir))
    await writeFile(join(directory, dir, "file"), "")
  }
  const point = async target => {
    await rm(link, { force: true })
    await symlink(target, link)
  }
  let swap = false
  const { probe, calls } = await permissionProbe(t, async () => { if (swap) await point("b") }, { fixture })
  const edit = Path => ({ kind: "edit", rawInput: { Path } })
  await point("missing")
  assert.equal((await probe(edit("link/file"))).error, "agy_permission_invalid")
  await writeFile(join(directory, ".env"), "")
  await point(".env")
  assert.match((await probe({ kind: "read", rawInput: { Path: "link" } }, true)).reply, /allow_once/)
  assert.deepEqual(calls[0].resources, ["link", ".env"])
  await point("a")
  await probe(edit("link/file"))
  assert.deepEqual(calls[0].resources, ["link/file", "a/file"])
  // `..` after a link leaves its target, as the file system does; both spellings are asked about.
  await probe(edit("link/../file"))
  assert.deepEqual(calls[0].resources, ["file"])
  const external = await fakeCommand(t)
  await point(external.directory)
  await probe(edit("link/new"))
  assert.deepEqual(calls.map(c => c.resources), [[`${external.directory}/*`], ["link/new", `${external.directory}/new`]])
  swap = true
  for (const tool of [edit("link/new"), edit("link/file"), { kind: "execute", rawInput: { command: "pwd", cwd: "link" } }]) {
    await point("a")
    assert.equal((await probe(tool)).error, "agy_permission_changed")
  }
})

test("forwarded file permissions require every target, including both ends of a move", async (t) => {
  const { directory } = await fakeCommand(t)
  const check = (kind, rawInput, locations) => hostChecks({ kind, rawInput, locations }, directory, directory).checks?.at(-1) ?? null
  assert.equal(check("move", { Path: "src/a", destination: "/outside" }), null)
  assert.equal(check("move", { Path: "src/a" }), null)
  assert.equal(check("move", { source: "src/a", cwd: "src" }), null)
  assert.equal(check("move", { source: "src/a", destination: [] }, [{ path: "src/b" }]), null)
  assert.equal(check("edit", { Path: "src/a", extra: { file: "b" } }), null)
  assert.equal(check("edit", { Files: ["src/a", null] }), null)
  assert.equal(check("read", { Path: "src/a" }, [{}]), null)
  assert.deepEqual(check("move", { source: "src/a", destination: "src/b" }),
    { action: "edit", resources: ["src/a", "src/b"], save: ["*"] })
})

test("AGY edit text requires a valid edit path even with location hints", async (t) => {
  const { directory } = await fakeCommand(t)
  const text = { Target: "old", Replacement: "" }
  const input = { Path: "src/a", ...text }
  const check = (rawInput, kind = "edit", path = "src/a") =>
    hostChecks({ kind, rawInput, locations: [{ path }] }, directory, directory).checks?.at(-1) ?? null
  assert.deepEqual(check(input), { action: "edit", resources: ["src/a"], save: ["*"] })
  for (const bad of [text, { ...input, Path: ["src/a"] },
    { ...input, Target: false }, { ...input, Replacement: {} }, { Path: "src/a", Target: "old" },
    { Path: "src/a", Replacement: "" }, { ...input, unknown: "src/b" }]) assert.equal(check(bad), null)
  assert.equal(check(input, "read"), null)
  assert.deepEqual(check(input, "edit", "../outside").resources, [join(directory, "../outside"), "src/a"])
})

test("Explore follows each OpenCode decision without its own tool or path policy", { timeout: 10000 }, async t => {
  let deny = false
  const { probe, calls } = await permissionProbe(t, () => { if (deny) throw new Error("private denial") })
  for (const [tool, action, resource] of [
    [{ kind: "execute", rawInput: { CommandLine: "git status && pwd" } }, "shell", "git status && pwd"],
    [{ kind: "fetch", rawInput: { Url: "https://example.org" } }, "webfetch", "https://example.org"],
    [{ kind: "other", name: "search_web", rawInput: { Query: "docs" } }, "websearch", "docs"],
    [{ kind: "read", rawInput: { Path: ".env.example" } }, "read", ".env.example"],
    [{ kind: "read", rawInput: { Path: ".ssh/config" } }, "read", ".ssh/config"],
    [{ kind: "search", name: "grep_search", rawInput: { Query: ".env" } }, "grep", ".env"],
    [{ kind: "edit", rawInput: { Path: "file" } }, "edit", "file"],
  ]) {
    deny = false
    assert.match((await probe(tool, true)).reply, /allow_once/, action)
    assert.deepEqual(calls.map(c => [c.agent, c.action, c.resources]), [["explore", action, [resource]]])
    deny = true
    assert.equal((await probe(tool, true)).error, "agy_permission_denied", action)
    assert.equal(calls.length, 1)
  }
})

async function fakeCommand(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "agy-acp-")))
  t.after(() => rm(directory, { recursive: true }))
  const script = join(directory, "fake_acp.py")
  const log = join(directory, "rpc.log")
  await writeFile(script, FAKE_ACP)
  return { directory, log, command: ["python3", "-B", script, log] }
}

test("plugin checks launches as the caller and forwarded requests as the native role", { timeout: 10000 }, async (t) => {
  const { directory, command, log } = await fakeCommand(t)
  const saved = process.env.VCW_TEST_HOME
  process.env.VCW_TEST_HOME = directory
  t.after(() => { if (saved === undefined) delete process.env.VCW_TEST_HOME; else process.env.VCW_TEST_HOME = saved })
  await symlink("/", join(directory, "outside"))
  const context = { sessionID: "parent", agent: "build", messageID: "msg", id: "call" }
  for (const available of [true, false]) {
    const calls = []
    let denyLaunch = false
    let editDecision = () => {}
    let location = { directory }
    const tools = new Map(), synthetics = []
    const cleanup = await plugin.setup({
      location: { directory }, options: { agy_acp_command: command, state_dir: directory },
      tool: { transform: async (fn) => fn({ add: (tool) => tools.set(tool.name, tool) }) },
      skill: { transform: async () => {} }, session: { hook: async () => {}, get: async () => ({ location }),
        synthetic: async (notice) => { synthetics.push(notice) } },
      permission: available ? { assert: async (request) => {
        calls.push(request)
        if (denyLaunch && request.resources.includes("general")) throw new Error("launch denied")
        if (request.action === "edit" && request.agent === "general") return editDecision()
        if (request.resources.includes("src/app.js") || request.action === "shell") throw new Error("denied")
      } } : undefined,
    })
    t.after(cleanup)
    const run = async (input = {}) => {
      const from = synthetics.length
      const answer = JSON.parse((await tools.get("agy_subagent").execute({ prompt: "CHECK_PERMS", ...input }, context)).content)
      return answer.status === "started" ? untilResult(synthetics, answer.session_id, from) : answer
    }
    const approved = await run({ prompt: "EDIT_FIRST" })
    if (!available) {
      assert.equal(approved.error, "agy_permission_unavailable")
      continue
    }
    assert.equal(approved.reply, "allow_once")
    assert.deepEqual(calls.map(c => c.agent), ["build", "general"])
    assert.deepEqual(calls[0].resources, ["general", "agy_subagent"])
    assert.deepEqual(calls[1].resources, ["tests/run/test_adapters.py"])
    assert.ok(calls.every(c => c.sessionID === "parent" && c.source.messageID === "msg" && c.source.id === "call"))
    assert.deepEqual(calls[1].save, ["*"])
    const resume = { session_id: approved.session_id, prompt: "EDIT_FIRST" }
    denyLaunch = true
    await assert.rejects(run(resume), /launch denied/)
    assert.doesNotMatch(await readFile(log, "utf8"), /session\/load/)
    denyLaunch = false
    const pending = Promise.withResolvers()
    const asked = Promise.withResolvers()
    editDecision = () => { asked.resolve(); return pending.promise }
    const waiting = run(resume)
    await asked.promise
    assert.equal((await readFile(log, "utf8")).match(/"edit":/g)?.length, 1)
    pending.resolve()
    assert.equal((await waiting).reply, "allow_once")
    editDecision = () => { throw new Error("private detail") }
    const denied = await run({ ...resume, prompt: "EDIT_FIRST SECOND_BLOCK" })
    assert.equal(denied.error, "agy_permission_denied")
    assert.equal(denied.session_id, approved.session_id)
    assert.doesNotMatch(JSON.stringify([calls, denied]), /private text|new text|private detail/)
    assert.equal((await run({ ...resume, prompt: "NO_TEXT" })).error, "agy_no_final_reply")
    const review = await run({ prompt: "EDIT_FIRST", read_only: true })
    assert.equal(review.reply, "allow_once")
    assert.equal(calls.at(-1).agent, "explore")
    calls.length = 0
    const result = await run()
    const perms = JSON.parse(result.reply)
    assert.equal(perms.edit.optionId, "reject_once")
    assert.equal(perms.read.optionId, "reject_once")
    assert.equal(perms.shell.optionId, "reject_once")
    assert.equal(perms.other.optionId, "reject_once")
    assert.deepEqual(calls.map(c => [c.action, c.resources]), [
      ["subagent", ["general", "agy_subagent"]], ["read", ["src/app.js"]], ["edit", ["src/app.js"]],
      ["external_directory", ["/repo/*"]], ["read", ["/repo/.env"]], ["shell", ["git status"]],
    ])
    assert.ok(calls.slice(1).every(c => c.agent === "general"))
    calls.length = 0
    const follow = await run({ read_only: true, session_id: review.session_id })
    assert.deepEqual(JSON.parse(follow.reply), perms)
    assert.deepEqual(calls.map(c => [c.agent, c.resources]), [
      ["build", ["explore", "agy_subagent"]], ["explore", ["src/app.js"]], ["explore", ["src/app.js"]],
      ["explore", ["/repo/*"]], ["explore", ["/repo/.env"]], ["explore", ["git status"]],
    ])
    assert.equal((await run({ cwd: join(directory, "outside") })).error, "invalid_cwd")
    assert.equal((await run({ cwd: "/" })).error, "invalid_cwd")
    location = undefined
    assert.equal((await run()).error, "invalid_session")
  }
})

test("AGY launches follow the native subagent depth limit", { timeout: 10000 }, async (t) => {
  const { directory, command, log } = await fakeCommand(t)
  const saved = process.env.VCW_TEST_HOME
  process.env.VCW_TEST_HOME = directory
  t.after(() => { if (saved === undefined) delete process.env.VCW_TEST_HOME; else process.env.VCW_TEST_HOME = saved })
  // root ← child ← grandchild: native OpenCode 2.6.0 refuses a subagent from the grandchild at the default depth 2.
  const sessions = { root: {}, child: { parentID: "root" }, grandchild: { parentID: "child" }, orphan: { parentID: "gone" } }
  const calls = []
  const tools = new Map(), synthetics = []
  const cleanup = await plugin.setup({
    location: { directory },
    options: { agy_acp_command: [...command, `--session-prefix=${basename(directory)}-`], state_dir: directory },
    tool: { transform: async (fn) => fn({ add: (tool) => tools.set(tool.name, tool), get: () => undefined }) },
    skill: { transform: async () => {} },
    session: { hook: async () => {}, get: async ({ sessionID }) => {
      if (!sessions[sessionID]) throw new Error(`Session not found: ${sessionID}`)
      return { ...sessions[sessionID], location: { directory } }
    }, synthetic: async (notice) => { synthetics.push(notice) } },
    permission: { assert: async (request) => { calls.push(request) } },
  })
  t.after(cleanup)
  const run = async (sessionID, name = "agy_subagent") => {
    const from = synthetics.length
    try {
      const answer = JSON.parse((await tools.get(name).execute({ agent: "Vibe", description: "Depth check", model: "agy-acp/demo#high",
        ...(name === "agy_subagent" && { agent: undefined }), prompt: "EDIT_FIRST" },
      { sessionID, agent: "general", messageID: "msg", id: "call" })).content)
      return answer.status === "started" ? await untilResult(synthetics, answer.session_id, from) : answer
    } catch (error) { return JSON.parse(error.message) }
  }
  const first = await run("child"); assert.equal(first.reply, "allow_once", JSON.stringify(first))
  const launches = calls.length
  const refused = await run("grandchild")
  assert.equal(refused.status, "error")
  assert.equal(refused.error, "agy_depth_limit")
  assert.equal(calls.length, launches, "a refused launch asks OpenCode nothing")
  assert.equal((await run("grandchild", "task")).error, "agy_depth_limit")
  // Like native subagent, an ancestor that cannot be read refuses the launch instead of skipping the limit.
  assert.equal((await run("orphan")).error, "invalid_session")
  assert.equal(calls.length, launches)
  assert.equal((await readFile(log, "utf8")).match(/session\/new/g)?.length, 1)
})

test("forwarded requests keep native parity for sandbox escalation, web sites and odd paths", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "agy-parity-")))
  t.after(() => rm(directory, { recursive: true }))
  await writeFile(join(directory, "file"), "x")
  await mkdir(join(directory, "real", "inner"), { recursive: true })
  await symlink(join(directory, "real", "inner"), join(directory, "link"))
  const shell = rawInput => ({ kind: "execute", name: "run_command", rawInput })
  // AGY retries a sandbox-blocked command with BypassSandbox: OpenCode's shell rule decides, as for a native subagent.
  assert.deepEqual(hostChecks(shell({ CommandLine: "gh api x", BypassSandbox: true, WaitMsBeforeAsync: 5000 }), directory, directory).checks,
    [{ action: "shell", resources: ["gh api x"] }])
  assert.equal(hostChecks(shell({ CommandLine: "gh api x", BypassSandbox: "yes" }), directory, directory).error, "agy_permission_invalid")
  // "Always allow" on a fetch proposes its site, like OpenCode's native webfetch.
  const fetch = url => hostChecks({ kind: "fetch", name: "read_url_content", rawInput: { Url: url } }, directory, directory).checks
  assert.deepEqual(fetch("https://example.com/docs?a=1"),
    [{ action: "webfetch", resources: ["https://example.com/docs?a=1"], save: ["https://example.com", "https://example.com/*"] }])
  assert.deepEqual(fetch("https://user@evil.example/x")[0].save, ["https://user@evil.example/x"])
  const read = path => hostChecks({ kind: "read", name: "view_file", rawInput: { AbsolutePath: path } }, directory, directory)
  // A path through a file is asked about like any other; the read itself then fails, as natively.
  assert.deepEqual(read(join(directory, "file", "child")).checks, [{ action: "read", resources: ["file/child"], save: ["*"] }])
  // `..` after a link resolves the way the file system does, and both spellings are checked.
  const linked = read(`${directory}/link/../file`)
  assert.equal(linked.error, undefined)
  assert.deepEqual(linked.targets, [join(directory, "file"), join(directory, "real", "file")])
  assert.deepEqual(linked.checks, [{ action: "read", resources: ["file", "real/file"], save: ["*"] }])
  // Climbing back out of a file must resume link resolution: a later link to the outside still needs its check.
  const outside = await realpath(await mkdtemp(join(tmpdir(), "agy-parity-outside-")))
  t.after(() => rm(outside, { recursive: true }))
  await symlink(outside, join(directory, "away"))
  const escaped = read(`${directory}/file/x/../../away/secret`)
  assert.ok(escaped.targets.includes(join(outside, "secret")))
  assert.deepEqual(escaped.checks[0], { action: "external_directory", resources: [`${outside}/*`], save: [`${outside}/*`] })
  // A fetch OpenCode would not save (credentials in the site) proposes nothing rather than an empty choice.
  assert.equal("save" in fetch("https://user@evil.example/x?a=1")[0], false)
})

async function noticeHarness(t, synthetic, permission = () => {}, options = {}) {
  const fixture = options.fixture ?? await fakeCommand(t)
  const { command } = fixture
  const directory = options.directory ?? fixture.directory
  const saved = process.env.VCW_TEST_HOME
  if (saved === undefined) {
    process.env.VCW_TEST_HOME = directory
    t.after(() => { delete process.env.VCW_TEST_HOME })
  }
  const tools = options.tools ?? new Map()
  const synthetics = []
  const unload = await plugin.setup({
    location: { directory: options.mismatch ? "/" : directory, project: { directory: options.worktree } },
    options: { agy_acp_command: [...command, `--session-prefix=${basename(fixture.directory)}-`], state_dir: directory },
    command: { transform: async cb => cb({ add: entry => options.commands?.set(entry.name, entry) }) },
    tool: { hook: options.titles && (async () => {}), transform: async (fn) => fn({ get: name => tools.get(name), add: tool => tools.set(tool.name, tool) }) },
    event: options.events ?? (options.titles && { subscribe: async function* () {} }),
    storage: options.titles?.storage,
    skill: { transform: async () => {} }, permission: options.noPermission ? undefined : { assert: permission },
    agent: options.agent,
    rpc: options.rpc,
    session: { hook: async () => {}, update: options.titles?.update, get: async ({ sessionID }) => options.children?.get(sessionID) ??
      ({ id: sessionID, projectID: "test", location: { directory }, permissions: options.permissions, ...options.titles?.info }),
    synthetic: async (notice, ...rest) => { synthetics.push(notice); return synthetic?.(notice, ...rest) } },
  })
  t.after(unload)
  // A launch returns at once; the answer the caller reads is the background result that follows it.
  const run = async (input, context = {}) => {
    const from = synthetics.length
    const answer = JSON.parse((await tools.get("agy_subagent").execute(
      { prompt: "private prompt", ...input }, { sessionID: "parent", agent: "build", ...context })).content)
    return answer.status === "started" ? untilResult(synthetics, answer.session_id, from) : answer
  }
  return Object.assign(run, { unload, tools, synthetics })
}

async function directHarness(t, beforeFinish, options = {}) {
  const fixture = options.fixture ?? await fakeCommand(t)
  const children = new Map(), notices = [], calls = []
  const rpc = { register: async (_, handlers) => ({ events: { async emit(_, { ticket }) {
    const directory = fixture.directory
    const { snapshot, receipt } = await handlers.claim({ ticket, directory })
    children.set(snapshot.info.id, snapshot.info)
    await beforeFinish?.(children.size)
    await handlers.finish({ ticket, directory, receipt, ok: true })
  } } }) }
  const run = await noticeHarness(t, n => notices.push(n), c => calls.push(c), { rpc, children, fixture, ...options })
  const task = run.tools.get("task")
  assert.ok(task)
  const call = async (input = {}, sessionID = "parent") => {
    const from = run.synthetics.length
    const result = await task.execute({
      agent: "Vibe", description: "Review", model: "agy-acp/gemini-4-neon#high", read_only: true,
      prompt: "private task", ...input,
    }, { sessionID, agent: "build" })
    // Desktop renders status: "completed" as another outcome instead of a launch. The child comes from the delivery.
    assert.deepEqual(result.metadata, { runner: "agy_subagent" })
    const answer = JSON.parse(result.content)
    return answer.status === "started" ? untilResult(run.synthetics, answer.session_id, from) : answer
  }
  return { run, task, call, children, notices, calls }
}

test("both CLI launch paths flush confirmed edits to the root without a native snapshot", { timeout: 10000 }, async t => {
  for (const direct of [false, true]) {
    const fixture = await fakeCommand(t), dir = fixture.directory
    execFileSync("git", ["init", "-q", dir])
    await mkdir(join(dir, ".vibe-workflow"))
    await writeFile(join(dir, ".vibe-workflow/settings.json"), JSON.stringify({ version: 1, features: [{ session_titles: { enabled: true } }] }))
    const saved = new Map(), writes = []
    let done
    const updated = new Promise(resolve => { done = resolve })
    const titles = { info: { title: "Work", time: { idle: 1 } }, update: async change => { writes.push(change); done() },
      storage: { get: async key => saved.get(key), set: async (key, value) => saved.set(key, value), scan: async () => ({ entries: [] }) } }
    const { call, run } = await directHarness(t, null, { fixture, titles })
    const launch = direct ? call : run
    const answer = await launch({ prompt: "TITLE_EDIT CANCEL", read_only: false })
    assert.equal(answer.status, "cancelled")
    assert.equal(saved.get("session-titles/parent")?.task.cells, 2)
    await updated
    assert.deepEqual(writes, [{ sessionID: "parent", title: "⚫︎⚫︎⚪︎⚪︎⚪︎ Work" }])
    await run.unload()
  }
})

test("ACP evidence requires permission and matching completion in this invocation", { timeout: 10000 }, async t => {
  const { directory, command } = await fakeCommand(t)
  let allowed = true
  const runner = createAgySubagent({ command, permission: async () => allowed })
  t.after(() => runner.close())
  const edits = []
  const launch = (prompt, input = {}, sink = { edit: (...args) => edits.push(args), finish() {} }) =>
    runner.run({ prompt: `TITLE_EDIT ${prompt}`, ...input }, { directory, sessionID: "parent", beginEvidence: () => sink })
  const first = await launch("NO_RESULT")
  await launch("NO_PERMISSION", { session_id: first.session_id })
  await launch("MISMATCH")
  await launch("WRONG_NAME")
  await launch("FAIL_EDIT")
  await launch("", { read_only: true })
  allowed = false
  await launch("")
  assert.deepEqual(edits, [])
  allowed = true
  await launch("")
  assert.deepEqual(edits, [["file", [join(directory, "work.js")]]])
  const answer = await launch("", {}, { edit() { throw Error() }, finish() { throw Error() } })
  assert.equal(answer.reply, "result")
})

test("direct Vibe task resumes only the verified turn and emits outcomes once", async t => {
  const { task, call, children, notices, calls } = await directHarness(t)
  assert.equal(task.options.codemode, false)
  assert.deepEqual(task.input.properties.agent.enum, ["Vibe"])
  assert.ok(!task.input.properties.session_id)
  const [first, second] = await Promise.all([call(), call()])
  assert.match(first.reply, /high\/plan/)
  assert.deepEqual(calls[0].resources, ["explore", "agy_subagent"])
  assert.notEqual(first.childID, second.childID)
  assert.ok(children.has(first.childID))
  const resume = { sessionID: first.childID }
  await assert.rejects(call(resume, "other"), /invalid_session/)
  await assert.rejects(call({ ...resume, read_only: false }), /invalid_session/)
  await assert.rejects(call({ sessionID: first.session_id }), /invalid_session/)
  const updated = await call(resume)
  assert.equal(updated.session_id, first.session_id)
  assert.notEqual(updated.childID, first.childID)
  assert.equal(notices.at(-1).metadata.childID, updated.childID)
  await assert.rejects(call(resume), /invalid_session/)
  await call({ prompt: "NO_TEXT" })
  await call({ prompt: "PARTIAL cancelled" })
  assert.deepEqual(notices.map(n => n.metadata?.state), ["completed", "completed", "completed", "error", "cancelled"])
  // The delivery names its AGY session in its text, by design; the notice metadata never names one.
  assert.doesNotMatch(JSON.stringify(notices.map(({ text, ...rest }) => rest)), /private|agy-ses-/)
})

test("direct Vibe task rejects ambiguous public labels and malformed fields before approval", async t => {
  const { call, task, calls } = await directHarness(t)
  for (const description of ["\u202e", "A\nB", "A\u0000B", "A\u2028B", "a".repeat(101)]) {
    await assert.rejects(call({ description }), /invalid_request/)
  }
  for (const input of [{ model: " " }, { sessionID: " " }, { sessionID: 1 }]) {
    await assert.rejects(call(input), /invalid_request/)
  }
  await assert.rejects(task.execute(null, { sessionID: "parent" }), /invalid_request/)
  assert.deepEqual(calls, [])
  assert.equal((await call({ description: "例".repeat(100) })).status, "completed")
})

test("direct Vibe task keeps ACP IDs out of setup errors", async t => {
  const fixture = await fakeCommand(t)
  await writeFile(fixture.command[2], FAKE_ACP.replace('elif method == "session/set_config_option":',
    `elif method == "session/set_config_option":
        send({"jsonrpc":"2.0","id":msg_id,"error":{"code":-32603}})
        continue`))
  const notices = []
  const run = await noticeHarness(t, n => notices.push(n), undefined, { fixture })
  await assert.rejects(run.tools.get("task").execute({
    agent: "Vibe", description: "Check", prompt: "read", model: "agy-acp/gemini-4-neon#high",
  }, { sessionID: "parent" }), error => {
    assert.match(error.message, /agy_acp_error/)
    assert.doesNotMatch(error.message, /session_id|agy-ses-/)
    return true
  })
  assert.deepEqual(notices, [])
})

test("direct Vibe task respects consent, launch denial and missing Desktop", async t => {
  const notices = []
  let deny = true
  const run = await noticeHarness(t, n => notices.push(n), () => { if (deny) throw Error("denied") })
  const task = run.tools.get("task")
  assert.ok(task)
  const call = (input = {}) => task.execute({ agent: "Vibe", description: "Check", prompt: "read",
    model: "agy-acp/gemini-4-neon#high", ...input }, { sessionID: "parent" })
  await assert.rejects(call(), /denied/)
  deny = false
  await assert.rejects(call({ agent: "General" }), /invalid_request/)
  await assert.rejects(call({ session_id: "foreign" }), /invalid_request/)
  await assert.rejects(call({ model: "invalid model" }), /invalid_model/)
  assert.deepEqual(notices, [])
  const result = await call()
  assert.deepEqual(result.metadata, { runner: "agy_subagent" })
  const first = JSON.parse(result.content)
  assert.equal(first.sessionID, undefined)
  await untilResult(run.synthetics, first.session_id)
  assert.equal(notices.length, 1)
  assert.equal((await run({ session_id: first.session_id })).status, "completed")
  await rm(grant)
  await assert.rejects(call(), /agy_disabled/)
  assert.equal(notices.length, 3)
})

test("a pre-existing task stays registered beside the legacy AGY runner", async t => {
  const existing = { name: "task" }
  const tools = new Map([["task", existing]])
  await noticeHarness(t, undefined, undefined, { tools })
  assert.equal(tools.get("task"), existing)
  assert.ok(tools.has("agy_subagent"))
})

test("direct Vibe task returns even if outcome delivery stalls", { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers()
  t.after(() => pending.resolve())
  const run = await noticeHarness(t, () => pending.promise)
  const answer = await run.tools.get("task").execute({
    agent: "Vibe", description: "Check", prompt: "read", model: "agy-acp/gemini-4-neon#high",
  }, { sessionID: "parent" })
  assert.equal(JSON.parse(answer.content).status, "started")
})

test("a late Vibe snapshot cannot resume a newer legacy turn", { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers()
  t.after(() => pending.resolve())
  const { call, run, children, task } = await directHarness(t, count => count === 2 && pending.promise)
  const first = await call()
  const launched = JSON.parse((await task.execute({ agent: "Vibe", description: "Review", model: "agy-acp/gemini-4-neon#high",
    read_only: true, prompt: "private task", sessionID: first.childID }, { sessionID: "parent", agent: "build" })).content)
  assert.equal(launched.status, "started")
  await untilAgy(() => children.size === 2)
  assert.equal((await run({ session_id: first.session_id, read_only: true })).status, "completed")
  // The middle resume's own delivery is behind this point; the late turn's comes after the handoff resolves.
  const afterMiddle = run.synthetics.length
  pending.resolve()
  const delayed = await untilResult(run.synthetics, launched.session_id, afterMiddle)
  // The late child is verified and named in its delivery, but the newer turn never links it.
  assert.match(delayed.childID, /^ses_/)
  await assert.rejects(call({ sessionID: [...children.keys()][1] }), /invalid_session/)
})

test("vibe-agy-cli off in another project lets a turn finish but blocks its resume", async t => {
  await rm(grant)
  const a = new Map(), b = new Map()
  const send = (commands, text) => commands.get("vibe-agy-cli").execute({ sessionID: "parent", prompt: { text } })
  const run = await noticeHarness(t, () => {}, async request => {
    if (request.action === "edit") await send(b, "off")
  }, { commands: a })
  await noticeHarness(t, () => {}, undefined, { commands: b })
  await send(a, "on")
  const first = await run({ prompt: "EDIT_FIRST" })
  assert.equal(first.status, "completed")
  assert.equal((await run({ session_id: first.session_id })).error, "agy_disabled")
})

test("revoking before dispatch blocks starts and resumes without replay", async t => {
  let checks = 0
  const notices = []
  const run = await noticeHarness(t, n => notices.push(n), async () => {
    if (++checks === 2) await writeFile(grant, "false\n")
  })
  const first = await run()
  assert.equal(first.status, "completed")
  notices.length = 0
  for (const input of [{ session_id: first.session_id }, {}]) {
    const reply = await run(input)
    assert.equal(reply.error, "agy_disabled")
    assert.equal(reply.hint, "/vibe-agy-cli on")
  }
  assert.equal(checks, 2)
  await writeFile(grant, "true\n")
  assert.deepEqual(notices, [])
})

test("opt-out during ACP configuration prevents sending the task", async t => {
  const { directory, log, command } = await fakeCommand(t)
  await writeFile(command[2], FAKE_ACP.replace('elif method == "session/set_config_option":',
    `elif method == "session/set_config_option":\n        open(${JSON.stringify(grant)}, "w").write("false\\n")`))
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  const result = await runner.run({ prompt: "private" }, { directory, sessionID: "parent" })
  assert.equal(result.error, "agy_disabled")
  assert.doesNotMatch(await readFile(log, "utf8"), /session\/prompt/)
})

test("revocation during native role lookup prevents an approval request", async t => {
  const calls = []
  const run = await noticeHarness(t, undefined, c => calls.push(c), {
    agent: { get: async () => {
      await writeFile(grant, "false\n")
      return { permissions: [] }
    } },
  })
  assert.equal((await run()).error, "agy_disabled")
  assert.deepEqual(calls, [])
})

test("native role allowlists work without ignoring targeted AGY rules on launch or resume", { timeout: 10000 }, async t => {
  const calls = []
  const permissions = []
  const rules = [{ action: "subagent", resource: "*", effect: "deny" },
    { action: "subagent", resource: "general", effect: "allow" },
    { action: "subagent", resource: "explore", effect: "allow" }]
  const run = await noticeHarness(t, undefined, c => {
    calls.push(c)
    if (c.resources.includes("agy_subagent")) throw new Error("runner denied")
  }, { permissions, agent: { get: async ({ agentID }) => {
    assert.equal(agentID, "build")
    return { data: { id: agentID, permissions: rules } }
  } } })
  const first = await run()
  assert.deepEqual(calls[0].resources, ["general"])
  assert.deepEqual(calls[0].save, ["general"])
  await run({ read_only: true })
  assert.deepEqual(calls[1].resources, ["explore"])
  rules.push({ action: "subagent", resource: "agy_*", effect: "deny" })
  await assert.rejects(run({ session_id: first.session_id }), /runner denied/)
  rules.pop()
  permissions.push({ action: "*", resource: "agy_subagent", effect: "deny" })
  await assert.rejects(run(), /runner denied/)
  assert.deepEqual(calls[3].resources, ["general", "agy_subagent"])
})

test("OpenCode owns Always allow with native per-action and external project scopes", { timeout: 10000 }, async t => {
  const { probe, calls } = await permissionProbe(t)
  await probe({ kind: "execute", rawInput: { CommandLine: "pwd", Cwd: "/" } })
  assert.deepEqual(calls[0].resources, ["/*"])
  assert.deepEqual(calls[0].save, ["/*"])
  assert.equal(calls[1].save, undefined)
  await probe({ kind: "read", rawInput: { Path: "/outside/file" } })
  assert.deepEqual(calls.map(c => c.save), [["/outside/*"], ["*"]])
  const { directory } = await fakeCommand(t)
  await mkdir(join(directory, ".git"))
  await probe({ kind: "edit", rawInput: { Path: join(directory, "src/file") } })
  assert.deepEqual(calls[0].resources, [`${directory}/src/*`])
  assert.deepEqual(calls.map(c => c.save), [[`${directory}/*`], ["*"]])
  for (const [kind, rawInput] of [
    ["edit", { Path: "file?.js" }], ["read", { Path: "file" }],
    ["glob", { Pattern: "*.js" }], ["search", { Pattern: "test" }],
    ["websearch", { Query: "hello" }],
  ]) {
    assert.match((await probe({ kind, rawInput })).reply, /allow_once/)
    assert.deepEqual(calls.map(c => c.save), [["*"]])
  }
  // Like OpenCode's native webfetch, "Always allow" on a fetch saves its site, not every URL.
  assert.match((await probe({ kind: "webfetch", rawInput: { url: "https://example.org" } })).reply, /allow_once/)
  assert.deepEqual(calls.map(c => c.save), [["https://example.org", "https://example.org/*"]])
})

test("AGY notices follow dispatch and resume", { timeout: 10000 }, async (t) => {
  const notices = []
  const asked = Promise.withResolvers()
  const pending = Promise.withResolvers()
  t.after(() => pending.resolve())
  const run = await noticeHarness(t, n => notices.push(n), request => {
    if (request.action === "edit") { asked.resolve(); return pending.promise }
  })
  const first = run({ prompt: "EDIT_FIRST private prompt", description: " Check\n\u202eaccess " })
  await asked.promise
  pending.resolve()
  assert.deepEqual(notices.map(n => n.description), ["Started Vibe Agent · Check access"])
  const result = await first
  assert.equal(result.reply, "allow_once")
  const resume = { session_id: result.session_id }
  assert.equal((await run({ ...resume, description: "Foreign" }, { sessionID: "other" })).error, "invalid_session")
  await run(resume)
  assert.deepEqual(notices.map(n => n.description), [
    "Started Vibe Agent · Check access", "Check access",
    "Updated Vibe Agent · Check access", "Check access",
  ])
  assert.equal(notices[0].metadata?.source, undefined)
  assert.deepEqual(notices[1].metadata, { source: "subagent", agent: "Vibe", state: "completed" })
  await run({ ...resume, description: "New label", prompt: "PARTIAL max_tokens" })
  assert.equal(notices[4].description, "Updated Vibe Agent · New label")
  assert.equal(notices[5].metadata.state, "error")
  await run({ ...resume, prompt: "PARTIAL cancelled" })
  assert.equal(notices[7].description, "New label")
  assert.equal(notices[7].metadata.state, "cancelled")
  assert.equal(notices[5].metadata.agent, "Vibe")
  assert.equal(notices[7].metadata.agent, "Vibe")
  await run({ prompt: "UNRELATED_ERROR" })
  assert.equal(notices[9].description, "Delegated task")
  assert.equal(notices[9].metadata.state, "error")
  assert.ok(notices.every(n => n.sessionID === "parent"))
  // Start notices say resume: false; the background result is the only synthetic without a resume key.
  assert.deepEqual(notices.map(n => "resume" in n ? n.resume : "absent"), notices.map((_, i) => i % 2 ? "absent" : false))
  // Delivery text carries the reply by design; the notice metadata and labels never carry a session, prompt or reply.
  assert.doesNotMatch(JSON.stringify(notices.map(({ text, ...rest }) => rest)), /agy-ses-|private detail|private prompt|allow_once|Part 1|draft|Foreign/)
})

test("AGY returns before import; each successful Vibe turn links its own original prompt and reply", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const children = new Map(), notices = [], tickets = []
  let handlers
  const rpc = { register: async (_, methods) => {
    handlers = methods
    return { events: { emit: async (_, data) => tickets.push(data) } }
  } }
  const run = await noticeHarness(t, n => notices.push(n), undefined, { fixture, children, rpc })
  const input = { prompt: "private task", read_only: true, model: "agy-acp/gemini-4-neon#high", description: "Review" }
  // The launch answers at once; the transcript is offered only once the turn has finished.
  // Both launches share one AGY session, so each delivery is found after the one before it.
  const first = JSON.parse((await run.tools.get("agy_subagent").execute(input, { sessionID: "parent", agent: "build" })).content)
  assert.equal(first.status, "started")
  await untilAgy(() => tickets.length === 1)
  assert.equal(notices.length, 1)
  const follow = { session_id: first.session_id, read_only: true, prompt: "private follow-up", model: "claude-opus-5-5-low" }
  const second = JSON.parse((await run.tools.get("agy_subagent").execute(follow, { sessionID: "parent", agent: "build" })).content)
  assert.equal(second.status, "started")
  await untilAgy(() => tickets.length === 2)
  let after = 0
  for (const [i, request, launch, providerID, variant] of [
    [0, input, first, "Google Antigravity CLI", "high"], [1, follow, second, "Anthropic (AGY)", "low"],
  ]) {
    const { ticket } = tickets[i]
    const { snapshot, receipt } = await handlers.claim({ ticket, directory: fixture.directory })
    const { info, messages } = snapshot
    assert.equal(info.parentID, "parent")
    assert.equal(info.agent, "explore")
    assert.equal(info.title, "Review")
    assert.equal(info.model.providerID, providerID)
    assert.equal(info.model.variant, variant)
    assert.equal(messages.length, 2)
    assert.equal(messages[0].text, request.prompt)
    assert.equal(messages[1].model.providerID, "agy-acp")
    assert.doesNotMatch(JSON.stringify(snapshot), /agy-ses-|Read-only task|private detail/)
    children.set(info.id, info)
    // The result is admitted only after its transcript is handed off, so finish first.
    await handlers.finish({ ticket, receipt, directory: fixture.directory, ok: true })
    const result = await untilResult(run.synthetics, launch.session_id, after)
    after = run.synthetics.indexOf(result.delivery) + 1
    assert.deepEqual(messages[1].content, [{ type: "text", text: result.reply }])
    assert.equal(notices.at(-1).metadata.childID, info.id)
    assert.equal(result.childID, info.id)
  }
  assert.equal(children.size, 2)
  await run({ ...follow, prompt: "PARTIAL max_tokens" })
  await run({ ...follow, prompt: "PARTIAL cancelled" })
  assert.equal(tickets.length, 2)
  assert.doesNotMatch(JSON.stringify([tickets, notices.map(({ text, ...rest }) => rest)]), /private|agy-ses-|Part 1|draft/)
})

test("notice failures do not block AGY", { timeout: 10000 }, async (t) => {
  const notices = []
  const stuck = Promise.withResolvers()
  t.after(() => stuck.resolve())
  const run = await noticeHarness(t, async n => {
    notices.push(n)
    if (notices.length === 1) return stuck.promise
    throw new Error("notice unavailable")
  })
  assert.equal((await run({ description: "A".repeat(100) })).status, "completed")
  assert.equal(notices.length, 2)
  stuck.resolve()
  assert.equal((await run()).status, "completed")
  assert.equal(notices.length, 4)
  assert.equal(notices[1].description, "A".repeat(100))
  assert.equal(notices[3].metadata.state, "completed")
})

async function untilAgy(check) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await check()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail("Timed out waiting for the AGY fixture")
}

// The background result admitted for one launched run, parsed back to the answer shape the tool used to return.
// `from` skips deliveries that came before this launch, so a resumed session finds its own result.
async function untilResult(synthetics, sessionId, from = 0) {
  let found
  for (let attempt = 0; attempt < 500 && !found; attempt++) {
    found = synthetics.slice(from).find(n => n.metadata?.source === "subagent" && n.text?.includes(`AGY session_id: ${sessionId}\n`))
    if (!found) await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(found, `no background result for ${sessionId}`)
  const body = /^<background-result kind="subagent" state="[a-z]+" description="[^"]*">\nAGY session_id: [^\n]+\n\n([\s\S]*)\n<\/background-result>$/.exec(found.text)
  assert.ok(body, found.text)
  const answer = found.metadata.state === "completed" ? { status: "completed", reply: body[1] } : JSON.parse(body[1])
  return { ...answer, session_id: sessionId, ...(found.metadata.childID && { childID: found.metadata.childID }), delivery: found }
}

async function holdAgyClose(fixture, script = FAKE_ACP) {
  const release = join(fixture.directory, "close-ready")
  await writeFile(fixture.command[2], script.replace('elif method == "session/close":',
    `elif method == "session/close":
        from pathlib import Path
        import os, time
        log({"close_pid": os.getpid()})
        while not Path(${JSON.stringify(release)}).exists():
            time.sleep(.01)
        log({"close_released": True})`))
  return release
}

// Holds the fake's session/new until the test writes the returned file, so a launch can be cut off during its setup.
async function holdAgyNew(fixture) {
  const release = join(fixture.directory, "new-ready")
  const script = await readFile(fixture.command[2], "utf8")
  await writeFile(fixture.command[2], script.replace('    elif method == "session/new":\n',
    `    elif method == "session/new":
        from pathlib import Path
        import time
        while not Path(${JSON.stringify(release)}).exists():
            time.sleep(.01)
`))
  return release
}

test("AGY hot update drains the old tool call and keeps its outcome", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const release = await holdAgyClose(fixture)
  const asked = Promise.withResolvers(), decision = Promise.withResolvers()
  t.after(() => decision.resolve())
  const notices = []
  const old = await noticeHarness(t, n => notices.push(n), request => {
    if (request.action === "edit") { asked.resolve(); return decision.promise }
  }, { fixture })
  const first = old({ prompt: "EDIT_FIRST" })
  await asked.promise
  assert.equal(old.unload(), undefined)
  assert.equal(old.unload(), undefined)
  const next = await noticeHarness(t)
  assert.equal((await next({})).status, "completed")
  decision.resolve()
  const answer = await first
  assert.equal(answer.status, "completed", JSON.stringify(answer))
  assert.equal(answer.reply, "allow_once")
  const pid = await untilAgy(async () => (await readFile(fixture.log, "utf8")).match(/"close_pid": (\d+)/)?.[1])
  const log = await readFile(fixture.log, "utf8")
  assert.equal(log.match(/"method": "session\/prompt"/g)?.length, 1)
  assert.equal(log.match(/"method": "session\/close"/g)?.length, 1)
  assert.doesNotMatch(log, /close_released/)
  assert.equal(notices.filter(n => n.metadata?.state === "completed").length, 1)
  await writeFile(release, "")
  await untilAgy(() => {
    try { process.kill(Number(pid), 0); return false } catch (error) { return error.code === "ESRCH" }
  })
  assert.match(await readFile(fixture.log, "utf8"), /close_released/)
})

test("AGY hot update keeps transcript delivery off the reply path", { timeout: 10000 }, async t => {
  for (const available of [true, false]) {
    const fixture = await fakeCommand(t)
    const notices = [], children = new Map(), tickets = []
    const asked = Promise.withResolvers(), approval = Promise.withResolvers()
    t.after(() => approval.resolve())
    let handlers
    const rpc = { register: async (_, methods) => {
      handlers = methods
      return { events: { emit: async (_, data) => {
        tickets.push(data)
        if (!available) throw Error("RPC disposed")
      } } }
    } }
    const old = await noticeHarness(t, n => notices.push(n), request => {
      if (request.action === "edit") { asked.resolve(); return approval.promise }
    }, { fixture, children, rpc })
    const launched = JSON.parse((await old.tools.get("agy_subagent").execute({ prompt: "EDIT_FIRST", model: "agy-acp/gemini-4-neon#low" },
      { sessionID: "parent", agent: "build" })).content)
    await asked.promise
    old.unload()
    approval.resolve()
    const running = untilResult(old.synthetics, launched.session_id)
    await untilAgy(() => tickets.length === 1)
    const { ticket } = tickets[0]
    let childID
    if (available) {
      assert.equal(notices.length, 1)
      const { snapshot, receipt } = await handlers.claim({ ticket, directory: fixture.directory })
      childID = snapshot.info.id
      children.set(childID, snapshot.info)
      await handlers.finish({ ticket, receipt, directory: fixture.directory, ok: true })
      await handlers.finish({ ticket, receipt, directory: fixture.directory, ok: true })
    } else {
      assert.deepEqual(await handlers.claim({ ticket, directory: fixture.directory }), {})
    }
    const outcome = await running
    assert.equal(outcome.reply, "allow_once")
    assert.equal(outcome.childID, childID)
    assert.equal(notices.filter(n => n.metadata?.source === "subagent").length, 1)
  }
})

test("AGY hot update refuses stale calls and honours cancellation", { timeout: 10000 }, async t => {
  const unopened = await fakeCommand(t)
  const asked = Promise.withResolvers(), approval = Promise.withResolvers()
  t.after(() => approval.resolve())
  const old = await noticeHarness(t, undefined, request => {
    if (request.action === "subagent") { asked.resolve(); return approval.promise }
  }, { fixture: unopened })
  const launching = old({})
  await asked.promise
  old.unload()
  approval.resolve()
  assert.equal((await launching).error, "agy_plugin_reloading")
  assert.equal((await old({})).error, "agy_plugin_reloading")
  await assert.rejects(readFile(unopened.log), { code: "ENOENT" })

  const fixture = await fakeCommand(t)
  const release = await holdAgyClose(fixture, FAKE_ACP.replace(
    'if msg.get("method") == "session/cancel":\n            return {}',
    'if msg.get("method") == "session/cancel":\n            log({"cancelled": msg["params"]["sessionId"]})\n            return {}'))
  const worker = await readFile(fixture.command[2], "utf8")
  await writeFile(fixture.command[2], worker.replace('        log({"close_released": True})',
    `        os.set_blocking(sys.stdin.fileno(), False)
        late = sys.stdin.readline()
        os.set_blocking(sys.stdin.fileno(), True)
        if late:
            log({"late": json.loads(late).get("result")})
        log({"close_released": True})`))
  const pending = Promise.withResolvers(), permission = Promise.withResolvers()
  const active = await noticeHarness(t, undefined, request => {
    if (request.action === "edit") { pending.resolve(); return permission.promise }
  }, { fixture })
  const launched = JSON.parse((await active.tools.get("agy_subagent").execute({ prompt: "EDIT_FIRST" },
    { sessionID: "parent", agent: "build" })).content)
  assert.equal(launched.status, "started")
  await pending.promise
  // Once started, only the caller's cancel stops a run; the tool call's own signal no longer does.
  const cancelled = JSON.parse((await active.tools.get("agy_subagent").execute({ session_id: launched.session_id, cancel: true },
    { sessionID: "parent", agent: "build" })).content)
  assert.deepEqual(cancelled, { status: "cancelled", session_id: launched.session_id })
  active.unload()
  await untilAgy(async () => (await readFile(fixture.log, "utf8")).includes("close_pid"))
  permission.resolve()
  await new Promise(resolve => setImmediate(resolve))
  await writeFile(release, "")
  const log = await untilAgy(async () => {
    const contents = await readFile(fixture.log, "utf8")
    return contents.includes("close_released") && contents
  })
  assert.equal(log.match(/"cancelled":/g)?.length, 1)
  assert.doesNotMatch(log, /"optionId": "allow_once"/)
})

test("AGY hot update resumes the same ID from the same parent", { timeout: 10000 }, async t => {
  const { sharedAgySessionMaps } = await import("../../src/agy-acp.js")
  t.after(() => sharedAgySessionMaps?.().clear())
  for (const timing of ["idle", "active"]) {
    const first = await fakeCommand(t), second = await fakeCommand(t)
    const asked = Promise.withResolvers(), approval = Promise.withResolvers()
    const old = await noticeHarness(t, undefined, request => {
      if (request.action === "edit") { asked.resolve(); return approval.promise }
    }, { fixture: first })
    const running = old({ prompt: "EDIT_FIRST secret prompt", description: `Public\n${"x".repeat(120)}` })
    await asked.promise
    if (timing === "idle") { approval.resolve(); await running }
    old.unload()
    const checks = [], notices = [], children = new Map()
    let deny = false
    const next = await noticeHarness(t, n => notices.push(n), request => {
      checks.push(request)
      if (deny && request.action === "subagent") throw Error("launch denied")
    }, {
      fixture: second, directory: first.directory, children,
    })
    approval.resolve()
    const initial = await running
    const resumed = await next({ prompt: "EDIT_FIRST", session_id: initial.session_id }, { id: "resumed" })
    assert.equal(resumed.status, "completed", JSON.stringify(resumed))
    assert.equal(resumed.session_id, initial.session_id)
    assert.equal(resumed.reply, "allow_once")
    assert.deepEqual(checks.map(check => [check.action, check.source.id]), [
      ["subagent", "resumed"], ["edit", "resumed"],
    ])
    assert.equal(notices[0].description, `Updated Vibe Agent · Public ${"x".repeat(93)}`)
    const calls = (await readFile(second.log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(calls.filter(call => ["session/new", "session/load", "session/prompt"].includes(call.method))
      .map(call => [call.method, call.params.sessionId]), [
      ["session/load", initial.session_id], ["session/prompt", initial.session_id],
    ])
    const follow = { session_id: initial.session_id }
    for (const [location, projectID] of [
      [{ directory: first.directory }, "other"],
      [{ directory: first.directory, workspaceID: "workspace-other" }, "test"],
      [{ directory: second.directory }, "test"],
      [undefined, "test"],
    ]) {
      children.set("parent", { id: "parent", projectID, location })
      assert.equal((await next(follow)).error, "invalid_session")
    }
    children.clear()
    deny = true
    await assert.rejects(next(follow), /launch denied/)
    const after = await readFile(second.log, "utf8")
    assert.equal(after.match(/"method": "session\/load"/g)?.length, 1)
    assert.equal(after.match(/"method": "session\/prompt"/g)?.length, 1)
    const entry = sharedAgySessionMaps().get(false).get(initial.session_id)
    assert.deepEqual(Object.keys(entry).sort(), ["busy", "closing", "cwd", "description", "ownerScope", "parent"])
    assert.doesNotMatch(JSON.stringify(entry), /secret prompt|allow_once/)
  }
})

test("AGY hot update serializes resume with the previous close", { timeout: 10000 }, async t => {
  const first = await fakeCommand(t), second = await fakeCommand(t)
  const release = await holdAgyClose(first)
  const failLoad = join(second.directory, "fail-load")
  await writeFile(second.command[2], FAKE_ACP.replace('elif method == "session/load":',
    `elif method == "session/load":
        from pathlib import Path
        if Path(${JSON.stringify(failLoad)}).exists():
            send({"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32603}})
            continue`))
  const sessionMaps = new Map()
  const asked = Promise.withResolvers(), approval = Promise.withResolvers()
  const old = createAgySubagent({ command: first.command, sessionMaps, permission: () => {
    asked.resolve()
    return approval.promise
  } })
  const next = createAgySubagent({ command: second.command, sessionMaps })
  t.after(() => { old.close(); next.close() })
  const context = { directory: first.directory, sessionID: "parent", ownerScope: "shared" }
  const turn = old.run({ prompt: "EDIT_FIRST" }, context)
  await asked.promise
  const follow = { session_id: "agy-ses-1", prompt: "resume" }
  try { assert.equal((await next.run(follow, context)).error, "session_busy") }
  finally { approval.resolve(true) }
  assert.equal((await turn).status, "completed")
  await untilAgy(async () => (await readFile(first.log, "utf8")).includes("close_pid"))
  const retiring = old.drain()
  await writeFile(failLoad, "")
  const pending = next.run(follow, context)
  assert.equal((await next.run(follow, context)).error, "session_busy")
  await assert.rejects(readFile(second.log), { code: "ENOENT" })
  // A hard close rejects the pending close RPC but still frees the ordering barrier.
  old.close()
  await retiring
  assert.equal((await pending).error, "agy_acp_error")
  await rm(failLoad)
  assert.equal((await next.run(follow, context)).status, "completed")
  assert.doesNotMatch(await readFile(second.log, "utf8"), /session\/new/)
  const dispatch = Promise.withResolvers()
  const direct = next.run({ ...follow, prompt: "WAIT_CANCEL" }, { ...context, onDispatch: dispatch.resolve })
  await dispatch.promise
  next.close()
  assert.equal((await direct).error, "agy_acp_closed")
  const last = createAgySubagent({ command: second.command, sessionMaps })
  t.after(() => last.close())
  assert.equal((await last.run(follow, context)).status, "completed")
  await writeFile(release, "")
})

test("AGY hot update keeps ownership, opt-in and cancellation checks", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const nextFixture = await fakeCommand(t)
  const sessionMaps = new Map()
  const old = createAgySubagent({ command: fixture.command, sessionMaps, promptTimeoutMs: 250 })
  const next = createAgySubagent({ command: nextFixture.command, sessionMaps })
  t.after(() => { old.close(); next.close() })
  const context = { directory: fixture.directory, sessionID: "parent", ownerScope: "project-workspace-checkout" }
  const subdir = join(fixture.directory, "subdir")
  await mkdir(subdir)
  const initial = await old.run({ prompt: "test" }, context)
  const follow = { session_id: initial.session_id, prompt: "resume" }
  for (const [request, owner] of [
    [follow, { ...context, sessionID: "other-parent" }],
    [follow, { ...context, ownerScope: "different-workspace" }],
    [{ ...follow, cwd: subdir }, context],
    [{ ...follow, read_only: true }, context],
  ]) {
    assert.equal((await next.run(request, owner)).error, "invalid_session")
  }
  await writeFile(grant, "false\n")
  assert.equal((await next.run(follow, context)).error, "agy_disabled")
  await writeFile(grant, "true\n")
  await assert.rejects(readFile(nextFixture.log), { code: "ENOENT" })
  for (const cancel of [true, false]) {
    const controller = new AbortController()
    const result = await old.run({ prompt: "WAIT_CANCEL" }, {
      ...context, signal: controller.signal, onDispatch: () => { if (cancel) controller.abort() },
    })
    assert.equal(result.status, "cancelled")
    assert.equal(result.stop_reason, cancel ? "cancelled" : "timeout")
    const retired = await next.run({ ...follow, session_id: result.session_id }, context)
    assert.equal(retired.error, "invalid_session")
  }
  assert.equal((await next.run(follow, context)).status, "completed")
})

test("AGY hot update evicts idle IDs without dropping busy or closing owners", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const release = await holdAgyClose(fixture)
  const entry = () => ({ parent: "parent", ownerScope: "test", cwd: fixture.directory, busy: false })
  const expectedClose = Promise.withResolvers()
  const sessions = new Map([["busy", { ...entry(), busy: true }],
    ["closing", { ...entry(), closing: expectedClose.promise }]])
  for (let i = 0; i < 64; i++) sessions.set(`idle-${i}`, entry())
  const sessionMaps = new Map([[false, sessions]])
  const runner = createAgySubagent({ command: fixture.command, sessionMaps })
  t.after(() => runner.close())
  const context = { directory: fixture.directory, sessionID: "parent", ownerScope: "test" }
  const first = await runner.run({ prompt: "new turn" }, context)
  assert.equal(first.status, "completed")
  await writeFile(release, "")
  await runner.drain()
  assert.equal(sessions.has("idle-0"), false)
  assert.equal(sessions.has("busy"), true)
  assert.equal(sessions.has("closing"), true)
  assert.equal(sessions.has(first.session_id), true)
  expectedClose.resolve()
})

test("AGY hot update rejects a duplicate raw ID owned by another scope", { timeout: 10000 }, async t => {
  const first = await fakeCommand(t), second = await fakeCommand(t)
  const sessionMaps = new Map()
  const old = createAgySubagent({ command: first.command, sessionMaps })
  const next = createAgySubagent({ command: second.command, sessionMaps })
  t.after(() => { old.close(); next.close() })
  const owner = { directory: first.directory, sessionID: "parent", ownerScope: "owner-scope" }
  const original = await old.run({ prompt: "original" }, owner)
  const duplicate = await next.run({ prompt: "other task" }, { ...owner, ownerScope: "other-scope" })
  assert.equal(duplicate.error, "agy_acp_session_conflict")
  assert.doesNotMatch(await readFile(second.log, "utf8"), /session\/(prompt|close|load)/)
  assert.equal((await old.run({ session_id: original.session_id, prompt: "follow-up" }, owner)).status, "completed")
})

test("AGY hot update rechecks cancellation and consent while awaiting a close", { timeout: 10000 }, async t => {
  for (const abort of [true, false]) {
    const first = await fakeCommand(t), second = await fakeCommand(t)
    const release = await holdAgyClose(first)
    const sessionMaps = new Map()
    const old = createAgySubagent({ command: first.command, sessionMaps })
    const next = createAgySubagent({ command: [...second.command, "--session-prefix=next-"], sessionMaps })
    t.after(() => { old.close(); next.close() })
    const owner = { directory: first.directory, sessionID: "parent" }
    const original = await old.run({ prompt: "original" }, owner)
    await untilAgy(async () => (await readFile(first.log, "utf8")).includes("close_pid"))
    assert.equal((await next.run({ prompt: "warm up v2" }, owner)).status, "completed")
    const follow = { session_id: original.session_id, prompt: "follow-up" }
    const signal = new AbortController()
    const pending = next.run(follow, { ...owner, signal: signal.signal })
    if (abort) signal.abort()
    else await writeFile(grant, "false\n")
    await writeFile(release, "")
    const result = await pending
    assert.equal(abort ? result.status : result.error, abort ? "cancelled" : "agy_disabled")
    const log = await readFile(second.log, "utf8")
    assert.doesNotMatch(log, /session\/(load|cancel)/)
    assert.doesNotMatch(log, /"method": "session\/close", "params": \{"sessionId": "agy-ses-1"/)
    await writeFile(grant, "true\n")
    assert.equal((await next.run(follow, owner)).status, "completed")
  }
})

test("late approvals cannot authorize a cancelled or timed-out edit", { timeout: 10000 }, async (t) => {
  for (const timing of ["pending", "timeout", "queued"]) {
    const { directory, command, log } = await fakeCommand(t)
    const controller = new AbortController()
    const pending = Promise.withResolvers()
    t.after(() => pending.resolve(true))
    const runner = createAgySubagent({ command, promptTimeoutMs: timing === "timeout" ? 250 : 2000, permission: () => {
      if (timing === "queued") {
        // Abort between the host decision and the queued ACP response.
        queueMicrotask(() => queueMicrotask(() => controller.abort()))
        return true
      }
      if (timing === "pending") controller.abort()
      return pending.promise
    } })
    t.after(() => runner.close())
    const result = await runner.run({ prompt: "EDIT_FIRST" }, { directory, signal: controller.signal })
    assert.equal(result.stop_reason, timing === "timeout" ? "timeout" : "cancelled")
    pending.resolve(true)
    assert.equal((await runner.run({ prompt: "next" }, { directory })).status, "completed")
    assert.match(await readFile(log, "utf8"), /"optionId": "reject_once"/)
  }
})

test("cancelling while OpenCode checks a directory stops subsequent checks", { timeout: 10000 }, async t => {
  const pending = Promise.withResolvers()
  t.after(() => pending.resolve())
  const calls = []
  const run = await noticeHarness(t, undefined, c => {
    calls.push(c.action)
    if (c.action === "external_directory") return pending.promise
  })
  const tool = { kind: "read", rawInput: { Path: "/outside/file" } }
  const launched = JSON.parse((await run.tools.get("agy_subagent").execute({ prompt: `PROBE ${JSON.stringify(tool)}` },
    { sessionID: "parent", agent: "build" })).content)
  await untilAgy(() => calls.includes("external_directory"))
  const cancelled = JSON.parse((await run.tools.get("agy_subagent").execute({ session_id: launched.session_id, cancel: true },
    { sessionID: "parent", agent: "build" })).content)
  assert.equal(cancelled.status, "cancelled")
  pending.resolve()
  // A cancelled run delivers nothing; its record was removed when it was cancelled.
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(run.synthetics.filter(n => n.metadata?.source === "subagent"), [])
  assert.equal((await run()).status, "completed")
  assert.deepEqual(calls, ["subagent", "external_directory", "subagent"])
})

test("truncated and refused replies cannot complete a review", async (t) => {
  const { directory, command } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  for (const reason of ["max_tokens", "refusal"]) {
    const result = await runner.run({ prompt: `PARTIAL ${reason}`, read_only: true }, { directory, sessionID: "parent" })
    assert.equal(result.status, "error", reason)
    assert.equal(result.error, "agy_incomplete_reply")
    assert.equal(result.stop_reason, reason)
  }
})

test("AGY returns complete replies without a local output cap", async (t) => {
  const { directory, command } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  for (const [label, count, size] of [
    ["reply spread across ACP messages", 3, 100_000],
    ["reply in a single large ACP message", 1, 1_100_000],
  ]) {
    await t.test(label, async () => {
      const result = await runner.run({ prompt: `LONG_REPLY ${count} ${size}` }, { directory, sessionID: "parent" })
      assert.equal(result.status, "completed", result.error)
      assert.ok(result.reply === "x".repeat(count * size) + "done", "reply text must arrive intact")
    })
  }
})

test("an unrepresentable ACP frame fails the worker without crashing the host", async (t) => {
  const { directory, command } = await fakeCommand(t)
  const runner = createAgySubagent({ command, promptTimeoutMs: 1000 })
  t.after(() => runner.close())
  const join = Array.prototype.join
  t.after(() => { Array.prototype.join = join })
  Array.prototype.join = function (separator) {
    if (separator === "" && this.some(part => typeof part === "string" && part.includes('"content": "xxxxxxxx"'))) {
      throw new RangeError("Invalid string length")
    }
    return join.call(this, separator)
  }

  const context = { directory, sessionID: "parent" }
  const result = await runner.run({ prompt: "LONG_REPLY 1 8" }, context)
  assert.equal(result.status, "error")
  assert.equal(result.error, "agy_acp_unrepresentable_output")
  const resumed = await runner.run({ prompt: "next", session_id: result.session_id }, context)
  assert.equal(resumed.status, "completed", resumed.error)
})

test("only quota failures before work starts can be treated as failed launches", async (t) => {
  const { directory, command } = await fakeCommand(t)
  const marks = []
  const runner = createAgySubagent({ command, onQuotaError: (event) => marks.push(event) })
  t.after(() => runner.close())
  const run = (prompt) => runner.run({ prompt, model: "gemini-bird" }, { directory, sessionID: "parent" })
  const interrupted = await run("AFTER_WORK QUOTA_FAIL")
  assert.equal(interrupted.status, "error")
  assert.equal(interrupted.error, "agy_quota_interrupted")
  assert.equal(interrupted.work_started, true)
  const refused = await run("QUOTA_FAIL")
  assert.equal(refused.status, "quota_exhausted")
  assert.equal(refused.work_started, false)
  assert.doesNotMatch(JSON.stringify(refused), /RESOURCE_EXHAUSTED/)
  assert.equal(marks.length, 2)
})

test("expired access distinguishes a blocked launch from interrupted work without pausing quota", async (t) => {
  const { directory, command } = await fakeCommand(t)
  const marks = []
  const runner = createAgySubagent({ command, onQuotaError: (event) => marks.push(event) })
  t.after(() => runner.close())
  for (const started of [false, true]) {
    const prompt = started ? "AFTER_WORK ACCESS_EXPIRED" : "ACCESS_EXPIRED"
    const result = await runner.run({ prompt, model: "gemini-bird" }, { directory, sessionID: "parent" })
    assert.equal(result.status, "error")
    assert.equal(result.work_started, started)
    assert.equal(result.error, started ? "agy_access_interrupted" : "agy_access_expired")
    assert.doesNotMatch(JSON.stringify(result), /private detail/)
  }
  assert.deepEqual(marks, [])
})

test("unrelated ACP diagnostics neither leak nor pause quota", async (t) => {
  const { directory, command } = await fakeCommand(t)
  const marks = []
  const runner = createAgySubagent({ command, onQuotaError: (event) => marks.push(event) })
  t.after(() => runner.close())
  const result = await runner.run({ prompt: "UNRELATED_ERROR", model: "gemini-bird" }, { directory, sessionID: "parent" })
  assert.equal(result.status, "error")
  assert.doesNotMatch(JSON.stringify(result), /private detail/)
  assert.deepEqual(marks, [])
})

test("empty or interrupted reviews are not successes; only the caller resumes them", async (t) => {
  const { directory, command, log } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  const context = { directory, sessionID: "parent" }
  const review = (prompt, session_id) => runner.run({ prompt, session_id, read_only: true }, context)
  const interrupted = ["NO_TEXT", "BLANK_TEXT", "FAILED_TOOL", "FAILED_TOOL BLANK_TEXT", "FAILED_TOOL ALT_EVENT"]
  for (const prompt of interrupted) {
    const result = await review(prompt)
    assert.equal(result.status, "error", prompt)
    assert.equal(result.error, prompt.includes("FAILED_TOOL") ? "agy_permission_unavailable" : "agy_no_final_reply")
    assert.ok(result.session_id)
    const resumed = await review("Finish the review", result.session_id)
    assert.equal(resumed.session_id, result.session_id)
    assert.equal(resumed.status, "completed")
  }
  const recovered = await review("FAILED_TOOL RECOVER")
  assert.equal(recovered.status, "completed")
  assert.match(recovered.reply, /Use >=/)
  assert.equal((await runner.run({ prompt: "NO_TEXT" }, context)).status, "error")
  assert.equal((await readFile(log, "utf8")).match(/session\/prompt/g)?.length, interrupted.length * 2 + 2)
})

test("resume requires the original parent, directory and mode, even for an unknown session", async (t) => {
  const { directory, command, log } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  const context = { directory, sessionID: "parent" }
  const first = await runner.run({ prompt: "one" }, context)
  assert.match(first.reply, /default/)
  assert.equal((await runner.run({ prompt: "EDIT_FIRST" }, context)).error, "agy_permission_unavailable")
  const resume = { prompt: "two", session_id: first.session_id }
  for (const [input, ctx] of [[resume, { directory }], [resume, { ...context, sessionID: "other" }],
    [{ ...resume, cwd: "/" }, context], [{ ...resume, read_only: true }, context],
    [{ ...resume, session_id: "unknown" }, context]]) {
    assert.equal((await runner.run(input, ctx)).status, "error")
  }
  assert.equal((await runner.run(resume, context)).status, "completed")
  const messages = await readFile(log, "utf8")
  assert.equal(messages.match(/session\/load/g)?.length, 1)
  assert.match(messages, /session\/close/)
  assert.equal(messages.match(/session\/prompt/g).length, 3)
})

test("prompt deadlines and caller cancellations have distinct stop reasons without an ACP acknowledgement", async (t) => {
  const { directory, command, log } = await fakeCommand(t)
  const context = { directory, sessionID: "parent" }
  for (const source of ["plugin", "caller timeout", "user"]) {
    const runner = createAgySubagent({ command, promptTimeoutMs: source === "plugin" ? 100 : 2000 })
    t.after(() => runner.close())
    const controller = new AbortController()
    const start = Date.now()
    const signal = source === "caller timeout" ? AbortSignal.timeout(200) : controller.signal
    const run = runner.run({ prompt: "WAIT_CANCEL NO_REPLY" }, { ...context, signal })
    if (source === "user") setTimeout(() => controller.abort(), 200)
    const result = await run
    assert.equal(result.status, "cancelled")
    assert.equal(result.stop_reason, source === "user" ? "cancelled" : "timeout", source)
    assert.ok(Date.now() - start < 1500)
    assert.equal((await runner.run({ prompt: "resume", session_id: result.session_id }, context)).error, "invalid_session")
    if (signal.aborted) {
      assert.equal((await runner.run({ prompt: "never sent" }, { ...context, signal })).stop_reason, result.stop_reason)
    }
    assert.equal((await runner.run({ prompt: "next" }, context)).status, "completed")
  }
  const messages = await readFile(log, "utf8")
  assert.equal(messages.match(/"cancelled":/g).length, 3)
  assert.equal(messages.match(/"method": "session\/close", "params": \{"sessionId": "agy-ses-1"/g)?.length, 3)
})

test("onStarted reports each turn's worker pid and stays silent when setup fails", { timeout: 10000 }, async (t) => {
  const { directory, command } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  const starts = []
  const context = { sessionID: "parent", directory, onStarted: (event) => starts.push(event) }
  const first = await runner.run({ prompt: "one", model: "agy-acp/gemini-4-neon#high" }, context)
  assert.equal(first.status, "completed")
  const second = await runner.run({ prompt: "two", session_id: first.session_id }, context)
  assert.equal(second.status, "completed")
  assert.deepEqual(starts.map(event => event.sessionId), [first.session_id, first.session_id])
  assert.equal(starts[0].modelRef, "agy-acp/gemini-4-neon#high")
  assert.ok(Number.isInteger(starts[0].worker.pid) && starts[0].worker.pid > 0)
  assert.equal((await runner.run({ prompt: "three", model: "bird#" }, context)).error, "invalid_model")
  assert.equal(runner.adopt("missing-2", { parent: "parent", cwd: directory }), true)
  assert.equal((await runner.run({ prompt: "four", session_id: "missing-2" }, context)).error, "agy_acp_error")
  assert.equal(starts.length, 2)
})

test("adopted AGY sessions with replayed history resume with session/load and a prompt", { timeout: 10000 }, async (t) => {
  const { directory, command, log } = await fakeCommand(t)
  const original = createAgySubagent({ command })
  t.after(() => original.close())
  const created = await original.run({ prompt: "remember this" }, { sessionID: "parent", directory })
  assert.equal(created.status, "completed")
  const restarted = createAgySubagent({ command })
  t.after(() => restarted.close())
  assert.equal(restarted.adopt(created.session_id, { parent: "parent", cwd: directory }), true)
  assert.equal(restarted.adopt(created.session_id, { parent: "parent", cwd: directory }), false)
  const before = (await readFile(log, "utf8")).length
  const resumed = await restarted.run({ prompt: "continue", session_id: created.session_id },
    { requireHistory: true, sessionID: "parent", ownerScope: null, directory })
  assert.equal(resumed.status, "completed")
  assert.equal(resumed.session_id, created.session_id)
  // The original runner's late session/close can land after the mark; closes are not part of the restart.
  const methods = (await readFile(log, "utf8")).slice(before).trim().split("\n").map(line => JSON.parse(line).method)
  assert.deepEqual(methods.filter(method => method !== "session/close"),
    ["initialize", "session/load", "session/set_config_option", "session/prompt"])
})

test("adopted AGY sessions without replayable history stop before any prompt", { timeout: 10000 }, async (t) => {
  const { directory, command, log } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  await writeFile(join(directory, "history-empty-1.json"), "[]")
  await writeFile(join(directory, "history-plan-1.json"), JSON.stringify(["/plan"]))
  const starts = []
  const context = { sessionID: "parent", directory, requireHistory: true, onStarted: (event) => starts.push(event) }
  for (const session_id of ["missing-1", "empty-1", "plan-1"]) {
    assert.equal(runner.adopt(session_id, { parent: "parent", cwd: directory }), true)
    assert.deepEqual(await runner.run({ prompt: "continue", session_id }, context),
      { status: "error", error: "agy_restart_lost", session_id, model_ref: null })
  }
  assert.equal(starts.length, 0)
  const lines = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
  assert.equal(lines.filter(line => line.method === "session/prompt" && ["missing-1", "empty-1", "plan-1"].includes(line.params?.sessionId)).length, 0)
  assert.equal(lines.filter(line => line.method === "session/load" && line.params?.sessionId === "plan-1").length, 1)
})

test("requireHistory keeps transport failures on session/load owned instead of agy_restart_lost", { timeout: 10000 }, async (t) => {
  const { directory, command } = await fakeCommand(t)
  const runner = createAgySubagent({ command, initTimeoutMs: 1000 })
  t.after(() => runner.close())
  const context = { sessionID: "parent", directory, requireHistory: true }
  assert.equal(runner.adopt("slowload-1", { parent: "parent", cwd: directory }), true)
  assert.equal(runner.adopt("missing-3", { parent: "parent", cwd: directory }), true)
  // The fake never answers this load, so the RPC times out rather than reporting the history lost.
  const timedOut = await runner.run({ prompt: "continue", session_id: "slowload-1" }, context)
  assert.equal(timedOut.status, "error")
  assert.equal(timedOut.error, "agy_acp_timeout:session/load")
  assert.equal(runner.adopt("slowload-1", { parent: "parent", cwd: directory }), false)
  assert.equal((await runner.run({ prompt: "again", session_id: "slowload-1" }, context)).error, "agy_acp_timeout:session/load")
  // A plain JSON-RPC error still means the history is gone.
  assert.equal((await runner.run({ prompt: "continue", session_id: "missing-3" }, context)).error, "agy_restart_lost")
})

test("AGY prompts that wait on a file return cancelled once the fake sees session/cancel", { timeout: 10000 }, async (t) => {
  const { directory, command, log } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  const controller = new AbortController()
  const marker = join(directory, "never-created")
  const result = await runner.run({ prompt: `WAIT_FILE ${marker}` }, {
    sessionID: "parent", directory, signal: controller.signal,
    onStarted: () => setTimeout(() => controller.abort(), 50),
  })
  assert.equal(result.status, "cancelled")
  assert.equal(result.stop_reason, "cancelled")
  assert.ok(result.session_id)
  // The fake reads session/cancel asynchronously, after the caller has already been released.
  let messages = ""
  for (let i = 0; i < 100 && !messages.includes('"cancelled"'); i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
    messages = await readFile(log, "utf8")
  }
  assert.match(messages, new RegExp(`"cancelled": "${result.session_id}"`))
})

test("planMode puts writable AGY sessions in plan mode without changing default turns", { timeout: 10000 }, async (t) => {
  const { directory, command } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  const planned = await runner.run({ prompt: "plan it", model: "agy-acp/gemini-4-neon#high" }, { sessionID: "parent", directory, planMode: true })
  assert.equal(planned.reply, "Part 1 Part 2 (gemini-4-neon/high/plan)")
  const normal = await runner.run({ prompt: "do it", model: "agy-acp/gemini-4-neon#high" }, { sessionID: "parent", directory })
  assert.equal(normal.reply, "Part 1 Part 2 (gemini-4-neon/high/default)")
})

test("adopt registers only unowned idle sessions and keeps resume bound to its parent", { timeout: 10000 }, async (t) => {
  const { directory, command } = await fakeCommand(t)
  const runner = createAgySubagent({ command })
  t.after(() => runner.close())
  assert.equal(runner.adopt("restored-1", { parent: "parent", cwd: directory }), true)
  assert.equal(runner.adopt("restored-1", { parent: "other", cwd: directory }), false)
  assert.equal(runner.adopt("restored-1", { parent: "parent", cwd: directory, readOnly: true }), true)
  assert.equal((await runner.run({ prompt: "x", session_id: "restored-1" }, { sessionID: "other", directory })).error, "invalid_session")
  assert.equal((await runner.run({ prompt: "x", session_id: "restored-1" }, { sessionID: "parent", directory })).status, "completed")
})

test("model discovery deadline and clear release inherited stdout and discard pending results", async () => {
  const command = ["python3", "-c", `import subprocess, sys
print("gemini-high", flush=True)
subprocess.Popen([sys.executable, "-c", "import time; time.sleep(2)"])`]
  for (const clear of [false, true]) {
    const models = createAgyModels({ command, timeoutMs: clear ? 5000 : 200 })
    const start = Date.now()
    const pending = models.list()
    if (clear) models.clear()
    assert.deepEqual(await pending, [])
    assert.ok(Date.now() - start < 1500)
  }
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
  assert.equal(models.snapshotModel("constructor-model").lab, undefined)
  assert.equal(models.snapshotModel("unknown-id").name, undefined)
  assert.equal(models.snapshotModel(undefined), undefined)
  const first = await models.list()
  const second = await models.list()
  assert.deepEqual(first, second)
  assert.equal(first.length, 1)
  assert.deepEqual(first[0].variants, ["low", "high"])
  assert.deepEqual(models.snapshotModel("agy-acp/gemini-4-neon#high"), {
    cli: "Google Antigravity CLI", lab: undefined, name: "Gemini 4 Neon", providerID: "agy-acp", id: "gemini-4-neon", variant: "high",
  })
  assert.equal(await readFile(counterFile, "utf8"), "1")
  await writeFile(grant, "false\n")
  assert.deepEqual(await models.list(), [])
  models.clear()
  assert.deepEqual(await models.list(), [])
  assert.equal(await readFile(counterFile, "utf8"), "1")
})

test("createAgySubagent bridges both modes, resumes, cancels, and reports quota errors", async (t) => {
  const { directory: dir, command, log: logFile } = await fakeCommand(t)

  const quotaEvents = []
  const permCalls = []
  const runner = createAgySubagent({
    command,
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

  // 1b. Working directories must exist inside the session, regardless of name.
  assert.equal((await runner.run({ prompt: "hi", cwd: "relative/path" }, { sessionID: "ses_parent", directory: dir })).error, "invalid_cwd")
  const cwd = join(dir, ".ssh")
  const inProject = () => runner.run({ prompt: "hi", cwd }, { sessionID: "ses_parent", directory: dir })
  assert.equal((await inProject()).error, "invalid_cwd")
  assert.equal((await runner.run({ prompt: "hi", cwd: logFile }, { sessionID: "ses_parent", directory: dir })).error, "invalid_cwd")
  await mkdir(cwd)
  assert.equal((await inProject()).status, "completed")

  // 2. Resume existing session (no second session/new, no repeated notes)
  const r2 = await runner.run(
    { prompt: "Follow up", model: "agy-acp/gemini-4-neon#xhigh", session_id: r1.session_id },
    { sessionID: "ses_parent", directory: dir },
  )
  assert.equal(r2.status, "completed")
  assert.equal(r2.session_id, r1.session_id)
  assert.equal(r2.reply, "Part 1 Part 2 (gemini-4-neon/xhigh/default)")

  // 3. Explore keeps sandboxed plan mode while the host decides forwarded requests.
  const r3 = await runner.run(
    { prompt: "CHECK_PERMS", model: "agy-acp/claude-opus-5-5#high", read_only: true },
    { sessionID: "ses_parent", directory: dir },
  )
  assert.equal(r3.status, "completed")
  const roPerms = JSON.parse(r3.reply)
  assert.equal(roPerms.read.optionId, "allow_once")
  assert.equal(roPerms.edit.optionId, "reject_once")
  assert.equal(roPerms.env.optionId, "allow_once")
  assert.equal(roPerms.shell.optionId, "allow_once")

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
  // A subsequent request is a barrier for the fake server's cancellation log.
  await runner.run({ prompt: "next" }, { sessionID: "ses_parent", directory: dir })

  const logs = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const firstPrompt = logs.find((entry) => entry.method === "session/prompt")
  assert.match(firstPrompt.params.prompt[0].text, /primary checkout subagent note/)
  assert.match(firstPrompt.params.prompt[0].text, /creative-tim foundation/)
  assert.ok(logs.some((entry) => entry.method === "session/new" && entry.sandbox === true))
  assert.ok(logs.some(entry => entry.sandbox && entry.method === "session/set_config_option" &&
    entry.params.configId === "mode" && entry.params.value === "plan"))
  const review = logs.find(entry => entry.sandbox && entry.method === "session/prompt")
  assert.doesNotMatch(review.params.prompt[0].text, /only built-in|Never run shell/)
  assert.ok(logs.some((entry) => entry.cancelled))
})

// A host event stream for the plugin's subscriptions: each subscriber gets the events of its own types.
function eventStream() {
  const subscribers = new Set()
  return {
    emit(event) { for (const subscriber of subscribers) subscriber(event) },
    subscribe: async ({ types = [] }) => {
      const queue = [], waiting = []
      const accept = (event) => {
        if (!types.includes(event.type)) return
        const next = waiting.shift()
        if (next) next(event)
        else queue.push(event)
      }
      subscribers.add(accept)
      return { [Symbol.asyncIterator]: () => ({
        next: () => queue.length
          ? Promise.resolve({ value: queue.shift(), done: false })
          : new Promise(resolve => waiting.push(value => resolve({ value, done: false }))),
        return: async () => ({ done: true }),
      }) }
    },
  }
}

const runsDir = fixture => join(fixture.directory, "agy-runs")
const subagentDeliveries = run => run.synthetics.filter(n => n.metadata?.source === "subagent")
// The worker process a running turn was started on, read while its record exists.
const workerPid = async (fixture, sessionId) =>
  createAgyRuns({ dir: runsDir(fixture) }).list().find(record => record.sessionId === sessionId).worker.pid
// Releases the marker a WAIT_FILE worker polls, then waits until a worker has closed its session. Cleanup removes the
// fixture folder as soon as the test ends, so a marker left behind can be removed before the worker's next poll, and the
// worker would then wait forever. Never throws.
async function releaseWait(fixture, marker) {
  await writeFile(marker, "").catch(() => {})
  await untilAgy(async () => (await readFile(fixture.log, "utf8").catch(() => "")).includes('"method": "session/close"')).catch(() => {})
}
// Resolves once the process has exited; a live process keeps the check waiting.
async function untilGone(pid) {
  await untilAgy(() => {
    try { process.kill(pid, 0); return false } catch (error) { return error.code === "ESRCH" }
  })
}

test("AGY launches answer started at once and deliver one background result", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const marker = join(fixture.directory, "go")
  const launched = await run.tools.get("agy_subagent").execute({ prompt: `WAIT_FILE ${marker}`, description: "Wait" },
    { sessionID: "parent", agent: "build", messageID: "msg", id: "call" })
  // From the launch on, the worker waits for the marker. Its release is in `finally`, so a failed assertion cannot hang the run.
  let started
  try {
    started = JSON.parse(launched.content)
    assert.equal(started.status, "started")
    assert.match(started.session_id, /^agy-ses-/)
    assert.equal(started.note, "The subagent is working in the background. You will receive a <background-result kind=\"subagent\"> " +
      "message when it finishes. Cancel it with agy_subagent { session_id, cancel: true }.")
    // The run is recorded while it works; the record holds no prompt or reply.
    const [file] = await readdir(runsDir(fixture))
    assert.equal((await stat(join(runsDir(fixture), file))).mode & 0o777, 0o600)
    const record = JSON.parse(await readFile(join(runsDir(fixture), file), "utf8"))
    assert.equal(record.sessionId, started.session_id)
    assert.equal(record.parent, "parent")
    assert.equal(record.state, "running")
    // The permission source is saved as the launch asserted it, so a recovered request is asked with the same source.
    assert.deepEqual(record.source, { type: "tool", messageID: "msg", id: "call" })
    assert.equal(typeof record.worker.pid, "number")
    assert.doesNotMatch(JSON.stringify(record), /WAIT_FILE|waited/)
    assert.deepEqual(subagentDeliveries(run), [])
  } finally {
    await releaseWait(fixture, marker)
  }
  const answer = await untilResult(run.synthetics, started.session_id)
  assert.equal(answer.reply, "waited")
  // Exactly one background result, after the start notice, with the outcome and no resume key or child link.
  assert.deepEqual(run.synthetics.map(n => n.metadata?.source), [undefined, "subagent"])
  const [delivery] = subagentDeliveries(run)
  assert.match(delivery.id, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.equal(delivery.sessionID, "parent")
  assert.equal(delivery.description, "Wait")
  assert.equal(delivery.text, renderResult({ state: "completed", label: "Wait", sessionId: started.session_id, body: "waited" }))
  assert.deepEqual(delivery.metadata, { source: "subagent", agent: "Vibe", state: "completed" })
  assert.equal("resume" in delivery, false)
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("task answers started with its runner, and an invalid model throws before any record", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const task = run.tools.get("task")
  const marker = join(fixture.directory, "task-go")
  const launched = await task.execute({ agent: "Vibe", description: "Wait", prompt: `WAIT_FILE ${marker}`,
    model: "agy-acp/gemini-4-neon#high" }, { sessionID: "parent", agent: "build" })
  let started
  try {
    assert.deepEqual(launched.metadata, { runner: "agy_subagent" })
    started = JSON.parse(launched.content)
    assert.equal(started.status, "started")
    assert.equal(started.sessionID, undefined)
    assert.match(run.tools.get("task").description, /agy_subagent \{ session_id, cancel: true \}/)
  } finally {
    await releaseWait(fixture, marker)
  }
  assert.equal((await untilResult(run.synthetics, started.session_id)).reply, "waited")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
  const before = run.synthetics.length
  await assert.rejects(task.execute({ agent: "Vibe", description: "Wait", prompt: "read", model: "invalid model" },
    { sessionID: "parent", agent: "build" }), /invalid_model/)
  assert.deepEqual(await readdir(runsDir(fixture)), [])
  assert.equal(run.synthetics.length, before)
})

test("a launch that fails after it was sent is delivered as its body, with the model it used", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const launched = JSON.parse((await run.tools.get("agy_subagent").execute({ prompt: "QUOTA_FAIL", model: "agy-acp/gemini-4-neon#high" },
    { sessionID: "parent", agent: "build" })).content)
  assert.equal(launched.status, "started")
  const failed = await untilResult(run.synthetics, launched.session_id)
  assert.deepEqual({ status: failed.status, error: failed.error, work_started: failed.work_started, model_ref: failed.model_ref },
    { status: "quota_exhausted", error: "quota_exhausted", work_started: false, model_ref: "agy-acp/gemini-4-neon#high" })
  assert.deepEqual(failed.delivery.metadata, { source: "subagent", agent: "Vibe", state: "error" })
  assert.doesNotMatch(JSON.stringify(failed.delivery.text), /RESOURCE_EXHAUSTED/)
})

test("cancel stops only the launching parent's run and answers cancelled once", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const tool = run.tools.get("agy_subagent")
  const marker = join(fixture.directory, "cancel-go")
  const launch = async sessionID => JSON.parse((await tool.execute({ prompt: `WAIT_FILE ${marker}` },
    { sessionID, agent: "build" })).content)
  const cancel = async (input, sessionID) => JSON.parse((await tool.execute({ cancel: true, ...input },
    { sessionID, agent: "build" })).content)
  // Both runs wait for the marker until they are cancelled or released; `finally` releases them, so a failure cannot hang the run.
  try {
    const started = await launch("parent")
    const workers = [await workerPid(fixture, started.session_id)]
    assert.deepEqual(await cancel({ session_id: started.session_id }, "other"), { status: "error", error: "invalid_session" })
    assert.deepEqual(await cancel({}, "parent"), { status: "error", error: "invalid_session" })
    assert.deepEqual(await cancel({ session_id: "agy-ses-unknown" }, "parent"), { status: "error", error: "invalid_session" })
    assert.deepEqual(await cancel({ session_id: started.session_id }, "parent"), { status: "cancelled", session_id: started.session_id })
    await untilAgy(async () => (await readFile(fixture.log, "utf8")).includes('"method": "session/close"'))
    await new Promise(resolve => setTimeout(resolve, 50))
    const log = await readFile(fixture.log, "utf8")
    assert.equal(log.match(/"cancelled": "agy-ses/g)?.length, 1)
    assert.deepEqual(subagentDeliveries(run), [], "a cancelled run delivers nothing")
    await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)

    // The run another parent could not cancel is still running and completes normally.
    const second = await launch("parent")
    workers.push(await workerPid(fixture, second.session_id))
    assert.equal((await cancel({ session_id: second.session_id }, "other")).error, "invalid_session")
    await writeFile(marker, "")
    assert.equal((await untilResult(run.synthetics, second.session_id)).reply, "waited")

    // Unload drains the finished calls and closes the workers: every recorded worker exits.
    await run.unload()
    for (const pid of workers) await untilGone(pid)
  } finally {
    await releaseWait(fixture, marker)
  }
})

test("deleting the parent cancels its running turn and removes its stored turns, with no delivery and no rejection", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const events = eventStream()
  const unhandled = []
  const onUnhandled = error => unhandled.push(error)
  process.on("unhandledRejection", onUnhandled)
  t.after(() => process.off("unhandledRejection", onUnhandled))
  const run = await noticeHarness(t, undefined, undefined, { fixture, events })
  const marker = join(fixture.directory, "deleted-go")
  // The worker waits for the marker until the deletion cancels it; `finally` releases it, so a failure cannot hang the run.
  try {
    const started = JSON.parse((await run.tools.get("agy_subagent").execute({ prompt: `WAIT_FILE ${marker}` },
      { sessionID: "parent", agent: "build" })).content)
    const worker = await workerPid(fixture, started.session_id)
    createAgyRuns({ dir: runsDir(fixture) }).save({ location: fixture.directory, parent: "parent", sessionId: "agy-ses-stored",
      state: "running", created: 1, ownerScope: "scope", cwd: fixture.directory, readOnly: false, role: "general",
      modelRef: null, label: "Stored", nativeLaunch: false, deliveryID: messageID(), source: { messageID: "m", id: "c" }, worker: null })
    const elsewhere = createAgyRuns({ dir: runsDir(fixture) })
    elsewhere.save({ location: fixture.directory, parent: "elsewhere", sessionId: "agy-ses-other", state: "running", created: 1,
      ownerScope: "scope", cwd: fixture.directory, readOnly: false, role: "general", modelRef: null, label: "Other",
      nativeLaunch: false, deliveryID: messageID(), source: { messageID: "m", id: "c" }, worker: null })
    events.emit({ type: "session.deleted", data: { sessionID: "parent" } })
    await untilAgy(async () => (await readdir(runsDir(fixture))).length === 1)
    assert.deepEqual(elsewhere.list().map(record => record.sessionId), ["agy-ses-other"])
    // The cancelled worker exits its turn: the close is the last step of the run.
    await untilAgy(async () => (await readFile(fixture.log, "utf8")).includes('"method": "session/close"'))
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.match(await readFile(fixture.log, "utf8"), new RegExp(`"cancelled": "${started.session_id}"`))
    assert.deepEqual(subagentDeliveries(run), [])
    assert.deepEqual(unhandled, [])
    // Unload drains the cancelled call and closes its worker.
    await run.unload()
    await untilGone(worker)
  } finally {
    await releaseWait(fixture, marker)
  }
})

test("a parent deleted while its launch is still setting up cancels the launch, with no prompt and no result", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const release = await holdAgyNew(fixture)
  const events = eventStream()
  const run = await noticeHarness(t, undefined, undefined, { fixture, events })
  const launching = run.tools.get("agy_subagent").execute({ prompt: "private" }, { sessionID: "parent", agent: "build" })
  try {
    await untilAgy(async () => (await readFile(fixture.log, "utf8").catch(() => "")).includes('"method": "session/new"'))
    events.emit({ type: "session.deleted", data: { sessionID: "parent" } })
    await new Promise(resolve => setTimeout(resolve, 20))
  } finally {
    // The held setup must end before the plugin unloads, or its call never drains.
    await writeFile(release, "")
  }
  assert.equal(JSON.parse((await launching).content).status, "cancelled")
  assert.doesNotMatch(await readFile(fixture.log, "utf8"), /"method": "session\/prompt"/)
  assert.deepEqual(createAgyRuns({ dir: runsDir(fixture) }).list(), [])
  assert.deepEqual(subagentDeliveries(run), [])
})

test("a parent deleted at the launch's permission check starts no run", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const events = eventStream()
  const reached = Promise.withResolvers(), release = Promise.withResolvers()
  const run = await noticeHarness(t, undefined, async check => {
    if (check.action !== "subagent") return
    reached.resolve()
    await release.promise
  }, { fixture, events })
  const launching = run.tools.get("agy_subagent").execute({ prompt: "private" }, { sessionID: "parent", agent: "build" })
  try {
    await reached.promise
    events.emit({ type: "session.deleted", data: { sessionID: "parent" } })
    await new Promise(resolve => setTimeout(resolve, 20))
  } finally {
    release.resolve()
  }
  assert.deepEqual(JSON.parse((await launching).content), { status: "error", error: "invalid_session" })
  assert.doesNotMatch(await readFile(fixture.log, "utf8").catch(() => ""), /"method": "session\/new"/)
  assert.deepEqual(createAgyRuns({ dir: runsDir(fixture) }).list(), [])
  assert.deepEqual(subagentDeliveries(run), [])
})

test("a resume that starts while the first result is held keeps its own record", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const hold = Promise.withResolvers()
  let held = false
  const run = await noticeHarness(t, async notice => {
    if (notice.metadata?.source === "subagent" && !held) {
      held = true
      await hold.promise
    }
  }, undefined, { fixture })
  const tool = run.tools.get("agy_subagent")
  const marker = join(fixture.directory, "overlap-go")
  let second, from = 0
  try {
    const first = JSON.parse((await tool.execute({ prompt: "private first" }, { sessionID: "parent", agent: "build" })).content)
    assert.equal(first.status, "started")
    await untilAgy(() => held)
    const [file] = await readdir(runsDir(fixture))
    const firstDelivery = JSON.parse(await readFile(join(runsDir(fixture), file), "utf8")).deliveryID
    // The first turn has finished and its result is being admitted; a resume starts on the same AGY session.
    from = run.synthetics.length
    second = JSON.parse((await tool.execute({ session_id: first.session_id, prompt: `WAIT_FILE ${marker}` },
      { sessionID: "parent", agent: "build" })).content)
    assert.equal(second.status, "started")
    assert.equal(second.session_id, first.session_id)
    const [again] = await readdir(runsDir(fixture))
    const resumed = JSON.parse(await readFile(join(runsDir(fixture), again), "utf8"))
    assert.equal(resumed.state, "running")
    assert.notEqual(resumed.deliveryID, firstDelivery)
    // Admitting the first result must not remove the resumed run's record or its reminder.
    hold.resolve()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(createAgyRuns({ dir: runsDir(fixture) }).list().map(record => [record.sessionId, record.deliveryID]),
      [[second.session_id, resumed.deliveryID]])
    await writeFile(marker, "")
    assert.equal((await untilResult(run.synthetics, second.session_id, from)).reply, "waited")
    await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
  } finally {
    // Both gates end here, and the resumed run finishes before the test returns, so a failure cannot leave a worker open.
    hold.resolve()
    await writeFile(marker, "")
    if (second) await untilResult(run.synthetics, second.session_id, from).catch(() => {})
  }
})

test("a stored turn this process does not run is cancelled and removed, with AGY off and at the depth limit", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const here = { directory: fixture.directory }
  const children = new Map([["deep", { id: "deep", projectID: "test", location: here, parentID: "mid" }],
    ["mid", { id: "mid", projectID: "test", location: here, parentID: "top" }], ["top", { id: "top", projectID: "test", location: here }]])
  const run = await noticeHarness(t, undefined, undefined, { fixture, children })
  const store = (sessionId, parent) => createAgyRuns({ dir: runsDir(fixture) }).save({ location: fixture.directory, parent,
    sessionId, state: "running", created: 1, ownerScope: "scope", cwd: fixture.directory, readOnly: false, role: "general",
    modelRef: null, label: "Stored", nativeLaunch: false, deliveryID: messageID(), source: { messageID: "m", id: "c" }, worker: null })
  const cancel = async (session_id, sessionID) => JSON.parse((await run.tools.get("agy_subagent").execute({ session_id, cancel: true },
    { sessionID, agent: "build" })).content)

  store("agy-ses-off", "deep")
  await rm(grant)
  assert.deepEqual(await cancel("agy-ses-off", "deep"), { status: "cancelled", session_id: "agy-ses-off" })
  assert.deepEqual(await readdir(runsDir(fixture)), [])
  await writeFile(grant, "true\n", { mode: 0o600 })

  store("agy-ses-depth", "deep")
  assert.deepEqual(JSON.parse((await run.tools.get("agy_subagent").execute({ prompt: "x" }, { sessionID: "deep", agent: "build" })).content),
    { status: "error", error: "agy_depth_limit" })
  assert.deepEqual(await cancel("agy-ses-depth", "deep"), { status: "cancelled", session_id: "agy-ses-depth" })
  assert.deepEqual(await readdir(runsDir(fixture)), [])
})

test("a cancel leaves a record a live OpenCode process owns, and removes a dead owner's or this process's record", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  // A live process stands in for another OpenCode; it is killed in `finally`.
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" })
  try {
    await new Promise(resolve => other.once("spawn", resolve))
    const run = await noticeHarness(t, undefined, undefined, { fixture })
    const cancel = async session_id => JSON.parse((await run.tools.get("agy_subagent").execute({ session_id, cancel: true },
      { sessionID: "parent", agent: "build" })).content)
    // Records of another location are never claimed by this plugin's recovery, so only cancel acts on them here.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid
    createAgyRuns({ dir: runsDir(fixture), pid: other.pid }).save(storedRecord(fixture, { sessionId: "agy-ses-live", location: "/elsewhere" }))
    createAgyRuns({ dir: runsDir(fixture), pid: dead, identity: () => "dead" }).save(storedRecord(fixture, { sessionId: "agy-ses-dead", location: "/elsewhere" }))
    createAgyRuns({ dir: runsDir(fixture) }).save(storedRecord(fixture, { sessionId: "agy-ses-mine", location: "/elsewhere" }))
    assert.deepEqual(await cancel("agy-ses-live"), { status: "error", error: "agy_run_elsewhere", session_id: "agy-ses-live" })
    assert.deepEqual(await cancel("agy-ses-dead"), { status: "cancelled", session_id: "agy-ses-dead" })
    assert.deepEqual(await cancel("agy-ses-mine"), { status: "cancelled", session_id: "agy-ses-mine" })
    assert.deepEqual(createAgyRuns({ dir: runsDir(fixture) }).list().map(record => record.sessionId), ["agy-ses-live"])
  } finally {
    other.kill()
  }
})

test("a background result the host does not admit stays delivering; a synthetic conflict removes its record", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const unhandled = []
  const onUnhandled = error => unhandled.push(error)
  process.on("unhandledRejection", onUnhandled)
  t.after(() => process.off("unhandledRejection", onUnhandled))
  let failure = new Error("server already closing")
  const run = await noticeHarness(t, n => {
    if (n.metadata?.source === "subagent") throw failure
  }, undefined, { fixture })
  assert.equal((await run({ prompt: "one" })).status, "completed")
  const [stored] = await readdir(runsDir(fixture))
  assert.equal(JSON.parse(await readFile(join(runsDir(fixture), stored), "utf8")).state, "delivering")

  failure = Object.assign(new Error("already admitted"), { name: "SyntheticConflictError" })
  assert.equal((await run({ prompt: "two" })).status, "completed")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 1)
  assert.deepEqual(await readdir(runsDir(fixture)), [stored])
  assert.deepEqual(unhandled, [])
})

// The restart prompts, verbatim from the design: the continuation of an interrupted turn, and the repeat of an undelivered answer.
const CONTINUE_PROMPT = "OpenCode restarted and interrupted your previous turn. Continue the task from where you stopped and give your final answer."
const REPEAT_PROMPT = "Your final answer was not delivered. Repeat your final answer exactly. Do no other work."
const readLog = async fixture => (await readFile(fixture.log, "utf8").catch(() => "")).split("\n").flatMap(line => {
  try { return [JSON.parse(line)] } catch { return [] }
})
const sentTo = (entries, sessionId) => entries.filter(entry => entry.params?.sessionId === sessionId)
const writeHistory = (fixture, sessionId, entries) => writeFile(join(fixture.directory, `history-${sessionId}.json`), JSON.stringify(entries))
// A record as a run leaves it: the parent, scope and permission source of the original launch.
function storedRecord(fixture, overrides = {}) {
  return {
    location: fixture.directory, parent: "parent", sessionId: "agy-ses-recover", state: "running", created: 1,
    ownerScope: JSON.stringify(["test", fixture.directory, null]), cwd: fixture.directory, readOnly: false, role: "general",
    modelRef: "agy-acp/gemini-4-neon#high", label: "Recover", nativeLaunch: false, deliveryID: messageID(),
    source: { messageID: "msg-recover", id: "call-recover" }, ...overrides,
  }
}
// Saved as a process that has exited left it: its PID is gone, so the next plugin start claims the record.
async function storeOrphan(fixture, record) {
  const owner = spawnSync(process.execPath, ["-e", ""]).pid
  createAgyRuns({ dir: runsDir(fixture), pid: owner }).save(record)
  return owner
}

test("a running record left by a dead process continues once with the continuation prompt", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const record = storedRecord(fixture)
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const answer = await untilResult(run.synthetics, record.sessionId)
  assert.equal(answer.status, "completed")
  assert.deepEqual(subagentDeliveries(run).map(n => n.id), [record.deliveryID])
  const sent = sentTo(await readLog(fixture), record.sessionId)
  const methods = sent.map(entry => entry.method)
  assert.ok(methods.indexOf("session/load") >= 0 && methods.indexOf("session/load") < methods.indexOf("session/prompt"))
  assert.deepEqual(sent.filter(entry => entry.method === "session/prompt").map(entry => entry.params.prompt[0].text), [CONTINUE_PROMPT])
  assert.deepEqual(sent.filter(entry => entry.params?.configId === "mode").map(entry => entry.params.value), ["default"])
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a delivering record repeats its final answer in plan mode, with no other work", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const record = storedRecord(fixture, { state: "delivering", sessionId: "agy-ses-deliver" })
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const answer = await untilResult(run.synthetics, record.sessionId)
  assert.equal(answer.status, "completed")
  assert.deepEqual(subagentDeliveries(run).map(n => n.id), [record.deliveryID])
  const sent = sentTo(await readLog(fixture), record.sessionId)
  assert.deepEqual(sent.filter(entry => entry.method === "session/prompt").map(entry => entry.params.prompt[0].text), [REPEAT_PROMPT])
  assert.deepEqual(sent.filter(entry => entry.params?.configId === "mode").map(entry => entry.params.value), ["plan"])
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a recovered turn whose AGY history is gone is delivered as agy_restart_lost, with no prompt", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const record = storedRecord(fixture, { sessionId: "agy-ses-lost" })
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const answer = await untilResult(run.synthetics, record.sessionId)
  assert.equal(answer.status, "error")
  assert.equal(answer.error, "agy_restart_lost")
  assert.deepEqual(subagentDeliveries(run).map(n => [n.id, n.metadata.state]), [[record.deliveryID, "error"]])
  const sent = sentTo(await readLog(fixture), record.sessionId)
  assert.deepEqual(sent.filter(entry => entry.method === "session/prompt"), [])
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a record whose parent no longer exists is dropped with no AGY traffic and no result", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  await storeOrphan(fixture, storedRecord(fixture, { parent: "gone", sessionId: "agy-ses-gone" }))
  const children = { get: id => { if (id === "gone") throw new Error("Session not found") } }
  const run = await noticeHarness(t, undefined, undefined, { fixture, children })
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
  assert.deepEqual(run.synthetics, [])
  assert.deepEqual(await readLog(fixture), [])
})

test("a recovered record with AGY switched off is answered agy_disabled, with no AGY traffic", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  await writeFile(grant, "false\n")
  const record = storedRecord(fixture, { sessionId: "agy-ses-off" })
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const answer = await untilResult(run.synthetics, record.sessionId)
  assert.deepEqual({ status: answer.status, error: answer.error }, { status: "error", error: "agy_disabled" })
  assert.deepEqual(await readLog(fixture), [])
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a plugin unloaded right after setup leaves a dead owner's record untouched", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const record = storedRecord(fixture, { sessionId: "agy-ses-unloaded" })
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  const owner = await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  // The unload runs before recovery's first read of the record folder: nothing is claimed or continued.
  await run.unload()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(run.synthetics, [])
  assert.deepEqual(await readLog(fixture), [])
  assert.deepEqual(createAgyRuns({ dir: runsDir(fixture) }).list().map(r => [r.sessionId, r.owner.pid]), [[record.sessionId, owner]])
})

test("records a live process owns, or another location owns, are left alone", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  createAgyRuns({ dir: runsDir(fixture) }).save(storedRecord(fixture, { sessionId: "agy-ses-live" }))
  await storeOrphan(fixture, storedRecord(fixture, { sessionId: "agy-ses-elsewhere", location: "/elsewhere" }))
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(run.synthetics, [])
  assert.deepEqual(await readLog(fixture), [])
  const records = createAgyRuns({ dir: runsDir(fixture) }).list()
  assert.deepEqual(records.map(record => record.sessionId).sort(), ["agy-ses-elsewhere", "agy-ses-live"])
  assert.equal(records.find(record => record.sessionId === "agy-ses-live").owner.pid, process.pid)
})

test("the old worker of a recovered record is stopped before its turn continues", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" })
  child.unref()
  t.after(() => { try { process.kill(-child.pid, "SIGKILL") } catch {} })
  const record = storedRecord(fixture, { sessionId: "agy-ses-worker", worker: { pid: child.pid, start: ownerIdentity(child.pid) } })
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  await untilGone(child.pid)
  assert.equal((await untilResult(run.synthetics, record.sessionId)).status, "completed")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("two plugin starts for one location continue a record once", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const record = storedRecord(fixture, { sessionId: "agy-ses-twice" })
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const first = await noticeHarness(t, undefined, undefined, { fixture })
  const second = await noticeHarness(t, undefined, undefined, { fixture })
  const delivered = () => [...subagentDeliveries(first), ...subagentDeliveries(second)]
  await untilAgy(() => delivered().length > 0)
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(sentTo(await readLog(fixture), record.sessionId).filter(entry => entry.method === "session/load").length, 1)
  assert.deepEqual(delivered().map(n => n.id), [record.deliveryID])
})

test("a parent in another project or workspace drops its record with no AGY traffic", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const { directory } = fixture
  await storeOrphan(fixture, storedRecord(fixture, { parent: "other-project", sessionId: "agy-ses-project" }))
  await storeOrphan(fixture, storedRecord(fixture, { parent: "other-workspace", sessionId: "agy-ses-workspace" }))
  const children = new Map([
    ["other-project", { id: "other-project", projectID: "elsewhere", location: { directory } }],
    ["other-workspace", { id: "other-workspace", projectID: "test", location: { directory, workspaceID: "ws_other" } }],
  ])
  const run = await noticeHarness(t, undefined, undefined, { fixture, children })
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
  assert.deepEqual(run.synthetics, [])
  assert.deepEqual(await readLog(fixture), [])
})

test("a record whose parent lookup fails does not stop the next record from recovering", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  await storeOrphan(fixture, storedRecord(fixture, { parent: "gone", sessionId: "agy-ses-gone" }))
  const next = storedRecord(fixture, { sessionId: "agy-ses-next" })
  await writeHistory(fixture, next.sessionId, ["Write the report"])
  await storeOrphan(fixture, next)
  const children = { get: id => { if (id === "gone") throw new Error("Session not found") } }
  const run = await noticeHarness(t, undefined, undefined, { fixture, children })
  assert.equal((await untilResult(run.synthetics, next.sessionId)).status, "completed")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a parent deleted during a recovered wait cancels it, with no background result", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const events = eventStream()
  const marker = join(fixture.directory, "recovered-deleted")
  const record = storedRecord(fixture, { sessionId: "agy-ses-deleted" })
  await writeHistory(fixture, record.sessionId, [`WAIT_FILE ${marker}`])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture, events })
  try {
    await untilAgy(async () => (await readLog(fixture)).some(entry => entry.method === "session/prompt" && entry.params?.sessionId === record.sessionId))
    events.emit({ type: "session.deleted", data: { sessionID: "parent" } })
    await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
    await untilAgy(async () => (await readFile(fixture.log, "utf8")).includes('"method": "session/close"'))
  } finally {
    await releaseWait(fixture, marker)
  }
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(subagentDeliveries(run), [])
  await run.unload()
})

test("cancel stops a recovered wait and answers cancelled, with no background result", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const marker = join(fixture.directory, "recovered-cancel")
  const record = storedRecord(fixture, { sessionId: "agy-ses-cancelled" })
  await writeHistory(fixture, record.sessionId, [`WAIT_FILE ${marker}`])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  try {
    await untilAgy(async () => (await readLog(fixture)).some(entry => entry.method === "session/prompt" && entry.params?.sessionId === record.sessionId))
    const answer = JSON.parse((await run.tools.get("agy_subagent").execute({ session_id: record.sessionId, cancel: true },
      { sessionID: "parent", agent: "build" })).content)
    assert.deepEqual(answer, { status: "cancelled", session_id: record.sessionId })
    await untilAgy(async () => (await readFile(fixture.log, "utf8")).includes('"method": "session/close"'))
  } finally {
    await releaseWait(fixture, marker)
  }
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(subagentDeliveries(run), [])
  assert.equal((await readLog(fixture)).filter(entry => entry.cancelled === record.sessionId).length, 1)
})

test("tool requests of a recovered turn are asked as its original role and source", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const calls = []
  const record = storedRecord(fixture, { sessionId: "agy-ses-permission", role: "general" })
  const probe = { kind: "execute", name: "run_command", title: "Run", rawInput: { CommandLine: "git status" } }
  await writeHistory(fixture, record.sessionId, [`PROBE ${JSON.stringify(probe)}`])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, check => { calls.push(check) }, { fixture })
  assert.equal((await untilResult(run.synthetics, record.sessionId)).status, "completed")
  // The saved source has no type; the recovered request is asked as the launch asked, a tool source.
  assert.deepEqual(calls.map(call => [call.action, call.agent, call.sessionID, call.source]),
    [["shell", "general", "parent", { type: "tool", messageID: "msg-recover", id: "call-recover" }]])
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a recovered request is asked with only the saved source's string fields", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const calls = []
  const record = storedRecord(fixture, { sessionId: "agy-ses-source",
    source: { messageID: "msg-recover", id: "call-recover", type: "other", extra: "leak", nested: { deep: true } } })
  const probe = { kind: "execute", name: "run_command", title: "Run", rawInput: { CommandLine: "git status" } }
  await writeHistory(fixture, record.sessionId, [`PROBE ${JSON.stringify(probe)}`])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, check => { calls.push(check) }, { fixture })
  assert.equal((await untilResult(run.synthetics, record.sessionId)).status, "completed")
  assert.ok(calls.length >= 1)
  for (const call of calls) assert.deepEqual(call.source, { type: "tool", messageID: "msg-recover", id: "call-recover" })
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a recovered label is cleaned of line breaks and bidi controls before delivery", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const record = storedRecord(fixture, { sessionId: "agy-ses-label", label: "Recover\n\t<b>x</b>‮" })
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  assert.equal((await untilResult(run.synthetics, record.sessionId)).status, "completed")
  const [delivery] = subagentDeliveries(run)
  assert.equal(delivery.description, "Recover <b>x</b>")
  assert.match(delivery.text, /^<background-result kind="subagent" state="completed" description="Recover ‹b›x‹\/b›">\n/)
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a delivering record whose AGY history is gone is delivered as agy_restart_lost, never repeated", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  // `missing-` IDs fail to load; an empty history file loads with nothing to repeat. Both must refuse the repeat.
  const lost = storedRecord(fixture, { state: "delivering", sessionId: "missing-delivering" })
  const empty = storedRecord(fixture, { state: "delivering", sessionId: "agy-ses-delivering-empty" })
  await writeHistory(fixture, empty.sessionId, [])
  await storeOrphan(fixture, lost)
  await storeOrphan(fixture, empty)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  for (const record of [lost, empty]) {
    assert.equal((await untilResult(run.synthetics, record.sessionId)).error, "agy_restart_lost")
  }
  assert.deepEqual(subagentDeliveries(run).map(n => n.metadata.state).sort(), ["error", "error"])
  assert.deepEqual((await readLog(fixture)).filter(entry => entry.method === "session/prompt"), [])
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("an error result whose delivery fails stays running, so the next start continues the turn", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const failure = new Error("server already closing")
  // A running record without history answers agy_restart_lost; the host refuses that delivery.
  const record = storedRecord(fixture, { sessionId: "agy-ses-error-kept" })
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, n => { if (n.metadata?.source === "subagent") throw failure }, undefined, { fixture })
  try {
    await untilAgy(() => subagentDeliveries(run).length === 1)
    await new Promise(resolve => setTimeout(resolve, 50))
    const kept = createAgyRuns({ dir: runsDir(fixture) }).list()
    assert.deepEqual(kept.map(r => [r.sessionId, r.state]), [[record.sessionId, "running"]])
  } finally {
    await run.unload()
  }
})

test("a recovered record whose AGY session another owner holds is left for that owner", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const record = storedRecord(fixture, { sessionId: "agy-ses-held" })
  const maps = sharedAgySessionMaps()
  if (!maps.get(false)) maps.set(false, new Map())
  const held = maps.get(false)
  held.set(record.sessionId, { parent: "parent", ownerScope: record.ownerScope, cwd: fixture.directory, busy: false })
  t.after(() => held.delete(record.sessionId))
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(run.synthetics, [])
  assert.deepEqual(await readLog(fixture), [])
  assert.deepEqual(createAgyRuns({ dir: runsDir(fixture) }).list().map(r => r.sessionId), [record.sessionId])
})

test("a record with no owner scope is ignored and kept, never run, even when its parent is missing", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  // A launch always saves a string scope, so this record is invalid: recovery skips it and leaves it on disk.
  const scopeless = storedRecord(fixture, { parent: "gone", sessionId: "agy-ses-scopeless", ownerScope: null })
  await storeOrphan(fixture, scopeless)
  const valid = storedRecord(fixture, { sessionId: "agy-ses-scope-valid" })
  await writeHistory(fixture, valid.sessionId, ["Write the report"])
  await storeOrphan(fixture, valid)
  const children = { get: id => { if (id === "gone") throw new Error("Session not found") } }
  const run = await noticeHarness(t, undefined, undefined, { fixture, children })
  assert.equal((await untilResult(run.synthetics, valid.sessionId)).status, "completed")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 1)
  assert.deepEqual(subagentDeliveries(run).map(n => n.id), [valid.deliveryID])
  assert.equal((await readLog(fixture)).some(entry => entry.params?.sessionId === scopeless.sessionId), false)
})

test("an old worker whose PID now belongs to another process is not signalled", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  // The PID is live, but its start identity is not the recorded one: a reused PID, never the worker.
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" })
  child.unref()
  t.after(() => { try { process.kill(-child.pid, "SIGKILL") } catch {} })
  const record = storedRecord(fixture, { sessionId: "agy-ses-reused", worker: { pid: child.pid, start: "Thu Jan  1 00:00:00 1970" } })
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  assert.equal((await untilResult(run.synthetics, record.sessionId)).status, "completed")
  assert.doesNotThrow(() => process.kill(child.pid, 0))
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a recovered record whose default model was never named continues on the default model", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const record = storedRecord(fixture, { modelRef: null, sessionId: "agy-ses-default-model" })
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const answer = await untilResult(run.synthetics, record.sessionId)
  assert.equal(answer.status, "completed")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a recovered turn in a symlinked project resumes later without a cwd of its own", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const link = join(await mkdtemp(join(tmpdir(), "agy-link-")), "project")
  t.after(() => rm(join(link, ".."), { recursive: true, force: true }))
  await symlink(fixture.directory, link)
  const record = storedRecord(fixture, { location: link, cwd: link, ownerScope: JSON.stringify(["test", link, null]),
    sessionId: "agy-ses-linked" })
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture, directory: link })
  assert.equal((await untilResult(run.synthetics, record.sessionId)).status, "completed")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
  const from = run.synthetics.length
  const resumed = JSON.parse((await run.tools.get("agy_subagent").execute({ session_id: record.sessionId, prompt: "More" },
    { sessionID: "parent", agent: "build" })).content)
  assert.equal(resumed.status, "started")
  assert.equal((await untilResult(run.synthetics, record.sessionId, from)).status, "completed")
})

test("a recovered record without a permission service is answered agy_permission_unavailable, with no AGY traffic", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const record = storedRecord(fixture, { sessionId: "agy-ses-no-permission" })
  await writeHistory(fixture, record.sessionId, ["Write the report"])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, undefined, { fixture, noPermission: true })
  assert.equal((await untilResult(run.synthetics, record.sessionId)).error, "agy_permission_unavailable")
  assert.deepEqual(await readLog(fixture), [])
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a recovered read-only turn is asked as the explore role, whatever role its record kept", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const calls = []
  const probe = { kind: "execute", name: "run_command", title: "Run", rawInput: { CommandLine: "git status" } }
  const record = storedRecord(fixture, { sessionId: "agy-ses-explore", readOnly: true, role: "general" })
  await writeHistory(fixture, record.sessionId, [`PROBE ${JSON.stringify(probe)}`])
  await storeOrphan(fixture, record)
  const run = await noticeHarness(t, undefined, check => { calls.push(check) }, { fixture })
  assert.equal((await untilResult(run.synthetics, record.sessionId)).status, "completed")
  assert.deepEqual(calls.map(call => call.agent), ["explore"])
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a null request is refused with invalid_request, not thrown", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const answer = JSON.parse((await run.tools.get("agy_subagent").execute(null, { sessionID: "parent", agent: "build" })).content)
  assert.deepEqual(answer, { status: "error", error: "invalid_request" })
})

test("aborting the tool signal after a launch has returned does not cancel the background turn", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const run = await noticeHarness(t, undefined, undefined, { fixture })
  const controller = new AbortController()
  const marker = join(fixture.directory, "signal-after-start")
  let started
  try {
    started = JSON.parse((await run.tools.get("agy_subagent").execute({ prompt: `WAIT_FILE ${marker}` },
      { sessionID: "parent", agent: "build", signal: controller.signal })).content)
    assert.equal(started.status, "started")
    controller.abort()
  } finally {
    await releaseWait(fixture, marker)
  }
  assert.equal((await untilResult(run.synthetics, started.session_id)).status, "completed")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a plugin instance's cancel reaches a turn another instance in this process runs", { timeout: 10000 }, async t => {
  const first = await fakeCommand(t), second = await fakeCommand(t)
  const marker = join(first.directory, "shared-cancel")
  const owner = await noticeHarness(t, undefined, undefined, { fixture: first })
  const other = await noticeHarness(t, undefined, undefined, { fixture: second })
  try {
    const started = JSON.parse((await owner.tools.get("agy_subagent").execute({ prompt: `WAIT_FILE ${marker}` },
      { sessionID: "parent", agent: "build" })).content)
    const cancelled = JSON.parse((await other.tools.get("agy_subagent").execute({ session_id: started.session_id, cancel: true },
      { sessionID: "parent", agent: "build" })).content)
    assert.deepEqual(cancelled, { status: "cancelled", session_id: started.session_id })
    await untilAgy(async () => (await readFile(first.log, "utf8")).includes('"method": "session/close"'))
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(subagentDeliveries(owner), [])
    assert.deepEqual(createAgyRuns({ dir: runsDir(first) }).list(), [])
  } finally {
    await releaseWait(first, marker)
  }
})

test("an old instance's delivery never removes a newer turn's record of the same session in this process", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const marker = join(fixture.directory, "latest-run")
  // The first instance holds its own delivery until the second instance's turn is running.
  const gate = Promise.withResolvers()
  let hold = true
  const first = await noticeHarness(t, async notice => {
    if (hold && notice.metadata?.source === "subagent") { hold = false; await gate.promise }
  }, undefined, { fixture })
  const second = await noticeHarness(t, undefined, undefined, { fixture })
  let started
  try {
    started = JSON.parse((await first.tools.get("agy_subagent").execute({ prompt: "Write one" },
      { sessionID: "parent", agent: "build" })).content)
    // The first turn has finished and its delivery is held; the session is no longer busy, so the second instance resumes it.
    await untilResult(first.synthetics, started.session_id)
    const resumed = JSON.parse((await second.tools.get("agy_subagent").execute({ session_id: started.session_id,
      prompt: `WAIT_FILE ${marker}` }, { sessionID: "parent", agent: "build" })).content)
    assert.equal(resumed.status, "started")
    const [running] = createAgyRuns({ dir: runsDir(fixture) }).list()
    assert.equal(running.sessionId, started.session_id)
    gate.resolve()
    await new Promise(resolve => setTimeout(resolve, 50))
    // The first delivery finished and left the newer turn's record alone.
    assert.deepEqual(createAgyRuns({ dir: runsDir(fixture) }).list().map(record => record.deliveryID), [running.deliveryID])
  } finally {
    gate.resolve()
    // Releases the second turn and waits for its delivery: `releaseWait` would return at the first turn's close, and cleanup
    // would then remove the marker under a worker that has not polled it yet.
    if (started) {
      await writeFile(marker, "").catch(() => {})
      await untilResult(second.synthetics, started.session_id).catch(() => {})
    }
  }
  // The second turn delivers its own result, and only then is its record removed.
  assert.equal((await untilResult(second.synthetics, started.session_id)).status, "completed")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
})

test("a recovery that reaches its session while a live turn runs it leaves that turn's entry and record alone", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const first = await noticeHarness(t, undefined, undefined, { fixture })
  // The session is known to this process: a first turn completes and its delivery finishes, so the session is idle.
  const done = await first({ prompt: "Write the first report" }, { sessionID: "parent", agent: "build" })
  assert.equal(done.status, "completed")
  await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
  const record = storedRecord(fixture, { sessionId: done.session_id })
  await writeHistory(fixture, record.sessionId, ["Write the first report"])
  await storeOrphan(fixture, record)
  // Instance B claims the record and registers its run, then waits at its parent lookup until the live turn has started.
  const lookup = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let gateNext = false
  try {
    const children = { get: async id => {
      if (id !== "parent") return undefined
      await lookup.promise
      return { id, projectID: "test", location: { directory: fixture.directory } }
    } }
    const recovering = await noticeHarness(t, undefined, undefined, { fixture, children })
    await untilAgy(() => createAgyRuns({ dir: runsDir(fixture) }).list().some(r => r.sessionId === record.sessionId &&
      r.owner.pid === process.pid))
    // Instance A resumes the same session; its delivery is held until released below.
    const live = await noticeHarness(t, async notice => {
      if (gateNext && notice.metadata?.source === "subagent") { gateNext = false; await gate.promise }
    }, undefined, { fixture })
    gateNext = true
    const started = JSON.parse((await live.tools.get("agy_subagent").execute({ session_id: record.sessionId, prompt: "Write one" },
      { sessionID: "parent", agent: "build" })).content)
    assert.equal(started.status, "started", JSON.stringify(started))
    assert.equal((await untilResult(live.synthetics, record.sessionId)).status, "completed")
    const [running] = createAgyRuns({ dir: runsDir(fixture) }).list()
    assert.equal(running.sessionId, record.sessionId)
    // The recovery reaches its session now: the live turn's entry and record stand, and the recovery delivers nothing.
    lookup.resolve()
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual(createAgyRuns({ dir: runsDir(fixture) }).list().map(r => r.deliveryID), [running.deliveryID])
    assert.deepEqual(subagentDeliveries(recovering), [])
    // Releasing the held delivery: the live turn removes its record and delivers once.
    gate.resolve()
    await untilAgy(async () => (await readdir(runsDir(fixture))).length === 0)
    assert.deepEqual(subagentDeliveries(live).map(n => n.id), [running.deliveryID])
    assert.deepEqual(subagentDeliveries(recovering), [])
  } finally {
    gate.resolve()
    lookup.resolve()
  }
})

test("closing while a claimed record waits leaves the rest for the next start, which continues them", { timeout: 10000 }, async t => {
  const fixture = await fakeCommand(t)
  const marker = join(fixture.directory, "close-wait")
  const first = storedRecord(fixture, { sessionId: "agy-ses-close-a" })
  const second = storedRecord(fixture, { sessionId: "agy-ses-close-b" })
  await writeHistory(fixture, first.sessionId, [`WAIT_FILE ${marker}`])
  await writeHistory(fixture, second.sessionId, [`WAIT_FILE ${marker}`])
  await storeOrphan(fixture, first)
  await storeOrphan(fixture, second)
  const held = () => createAgyRuns({ dir: runsDir(fixture) }).list()
  const closing = await noticeHarness(t, undefined, undefined, { fixture })
  try {
    // One record waits on the marker; the other is claimed and not yet started when this process closes.
    await untilAgy(async () => (await readLog(fixture)).some(entry => entry.method === "session/prompt"))
    await closing.unload()
  } finally {
    await releaseWait(fixture, marker)
  }
  // The waiting record finishes; the unstarted one goes back to its dead owner, so the next start can claim it.
  await untilAgy(async () => { const left = held(); return left.length === 1 && left[0].owner.pid !== process.pid })
  const [left] = held()
  const next = await noticeHarness(t, undefined, undefined, { fixture })
  assert.equal((await untilResult(next.synthetics, left.sessionId)).status, "completed")
  await untilAgy(async () => held().length === 0)
})
