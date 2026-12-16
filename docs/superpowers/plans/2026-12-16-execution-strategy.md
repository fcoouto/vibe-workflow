# Execution Strategy handoff implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: `executing-plans`.

**Goal:** Let an approved parallel plan guide execution even when the owner starts with `executing-plans`.

**Architecture:** Use the existing `PARALLEL_NOTES` skill-result hook. The orchestrator loads the selected workflow in the same session. No scheduler, new settings or automatic dispatch.

**Verification:** Affected: `node --test tests/plugin/skill-advice.test.js tests/plugin/pr-hook.test.js`. Full gate: both Ubuntu Check jobs (Python 3.11 and 3.x), running the validation, Python, Node and package commands in `docs/development.md`.

## Global Constraints

- Require onboarding and the primary checkout's enabled Git workflow. Keep other notes and explicit user choices intact.
- A plan, ledger or preapproved method does not authorize parallel work. Each launch still needs permission and capacity.

## Execution Strategy

Use `executing-plans` inline because the three prompts and their hook tests form one contract.

## Review Focus

Check missing approval, inline and serial overrides, unavailable settings, duplicate work on resume and review barriers at joins.

### Task 1: Connect planning, entry and orchestration

**Files:** `tests/plugin/skill-advice.test.js`, `tests/plugin/pr-hook.test.js`, `src/skill-advice.js`.

- [ ] Test the strategy, handoff and approval notes through `skillNote` and the linked-worktree hook. Confirm the affected tests fail.
- [ ] Require one matching workflow and a justified peak. Ask once about the streams and implementation cap. Hand off before edits only with schedule approval. Preserve isolation, review and recovery rules.
- [ ] Run affected tests and `python3 -B scripts/validate.py`, commit and rerun affected tests.
- [ ] Check live injection on the authorized OpenAI path only. Obtain independent behavior and security reviews and verify both CI jobs.
