# CLI Provider Skeleton and Injection Parity

## Why

An audit comparing native OpenCode agent injections against Antigravity Client (`agy-client`) sessions found two structural needs:
1. External CLI-bridge provider assumptions (`agy-client`, `opencode-agy-client`, `ask_question`, `session move`) are hardcoded across four modules (`src/agy-notes.js`, `src/session-titles.js`, `src/agy-session-move.js`, `src/orchestrator-endpoint.js` + `index.js`), making future CLI connections require scattered edits.
2. Because CLI providers bypass OpenCode's native tool schemas and `execute.after` hooks, several workflow and Smart Router instructions were either dropped, left ungated, or contradicted by `vibe-workflow.notes` (such as promising older-worktree sweeps that AGY never receives JSON for, omitting `ask_question` on un-onboarded sessions, dropping Council/model-setting authorization when Smart Router is on, and omitting high-signal skill rules).

## Goal

- Introduce a minimal declarative CLI-provider registry (`src/cli-providers.js`) that decouples the four shared bridge consumers from `agy-client` so future CLI connections register in one place.
- Close the review-verified injection parity gaps on CLI providers (and align native `finishing-a-development-branch`), while staying strictly under the existing `6,200`-character (`4,500` without Creative Tim) `vibe-workflow.notes` budget and Antigravity Additional Terms Section 6 guardrails.

## Non-goals and anti-goals

- No reactive post-shell or post-subagent synthetic turns (prohibited by Antigravity Additional Terms Section 6(b)).
- No new `/v1/sweep` loopback endpoint for older merged worktrees.
- No changes to native tool-schema constants (`MODEL_NOTE`, `ROUTER_NOTE`, `FRONTEND_CONTEXT`, `CREATIVE_TIM_CONTEXT`, `primaryCheckoutNote`) in `index.js` or `src/primary-checkout-note.js`.
- No generalizing AGY-specific auth, quota, or model-filter modules (`src/agy-client.js`, `src/agy-limit-events.js`, `src/council.js`).

## Design

### 1. Minimal CLI-provider registry (`src/cli-providers.js`)

- Export `CLI_PROVIDERS` (Map keyed by `providerID`), `cliProvider(providerID)`, `isCliProvider(providerID)`, and `hasInstalledCliProvider(plugins)` (or plugin-ID lookup).
- Seed with one entry (`"agy-client"`):
  `{ providerID: "agy-client", pluginID: "opencode-agy-client", questionTool: "ask_question", moveTool: "session move", notesBudget: 6200, noCreativeTimBudget: 4500 }`.
- Wire the four consumers to `cliProvider` / `isCliProvider` (preserving optional override / existing exports and keeping wire error reason `"not_agy_session"` for backwards compatibility with `scripts/vibe-select.py`):
  - `src/agy-notes.js`: resolve `cliProvider(providerID)` and pass `questionTool` into workflow notes.
  - `src/session-titles.js`: use `isCliProvider(...)` for live `session.tool.*` and turn-end ingestion.
  - `src/agy-session-move.js`: use `cliProvider(providerID)` and match `cli.moveTool`.
  - `src/orchestrator-endpoint.js` + `index.js`: authorize any `isCliProvider(info.providerID)` and start the loopback endpoint when any registered `pluginID` is installed.
- Generalize `skills/smart-router/SKILL.md` wording from Antigravity-only to CLI-provider sessions (e.g., Antigravity).

### 2. Review-verified injection gap fixes

- **G1 (`routerNote` + subagent guard):** Include partner `model`/variant authorization and the Council-roster rule in `routerNote` (when Smart Router is on). For `!topLevel` CLI subagents in `index.js`, emit negative-only `"vibe-workflow: Never use your built-in subagent."` (never `LAUNCH_ONLY`, since child sessions cannot call the loopback endpoint).
- **Un-onboarded question tool:** Emit `"vibe-workflow: Ask with <questionTool> for choices and approvals."` for all `topLevel` CLI sessions (including un-onboarded `vibe-onboard-project` / `vibe-prepare-my-workspace`).
- **G5–G10 + `\n` formatting (`src/agy-notes.js`):**
  - Join `projectPolicy` lines with `"\n"` instead of `" "`.
  - Keep parallel rules (`Execution Strategy`, `executing-plans` handoff/resume, `subagent-driven-development` worktree-per-writer / disjoint writes / reviewer capacity / approval-else-serialize) strictly gated on `gitWorkflow?.state === "on"`.
  - Keep `shipCheck` and `creativeTim` strictly gated (no opt-out leaks); add UI-implementer `creative-tim-ui` requirement inside `creativeTim === true`.
  - Add G5 small-change stakes triggers (`money, credentials, prod/data, irreversible`), G6 core plan-review rubric + fix without 2nd review, G9 worktree baseline test sizing, G10 fresh UI polish agent (`harden` first, commit fixes + affected tests) + clean-tree unmodified full gate, and `load vibe-pull-requests` + `gh pr ready --undo` in `GIT_ON`.
  - Avoid repeating `TEST_RULE` separately on `topLevel && onboarded` sessions (fold into `Tests:` line) so worst-case `vibe-workflow.notes` stays strictly `< 6,200` chars (`< 4,500` without Creative Tim).
- **G11 (Option A):** Remove `"sweeping older idle merged worktrees"` from `CLEANUP_ON`.
- **G3:** Update `skills/smart-router/SKILL.md` to keep each `select` call's `pick_id` and run `rate` right when that subagent finishes (`pending_ratings` as catch-up).
- **G15:** Align native `SKILL_NOTES["finishing-a-development-branch"]` in `src/skill-advice.js` (`Before [READY], run required independent review yourself without asking.` + `Merge it yourself without asking once it is [READY] and its evidence is current.`).

## Verification

- Failing-first unit tests for `src/cli-providers.js` (including multi-CLI registry expansion across notes, Title Sync, move resume, and endpoint auth), `src/agy-notes.js` (gating, un-onboarded question tool, subagent negative-only guard, `< 6,200` / `< 4,500` caps), `src/skill-advice.js`, `tests/plugin/plugin.test.js`, `tests/tooling/test_package.py`, and `scripts/validate.py`.
- Full gate via CI (`test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`).
- Independent behavior + Tier-2 security review before marking `[READY]`.
