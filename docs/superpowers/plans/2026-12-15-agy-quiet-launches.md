# AGY Quiet launches implementation plan

**Goal:** Native Vibe Agent launch rows on Quiet with one outcome per dispatch.

**Architecture:** Share the AGY execution path. Only the direct tool suppresses
ordinary launch notices. Use verified child IDs to resume the associated AGY run.

**Tech stack:** OpenCode V2, JavaScript, Node test runner, fake ACP.

**Spec:** `docs/superpowers/specs/2026-12-15-agy-quiet-launches-design.md`

**Affected:** `node --test tests/plugin/agy-acp.test.js tests/plugin/agent-sessions.test.js tests/plugin/plugin.test.js tests/plugin/council.test.js`

**Full gate:** ci Check / test (all matrix jobs); local per `docs/development.md` for this unpublished branch.

### Task 1: Register and route direct Vibe calls

- [ ] In `tests/plugin/agy-acp.test.js`, exercise direct registration, collision, consent, permissions, failures, import and scoped resume. Run the new tests; expect missing `task`.
- [ ] In `index.js`, share the runner, guard registration, keep ratings and direct callers to the Vibe tool. Align `tests/plugin/plugin.test.js` and `skills/vibe-council/references/procedure.md`.
- [ ] In `src/agent-sessions.js` suppress only direct launch notices and return verified child IDs. In `src/agy-acp.js` resolve only known child IDs before the normal ownership checks.
- [ ] Run affected tests, the isolated server/Quiet probe, and `python3 -B scripts/validate.py`. Expect one launch and one outcome, no extra dispatch.
- [ ] Commit by path, run affected tests again and run `python3 -B scripts/live_check.py --injection` for the changed router note. Expect all checks to pass. Stop on injection failure.

## Review focus

Check collisions, pre-dispatch failure, concurrent same-parent calls, read-only
isolation, stale IDs, and missing Desktop. Run the full gate after review.
