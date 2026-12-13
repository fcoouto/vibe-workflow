# AGY forwarded permissions implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give supported AGY requests the native role's OpenCode decision from the first action.

**Architecture:** Bind the role once per invocation in `index.js`. Keep ACP parsing and turn-scoped failure handling in `src/agy-acp.js`. OpenCode owns policy and prompts.

**Tech Stack:** JavaScript ES modules, OpenCode V2, Node test runner, existing disposable Python ACP fixture.

**Spec:** `docs/superpowers/specs/2026-12-13-agy-forwarded-permissions-design.md`

## Global Constraints

Keep workspace, read-only and resume protections and the ten-minute deadline. No retries, new settings, saved grants, or dependencies.

Affected: `node --test "tests/plugin/*.test.js"`. Full gate: `ci test` (Ubuntu and macOS, each Python 3.11 and 3.x). Local fallback through `scripts/run_queued.py` with a 60-minute deadline and a fresh `$out` directory:

```sh
python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output "$out" && python3 -B scripts/validate.py --root "$out"
```

Duration unknown; no suite-wide per-test timeout.

## Review Focus

1. A previously allowed resume cannot bypass a new launch denial.
2. A location cannot substitute for a missing edit path or hide a bad one.
3. Approval after cancellation must never authorize the edit.
4. No replacement text or host exception should escape in permission diagnostics.
5. A rejection must not mask a later answer or carry into another turn.

---

### Task 1: Hand the first valid request to OpenCode

**Files:** `index.js`, `src/agy-acp.js`, `tests/plugin/agy-acp.test.js`, `docs/development.md`.

**Interfaces:** Keep `hostAction(toolCall, directory, cwd)` returning a check or `null`. Use the existing `assert(check)` callback and ACP response envelope.

- [ ] Extend the fake ACP plugin test with a first `edit` using `Path`, `Target`, `Replacement` and `locations`. Test immediate approval, pending then approved, host denial, cancelled while pending, and read-only rejection. Assert launch denial on resume prevents `session/load`, and invalid paths, wrong kinds, extra keys and incomplete or non-string pairs fail closed. Include these assertions across the cases:

```js
assert.deepEqual(calls.map(c => c.agent), ["build", "general"])
assert.deepEqual(calls[0].resources, ["general", "agy_subagent"])
assert.deepEqual(calls[1].resources, ["tests/run/test_adapters.py"])
assert.ok(calls.every(c => c.sessionID === "parent" && c.source.messageID === "msg" && c.source.id === "call" && !c.save))
assert.equal(approved.reply, "allow_once")
assert.equal(denied.error, "agy_permission_denied")
assert.equal(denied.session_id, approved.session_id)
assert.equal(blocked.error, "agy_permission_blocked")
assert.doesNotMatch(JSON.stringify([calls, denied]), /private text|private detail/)
assert.equal(resumed.error, "agy_no_final_reply")
```

- [ ] Cover `explore` reads, differing caller and child rules on resume, valid locations without `Path` and vice versa with unsafe locations. Check that the first refusal wins unless an answer follows. Use the existing short deadline fixture to verify late approvals after timeout never reach another turn.
- [ ] Run `node --test tests/plugin/agy-acp.test.js`; expect failures on the role, edit shape and denial classification.
- [ ] In `index.js`, call `ctx.permission.assert` for both launch resources as the caller, then use `general` or `explore` for forwarded checks with the original session and tool source, without `save`.
- [ ] In `src/agy-acp.js`, validate the new edit pair without relaxing other inputs. Keep path checks before and after approval. Record the first local block or thrown host refusal on the active turn only. Replace only the empty `end_turn` error. Document the behavior and limits in `docs/development.md`.
- [ ] Run `python3 -B scripts/validate.py` and the focused test; require success. Commit by path as `fix: use native OpenCode roles for forwarded AGY permissions`.
- [ ] Run `node --test "tests/plugin/*.test.js"`; require zero failures. Obtain independent behavior and security review before acceptance.
