# Antigravity CLI opt-in Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Require `/vibe-agy-cli on` before Vibe Workflow can use the local Antigravity CLI.

**Architecture:** One private user preference, written only by a direct plugin command. JavaScript checks it at discovery and dispatch; Python checks it independently before using cached eligibility or running a reader. Register the command last, once all paths enforce it.

**Tech Stack:** OpenCode V2, JavaScript ES modules, Python 3.11+ standard library.

**Spec:** [Approved design](../specs/2026-12-13-agy-user-opt-in-design.md)

**Checks:** Affected: `node --test tests/plugin/<name>.test.js` and `python3 -B -m unittest tests.runtime.test_<name>` from repo root. No package scripts. Full gate: `ci Check / test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`, `test (macos-latest, Python 3.11)`, `test (macos-latest, Python 3.x)` on final head. Without PR authorization run locally through `scripts/run_queued.py --deadline-minutes 60 -- sh -c` using this command as one argument, with a fresh export path:

```sh
out="$(mktemp -d)/dist" && python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output "$out" && python3 -B scripts/validate.py --root "$out"
```

Budget several minutes (baseline Python: 139 seconds); no suite-wide per-test timeout. For manifest or shared fixture changes run the queued full command. Use isolated synthetic homes and fake executables only.

## Global Constraints

- One choice per user across open projects and restarts. Default off on install and upgrade. No polling, onboarding, model calls for settings, project overrides or command aliases.
- Keep native `google-ai-plan`, existing permission checks, quota history, session ownership and read-only protections. No new spend or launch authority.
- For each task run the indicated failing test first, implement, run `python3 -B scripts/validate.py`, commit only task paths, then run the affected checks. No activation or release.

## Review Focus

1. A checkout redirects `state_dir` to a forged grant: it has no effect.
2. A malformed file or linked parent cannot enable AGY or redirect writes.
3. A queued quota read after opt-out cannot run or erase a prior quota pause.
4. A cached model, cached pick or live ACP worker cannot bypass opt-out in another project.
5. Consent changes during an approval or ACP initialization: no prompt or false start notice.

---

### Task 1: Enforce the private preference in the Python runtime

**Files:** `runtime/plans/antigravity/agy.py`, `runtime/accounts/opencode_account.py`, `runtime/accounts/routing_observations.py`; tests `tests/runtime/test_{agy,readers,select_cli,selector}.py`.

**Interfaces:** `agy.enabled(environ=None) -> bool`. Both runtimes use absolute `$XDG_STATE_HOME`, or `$HOME/.local/state` when XDG is unset or empty. Reject missing, relative or `..` roots. Ignore project preferences, `state_dir` and cwd. Require user-owned, non-linked state root and `vibe-workflow` directories without group/other write bits (`0755` allowed). Inside, require `agy-cli/` (`0700`) and single-link regular `enabled.json` (`0600`), exact bytes `true\n` or `false\n`. Open without following links, compare opened and checked file identity and read at most seven bytes. Only exact true grants access. Missing, unsafe or unreadable means off.

- [ ] Add `test_disabled_ignores_cached_proof_and_queued_refresh` and `test_private_grant_only`. Use the recording fake, seed a proved binding with a pause, revoke, then exercise forced proof, local billing, paused refresh and mixed `--usage-refresh`. Assert `self.assertFalse(marker.exists())`, `self.assertEqual(before, after)` for the binding and `self.assertEqual(states["chatgpt"], "stored")`. Test both runtimes against missing, invalid, oversized, hard-linked, symlinked, misowned (mock UID), bad-mode and invalid-root cases.
- [ ] Add `test_disabled_cached_agy_cannot_win` in `test_selector.py`: with real `LocalSource` and synthetic warm state, `self.assertNotEqual(answer["state"], "selected")` for AGY alone and `self.assertEqual(picked["seats"], [])` for automatic Council. A finishing turn can still record a limit after revocation. Run `python3 -B -m unittest tests.runtime.test_agy tests.runtime.test_readers tests.runtime.test_select_cli tests.runtime.test_selector`; see unguarded reads or picks.
- [ ] Reuse `runtime.storage.private` for the private leaf directory and file. Filter disabled Antigravity out of `opencode_account.refresh` before fencing even with `force=True`; return the normal empty fresh result if nothing remains. Withhold cached AGY billing in `LocalSource.billing` for both selectors. In `agy.py` suppress `due` and return `failed` from disabled `refresh`. Recheck in `read_usage` before lookup and launch; use `None` for inconclusive proof on revocation, never sign-out. Keep `record_limit` independent.
- [ ] Give existing enabled-reader tests explicit grants in their own temporary homes. Keep `VCW_TEST_HOME` real-CLI protections. Validate and commit `fix: require user consent for Antigravity account and quota reads`. Run `python3 -B -m unittest tests.runtime.test_agy tests.runtime.test_readers tests.runtime.test_select_cli tests.runtime.test_selector tests.runtime.test_antigravity tests.runtime.test_council`; expect pass.

### Task 2: Block discovery, routing and delegation while off

**Files:** Create `src/agy-consent.js` and `tests/plugin/agy-consent.test.js`. Update `package.json` files, `scripts/manifest.py`, `index.js`, `src/agy-acp.js`, `src/council.js`, `tests/plugin/{plugin,agy-acp,council}.test.js` including the copied plugin file list.

**Interfaces:** `agyEnabled(env = process.env): boolean` reads Task 1's contract on demand. Pass an `enabled: () => boolean` predicate to the AGY factories and `agyEnabled` to `createRoster`, defaulting to the real check. Never derive consent from test commands.

- [ ] In `agy-consent.test.js` exercise Task 1's disk cases and forged `.vibe-workflow/settings.json` and `state_dir` grants: `assert.equal(agyEnabled(env), false)`. In plugin and Council tests cover `off excludes warm AGY but keeps native Google` and `named disabled seat is not substituted`: `assert.equal(roster.ready, false)` and `assert.equal(seat.status, "agy_disabled")`. Revoke while results are pending: no AGY pick, alternative or automatic seat escapes, and a mixed usage queue runs only ChatGPT.
- [ ] Test `revoking before dispatch blocks starts and resumes` with two instances sharing one isolated home. Revoke during permission wait, ACP setup and before reusing a live worker. Assert `assert.equal(reply.error, "agy_disabled")`, `assert.deepEqual(notices, [])` and no new prompts, fallback or replay after re-enabling. A running prompt can finish. Run `node --test tests/plugin/{agy-consent,plugin,agy-acp,council}.test.js`; see missing guards.
- [ ] Match Task 1's path, ownership, mode and exact-byte checks. In tests use only synthetic homes, explicitly opt in positive fixtures, and verify a forged project `state_dir` cannot enable AGY. Register the new module in both shipping lists and the copied test package.
- [ ] Check before `findAgy`, cache use and spawn. Omit disabled models from `models()` even after asynchronous discovery, and filter `usageLater` without losing ChatGPT. Check returned AGY picks and alternatives before publishing them. Use existing empty outcomes if the chosen route became disabled. In `createRoster` identify named disabled seats even with an empty list; return no runner, no replacement, `ready: false`. Recheck automatic seats before returning.
- [ ] Check before permission prompts and again after waits, before worker launch, `session/new`, `session/load`, configuration and `session/prompt`. Return `{status:"error", error:"agy_disabled", hint:"/vibe-agy-cli on"}` as terminal, never a quota or retry signal. No provider fallback or replay. Preserve cleanup and cancellation; no start notice before dispatch. Validate and commit `fix: gate Antigravity discovery, seats and ACP turns`. Run `node --test tests/plugin/{agy-consent,plugin,agy-acp,council}.test.js` and `python3 -B -m unittest tests.tooling.test_package`; expect pass. Run the queued full command for manifest changes.

### Task 3: Expose the command and explain the upgrade

**Files:** `src/agy-consent.js`, `index.js`, `tests/plugin/{agy-consent,plugin}.test.js`, `README.md`, `docs/development.md`.

**Interfaces:** `registerAgyCommand(ctx): Promise<void>` uses `ctx.command.transform` directly, `prompt.text.trim()` and `ctx.session.synthetic({sessionID, resume:false, text, description})`. No `session.prompt`, model-facing setter or onboarding feature.

- [ ] Add `vibe-agy-cli persists only explicit on and off` to the command harness. Assert `assert.ok(commands.has("vibe-agy-cli"))`, `assert.equal(prompts.length, 0)` and `assert.equal(agyEnabled(env), expected)` for status, repeated on/off, invalid extra words, restart, separate projects and failed writes. Test a symlink parent and an unchanged sentinel. Check the Python reader sees the JS-written grant and revocation, and that all commands make zero CLI calls. Run `node --test tests/plugin/{agy-consent,plugin}.test.js`; expect command missing.
- [ ] Assert status explains scope and effect, uppercase `ON` shows usage, unsafe targets produce a failure without confirmation or temporary files, and missing command API does not break setup. Exercise the registered command end to end: A enables, discovers and delegates; B disables; A cannot resume or refresh.
- [ ] Register once at setup when the host supports commands. Status reads only. Accept only case-sensitive `on` and `off` in trimmed argument text. Create missing directories one checked component at a time (`0700`). Atomically rename a private, exclusively created `0600` sibling over a safe target; reject unsafe paths, clean up failures, and confirm only persisted changes. Reply with scope, permission, effect and syntax; return after the synthetic reply. Invalid input shows usage; failed writes report failure. No login claim.
- [ ] Use Impeccable for the README. Document default off on upgrade, the three invocations, all-project scope, active-turn behavior and independent Google connection. Record enforcement boundaries in development docs. Include this upgrade note in the release handoff: “Antigravity CLI now defaults to off, including on upgrade. Run `/vibe-agy-cli on` once to enable it across projects.”
- [ ] Validate and commit `feat: add the per-user /vibe-agy-cli command`. Run `node --test tests/plugin/{agy-consent,plugin,agy-acp,council,onboarding}.test.js` and `python3 -B -m unittest tests.runtime.test_agy tests.runtime.test_select_cli tests.tooling.test_package`; expect pass. Obtain independent behavior and security review and run the final gate above.
