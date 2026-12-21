# Layout Watcher and Enriched Project Layout Skill

Status: approved by the user 2026-12-21 (revised after 30-trial live spike on `opus` and `same-voice`).
Builds on: [`2026-11-22-project-layout-skill-design.md`](2026-11-22-project-layout-skill-design.md).

## Problem and Intent

Agents slow down, burn tokens, and get stuck when a codebase accumulates oversized files, crowded mixed folders, or duplicated UI components and helpers:

- File-read tools typically return ~500–800 lines per chunk. Once a file crosses that ceiling, agents paginate, grep blindly, miss existing helpers earlier in the file, and burn extra turns re-reading during edits.
- In frontend and full-stack apps especially, agents frequently create a second `Button`, modal, or helper instead of reusing an existing one, leaving stale diverging copies across screens.
- Flat folders that accumulate dozens of mixed files (screens, large feature panels, reusable primitives, and data helpers together) make both navigation and reuse harder for beginners and agents alike.

A 30-trial live spike on disposable copies of `opus` and `same-voice` showed that **preventive wording delivered directly on edit tools** (`edit`/`write`/`patch` in `session.context`, plus the equivalent policy line in `vibe-workflow.notes` for CLI providers) paired with an enriched `vibe-project-layout` skill and `writing-plans` note prevented inline bloat and promoted component reuse *before* files were written, while a **lightweight line-count watcher** (without recursive directory scanning or filename-similarity heuristics) provides a clean, low-overhead safety net when an oversized file is edited directly or grows mid-task.

## Principles and Boundaries

1. **Advisory only, never a hard gate.** Every check produces concise awareness notes so the agent can plan splits, reuse existing pieces, or ask the user. No edit is ever blocked, reverted, or delayed by polling, directory scanning, or extra model calls.
2. **Preventive first, lightweight line-count safety net second, audit on demand.**
   - *Planning (`writing-plans`):* check touched file sizes and reusable components/helpers up front; fold small extractions into the plan or propose a follow-up for heavy debt.
   - *Pre-edit static awareness (zero I/O):* concise rule on `edit`/`write`/`patch` tool descriptions (native) and `vibe-workflow.notes` (CLI providers) so agents check reuse and avoid bloating oversized files *before* editing.
   - *Lightweight line-count watcher (`src/layout-watcher.js`):* checks only line counts of files actually touched during edits (no `execute.before`, no recursive directory scan, no similar-name heuristics).
   - *On-demand Agent Harness audit (`/vibe-project-layout`):* evaluates an entire repository and proposes an approved improvement plan before moving or splitting anything.
3. **Gradual convergence, never forced rewrites.** A project's own layout and recorded rules still win. Existing large files and messy folders are not rewritten on sight; touching one surfaces awareness so new logic goes into small focused files and structural cleanups are proposed for user approval.
4. **Zero extra settings or onboarding questions.** Keep the skill ID `vibe-project-layout` (always registered) and add `/vibe-project-layout` as a slash command. Gate planning notes, static edit-tool awareness, and the line-count watcher on `onboarded`.
5. **Dual-path parity (native OpenCode + CLI providers).** Native OpenCode sessions get static awareness on `edit`/`write`/`patch` in `session.context` and immediate inline line-count warnings via `tool.hook("execute.after")`. External CLI/ACP providers registered in `src/cli-providers.js` (such as `agy-client`) get static awareness via `vibe-workflow.notes` and turn-end line-count warnings via `session.execution.succeeded` -> `pendingCliNote` on the next prompt.

## Default Line-Count Targets (Advisory)

Every target is an advisory default; a project's recorded `## Project layout` section overrides it (for example, this repository's 1,000-line Python rule in `docs/development.md`).

**Hardcoded defaults in the watcher (no markdown parsing):** `src/layout-watcher.js` uses the fixed default caps below and does **not** parse `AGENTS.md`, `CLAUDE.md`, or other prose files for custom numbers. Because every watcher warning is strictly advisory, explicitly notes that a project's recorded layout overrides the default, and fires at most once per file per session (re-warning only after +100 additional lines), parsing prose is unnecessary. Planning (`writing-plans`) and the `vibe-project-layout` skill handle recorded project overrides.

Classification is evaluated in strict order (first match wins):

1. **Excluded paths and ignored files -> no cap (skipped completely):**
   - Directories: `.git/`, `node_modules/`, `dist/`, `build/`, `out/`, `.next/`, `.nuxt/`, `.svelte-kit/`, `.venv/`, `venv/`, `__pycache__/`, `coverage/`, `vendor/`, `target/`, `.vibe-workflow/`, `.superpowers/`, `.impeccable/`, `docs/superpowers/`, `docs/vibe-workflow/`, `migrations/`, `prisma/migrations/`, `__snapshots__/`.
   - Lockfiles: `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `Cargo.lock`, `poetry.lock`, `uv.lock`, `Gemfile.lock`, `composer.lock`, `go.sum`, `flake.lock`, `Pipfile.lock`, `*.lock`.
   - Generated, minified, bundled, snapshot, declaration, map, docs, data, and binary files: `*.min.js`, `*.min.css`, `*.bundle.*`, `*.generated.*`, `*.gen.*`, `*.g.dart`, `*.pb.go`, `*_pb2.py`, `*.d.ts`, `*.snap`, `*.map`, `*.json`, `*.yaml`, `*.yml`, `*.toml`, `*.md`, `*.txt`, `*.svg`, and any file with NUL bytes (`\0`) in its first 8 KB, a generated-file header marker (`@generated`, `DO NOT EDIT`, `Code generated by`, `Auto-generated`, `This file is automatically generated`) in its first 5 lines, or a first line longer than 2,000 characters (minified bundle guard).
2. **Test code files -> 1,000 lines:**
   - Must have a recognized code extension (from categories 3 or 4 below) AND either sit under a test directory segment (`tests/`, `test/`, `__tests__/`, `spec/`, `specs/`) or match a test filename pattern (`*.test.*`, `*.spec.*`, `test_*.py`, `*_test.{go,rs,py,ts,js}`, `*Test.{java,kt,cs,swift}`).
3. **Frontend / UI files -> 300 lines:**
   - Extensions: `.tsx`, `.jsx`, `.vue`, `.svelte`, `.astro`, `.css`, `.scss`, `.sass`, `.less`, `.html`, `.htm`.
4. **Backend / general code files -> 600 lines:**
   - Extensions: `.py`, `.ts`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`, `.go`, `.rs`, `.rb`, `.java`, `.kt`, `.kts`, `.swift`, `.cs`, `.php`, `.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hpp`, `.sh`, `.bash`, `.zsh`, `.ex`, `.exs`, `.dart`, `.scala`, `.lua`, `.zig`, `.sql`.
5. **All other extensions -> no cap (skipped).**

The watcher reads at most 512 KB per inspected file (if a non-binary, non-minified code file exceeds 512 KB, the warning reports `over 512 KB` without reading unbounded memory).

## Architecture

### 1. Enriched `vibe-project-layout` Skill and `/vibe-project-layout` Command

Files:
- `skills/vibe-project-layout/SKILL.md`
- `skills/vibe-project-layout/references/procedure.md`
- `skills/vibe-project-layout/references/layouts.md`

Changes:

- **`SKILL.md`:** Broaden the frontmatter `description` with symptom-keyed triggers validated in the spike: creating/moving/renaming files or folders, editing an already-large file (`>300 lines UI, >600 lines code, >1000 lines tests`), adding a UI component or helper (to check existing reusable pieces first), crowded mixed folders, deciding where code/tests/scripts/docs go, or auditing a project's layout and Agent Harness structure. Keep `move nothing the user did not ask for directly or approve in a plan.` and keep `writing-plans` and machine paths out of all skill files.
- **`references/procedure.md`:** Keep all existing sections and tested invariants intact (`Placement order`, `Hints, not rules`, `Restructure on request`, `Recording the layout`) and add:
  1. **File health, size caps, and reuse:**
     - *One job per file:* Each file owns one clear responsibility so a beginner or agent can read it in one pass.
     - *Check if it already exists first:* Before creating a UI component (button, dropdown, dialog, badge, header, card, input) or shared helper, inspect existing shared folders (`components/`, `ui/`, `hooks/`, `data/`, `lib/`, `shared/`, or the project's equivalent). Reuse or extend what exists rather than building a second competing copy.
     - *Advisory size targets:* State the 300 UI / 600 code / 1,000 test defaults (ignoring lockfiles, generated/minified files, snapshots, migrations, and data/JSON files) and note that a project's recorded layout overrides them.
     - *Gradual convergence on oversized files (with domain-folder priority):* Never rewrite or move existing code unasked. Even when a request names a large file (for example, "add X to `foo.py`"), if that file is already over its target (or the edit would cross it), do **not** add new functions, components, or UI sections inline:
       1. Place the new logic, helper, or UI component in its own small, focused file—checking **existing domain or role folders first** (for example, `engine/<domain>/`, `components/`, `data/`, `lib/`) before creating a flat sibling file next to the large entrypoint, and checking for existing reusable pieces first.
       2. Keep the edit in the oversized file to minimal wiring (import, re-export, or render call). Smallest change never means growing an already-oversized file inline.
       3. At the end of the reply, note the oversized file's line count and offer a separate follow-up split task for the user to approve.
     - *During planning:* Before finalizing a plan's file list, inspect line counts of files the plan touches and search for existing reusable components/helpers. Place new code in small focused files; fold small safe extractions into the plan as explicit tasks, or propose a separate follow-up when structural debt is heavy.
  2. **Crowded mixed-folder signal (in `Hints, not rules`):** Explicitly name folders that grow past ~15–20 files while mixing distinct jobs (such as full screens, large feature panels, tiny shared UI primitives, and data helpers together) as a clear prompt to raise one grouping proposal at the end of the task—never moving files silently.
  3. **Project layout and Agent Harness audit (on request):** Triggered when the user asks to evaluate, audit, or make a project compliant (or invokes `/vibe-project-layout`). Read-only analysis first: inspect tree, recorded layout, and test baseline; rank (a) oversized files vs language targets or recorded caps, (b) files mixing multiple jobs, (c) duplicated or competing components/helpers, and (d) crowded mixed folders or unclear folder boundaries. Present a prioritized plan separating quick incremental wins (safe extractions and reuse consolidations) from larger moves (using the `Restructure on request` map format plus any proposed `## Project layout` update) and wait for user approval before editing or moving files.
  4. **`Recording the layout` update:** Note that the `## Project layout` section may also record project-specific file-size caps when they differ from defaults.
- **`references/layouts.md`:** Add `## Frontend or full-stack web app (example, not rule)` expressing the plain-English beginner folder roles (`pages/` for screens, `components/` for reusable UI pieces, `data/` for saving/loading/API/state, `lib/` for small pure helpers, `tests/`, `docs/`), marked explicitly as an example, not a rule. Update `tests/skills/project-layout-skill.test.js`'s upper-bound tree count from `<= 4` to `<= 5`.
- **Slash command in `index.js`:** Register `/vibe-project-layout` via `registerSkillCommand` (matching `/vibe-security-review`):
  - `name: "vibe-project-layout"`
  - `description: "Audit this project's layout, oversized files and reusable structure."`
  - `line: "Use the vibe-project-layout skill for a full project layout and Agent Harness audit."`

### 2. Planning Notes and Preventive Static Awareness (`src/skill-advice.js`, `src/agy-notes.js`, `src/cli-providers.js`)

- **`src/skill-advice.js` (`SKILL_NOTES["writing-plans"]`, gated on `onboarded`):**
  > Before you fill in each task's Files block, follow the vibe-project-layout skill: put every new file and test where the project's recorded layout says, check whether reusable components or helpers already exist before adding new ones, and check touched files against the advisory size targets (300 lines UI, 600 code, 1000 tests; recorded layout overrides). If a file belongs elsewhere, a folder needs splitting, or an oversized file needs extraction, propose a small safe split as its own task or a separate follow-up when debt is heavy, for your human partner to approve, never as a silent move.
- **Native static edit-tool note (`noteLayoutAwareness` in `src/layout-watcher.js`, wired in `index.js`'s `session.context` hook, gated on `onboarded`):**
  Attached idempotently to `edit`, `write`, and `patch` descriptions (same strip-and-append pattern as `noteEditTools` in `src/primary-checkout-note.js`, zero filesystem I/O):
  > vibe-workflow: Keep files small and single-job (advisory defaults: 300 lines UI, 600 code, 1000 tests; recorded layout overrides). Before creating a UI component or helper, check existing shared folders and reuse/extend what exists instead of duplicating. Even when a prompt names a large file, if that file is already over its target, do NOT add new functions or UI sections inline—place new code in a small focused file (existing domain/role folder first, then a sibling file), keep only minimal wiring in the large file, and flag its line count as a follow-up split candidate. Never move existing files without user approval; load vibe-project-layout for placement, splits, or audits.
- **CLI static policy note (`src/agy-notes.js` and `src/cli-providers.js`):**
  - Update `Writing-plans:` in `coreOf` (`topLevel && onboarded`) to:
    `Writing-plans: vibe-project-layout (300/600/1000 caps, reuse first, splits/moves as task);`
  - Add a compact `LAYOUT_RULE` to `projectPolicy` (`topLevel && onboarded`) AND to child CLI sessions (`!topLevel && onboarded`, right after `TEST_RULE`), so CLI implementers get the same preventive rule as native sessions:
    `Layout: keep files small (300 UI/600 code/1000 test; recorded overrides), reuse shared UI/helpers first; on oversized files put new code in a domain/role or sibling file with thin wiring and flag split; no silent moves.`
  - Raise `CLI_PROVIDERS["agy-client"].notesBudget` from `6200` to `6500` (keeping `noCreativeTimBudget` unchanged at `4500`, since without Creative Tim the worst-case entry stays `4,446 < 4,500`).
  - **Budget boundary:** `notesBudget` (`6500`) and `noCreativeTimBudget` (`4500`) cap the static policy entry (`primaryCheckoutNote` + `bridgeNote` + `agyWorkflowNotes`). Dynamic per-turn watcher notes (`pendingCliNote`) are transient, appended only on turns after an edit touches an oversized file, and capped separately at ≤ 350 characters total.

Note: Because injected notes change, `AGENTS.md` requires running `python3 -B scripts/live_check.py --injection` during verification.

### 3. Lightweight Line-Count Watcher (`src/layout-watcher.js`)

One self-contained module (`src/layout-watcher.js`), registered in `package.json` `files`, `scripts/manifest.py` `FILES`, `tests/tooling/test_package.py`, `tests/plugin/onboarding.test.js`, and `tests/plugin/plugin.test.js`.

#### Exports

- `LAYOUT_MARKER`, `LAYOUT_NOTE`, `noteLayoutAwareness(tools, enabled)`: Pure static edit-tool schema helper for `session.context`.
- `classifyFile(relPath)`: Pure function returning `{ kind: "ui" | "code" | "test", cap: 300 | 600 | 1000 } | null`.
- `createLayoutWatcher(ctx, { onboarded, directory, cliProviders, deadlineMs })`: Stateful watcher instance for unit testing.
- `registerLayoutWatcher(ctx, { onboarded, directory, cliProviders })`: Creates the watcher, registers `tool.hook("execute.after")` (when `ctx.tool?.hook` exists), and returns `{ ingestCliTurn, pendingCliNote, onTurnStart, onTurnAbort, forget, close, registered }`.

#### Path Safety and Line Counting

- Resolve each touched path relative to the checkout root (`baseDir`); reject non-strings, empty strings, NUL bytes, backslashes, or traversal outside `baseDir`.
- Check `lstat` (reject symlinks directly or verify `realpath(resolved)` stays strictly inside `realpath(baseDir)` before opening) so symlinks cannot escape the checkout.
- Read at most `512 * 1024` bytes (`512 KB`) using a bounded file handle read (`open` + `read` up to `512 KB + 1` byte, closing in `finally`).
  - Skip if the first 8 KB contains a NUL byte (`0x00`, binary file).
  - Skip if the first 5 lines contain a generated-file marker (`@generated`, `DO NOT EDIT`, `Code generated by`, `Auto-generated`, `This file is automatically generated`).
  - Skip if the first line exceeds 2,000 characters (minified bundle guard).
  - If bytes read exceed 512 KB, treat as oversized (`overCap = true`, display `over 512 KB`). Otherwise count lines (`content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0)`).

#### Anti-Spam Cadence and Advisory Copy

- If `overCap` or `lines > cap`:
  - Check `lastWarned = warnedSize.get(sessionID)?.get(relPath)`.
  - Emit a warning if `lastWarned === undefined` OR (when exact `lines` is known) `lines >= lastWarned + 100`.
  - Update `warnedSize` for `(sessionID, relPath)` to `overCap ? Number.MAX_SAFE_INTEGER : lines`.
  - Advisory format:
    - Exact count: `vibe-workflow: \`<relPath>\` is <lines> lines (advisory <label> target: <cap>; a project's recorded layout overrides this). Keep one job per file: extract new logic/UI into a small focused file (domain/role folder first) rather than growing it further, or propose a split to the user. Follow the vibe-project-layout skill before moving files.`
    - Over 512 KB: same copy with `is over 512 KB` in place of `is <lines> lines`.
    - Labels: `"UI"` (`ui`), `"code"` (`code`), `"test"` (`test`).

#### Native Delivery (`execute.after`)

- Listens to `tool.hook("execute.after")` on `tool` in `["write", "edit", "patch"]`.
- Exits immediately if `closed`, `status !== "completed"`, or `!(await onboarded())`.
- Records `event.messageID` / `event.assistantMessageID` in bounded `nativeMessages` (max 256).
- Extracts touched file paths:
  - `write` / `edit`: `[input?.path]`
  - `patch`: `(result?.metadata?.files ?? []).filter(f => (f?.status === "added" || f?.status === "modified") && !(f.status === "modified" && f.additions === 0 && f.deletions === 0)).map(f => f.file)`
- Deduplicates paths, inspects up to 16 files per call (fail-silent), collects up to 3 warning lines, and calls `appendNote(event, lines.join("\n"))`.

#### CLI-Provider Delivery (`session.execution.*` + `agyNotes`)

- **Scope:** Applies to both top-level and child CLI sessions (gated on `onboarded` and `isCliProvider`).
- **Decoupling from `src/session-titles.js`:** Performs its own bounded `ctx.session.context` read once per completed CLI turn (500 ms deadline, zero calls on native sessions), keeping `layout-watcher.js` independent of `session-titles.js`.
- **Turn generation fencing:**
  - `onTurnStart(sessionID)` (`session.execution.started`): increments `turnGen` for `sessionID`.
  - `onTurnAbort(sessionID)` (`session.execution.failed`, `session.execution.interrupted`): increments `turnGen` and deletes `pendingCli.delete(sessionID)` so failed/interrupted turns never pin stale warnings.
  - `ingestCliTurn(sessionID)` (`session.execution.succeeded`): captures `gen = turnGen.get(sessionID) ?? 0`, verifies `!closed`, `await onboarded()`, `owns` (`realpath(session.location.directory) === realpath(directory)`), and `isCliProvider(providerID, cliProviders)`; reads `ctx.session.context({ sessionID })` bounded by `deadlineMs` (`500 ms`); walks entries after the last `user`/`synthetic` row tracking `location-switched` folders; **single-root rule:** skips rows whose canonical `folders[i]` does not match `realpath(directory)`; collects completed `executed: true` `write`/`edit` paths from unseen CLI assistant rows (`!nativeMessages.has(row.id) && !seenCliMessages.has(row.id)`); inspects up to 16 unique files; caps compact summary to ≤ 3 lines and ≤ 350 characters total; verifies `!closed && (turnGen.get(sessionID) ?? 0) === gen`; stores in `pendingCli` (or deletes `pendingCli` if this turn produced no warnings).
- **CLI compact format (`pendingCliNote`):** Single line capped at ≤ 350 characters total and at most 3 files:
  ``vibe-workflow: Oversized files (advisory defaults; recorded overrides — put new code in a small file, flag split): `<relPath>` (<count>/<cap> <label>)[, ...]``
  where `<count>` is `<lines>L` or `>512KB`. Stop adding items before exceeding 350 characters; if a single item's path would push the line past 350 characters, truncate the leading path to `…` plus its last 80 characters so backticks are never sliced.
- **Prompt read (`pendingCliNote(sessionID)`):** Called in `index.js`'s `agyNotes` `notesFor` when `isOnboarded` is true. Awaits any in-flight `ingestCliTurn` for `sessionID` up to `400 ms`, then returns the stored compact note string or `null` non-destructively (idempotent across `onPrompt` + `refresh`).
- **Cleanup in `index.js`:** `forget(sessionID)` on `session.deleted` and `session.moved`; `close()` in plugin teardown.

#### Memory Bounds

All in-memory collections use bounded insertion-order eviction:
- `warnedSize`: max 128 sessions × max 256 files.
- `pendingCli`, `turnGen`, `inFlight`: max 128 sessions.
- `nativeMessages`, `seenCliMessages`: max 256 IDs each.

## Files to Create or Modify

- **New:** `src/layout-watcher.js` (registered in `package.json` `files`, `scripts/manifest.py` `FILES`, `tests/tooling/test_package.py`, `tests/plugin/onboarding.test.js`, `tests/plugin/plugin.test.js`).
- **New:** `tests/plugin/layout-watcher.test.js`.
- **Modified:** `index.js`, `src/skill-advice.js`, `src/agy-notes.js`, `src/cli-providers.js`.
- **Modified:** `skills/vibe-project-layout/SKILL.md`, `skills/vibe-project-layout/references/procedure.md`, `skills/vibe-project-layout/references/layouts.md`.
- **Modified tests:** `tests/skills/project-layout-skill.test.js`, `tests/plugin/skill-advice.test.js`, `tests/plugin/agy-notes.test.js`, `tests/plugin/cli-providers.test.js`, `tests/plugin/onboarding.test.js`, `tests/plugin/plugin.test.js`, `tests/tooling/test_package.py`.

## Verification Strategy

1. Affected unit and integration tests (`node --test --test-timeout=120000` on touched test files; `python3 -B scripts/validate.py` and `python3 -B -m unittest tests/tooling/test_package.py`).
2. Live injection check (`python3 -B scripts/live_check.py --injection`) per `AGENTS.md` because injected notes change.
3. Full gate once on the final tree (`ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` or queued local full command).
