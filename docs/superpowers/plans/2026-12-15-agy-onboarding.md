# Antigravity CLI Onboarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Offer Antigravity CLI during onboarding without changing its machine-wide permission from the onboarding tool.

**Architecture:** Reuse the AGY grant and executable lookup for a read-only onboarding preview. Use an isolated selector mode for a status-only sign-in check after consent.

**Tech Stack:** JavaScript ES modules, Python 3.11+ standard library, bundled onboarding skill.

**Spec:** [Antigravity CLI in project onboarding](../specs/2026-12-15-agy-onboarding-design.md)

**Affected:** Python `python3 -B -m unittest tests.runtime.test_agy tests.runtime.test_select_cli tests.runtime.test_readers tests.runtime.test_selector`; Node `node --test tests/plugin/onboarding.test.js tests/plugin/plugin.test.js tests/plugin/agy-consent.test.js tests/plugin/agy-acp.test.js tests/plugin/council.test.js tests/skills/workspace-skill.test.js`.

**Full gate:** CI `test` on Ubuntu/macOS and Python 3.11/latest if publishing has been authorized; otherwise run the same gate locally through `scripts/run_queued.py --deadline-minutes 60 -- sh -c '<command>'`. Command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && stage=$(mktemp -d) && python3 -B scripts/package.py --output "$stage/dist" && python3 -B scripts/validate.py --root "$stage/dist"`. Expected duration unmeasured; the suite has no uniform per-test timeout. New subprocess tests must set timeouts.

## Global Constraints

- Only `/vibe-agy-cli on` and `/vibe-agy-cli off` write the private grant.
- No installer, sign-in flow, inference, or project settings for Antigravity CLI.
- Before consent, onboarding may check the executable on absolute `PATH` entries without starting it.
- Return fixed readiness states only. Reuse existing zero-token sign-in proof; never persist its output or quota in this flow.
- Use isolated homes and recording fake CLIs. No live AGY call.

## Review Focus

- A missing executable, explicit sign-out, and an unreadable reply must not collapse to the same status.
- Revocation during the probe must not return a signed-in status.
- The internal sign-in mode must not run adjacent selector operations or accept caller-supplied paths.
- A linked checkout with onboarding saved in main still takes the repeat path. Unknown project status must not trigger an automatic sign-in check.
- Forged onboarding apply requests and user cancellation must not grant access or start AGY.

### Task 1: Return a bounded sign-in status from the existing reader

**Files:** `runtime/plans/antigravity/agy.py`, `scripts/select.py`, `tests/runtime/test_select_cli.py`.

**Interface:** `agy.sign_in_status(*, environ=None) -> str`: `off`, `not_found`, `signed_in`, `signed_out`, or `unknown`. `select.py --state-dir <state> --agy-sign-in` accepts `{}` on stdin and returns `{"state":"<status>"}`. The state directory is unused in this mode.

- [ ] Add `test_agy_sign_in_reports_status_without_recording_usage` with a recording fake AGY in a private home. Assert `off` and no invocation with no grant, `not_found` with a grant and no executable, `signed_in` on a valid zero-token reply, `signed_out` on `UNAUTHENTICATED`, and `unknown` on invalid output. Check recorded arguments are only `usage --json`; check no state is written. Add a fake that revokes the grant during its reply and assert `off`.
- [ ] Add `test_agy_sign_in_rejects_input_and_combined_modes`: assert malformed or extra input returns `unknown` without calling AGY, `--agy-sign-in` plus any other mode performs neither, and the existing `--usage-refresh` combined-mode contract remains intact.
- [ ] Run the Python affected command and confirm the new status tests fail on the missing option.
- [ ] Implement the helper. Check grant, resolve `_command` once, and pass that command into `read_usage`. Check grant again before returning the result. Handle the test-home guard as `unknown` without launching. Keep `read_usage` semantics for routing callers. Add the isolated CLI mode, with bounded input and a fixed `unknown` error result. Include the flag in `OTHER_MODES` for the worker's existing contract.
- [ ] Validate with `python3 -B scripts/validate.py`, commit `feat: add read-only AGY sign-in status`, then rerun the Python affected command and confirm it passes.

### Task 2: Show permission, readiness, or opt-in at onboarding

**Files:** `index.js`, `src/onboarding.js`, `skills/vibe-onboard-project/references/procedure.md`, `tests/plugin/onboarding.test.js`, `README.md`, `docs/development.md`.

**Interfaces:** `vibe_workflow_onboard` with `{"v":1,"op":"preview","feature":"agy_cli"}` returns `state: "preview"`, boolean `enabled`, boolean `installed`, and `onboarded` (`true` when either checkout or resolved main has a saved choice, `false` when both have none, `null` when unknown). `op:"inspect"` on that feature returns the fixed sign-in status from Task 1. `op:"apply"` and extra parameters are invalid.

- [ ] Add plugin tests `AGY onboarding preview reads permission and PATH without invoking the CLI` and `AGY onboarding inspect requires the private grant and returns only a fixed state`. Use the fixture in an isolated child environment for any case that needs its real `PATH` lookup. Assert a relative or nonexecutable `agy` is ignored, a present executable is detected without execution, a saved choice in linked main marks repeat onboarding, an unresolved project never reports `onboarded:false`, and forged apply or an aborted call never invokes the fake or writes settings. Cover the inspect bridge with sanitized fixed output and fallback on malformed worker output. Add procedure assertions for question 8, both existing and first onboarding with permission on, the direct slash-command handoff, and cancellation/no-change paths.
- [ ] Run the Node affected command and confirm those tests fail on the missing interface or copy.
- [ ] In `src/onboarding.js`, reuse `agyEnabled`, `findAgy`, and the frontend preview's saved-choice inspections without querying the frontend skill catalog. Strictly accept the three specified fields. Delegate only enabled `inspect` to `checkAgySignIn(signal)`. In `index.js`, wire that callback through `runRouter` to `--agy-sign-in` with its existing cancellation and a 10-second outer timeout. Validate the worker state enum and discard other fields. If the grant is revoked before returning, report `off`.
- [ ] Add native question 8 after the current seven, before any apply. Label the default **Leave it off (Recommended)** and the opt-in **Show enable command**. Ask only when permission is off and the executable is present. In the completed save and no-change paths, a yes prints `/vibe-agy-cli on`; it does not save the choice or count it as a settings change. Skip the handoff on cancellation or native edit denial. With permission on, use the spec's repeat note unless `onboarded` is exactly `false`; on first onboarding call `inspect` once if installed. Document `inspect` for a standalone explicit sign-in check. Update the question count and AGY copy in the README through Impeccable, and document the narrow lookup exception in development notes.
- [ ] Validate with `python3 -B scripts/validate.py`, commit `feat: offer AGY CLI in onboarding`, then rerun the Node affected command and confirm it passes.
- [ ] Obtain independent behavior and security review. Run the full gate on the final tree.
