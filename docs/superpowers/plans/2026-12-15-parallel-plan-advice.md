# Parallel plan advice

Implement the reviewed two-note proposal inline. One writer owns both notes because they share the same composition path.
Affected: `node --test tests/plugin/skill-advice.test.js tests/plugin/pr-hook.test.js`.
Full gate: all four Check matrix jobs (Python and Node suites, validation and package checks as in `docs/development.md`).
The repository's injection check covers the delivery mechanism, not agent scheduling.

### Task 1: Connect planning and execution through explicit schedule approval

- [ ] In `tests/plugin/skill-advice.test.js` and `tests/plugin/pr-hook.test.js`, cover both skill results, disabled or unreadable settings, and coexistence with existing notes. Run the affected command. Expected: missing parallel advice.
- [ ] In `src/skill-advice.js`, append advice only for onboarded projects with Git workflow on. Planning identifies independent streams, owners, limits and integration order for normal approval. Execution requires explicit schedule approval, scoped review barriers, verified isolation, launch authorization and recovery checks. Keep inline execution unchanged.
- [ ] Run affected tests and `python3 -B scripts/validate.py`. Expected: pass. Commit and rerun affected tests, then run `python3 -B scripts/live_check.py --injection`. Stop on failure; commit the verification record on success.

## Review focus

Check that method preapproval never grants concurrency. With two approved independent streams A and B, both start without another prompt. A review blocker holds A and its dependent C, not B. On resume, never duplicate B. Unverified isolation requires serial fallback. Review and test the combined tree. A live multi-writer pilot needs separate authorization.
