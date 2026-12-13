# AGY chat notices implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show each AGY handoff and outcome in the calling chat.

**Architecture:** The ACP runner identifies a dispatched turn and remembers its public label. The plugin maps dispatch and the existing result to ordered OpenCode notices.

**Tech Stack:** JavaScript ES modules, OpenCode V2, Node tests with the existing fake ACP process.

**Spec:** `docs/superpowers/specs/2026-12-13-agy-chat-notices-design.md`

## Global Constraints

No extra inference, polling, settings, dependencies, execution changes, or private task data in notices.
Affected: `node --test "tests/plugin/*.test.js"`. Full gate: `ci test` (Ubuntu and macOS, each Python 3.11 and 3.x).
Local fallback through `scripts/run_queued.py` with a 60-minute deadline and a fresh `$out`:

```sh
python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output "$out" && python3 -B scripts/validate.py --root "$out"
```

Full duration unknown. No suite-wide per-test timeout; bound new integration tests at 10 seconds.

## Review Focus

1. A rejected or foreign resume must not emit anything or replace the original label.
2. A pending turn must show the handoff before the result.
3. Missing, rejected or stuck notice delivery must not change AGY execution.
4. A multi-line label or missing label must not expose the prompt, result or ACP IDs.
5. A cancelled or incomplete turn must not report success.

---

### Task 1: Deliver a pair of caller-scoped notices per dispatched turn

**Files:** `index.js`, `src/agy-acp.js`, `tests/plugin/agy-acp.test.js`.

**Interfaces:** Optional `agy_subagent.description` (public, up to 100 characters); optional runner context callback `onDispatch(resumed: boolean, description: string): void`. Existing result JSON stays intact.

- [ ] In `tests/plugin/agy-acp.test.js`, capture `session.synthetic` during fake plugin calls. Test “AGY notices follow dispatch and resume” and “notice failures do not block AGY”. Check the five cases above, label reuse and replacement, and these assertions:

```js
assert.deepEqual(notices.map(n => n.description), [
  "Started AGY Agent · Check access", "Check access",
  "Updated AGY Agent · Check access", "Check access",
])
assert.ok(notices.every(n => n.sessionID === "parent" && n.resume === false))
assert.deepEqual(notices[1].metadata, { source: "subagent", agent: "AGY", state: "completed" })
assert.doesNotMatch(JSON.stringify(notices), /agy-ses-|private detail|private prompt|allow_once/)
```

- [ ] Run `node --test tests/plugin/agy-acp.test.js`. Expect missing notices.
- [ ] In `src/agy-acp.js`, normalize a public label to one line, fallback to the owned session label or `Delegated task`. Notify once at prompt dispatch after successful setup.
- [ ] In `index.js`, expose the optional description. Queue best-effort `ctx.session.synthetic` calls per invocation without waiting on the notice path to return the tool result. Use fixed text, `resume: false`, ordinary handoffs and native outcomes (`completed`, `cancelled`, otherwise `error`) only for dispatched turns.
- [ ] Run `node --test tests/plugin/agy-acp.test.js`, `python3 -B scripts/validate.py` and `git diff --check`. Expect success.
- [ ] Commit only the task files and plan tracking. Run `node --test "tests/plugin/*.test.js"`. Expect zero failures. Obtain independent behavior/security review and run the full gate on the final tree.
