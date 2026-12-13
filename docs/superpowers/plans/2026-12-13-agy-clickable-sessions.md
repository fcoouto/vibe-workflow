# Clickable Vibe Agent sessions implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Click a completed Vibe Agent task on Desktop to see its lab, model, effort, prompt, reply and native parent navigation.

**Architecture:** The server makes one snapshot per completed AGY turn. A single Desktop client claims and imports it; the server verifies the child and links the existing notice. Only the notice waits.

**Tech Stack:** OpenCode V2 server plugin, dependency-free CommonJS Desktop entry, Node tests, Python packaging.

**Spec:** `docs/superpowers/specs/2026-12-13-agy-clickable-sessions-design.md`

## Global constraints

No new inference, dependencies, polling, credentials, activation or release. No changes to AGY execution, consent, sandbox, rating or routing. Keep all handoff data transient except the native session itself. Use `Vibe Agent` as the public name.

Affected: `node --test "tests/plugin/*.test.js"` and `python3 -B -m unittest tests.tooling.test_package`.
Full gate: `ci test` (Ubuntu/macOS, Python 3.11 and 3.x). Local fallback for this unpublished branch, once on the final tree, around 3 minutes. No global per-test timeout; use 10 seconds for new asynchronous tests.

```sh
python3 -B scripts/run_queued.py --deadline-minutes 60 -- sh -c 'out=$(mktemp -d)/dist && python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output "$out" && python3 -B scripts/validate.py --root "$out"'
```

## Review focus

1. A second window, wrong location or duplicate acknowledgment must not redirect or replay a transcript.
2. Timeout, reload, parent deletion or a stuck import must release pending data without extra notices.
3. Keep the caller's exact prompt, not the runner's instructions. No prompt, answer or ACP ID in the RPC event or notice.
4. A resumed task with the same description must not overwrite its first snapshot or show stale model settings.
5. Disabled or unsuccessful tasks and hosts without Desktop support must retain accurate plain behavior.

---

### Task 1: Deliver the native completion link and rename the notices

**Files:** Add `src/agent-sessions.js`, `src/agent-desktop.cjs` and `tests/plugin/agent-sessions.test.js`. Modify `index.js`, `src/agy-acp.js`, `tests/plugin/agy-acp.test.js`, `package.json`, `scripts/manifest.py`, `scripts/validate.py`, `tests/tooling/test_package.py` and the file-copy lists in `tests/plugin/{plugin,onboarding}.test.js`.

**Interfaces:** `createAgentSessions(ctx)` returns `{ start, forget(sessionID), close() }`. `start({parent, role, label, prompt, resumed})` captures dispatch time and returns `finish({status, reply, model})`. Each CLI supplies `model: {cli, lab?, name?, providerID, id, variant?}` or no model. Share the plain RPC contract with the Desktop entry, whose default export implements `setup(ctx)` and returns cleanup.

- [ ] Update existing notice assertions to `Started Vibe Agent · Check access`, `Updated Vibe Agent · Check access` and `agent: "Vibe"`. Add a fake-ACP integration test and a fake RPC/GUI client joining the real entrypoints. Check all five review cases, concurrent equal labels, missing model, catalog miss, import rejection and wrong-parent readback.

```js
assert.deepEqual(info.model, { providerID: "Google (AGY)", id: "Gemini 4 Neon", variant: "high" })
assert.deepEqual(messages[1].model, { providerID: "agy-acp", id: "gemini-4-neon", variant: "high" })
assert.deepEqual([messages[0].text, messages[1].content[0].text], [prompt, answer.reply])
assert.equal(info.parentID, parent.id)
assert.equal(info.title, label)
assert.equal(outcome.metadata.childID, info.id)
```

- [ ] Prove a synthetic second CLI shows `Example Lab (Demo) / Example Model` with no invented variant or AGY dependency. Assert AGY returns before a held claim settles. Check capacity, forged IDs, project mismatch, late imports left alone, and no instructions, traces or diagnostics copied.
- [ ] Run `node --test tests/plugin/agy-acp.test.js tests/plugin/agent-sessions.test.js`; expect old labels and missing bridge.
- [ ] Implement `ready` event, `claim` and `finish` RPCs with a one-use random ticket, 3-second deadline and maximum 64 pending. Overflow falls back without eviction. Scope calls by location before consuming a ticket. Emit only the ticket. Claim once, use the same Desktop client's `experimental.session.import`, acknowledge success or failure. Verify the server-generated child's ID, parent, project and location before linking. Catch missing or failed APIs.
- [ ] Build only required native info and two messages with fresh `ses_`/`msg_` IDs, observed millisecond times, zero unreported usage and `succeeded`. Set `info.title` to the label. Resolve model and variant in the adapter using cached names without spawning AGY. Display the CLI alone for unknown labs, raw ID for missing names. Omit unknown variants. Skip snapshots when the model is unknown.
- [ ] Wire dispatch, `void finish(...)`, `session.deleted` and plugin disposal into `index.js`. Send one ordered outcome per dispatch with `resume: false` independently of returning the tool result. Use `Vibe Agent` for ordinary notices and `agent: "Vibe"` for native outcomes because Desktop supplies the suffix. Keep `agy_subagent` unchanged.
- [ ] Ship both modules in each inventory. Require exactly `.` and `./gui-experimental` exports and validate `.cjs` text like `.js`. Check the packaged entrypoint loads without installed dependencies.
- [ ] Run both affected commands, `python3 -B scripts/validate.py` and `git diff --check`; expect no failures. Test `.cjs` path checks and the exact exports. Check the import payload and navigation against an isolated OpenCode instance with fabricated data. Report untested Desktop loading separately.
- [ ] Commit only task paths, rerun affected checks and obtain independent behavior/security review. Run the queued full gate above for the package change on the final tree.
