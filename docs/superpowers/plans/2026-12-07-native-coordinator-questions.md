# Native Coordinator Questions Implementation Plan

> **For agentic workers:** Use `executing-plans` to implement this plan. Steps use checkbox syntax for tracking.

**Goal:** Route Vibe Workflow’s coordinator questions through the client’s native question tool.

**Architecture:** Share one instruction between registered Vibe Workflow skills and the existing design, plan, and branch-finishing advice. Spell out the cleanup decision rules in the existing cleanup reference.

**Tech stack:** Existing JavaScript ES modules, Node tests, and Markdown.

**Spec:** `docs/superpowers/specs/2026-12-07-native-coordinator-questions-design.md`

**Affected command:** `node --test tests/plugin/plugin.test.js tests/plugin/onboarding.test.js tests/plugin/pr-hook.test.js tests/plugin/skill-advice.test.js tests/skills/pull-request-skill.test.js`

**Full gate:** Local, through the Vibe Workflow queue, on the clean committed tree. The CI jobs run the same checks when publishing is authorized. The local queue bounds the run; no suite-wide per-test timeout is configured. Expected duration: not measured.

```sh
python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && output="$(mktemp -d)/dist" && python3 -B scripts/package.py --output "$output" && python3 -B scripts/validate.py --root "$output"
```

## Global constraints

- Use the native question tool when available. Put the question and its choices in the tool; then wait for the answer.
- Chat remains available for context and status. Do not create approval steps where the existing workflow needs none.
- Keep cleanup’s current path eligibility, readiness gate and merge safeguards. Do not prompt during the older-worktree sweep.
- If a cleanup decision cannot be obtained through the tool, report the blocker and preserve the worktree.

## Review focus

- Standalone Vibe Workflow skills get the same guidance even before onboarding.
- Existing Superpowers notes still respect their feature gates.
- A cancelled or unavailable tool does not authorize removal.
- Changes to the prompt channel do not alter the digest checks, timing, or sweep behavior.

## Task 1: Deliver the rule and update cleanup

- [ ] Add failing assertions in the existing plugin registration and skill-advice tests for the shared native-question rule and its existing gates. In `tests/skills/pull-request-skill.test.js`, pin the question tool, exact path, unavailable or cancelled answer, permanent Discard wording, and silent sweep.
- [ ] Run the affected command and confirm that the new assertions fail on the old instructions.
- [ ] Define shared question guidance in `src/skill-advice.js`. Include it in the existing brainstorming, writing-plans, and finishing notes when their current gates permit, and include it in `src/onboarding.js`’s existing `registerSkill(ctx, skill)` content. Add no tool, permission, setting, or new approval step.
- [ ] Update `skills/vibe-pull-requests/references/worktree-cleanup.md` to use the native tool for leftover choices and other cleanup approvals. Preserve the existing cleanup commands and order.
- [ ] Run the affected command and `python3 -B scripts/validate.py`. Run `python3 -B scripts/live_check.py --injection` under the project’s existing authorization and stop if it fails.
- [ ] Obtain independent behavior and security review where authorized. Commit the verified local changes and run affected tests and the full gate on the commit.
