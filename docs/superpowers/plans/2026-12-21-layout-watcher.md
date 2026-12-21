# Layout Watcher and Enriched Project Layout Skill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `subagent-driven-development` (recommended, with parallel streams A/B/C and a join task) or `executing-plans` (serial fallback if parallel execution is not approved) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver preventive layout/reuse awareness (enriched `vibe-project-layout` skill, `/vibe-project-layout` audit command, enriched planning and CLI policy notes, static edit-tool awareness note) plus a lightweight, dual-path, advisory-only line-count watcher (`src/layout-watcher.js`).

**Architecture:** Three independent modules/layers converge at `index.js`: (1) the enriched `vibe-project-layout` skill with beginner web/full-stack defaults, domain-folder priority, crowded-folder hints, and an Agent Harness audit procedure; (2) `src/layout-watcher.js`, providing both static `noteLayoutAwareness` for `session.context` and a bounded, path-safe line-count watcher for native `execute.after` and CLI `session.execution.*` turns; and (3) enriched planning/CLI notes in `src/skill-advice.js`, `src/agy-notes.js`, and `src/cli-providers.js`. `index.js` wires the slash command, context hook, watcher hooks, CLI turn lifecycle, and teardown.

**Tech Stack:** Node.js 24 ESM (`node:fs/promises`, `node:path`, `node:test`, `node:assert/strict`), Python 3.11+ (`scripts/validate.py`, `scripts/manifest.py`, `scripts/package.py`, `unittest`), OpenCode V2 server-plugin contract.

**Spec:** `docs/superpowers/specs/2026-12-21-layout-watcher-design.md`

**Test Commands & Gate:**
- **Affected-tier command form:** `node --test --test-timeout=120000 "<test file(s)>"` (and `python3 -B scripts/validate.py && python3 -B -m unittest tests/tooling/test_package.py` when manifests/packaging lists change).
- **Full command:** `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js" && tmp=$(mktemp -d) && python3 -B scripts/package.py --output "$tmp/dist" && python3 -B scripts/validate.py --root "$tmp/dist" && rm -rf "$tmp"` (plus `python3 -B scripts/live_check.py --injection` per `AGENTS.md` because injected notes change).
- **Where the full gate runs:** `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` (local fallback via `python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1797803589926/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 60 -- sh -c '<full command>'`; `live_check.py --injection` runs locally on macOS).
- **Expected full-run duration:** ~2–3 minutes.
- **Per-test timeout:** Node enforces `--test-timeout=120000` (120 s); Python `unittest` has no built-in per-test timeout (propose adding one to the user on plan handoff without waiting for an answer).

## Global Constraints

- Advisory only, never a hard gate: no edit is blocked, no polling, no `fs.watch`, no recursive directory scanning, no similar-name heuristics, no `execute.before` hook, no extra model calls.
- Gated on `onboarded` (no new settings key or onboarding question); keep skill ID `vibe-project-layout` always registered and add `/vibe-project-layout` slash command.
- Hardcoded default line-count caps in `src/layout-watcher.js` (no markdown/prose parsing): **300** UI, **600** backend/general code, **1,000** tests; recorded layout overrides are handled by the skill and planning notes.
- Path safety: accept relative paths and absolute paths inside `baseDir` (`resolve(baseDir, rawPath)`); reject empty paths, NUL bytes, backslashes, `..` traversal, sibling-prefix paths (`<base>-other`), and symlink escapes outside `realpath(baseDir) + sep`; read at most `512 * 1024` bytes per file (`open` + bounded read, closed in `finally`); skip binary (`\0` in first 8 KB), generated-header (first 5 lines), and minified (line 1 > 2,000 chars) files.
- Anti-spam & memory bounds: warn once per `(sessionID, relPath)` and re-warn only when `lines >= lastWarned + 100`; cap native warnings at 3 lines/call (inspecting up to 16 unique files) and CLI `pendingCliNote` to one compact line of ≤ 350 chars covering at most 3 files (`vibe-workflow: Oversized files (advisory defaults; recorded overrides — put new code in a small file, flag split): \`<relPath>\` (<lines>L|>512KB/<cap> <label>)[, ...]`, truncating leading path to `…` + last 80 chars only if a single item would exceed 350 chars); bound `warnedSize` (128 sessions × 256 files), `pendingCli`/`turnGen`/`inFlight` (128 sessions), `nativeMessages`/`seenCliMessages` (256 IDs).
- CLI turn fencing: `onTurnStart` (`session.execution.started`), `onTurnAbort` (`failed`/`interrupted`, clears `pendingCli`), `ingestCliTurn` (`succeeded`, 500 ms deadline, single-root `location-switched` rule, discards stale `gen !== currentGen`), `pendingCliNote` (400 ms wait, non-destructive idempotent read for both top-level and child CLI sessions).
- Static CLI budget: `notesBudget: 6500` (raised from `6200` for `LAYOUT_RULE`), `noCreativeTimBudget: 4500` (unchanged; worst case without Creative Tim must stay `< 4500`).
- Every new shipped file (`src/layout-watcher.js`) must be listed in `package.json` `files` and `scripts/manifest.py` `FILES` in the same change (`tests/tooling/test_package.py` verifies real `npm pack` against `manifest.py`).
- No skill file under `skills/vibe-project-layout/` may name `writing-plans` or carry a machine path (`/Users/`, `/home/`), and `SKILL.md` must keep `move nothing the user did not ask for directly or approve in a plan.`.
- Never violate `AGENTS.md` project layout rules; no files are moved or deleted.

## Execution Strategy

- **Execution skill:** `subagent-driven-development` (pre-approved by project policy; serial fallback: `executing-plans` if parallel streams are not approved).
- **Streams & exclusive writes (peak concurrency = 3 implementation subagents running Tasks 1, 2, and 3 together):**
  - **Stream A (Skill — Task 1):** Exclusive writes to `skills/vibe-project-layout/SKILL.md`, `skills/vibe-project-layout/references/procedure.md`, `skills/vibe-project-layout/references/layouts.md`, `tests/skills/project-layout-skill.test.js`. Prerequisites: none.
  - **Stream B (Watcher & Manifest — Task 2):** Exclusive writes to `src/layout-watcher.js`, `tests/plugin/layout-watcher.test.js`, `package.json`, `scripts/manifest.py`, `tests/tooling/test_package.py`, `tests/plugin/onboarding.test.js`. Prerequisites: none. (Owns shared manifest/packaging files `package.json` and `scripts/manifest.py`.)
  - **Stream C (Planning & CLI Policy Notes — Task 3):** Exclusive writes to `src/skill-advice.js`, `src/agy-notes.js`, `src/cli-providers.js`, `tests/plugin/skill-advice.test.js`, `tests/plugin/agy-notes.test.js`, `tests/plugin/cli-providers.test.js`. Prerequisites: none.
  - **Join (Plugin Wiring & Integration — Task 4):** Exclusive writes to `index.js`, `tests/plugin/plugin.test.js`. Prerequisites: Tasks 1, 2, and 3 integrated and reviewed.
- **Shared resource owners:** Stream B owns `package.json` and `scripts/manifest.py`; Join owns `index.js` and `tests/plugin/plugin.test.js`. No two concurrent streams share any writable file.
- **Cap & integration order:** Cap at **3** concurrent implementation subagents (reviewers count against host/provider capacity). Integrate Stream A -> Stream B -> Stream C into the main task worktree, then run Task 4 (Join) after all three streams clear review, then run final whole-branch review, security ship check, `python3 -B scripts/live_check.py --injection`, and full gate once.
- **Required approval question (copy verbatim as final plan review question):**
  Approve the plan with one orchestrator and up to 3 concurrent implementation subagents across Stream A (Skill), Stream B (Watcher & Manifest), and Stream C (Planning & CLI Policy Notes), one per stream with review before the next task?

## Review Focus

1. **Symlink escape inside checkout (`tests/plugin/layout-watcher.test.js`, Task 2):** A file path inside the checkout that is a symlink pointing to a large file outside the checkout root (for example `/etc/hosts` or a sibling temp file) must be rejected without reading outside the checkout or emitting any warning.
2. **Oversized >512 KB non-minified code file vs minified single-line bundle (`tests/plugin/layout-watcher.test.js`, Task 2):** A >512 KB regular multi-line `.js`/`.py` file must trigger an advisory warning reporting `over 512 KB` without reading past 512 KB, while a minified `.js` bundle (line 1 > 2,000 chars) or binary file (`\0` in first 8 KB) must be silently skipped.
3. **Late CLI turn ingestion racing a newer turn or abort (`tests/plugin/layout-watcher.test.js`, Task 2):** If `ingestCliTurn` resolves *after* `onTurnStart` (next turn started) or `onTurnAbort` (`session.execution.failed`/`interrupted`), the stale result must be discarded and must not appear in `pendingCliNote(sessionID)`.
4. **Mid-turn `location-switched` in a CLI session (`tests/plugin/layout-watcher.test.js`, Task 2):** Assistant rows written in a previous checkout folder before a `location-switched` entry must be skipped under the single-root rule; only rows whose resolved folder canonicalizes to this plugin copy's `directory` are inspected.
5. **Un-onboarded session and idempotent `session.context` rebuild (`tests/plugin/plugin.test.js`, Task 4):** When a project is not onboarded, `edit`/`write`/`patch` descriptions must carry no `LAYOUT_NOTE` and `execute.after` on an oversized file must append nothing; when onboarded, repeated `session.context` calls on shared tool objects must never duplicate `LAYOUT_NOTE`.

---

### Task 1: Enrich `vibe-project-layout` Skill and Skill Tests (Stream A)

**Files:**
- Modify: `skills/vibe-project-layout/SKILL.md`
- Modify: `skills/vibe-project-layout/references/procedure.md`
- Modify: `skills/vibe-project-layout/references/layouts.md`
- Test: `tests/skills/project-layout-skill.test.js`

**Interfaces:**
- Consumes: none.
- Provides: enriched `vibe-project-layout` skill text covering 300/600/1,000 advisory caps, reuse-first checks, gradual convergence with domain-folder priority, crowded mixed-folder hints (~15–20+ files), Agent Harness on-demand audit, and beginner web/full-stack example layout (`pages/`, `components/`, `data/`, `lib/`).

- [ ] **Step 1: Write failing tests in `tests/skills/project-layout-skill.test.js`**
  Update the existing tree-count assertion from `trees <= 4` to `trees <= 5`, and add tests asserting:
  - `SKILL.md` description triggers on oversized files (`>300 lines UI`, `>600 lines code`, `>1000 lines tests`), reusable components/helpers, crowded folders, and Agent Harness layout audits, while keeping `move nothing the user did not ask for directly or approve in a plan.` and excluding `writing-plans` and machine paths.
  - `references/procedure.md` contains:
    - `## File health, size caps, and reuse` with `One job per file`, `Check if it already exists first`, `300 lines`, `600 lines`, `1,000 lines`, `recorded layout overrides`, ignoring lockfiles/generated/minified/snapshots/migrations/data/JSON files, gradual convergence rule (`Even when a request names a large file`, checking existing domain or role folders first before a flat sibling, minimal wiring, follow-up split proposal, `Smallest change never means growing an already-oversized file inline`), and the `During planning` rule (inspect touched file line counts and reusable components/helpers before finalizing file lists; fold small safe extractions into the plan or propose a separate follow-up for heavy debt).
    - Crowded mixed-folder hint in `Hints, not rules` (`15–20` files mixing distinct jobs, one grouping proposal, never move silently).
    - `## Project layout and Agent Harness audit (on request)` (read-only inspection, ranking oversized files, mixed jobs, duplicated components/helpers, crowded mixed folders, prioritized plan, wait for user approval).
    - `Recording the layout` allows recording project-specific file-size caps.
  - `references/layouts.md` contains `## Frontend or full-stack web app (example, not rule)` with `pages/`, `components/`, `data/`, `lib/` and plain-English folder roles.

- [ ] **Step 2: Run the skill tests to verify they fail**
  Run: `node --test --test-timeout=120000 "tests/skills/project-layout-skill.test.js"`
  Expected: FAIL on the newly added assertions.

- [ ] **Step 3: Update `SKILL.md`, `references/procedure.md`, and `references/layouts.md`**
  Implement the spec's Section 1 wording in all three files while keeping every existing tested invariant verbatim: no `writing-plans`, no `/Users/` or `/home/`, every `layouts.md` tree heading ends with `(example, not rule)`, and `SKILL.md`'s frontmatter `description:` stays a **single line** at line 3 with no unquoted `: ` (required by `tests/tooling/test_layout_eval.py`).

- [ ] **Step 4: Run the skill and layout-eval tests to verify they pass**
  Run: `node --test --test-timeout=120000 "tests/skills/project-layout-skill.test.js" && python3 -B -m unittest tests/tooling/test_layout_eval.py`
  Expected: PASS (all existing and new tests green).

- [ ] **Step 5: Commit**
  ```bash
  git add skills/vibe-project-layout/SKILL.md skills/vibe-project-layout/references/procedure.md skills/vibe-project-layout/references/layouts.md tests/skills/project-layout-skill.test.js
  git commit -m "enrich vibe-project-layout skill with caps, reuse, folders and audit"
  ```

---

### Task 2: Build Lightweight Line-Count Watcher & Register Manifests (Stream B)

**Files:**
- Create: `src/layout-watcher.js`
- Test: `tests/plugin/layout-watcher.test.js`
- Modify: `package.json` (`files` array)
- Modify: `scripts/manifest.py` (`FILES` tuple)
- Modify: `tests/tooling/test_package.py` (`expected` set)
- Modify: `tests/plugin/onboarding.test.js` (shipped-files loop)

**Interfaces:**
- Consumes: `appendNote` from `./advice.js`, `sessionProvider` from `./agy-client.js`, `CLI_PROVIDERS` and `isCliProvider` from `./cli-providers.js`.
- Provides (from `src/layout-watcher.js`):
  - `export const LAYOUT_MARKER = "vibe-workflow: Keep files small and single-job"`
  - `export const LAYOUT_NOTE` (exact preventive Arm 2 wording from Spec Section 2)
  - `export function noteLayoutAwareness(tools, enabled)`
  - `export function classifyFile(relPath)` -> `{ kind: "ui" | "code" | "test", cap: 300 | 600 | 1000 } | null`
  - `export function createLayoutWatcher(ctx, { onboarded, directory, cliProviders = CLI_PROVIDERS, deadlineMs = 500, waitMs = 400 } = {})` -> `{ onAfter(event), ingestCliTurn(sessionID), pendingCliNote(sessionID), onTurnStart(sessionID), onTurnAbort(sessionID), forget(sessionID), close() }`
  - `export async function registerLayoutWatcher(ctx, { onboarded, directory, cliProviders = CLI_PROVIDERS, deadlineMs = 500, waitMs = 400 } = {})` -> `{ registered, ingestCliTurn, pendingCliNote, onTurnStart, onTurnAbort, forget, close }`

- [ ] **Step 1: Write failing tests in `tests/plugin/layout-watcher.test.js`**
  Cover all unit, hook, CLI, and Review Focus cases:
  - `classifyFile`: UI extensions (`.tsx`, `.jsx`, `.vue`, `.svelte`, `.astro`, `.css`, `.scss`, `.sass`, `.less`, `.html`, `.htm` -> `{ kind: "ui", cap: 300 }`), backend/code extensions (`.py`, `.ts`, `.js`, `.mjs`, `.go`, `.rs`, etc. -> `{ kind: "code", cap: 600 }`), test files (`tests/foo.py`, `src/App.test.tsx` -> explicitly `{ kind: "test", cap: 1000 }` not `ui`, `foo_test.go`, `test_bar.py` -> `{ kind: "test", cap: 1000 }`; non-code fixture `tests/data.json` -> `null`), excluded-over-test precedence (`src/foo.test.d.ts`, `tests/foo.min.js` -> `null`), substring non-matches (`src/contest/a.js` -> `{ kind: "code", cap: 600 }` not test; `src/rebuild/a.js` -> `{ kind: "code", cap: 600 }` not excluded), excluded dirs (`.git/`, `node_modules/`, `dist/`, `build/`, `.next/`, `.venv/`, `__pycache__/`, `coverage/`, `vendor/`, `target/`, `.vibe-workflow/`, `docs/superpowers/`, `migrations/`, `prisma/migrations/001.sql`, `app/migrations/001.sql`, `__snapshots__/`), lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `Cargo.lock`, `*.lock`), generated/minified/docs/data (`*.min.js`, `*.bundle.js`, `*.generated.ts`, `*.d.ts`, `*.snap`, `*.json`, `*.md`, `*.svg`).
  - `noteLayoutAwareness`: attaches `LAYOUT_NOTE` to `edit`, `write`, `patch` when `enabled === true`; idempotent across repeated calls on shared objects; strips only `LAYOUT_NOTE` when `enabled === false` without disturbing other notes (e.g., `primaryCheckoutNote`).
  - Native `onAfter` / `registerLayoutWatcher`:
    - Exact boundary counts: 300-line `.tsx`, 600-line `.py`, and 1,000-line `.test.js` (both with and without trailing `\n`) stay silent; 301-line `.tsx`, 601-line `.py`, and 1,001-line `.test.js` append the advisory warning on `write`/`edit`/`patch` (accepting both relative paths and absolute paths inside `baseDir`). Silent when `onboarded` is false, when `status !== "completed"`, or on `patch` `"deleted"` / zero-diff no-ops.
    - Anti-spam cadence: warns once at 310 lines, silent at 350 and 409 lines, re-warns at 410 lines (`>= lastWarned + 100`).
    - Caps output at 3 warning lines per call and inspects at most 16 unique files.
    - Exact content-guard boundaries: skips binary files (`\0` at byte offset `8191`, while `\0` at `8192` is not treated as binary), skips generated-header markers (`// @generated`, `# DO NOT EDIT`) on line 5 while warning when marker appears only on line 6, and skips minified bundles (line 1 > 2,000 chars).
    - **Review Focus #1:** Rejects path traversal (`../outside.py`), sibling-prefix paths (`<base>-other/big.js`), and symlinks inside checkout pointing to an oversized file outside checkout (no warning emitted).
    - **Review Focus #2:** Regular multi-line code file at exactly `512 * 1024` bytes counts exact lines; `512 * 1024 + 1` bytes emits warning mentioning `over 512 KB` without re-warning on subsequent edits.
    - Fail-silent when `onboarded()` throws, `ctx.tool.hook` is missing/throws, or file disappears before read.
  - CLI turn ingestion (`ingestCliTurn`, `pendingCliNote`, `onTurnStart`, `onTurnAbort`, `forget`, `close`):
    - Non-CLI provider exits immediately and asserts `ctx.session.context` is called 0 times.
    - CLI provider (`agy-client`) ingests completed `executed: true` `write`/`edit` parts on both top-level and child sessions, supports `raw` array, `raw.messages`, `raw.data`, `row.content`, and `row.parts`, formats the compact single-line note (`vibe-workflow: Oversized files (advisory defaults; recorded overrides — put new code in a small file, flag split): \`<relPath>\` (<lines>L|>512KB/<cap> <label>)[, ...]`, ≤ 350 chars total even with 3 nested paths or one 300-char path, never slicing mid-backtick), returns it idempotently from `pendingCliNote` across repeated calls, and clears `pendingCli` on a subsequent clean turn.
    - Skips messages already recorded in `nativeMessages` and `seenCliMessages`.
    - **Review Focus #3:** Late `ingestCliTurn` resolving after `onTurnStart` or `onTurnAbort` discards its stale result; `onTurnAbort` clears any existing `pendingCli` entry.
    - **Review Focus #4:** Mid-turn `location-switched` skips assistant rows whose `folders[i]` does not match `realpath(directory)` (and handles missing/relative `previous.location.directory` safely) while still inspecting rows written in `directory`.
    - `forget(sessionID)` clears session caches; `close()` stops further work and clears maps; bounded eviction caps maps cleanly.

- [ ] **Step 2: Run the watcher tests to verify they fail**
  Run: `node --test --test-timeout=120000 "tests/plugin/layout-watcher.test.js"`
  Expected: FAIL (`ERR_MODULE_NOT_FOUND` for `src/layout-watcher.js`).

- [ ] **Step 3: Implement `src/layout-watcher.js` and register it in manifests**
  - Create `src/layout-watcher.js` implementing all exports, path containment (`realpath` + `lstat`), bounded `open` + 512 KB read, classification, anti-spam cadence, native `execute.after` hook, CLI turn ingestion with `turnGen` fencing, and bounded maps.
  - Add `"src/layout-watcher.js"` to `package.json` `files`, `scripts/manifest.py` `FILES`, `tests/tooling/test_package.py` `expected`, and `tests/plugin/onboarding.test.js` shipped-file list.

- [ ] **Step 4: Run watcher tests and queued full verification (manifest/config task)**
  Run: `node --test --test-timeout=120000 "tests/plugin/layout-watcher.test.js" "tests/plugin/onboarding.test.js" && python3 -B scripts/validate.py && python3 -B -m unittest tests/tooling/test_package.py`
  And because this task modifies `package.json` and `scripts/manifest.py` (shared config/manifest), run the queued full command (exporting to a temporary directory so the working tree stays clean):
  `python3 -B '/Users/fcouto/.cache/opencode/npm/git-vibe-workflow-bdb0d0e8d765/1797803589926/node_modules/@fcoouto/vibe-workflow/scripts/run_queued.py' --deadline-minutes 20 -- sh -c 'python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js" && tmp=$(mktemp -d) && python3 -B scripts/package.py --output "$tmp/dist" && python3 -B scripts/validate.py --root "$tmp/dist" && rm -rf "$tmp"'`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/layout-watcher.js tests/plugin/layout-watcher.test.js package.json scripts/manifest.py tests/tooling/test_package.py tests/plugin/onboarding.test.js
  git commit -m "add lightweight line-count layout watcher and register in manifests"
  ```

---

### Task 3: Enrich Planning Notes and CLI Policy Notes (Stream C)

**Files:**
- Modify: `src/skill-advice.js`
- Modify: `src/agy-notes.js`
- Modify: `src/cli-providers.js`
- Test: `tests/plugin/skill-advice.test.js`
- Test: `tests/plugin/agy-notes.test.js`
- Test: `tests/plugin/cli-providers.test.js`

**Interfaces:**
- Consumes: none.
- Provides: enriched `SKILL_NOTES["writing-plans"]` in `src/skill-advice.js`, enriched `Writing-plans:` clause and `LAYOUT_RULE` in `src/agy-notes.js` (top-level and child onboarded sessions), and `notesBudget: 6500` in `src/cli-providers.js`.

- [ ] **Step 1: Write/update failing tests in `tests/plugin/skill-advice.test.js`, `tests/plugin/agy-notes.test.js`, and `tests/plugin/cli-providers.test.js`**
  - `tests/plugin/skill-advice.test.js`: update expected `writing-plans` note string to assert reuse-first check, `300 lines UI, 600 code, 1000 tests; recorded layout overrides`, small safe split as own task, and separate follow-up when debt is heavy.
  - `tests/plugin/cli-providers.test.js`: **add** assertions that `CLI_PROVIDERS["agy-client"].notesBudget === 6500` and `CLI_PROVIDERS["agy-client"].noCreativeTimBudget === 4500` (leave `FAKE_DESCRIPTOR` untouched).
  - `tests/plugin/agy-notes.test.js`: assert:
    - Top-level onboarded `agyWorkflowNotes` includes `Writing-plans: vibe-project-layout (300/600/1000 caps, reuse first, splits/moves as task);` and `Layout: keep files small (300 UI/600 code/1000 test; recorded overrides), reuse shared UI/helpers first; on oversized files put new code in a domain/role or sibling file with thin wiring and flag split; no silent moves.`.
    - Child onboarded `agyWorkflowNotes` (`topLevel: false, onboarded: true`) appends `"\n" + LAYOUT_RULE` onto the `TEST_RULE` entry (keeping `sized.length === 2` and `child.length === 3`, including both `TEST_RULE` and `LAYOUT_RULE`, while still excluding all coordinator tokens including `vibe-project-layout`).
    - Worst-case static entry stays `< 6500` with Creative Tim (both `routerOn: true` and `false`) and `< 4500` without Creative Tim.

- [ ] **Step 2: Run the affected tests to verify they fail**
  Run: `node --test --test-timeout=120000 "tests/plugin/skill-advice.test.js" "tests/plugin/agy-notes.test.js" "tests/plugin/cli-providers.test.js"`
  Expected: FAIL on updated expectations.

- [ ] **Step 3: Update `src/skill-advice.js`, `src/agy-notes.js`, and `src/cli-providers.js`**
  Apply the exact copy from Spec Section 2 to `SKILL_NOTES["writing-plans"]`, `coreOf`, `projectPolicy`, `agyWorkflowNotes` (adding `LAYOUT_RULE` to both `projectPolicy` and child `onboarded` sessions), and `CLI_PROVIDERS["agy-client"].notesBudget = 6500`.

- [ ] **Step 4: Run affected tests to verify they pass**
  Run: `node --test --test-timeout=120000 "tests/plugin/skill-advice.test.js" "tests/plugin/agy-notes.test.js" "tests/plugin/cli-providers.test.js" "tests/plugin/pr-hook.test.js"`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add src/skill-advice.js src/agy-notes.js src/cli-providers.js tests/plugin/skill-advice.test.js tests/plugin/agy-notes.test.js tests/plugin/cli-providers.test.js
  git commit -m "enrich planning and CLI policy notes for layout caps and reuse"
  ```

---

### Task 4: Wire Watcher, Static Edit Note, and `/vibe-project-layout` Command in `index.js` (Join)

**Files:**
- Modify: `index.js`
- Test: `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: `noteLayoutAwareness`, `registerLayoutWatcher` from `./src/layout-watcher.js`; `registerSkillCommand` from `./src/onboarding.js`; `agyNotes` and `forgetSession` in `index.js`.
- Provides: end-to-end plugin wiring for `/vibe-project-layout`, static edit-tool awareness in `session.context`, native line-count warnings in `execute.after`, CLI turn lifecycle hooks (`started`/`succeeded`/`failed`/`interrupted`/`moved`/`deleted`) feeding `agyNotes` `notesFor`, and teardown `close()`.

- [ ] **Step 1: Add `"src/layout-watcher.js"` to `tests/plugin/plugin.test.js` fixture copier, update `editNoteFixture` expectations, and write failing integration tests**
  In `tests/plugin/plugin.test.js`:
  - Add `"src/layout-watcher.js"` to the `fixture(...)` file list (line 326).
  - Update the four `editNoteFixture` assertions (`tests/plugin/plugin.test.js` lines 3583–3604, where `{ git_workflow: { enabled } }` makes `onboarded() === true` for all four cases): `editBare` / `editNoted` assertions should account for `LAYOUT_NOTE` being present whenever the project is onboarded (while `primaryCheckoutNote` still toggles strictly with `git_workflow.enabled` and worktree location).
  - Add integration tests verifying:
    - `/vibe-project-layout` command is registered with `description: "Audit this project's layout, oversized files and reusable structure."` and submits `"Use the vibe-project-layout skill for a full project layout and Agent Harness audit."` (with optional trailing arguments).
    - **Review Focus #5:** When onboarded, `session.context` attaches `LAYOUT_NOTE` to `edit`/`write`/`patch` idempotently across repeated calls (and without clobbering `primaryCheckoutNote`); when un-onboarded, `edit`/`write`/`patch` carry no `LAYOUT_NOTE` and `execute.after` on a 350-line `.tsx` file appends nothing.
    - When onboarded, native `execute.after` on a 350-line `.tsx` file appends the advisory line-count warning once per session.
    - For an onboarded CLI (`agy-client`) session, a completed turn (`session.execution.succeeded`) whose context contains an `executed: true` edit on a 350-line `.tsx` file surfaces the compact warning in `vibe-workflow.notes` on the next `session.prompt`, and clears it after a subsequent clean turn or `session.execution.failed` / `session.moved`.

- [ ] **Step 2: Run `tests/plugin/plugin.test.js` to verify the new tests fail**
  Run: `node --test --test-timeout=120000 "tests/plugin/plugin.test.js"`
  Expected: FAIL on the newly added integration tests.

- [ ] **Step 3: Wire `index.js`**
  In `index.js`:
  - Import `{ noteLayoutAwareness, registerLayoutWatcher } from "./src/layout-watcher.js"`.
  - Initialize `layoutWatcher` via `await registerLayoutWatcher(ctx, { onboarded, directory })` (keep a safe no-op placeholder before setup finishes if referenced by `agyNotes` `notesFor`, or assign before `markSetupReady()` just like `advice` / `titles`).
  - Register `/vibe-project-layout` via `registerSkillCommand` right after `await registerSkill(ctx, "vibe-project-layout")` (keeping `await registerSkill(ctx, "vibe-project-layout")` as its own exact line for `tests/tooling/test_layout_eval.py`).
  - In `session.context`: when `!closed && hasEditTools(event?.tools)`, read `const isOnboarded = await onboarded().catch(() => false)` (so a failing read strips any stale `LAYOUT_NOTE` and never disturbs `noteEditTools`), and call `noteLayoutAwareness(event.tools, isOnboarded)` after all awaits alongside `noteEditTools`.
  - In `agyNotes` `notesFor`: when `isOnboarded` is true, await `layoutWatcher.pendingCliNote(sessionID).catch(() => null)` and append it to `notes` when non-null.
  - In the session event loop (`index.js` lines ~706–722):
    - `session.execution.started`: `layoutWatcher?.onTurnStart(sessionID)`
    - `session.execution.succeeded`: `layoutWatcher?.ingestCliTurn(sessionID)`
    - `session.execution.failed` / `session.execution.interrupted`: `layoutWatcher?.onTurnAbort(sessionID)`
    - `session.moved`: `layoutWatcher?.forget(sessionID)`
    - `forgetSession(sessionID)` (`session.deleted`): `layoutWatcher?.forget(sessionID)`
  - In teardown `return () => { ... }`: call `layoutWatcher?.close()`.

- [ ] **Step 4: Run affected plugin and tooling tests to verify they pass**
  Run: `node --test --test-timeout=120000 "tests/plugin/plugin.test.js" "tests/plugin/pr-hook.test.js" "tests/plugin/onboarding.test.js" && python3 -B -m unittest tests/tooling/test_layout_eval.py`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add index.js tests/plugin/plugin.test.js
  git commit -m "wire layout watcher, static edit awareness and /vibe-project-layout command"
  ```

---

### Post-Implementation Verification (Orchestrator, after all tasks clear review)

1. Run `python3 -B scripts/live_check.py --injection` per `AGENTS.md` (injected notes changed). If it fails, stop and report to the user.
2. Run independent whole-branch review and `vibe-security-review` ship check once on the combined branch.
3. Run the full gate once on the clean final tree (`ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` on the draft PR, or local queued full command).
