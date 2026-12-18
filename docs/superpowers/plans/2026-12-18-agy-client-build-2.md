# AGY as orchestrator with Smart Router, build 2: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A top-level AGY session (an `agy-client` model) asks Smart Router for picks and rates them through a `vibe-select` command, then launches OpenCode subagents on exactly the pick.

**Architecture:** The plugin runs one loopback HTTP listener per instance and records it in a private endpoint file. A standalone launcher script, copied by the plugin under its state folder, forwards `vibe-select` calls to the listener for the caller's session. The listener runs the same select and feedback code as the `smart_router_select` and `smart_router_feedback` tools. AGY learns about it from the notes entry (build 1) and a new `smart-router` skill.

**Tech Stack:** Node 24 ESM plugin (OpenCode 2.6 plugin API, `node:http`, `node:crypto`), Python 3.11+ standard library launcher, `node:test`, `unittest`.

**Spec:** `docs/superpowers/specs/2026-12-18-agy-native-subagent-design.md`, sections "Orchestrator spike", "Notes reach AGY", "Design: build 2" and "Checks". Build 1 (`docs/superpowers/plans/2026-12-18-agy-client-build-1.md`) is merged.

**Tests:**
- Affected tier: `node --test <files>` and `python3 -B -m unittest <modules>`, as named per task.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`.
- Queued full run (Task 6): `python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1797597911512/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 30 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"'`.
- Full gate runs in `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` (`.github/workflows/check.yml`), once on the final tree, after the draft pull request is pushed. Expected duration: about 10 minutes.
- No per-test timeout stops hung tests in either runner. Proposed: `node --test --test-timeout=120000`.

## Global Constraints

- The Smart Router note goes only to top-level sessions on provider `agy-client`, and only while Smart Router is on. AGY subagents get no Smart Router note.
- Listener: `127.0.0.1` only, random port, 32-byte random token compared in constant time, `Host` must equal `127.0.0.1:<port>`.
- Request body limit: 65536 bytes (`MAX_BYTES`), enforced while streaming. The launcher reads at most 65536 bytes of an answer.
- Endpoint files: in a `0700` folder under the state folder, one per instance keyed by PID, location and a per-instance nonce, written atomically with mode `0600`, removed on unload. Files of dead processes are pruned.
- The session must exist, belong to this plugin's location and run on an `agy-client` model; otherwise the call is refused. Any failure to read the session refuses (fail closed).
- Model-supplied arguments are data only. They never reach a shell; they reach `select.py` only as JSON on stdin, through the existing `runRouter`.
- The launcher is standard-library Python with no checkout path inside. It only reads endpoint files and forwards its argument. It never follows redirects or uses proxies.
- Selection never launches, admits, reserves quota or grants a spend permit. Answers keep `admission`, `reservation` and `spend_permit` false.
- Notes, rules and skill text speak in levels and facts, never model names.
- Every added shipped file changes `package.json` `files`, `scripts/manifest.py` and the expected list in `tests/tooling/test_package.py` in the same commit.
- Write the failing test first; commit per task; README only through the impeccable skill.
- `python3 -B scripts/live_check.py --injection` runs once the notes change (Task 6). It probes the `claude-agent` notes only; AGY delivery is checked live in Task 7.
- Never use or restart the user's running OpenCode service in checks. Live checks use private `opencode serve` instances with isolated config, data, state and cache.

## Execution Strategy

Skill: `subagent-driven-development`, **serial**, one implementer at a time, each task reviewed before the next. Reason: Tasks 3–5 build on each other's interfaces, and Tasks 4 and 5 both edit `index.js` and the same test lists, so overlap saves little.

Order: 1 → 2 → 3 → 4 → 5 → 6, then Task 7 (live check, run by the orchestrator). After Task 7, one independent behavior and security review of the whole branch (the `vibe-security-review` ship check plus the final branch review), before the pull request leaves draft.

## Review Focus

1. **Two OpenCode instances on one machine** (the Desktop service and another server). Each writes its own endpoint file. The launcher must reach the instance that owns the session. Pinned in Task 2 (`foreign_session` falls through).
2. **Stale endpoint after a crash, a reused PID or a reload in the same process.** A dead PID's file is pruned at start and skipped by the launcher. A reused PID fails the connection or the token, and the launcher moves on. A reload keeps both instances' files apart by nonce. Pinned in Tasks 2 and 3.
3. **Smart Router turned off mid-session.** `vibe-select` answers `project_disabled`, exactly like the tool, and the next prompt removes the Smart Router note. Pinned in Task 5.
4. **Huge or malformed argument.** Invalid JSON, a non-object or an argument over 65536 bytes is refused by the launcher before any request. A body over the limit is cut off mid-stream with 413. Pinned in Tasks 2 and 3.
5. **Two AGY sessions at once.** Each answer's `pending_ratings` lists only its own session's picks. Rating another session's pick is ignored as `unknown_pick`. Pinned in Task 5.

---

### Task 1: Request checks against the tool schemas (`src/request-check.js`)

**Files:**
- Create: `src/request-check.js`; Test: `tests/plugin/request-check.test.js`
- Modify: `package.json` (`files`), `scripts/manifest.py`, `tests/tooling/test_package.py` (expected list)

**Interfaces:**
- Produces: `export function checkRequest(schema: object, value: unknown): boolean`. It supports exactly these JSON Schema keywords: `type` (`object`, `array`, `string`, `integer`, `number`), `const`, `enum`, `required`, `properties`, `additionalProperties: false`, `items`, `minimum`, `maximum`, `minItems`, `maxItems`, `minLength`, `maxLength` (counted in code points). `description` is ignored. `type` is optional: `{ enum }` alone is valid, as `task.files` uses it. Any other keyword makes it return false (fail closed).
- Rules: property lookups use `Object.hasOwn` only, so `__proto__`, `constructor` and `toString` count as unknown keys. `number` needs `Number.isFinite`; `integer` needs `Number.isSafeInteger`. Arrays and `null` are never `object`.

- [ ] **Step 1: Write the failing tests.** Fixtures: copies of `input` and `feedbackInput` from `index.js` (Task 5 checks them against the live schemas). Cases:
  - `accepts a full select request`: `{ v: 2, work_kind: "review", task: { files: "1-2", spec: "exact", risk: "shared", estimate_agentic_effort_hours: 0.5 }, constraints: { excluded_models: ["a/b"] }, reviewing: "agy-client/x" }` → true.
  - `rejects v 1`, `an unknown work_kind`, `an extra top-level key`, `a missing task.risk`, `estimate_agentic_effort_hours 101`, `context_tokens 1.5`, `context_tokens 2**53`, `estimate_agentic_effort_hours NaN` and `Infinity`, `included_models []`, `with 257 entries` and `with a 257-character entry`.
  - `rejects own __proto__, constructor and toString keys` (build them with `JSON.parse`, so `__proto__` is an own key).
  - `accepts a feedback request` `{ pick_id: "ab", model_ref: "p/m", rating: 3, comment: "ok" }`; `rejects rating 6`, `a 281-character comment`, `a missing pick_id`.
  - `rejects arrays, null and strings at the top`.
  - `fails closed on an unknown keyword` (`{ type: "string", pattern: "x" }` → false).
- [ ] **Step 2: Run** `node --test tests/plugin/request-check.test.js`; expect FAIL (module missing).
- [ ] **Step 3: Implement `checkRequest`** as a small recursive check. Register the file in the three package lists.
- [ ] **Step 4: Run** `node --test tests/plugin/request-check.test.js && python3 -B -m unittest tests.tooling.test_package && python3 -B scripts/validate.py`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: check orchestrator requests against the tool schemas"`

### Task 2: The `vibe-select` launcher (`scripts/vibe-select.py`)

**Files:**
- Create: `scripts/vibe-select.py`; Test: `tests/runtime/test_vibe_select_cli.py`
- Modify: `package.json` (`files`), `scripts/manifest.py`, `tests/tooling/test_package.py` (expected list)

**Interfaces:**
- Produces the protocol both sides use (Task 3 implements the server side):
  - Endpoint folder: `endpoints` beside the launcher's own resolved path (`Path(__file__).resolve().parent / "endpoints"`).
  - Endpoint file name: `<pid>-<first 16 hex of sha256(location directory)>-<16 hex nonce>.json`. Content: `{"v": 1, "pid": <int>, "directory": "<absolute location directory>", "port": <int>, "token": "<64 hex>"}`.
  - Request: `POST http://127.0.0.1:<port>/v1/select` or `/v1/rate`, headers `Authorization: Bearer <token>`, `Content-Type: application/json`, body `{"session_id": "<id>", "request": <parsed argument>}`.
  - Answer: JSON body. On 200 it is the tool's answer. A refusal is `{"state": "refused", "reason": "<reason>"}`: `invalid_request` (400), `unauthorized` (401), `foreign_session` or `not_agy_session` (403), `not_found` (404), `method_not_allowed` (405), `too_large` (413), `bad_host` (421). A handler failure is `{"state": "failed"}` (500).
- Usage: `vibe-select '<json>'` selects; `vibe-select rate '<json>'` rates. Exit 0 on a 200 answer, 1 on any other answer, 2 on a local refusal.

- [ ] **Step 1: Write the failing tests.** Copy the script into a temp folder (its own home) and run it as a subprocess with `python3 -I -B <copy>`; a `http.server` thread in the test is the fake endpoint, and endpoint files use the test's own PID unless a case says otherwise. Cases:
  - `select forwards the parsed argument and session`: the server sees path `/v1/select`, the bearer token from the file, and body `{"session_id": "ses_test", "request": {...}}`. Stdout is the server's body; exit 0.
  - `rate uses /v1/rate`.
  - `bad argv refuses locally`: no argument, `rate` with no JSON, and an extra argument → stdout `{"state": "refused", "reason": "invalid_request"}`, exit 2, no request made.
  - `no OPENCODE_SESSION_ID` → `{"state": "refused", "reason": "no_session"}`, exit 2, no request made.
  - `invalid JSON`, `a JSON array` and `an argument over 65536 bytes` → `invalid_request`, exit 2, no request made.
  - `dead or invalid pid files are skipped`: a file whose `pid` is not running, `0`, `-1` or a string is never contacted.
  - `falls through on foreign_session, 401, 404, 405, 421 and a refused connection`: with a second live endpoint answering 200, stdout is the second body.
  - `stops on other answers`: 400, 403 `not_agy_session`, 413 and 500 → stdout is that body, exit 1, no further endpoint tried.
  - `prefers the endpoint whose directory contains the cwd`: the endpoint whose `directory` is the cwd or its nearest ancestor is tried first. The test uses a temp folder under the system temp dir, so macOS `/var` → `/private/var` is covered.
  - `never follows a redirect`: the endpoint answers 302 to a second server; the second server sees no request, exit 1.
  - `caps the answer`: an endpoint body of 70000 bytes → `{"state": "failed", "reason": "answer_too_large"}`, exit 1.
  - `ignores proxy settings`: with `HTTP_PROXY` set to an unused port, the request still reaches the endpoint.
  - `no usable endpoint` → `{"state": "refused", "reason": "no_endpoint"}`, exit 1.
- [ ] **Step 2: Run** `python3 -B -m unittest tests.runtime.test_vibe_select_cli`; expect FAIL (script missing).
- [ ] **Step 3: Implement `scripts/vibe-select.py`.** Shebang `#!/usr/bin/env -S python3 -I -B`. Read at most 32 endpoint files; skip unreadable or malformed files and dead PIDs: `type(pid) is int and pid > 0`, `os.kill(pid, 0)`, where only `ProcessLookupError` means dead (`PermissionError` means alive). Order by `Path.cwd().resolve().is_relative_to(Path(directory).resolve())`, longest directory first, then the rest. Use `urllib.request.build_opener(urllib.request.ProxyHandler({}), <a redirect handler whose redirect_request returns None>)`, timeout 90 s, and read at most 65537 bytes. Register the file in the three package lists.
- [ ] **Step 4: Run** `python3 -B -m unittest tests.runtime.test_vibe_select_cli tests.tooling.test_package && python3 -B scripts/validate.py`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: add the vibe-select launcher"`

### Task 3: Loopback endpoint and launcher install (`src/orchestrator-endpoint.js`)

**Files:**
- Create: `src/orchestrator-endpoint.js`; Test: `tests/plugin/orchestrator-endpoint.test.js`
- Modify: `package.json` (`files`), `scripts/manifest.py`, `tests/tooling/test_package.py` (expected list)

**Interfaces:**
- Consumes: Task 1 `checkRequest`; Task 2's protocol and `scripts/vibe-select.py`.
- Produces:
  - `export async function startEndpoint({ stateDir: string, directory: string, schemas: { select: object, rate: object }, session: (sessionID) => Promise<{ directory: string, providerID: string } | null>, handlers: { select(request, { signal, sessionID }): Promise<string>, rate(request, { signal, sessionID }): Promise<string> }, launcherSource: string }): Promise<{ launcher: string, close(): void } | null>`. It resolves to null when the private folder is unsafe or the listener cannot start; it never throws.
  - `export const LAUNCHER_DIR = "orchestrator"`: the launcher lives at `<stateDir>/orchestrator/vibe-select`, endpoint files in `<stateDir>/orchestrator/endpoints/`.

- [ ] **Step 1: Write the failing tests** against a temp state folder, a fake `session` and fake `handlers` that echo their input. Cases:
  - `writes a 0600 endpoint file in a 0700 folder` with Task 2's file name and content, under a `0022` umask; `close()` removes it and stops the listener.
  - `two instances in one process and location keep separate files`: closing the first leaves the second's file.
  - `installs the launcher` at `<stateDir>/orchestrator/vibe-select` with mode `0700` and content equal to `launcherSource`. A second start with the same source and a safe file leaves the mtime unchanged.
  - `replaces an unsafe launcher`: an existing symlink, a `0755` file or a file with other content is replaced by a regular `0700` file; the symlink's target is untouched.
  - `refuses an unsafe folder`: `orchestrator` is a symlink, or `endpoints` has mode `0755` → resolves null, writes nothing. A symlinked `stateDir` itself is accepted (resolved with `realpath`).
  - `prunes dead-PID files`, and leaves live-PID files and files with other name shapes alone.
  - `wrong token` → 401; `missing Authorization` → 401; `Host: localhost:<port>` → 421; `GET` → 405; unknown path → 404.
  - `body over 65536 bytes` → 413, and the connection closes before the whole body is read.
  - `invalid JSON`, a body missing `session_id`, a bad `session_id` shape (not `/^ses[A-Za-z0-9_]{1,253}$/`) or a request failing `checkRequest` → 400 `invalid_request`; the handler is not called.
  - `unknown session`, `another location` or `session() throws` → 403 `foreign_session`; `session on another provider` → 403 `not_agy_session`; the handler is not called.
  - `valid select` → 200 with the handler's string; the handler gets the parsed request and the session ID. Same for `/v1/rate`. `a handler that throws` → 500 `{"state":"failed"}`.
  - `a normal request is not aborted`: the handler's signal is still unaborted when it answers.
  - `client disconnect aborts the handler's signal`.
  - `close() aborts in-flight handlers and closes idle keep-alive sockets`.
  - `real launcher end to end`: write the real `scripts/vibe-select.py` as `launcherSource`, run the installed launcher by its path (so the shebang runs) with `OPENCODE_SESSION_ID`; stdout is the handler's answer.
- [ ] **Step 2: Run** `node --test tests/plugin/orchestrator-endpoint.test.js`; expect FAIL.
- [ ] **Step 3: Implement `startEndpoint`.**
  - `node:http` server on `127.0.0.1`, port 0. Token `randomBytes(32).toString("hex")`, nonce `randomBytes(8).toString("hex")`; compare tokens with `timingSafeEqual` over SHA-256 digests.
  - Folders: `realpath(stateDir)`, then `mkdir` with mode `0o700`, then `lstat` each: a real directory, owned by `process.getuid()`, `mode & 0o077 === 0`.
  - Files: a temp name opened with flag `wx`, `fchmod` to `0o600` (endpoint) or `0o700` (launcher) before writing, then `rename`. Skip the launcher write only when `lstat` shows a regular file, owned by this user, mode `0o700`, with equal content.
  - Abort a handler with `res.on("close", () => { if (!res.writableFinished) controller.abort() })`, never `req.on("close")`.
  - `close()` aborts in-flight handlers, calls `server.close()` and `server.closeAllConnections()`, and removes only this instance's file.
  - Register the file in the three package lists.
- [ ] **Step 4: Run** `node --test tests/plugin/orchestrator-endpoint.test.js && python3 -B -m unittest tests.tooling.test_package && python3 -B scripts/validate.py`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: serve Smart Router to AGY sessions on a loopback endpoint"`

### Task 4: The `smart-router` skill

**Files:**
- Create: `skills/smart-router/SKILL.md`; Test: `tests/skills/smart-router-skill.test.js`
- Modify: `index.js` (`registerSkill(ctx, "smart-router")`, appended after the existing six), `package.json` (`files`), `scripts/manifest.py`, `tests/tooling/test_package.py` (expected list and skill list near line 173), the skill lists in `tests/plugin/onboarding.test.js` (line 58, and the `SKILL.md` copy list near line 1047), `tests/skills/workspace-skill.test.js` (line 19), `tests/skills/pull-request-skill.test.js` (line 24), and the `SKILL.md` copy list in `tests/plugin/plugin.test.js` (near line 331)

**Interfaces:**
- Consumes: Task 2 usage and answer shapes; the `pending_ratings` field Task 5 adds (shape below).
- Produces: skill `smart-router`, frontmatter `name: smart-router` and a one-line `description` saying it is for Antigravity sessions whose vibe-workflow notes say Smart Router is on.

- [ ] **Step 1: Write the failing test** `tests/skills/smart-router-skill.test.js`. It parses the file with `registerSkill`'s pattern and asserts the body names, in this order:
  - when to ask: before each fresh delegation; resuming a child keeps its model;
  - the request fields `v: 2`, `work_kind`, `task.files`, `task.spec`, `task.risk`, `constraints.included_models`, `constraints.excluded_models`, `reviewing`;
  - passing `route.model_ref` to OpenCode's `subagent` tool unchanged;
  - showing `notice` and not retrying when there is no pick;
  - quota retries with the failed `model_ref` added to `constraints.excluded_models`;
  - `pending_ratings`: rate an entry only after its child has finished, with `vibe-select rate` and the one `model_ref` you launched from its `model_refs`; rating 0 to 5; skip when the brief or the provider failed;
  - never using AGY's built-in subagent.
  It also asserts the body has no model family names (`gemini`, `claude`, `gpt`, `opus`, `sonnet`).
- [ ] **Step 2: Run** `node --test tests/skills/smart-router-skill.test.js`; expect FAIL.
- [ ] **Step 3: Write the skill** in the voice of `ROUTER_NOTE` and the `smart_router_select` description in `index.js`, reusing their rules. Show the command as `<command from your notes> '<json>'`, with one request example and one rate example. Register it and update the six test lists above.
- [ ] **Step 4: Run** `node --test tests/skills/smart-router-skill.test.js tests/skills/workspace-skill.test.js tests/skills/pull-request-skill.test.js tests/plugin/onboarding.test.js tests/plugin/plugin.test.js && python3 -B -m unittest tests.tooling.test_package && python3 -B scripts/validate.py`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: add the smart-router skill for AGY sessions"`

### Task 5: Wire the endpoint, pending ratings and the Smart Router note (`index.js`, `src/agy-notes.js`)

**Files:**
- Modify: `index.js`, `src/agy-notes.js`, `tests/plugin/onboarding.test.js` and `tests/plugin/plugin.test.js` (their `src/*` copy lists gain `src/orchestrator-endpoint.js` and `src/request-check.js`)
- Test: `tests/plugin/plugin.test.js`, `tests/plugin/agy-notes.test.js`, `tests/plugin/request-check.test.js`

**Interfaces:**
- Consumes: Task 3 `startEndpoint`, `LAUNCHER_DIR`; Task 2 `scripts/vibe-select.py` (read as `launcherSource`); Task 1 `checkRequest`.
- Produces:
  - In `index.js` setup: `async function selectAnswer(request, { signal, sessionID }, { pending = false } = {}): Promise<string>` holds today's `smart_router_select` execute body and returns its `content` string. `async function feedbackAnswer(request, { signal, sessionID }): Promise<string>` holds today's `smart_router_feedback` body, including `settle`. Both tools call them with defaults, so tool answers do not change.
  - Endpoint schemas, built in setup (not exported) as deep copies of `input` and `feedbackInput` with bounds the tools lack: `reviewing` `maxLength: 256`; `constraints.excluded_models` `maxItems: 256`, items `minLength: 1, maxLength: 256`; `pick_id` and `model_ref` `minLength: 1, maxLength: 256`.
  - With `pending: true` (the endpoint only), every select answer carries `pending_ratings: Array<{ pick_id: string, model_refs: string[], work_kind: string }>`, `[]` when none: this session's picks for which `openPick` is true (local, rateable, not settled, unexpired), newest first, at most 8, without the pick in the same answer. `model_refs` are the pick's `provider/model` keys. The field is added before `boundedAnswer`. Tool answers never carry it.
  - `createAgyNotes` passes `topLevel: boolean` to `notesFor`: true only when `ctx.session.get` returned a session whose `parentID` is not a string. A missing session gives false.
  - `export function routerNote(launcher: string): string` in `src/agy-notes.js`. Text: `vibe-workflow: Smart Router is on. Before you delegate, load the smart-router skill and follow it. Launch subagents only with OpenCode's subagent tool, never your built-in subagent. Smart Router command: <launcher>`.

- [ ] **Step 1: Write the failing tests.**
  - `agy-notes`: update the two existing `seen` assertions (lines 45 and 64) to include `topLevel`. Add: `notesFor receives topLevel true without parentID and false with one`; `a null session with an agy-client prompt model gives topLevel false`; `routerNote names the launcher path`.
  - `request-check`: `fixtures match the live schemas`: start the plugin with a fake `ctx` and compare the registered tools' `input` with the Task 1 fixtures.
  - `plugin`, with a fake `ctx` whose plugin list includes `opencode-agy-client` and a temp `state_dir`:
    - `starts the endpoint only when opencode-agy-client is installed` (no endpoint file without it; a `{ data }` list and a throwing `plugin.list` both work).
    - `top-level AGY prompt with Smart Router on puts the router note` in `vibe-workflow.notes`; `an AGY child gets no router note`; `Smart Router off removes it on the next prompt`; `no router note when startEndpoint resolves null`, while the tools still answer.
    - `endpoint select matches the tool`: the same request through both gives the same JSON apart from `pick_id` and `pending_ratings`.
    - `endpoint select with Smart Router off answers project_disabled`.
    - `endpoint refuses a 257-character reviewing` with 400.
    - `pending_ratings lists earlier open picks only`: after two selects in session A, the second answer lists the first pick; a select in session B lists none of A's.
    - `pending_ratings leaves out` non-rateable (`below_level`) picks, expired picks, picks reloaded from storage (not `local`) and picks of a deleted session.
    - `pending_ratings keeps the newest 8`: after ten selects, the eleventh answer lists picks 10 down to 3, newest first.
    - `endpoint rate settles the pick`: after a `/v1/rate` answered `recorded`, the next select no longer lists it. A `failed` card leaves it listed. Rating session A's pick from session B answers `ignored` / `unknown_pick`.
    - `unload removes the endpoint file`.
- [ ] **Step 2: Run** `node --test tests/plugin/plugin.test.js tests/plugin/agy-notes.test.js tests/plugin/request-check.test.js`; expect FAIL.
- [ ] **Step 3: Implement.** Extract `selectAnswer` and `feedbackAnswer` without changing tool behavior. After setup registers the tools, start the endpoint only when the plugin list (read as `src/agy-client.js` reads it, guarded) has `opencode-agy-client`, at any version or sign-in state. `session` wraps `ctx.session.get` in `try`/`catch` and returns `{ directory: info.location.directory, providerID: info.model.providerID }` only when both are strings, else null. `notesFor` adds `routerNote(endpoint.launcher)` when `topLevel`, the endpoint started, and `inspectRouter()` is on. Add the two new `src` files to the copy lists. The cleanup function calls `endpoint?.close()`.
- [ ] **Step 4: Run** `node --test tests/plugin/plugin.test.js tests/plugin/agy-notes.test.js tests/plugin/request-check.test.js tests/plugin/orchestrator-endpoint.test.js tests/plugin/onboarding.test.js`; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: give top-level AGY sessions Smart Router through vibe-select"`

### Task 6: Permission offer, docs, release notes and checks

**Files:**
- Modify: `skills/vibe-prepare-my-workspace/references/procedure.md` (section "Optional: opencode-agy-client"), `docs/development.md` (section "Google Antigravity (`agy-client`): what is known"), `README.md` (AGY paragraph, through the impeccable skill)
- Create: `/private/var/folders/tz/c2kgm3r911ndfsbh8zm53lvc0000gn/T/opencode/pr-agy-build-2.md` (pull request body with a "Release notes" section; not committed)
- Test: `tests/skills/workspace-skill.test.js`

**Interfaces:**
- Consumes: Task 3 launcher path `<state>/orchestrator/vibe-select` (state folder default `~/.local/state/vibe-workflow/smart-router`, or `$XDG_STATE_HOME/vibe-workflow/smart-router`).

- [ ] **Step 1: Write the failing test** in `tests/skills/workspace-skill.test.js`: the agy-client section offers one shell allow rule `<launcher path> *`, only after the user confirms, added at user scope with the step 4 backup, and names the launcher path.
- [ ] **Step 2: Run** `node --test tests/skills/workspace-skill.test.js`; expect FAIL.
- [ ] **Step 3: Write the texts.**
  - Procedure: confirm OpenCode 2.6's shell permission key with the `opencode` skill before naming it.
  - development.md: a bullet "Orchestrator (`src/orchestrator-endpoint.js`, `scripts/vibe-select.py`)" covering the listener checks, endpoint files, launcher, `pending_ratings` and the top-level-only note.
  - README: through the impeccable skill, AGY can also lead a session and use Smart Router.
  - Release notes in the PR body: AGY can lead a session with Smart Router; the optional shell rule; the new `smart-router` skill.
- [ ] **Step 4: Run** `node --test tests/skills/workspace-skill.test.js && python3 -B scripts/validate.py`; expect PASS. Then run `python3 -B scripts/live_check.py --injection`; expect PASS (if it fails, stop and tell the user). Then the queued full run from the header; expect PASS.
- [ ] **Step 5: Commit** `git commit -m "docs: document AGY orchestration and its permission rule"`

### Task 7: Live check (orchestrator runs it)

Use a private `opencode serve` with isolated config, data, state and cache (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` in a new temp folder), a free port, the published opencode-agy-client, real AGY with the user's existing `agy` login, this branch's plugin, and a copy of the user's Smart Router state. Drive it over its HTTP API; reuse build 1's `task9_live.py` from the temp folder if it still exists, else write the same steps fresh.

- [ ] **Step 1:** Top-level AGY session on two different AGY models: each loads `smart-router`, runs `vibe-select`, and launches an OpenCode subagent on exactly `route.model_ref`. The result wakes the session.
- [ ] **Step 2:** After the child finishes, the next `vibe-select` lists the pick in `pending_ratings`, and AGY rates it with `vibe-select rate` (answer `recorded`).
- [ ] **Step 3:** An AGY child session's notes entry has no Smart Router note.
- [ ] **Step 4:** With Smart Router off, `vibe-select` answers `project_disabled`, and the next prompt drops the note.
- [ ] **Step 5:** Record the evidence (models, session IDs, timings) in the pull request body. Stop the private server and remove its folders.
