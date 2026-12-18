# Title Sync Delivery Chains Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Title Sync records `git push`, `gh pr create` and `gh pr merge` that run inside `&&`-only chains or with common safe flags, and the PR skill tells agents how to run them.

**Architecture:** `titleAction` in `src/pr-advice.js` becomes `titleActions`, which splits a strictly parsed command on `&&` only and returns every delivery part in order. The shell hook in `src/session-titles.js` records each returned action through the unchanged `record` → `recordDelivery` path. Proof contents and PR verification do not change.

**Tech Stack:** Node ESM, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-18-title-sync-delivery-chains-design.md`

**Tests:** affected tier `node --test <changed test files>`; full gate `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`, run by `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)`; expected full run about 3 minutes locally, 5 on CI. No per-test timeout stops a hung Node test.

## Global Constraints

- Only `&&` joins parts. Any `;`, `||`, `|`, `&`, newline, subshell, grouping, redirect or substitution rejects the whole call.
- A chain with a part `cd`, `pushd`, `popd`, `export`, `unset`, `set`, `source`, `.`, `eval`, `exec` or `alias`, or a part that starts with a variable assignment, is rejected.
- `git push` adds `-q` and `--quiet`. `gh pr merge` adds `--match-head-commit <sha>` (40 or 64 lowercase hex) and `--subject`/`-t`, `--body`/`-b`, `--body-file`/`-F` with a value. `--auto`, `--admin`, `--repo`/`-R` stay rejected.
- `pr_create` keeps taking its number only from a result holding exactly one URL (`createdPull`, unchanged).
- No change to `validProof`, `verifiedPR` or `recordDelivery`.

## Execution Strategy

Sequential, inline: `superpowers:executing-plans`. Three small tasks; Task 2 consumes Task 1's function, and Task 3 is a doc line that no other task touches.

## Review Focus

- A chain where a delivery part is malformed (`git push -n origin x && gh pr create`): the whole call records nothing, rather than crediting the valid part. Test in Task 1.
- Empty parts (`&& gh pr merge 3`, `gh pr merge 3 &&`, `a && && b`): rejected. Test in Task 1.
- A chain whose exit is 0 only because of `||` or `;` (`gh pr merge 3 || true`): rejected (already in the existing list; keep it). Task 1.
- A chained create whose output holds two URLs: no created number, so the meter does not reach 5 from that chain. Test in Task 2.
- `cd ../wt && git push origin HEAD`: still records nothing (existing assertion in "explicit delivery checkout must match bound work and permit tracking"; keep it passing). Task 2.

---

### Task 1: Chain-aware `titleActions`

**Files:**
- Modify: `src/pr-advice.js`
- Test: `tests/plugin/pr-advice.test.js`

**Interfaces:**
- Produces: `export function titleActions(command: string): Array<Action> | null` where `Action` is the object `titleAction` returns today (`{ kind: "push", dir?, head? }`, `{ kind: "pr_create", head? }`, `{ kind: "pr_merge", number? }`, `{ kind: "pr_ready", number? }`). Returns `null` when the call is rejected or holds no delivery part. `titleAction` is removed.

- [ ] **Step 1: Rewrite the existing test for `titleActions` and add the new cases**

In `tests/plugin/pr-advice.test.js`, change the import to `titleActions`, keep the existing rejection list (each must be `null`), wrap the three existing positive expectations in arrays, and add:

```js
test("title actions accept && chains of strict parts and record every delivery part in order", () => {
  assert.deepEqual(titleActions("git fetch -q origin main && git push -u origin feat/x && gh pr create --draft -t T"),
    [{ kind: "push", head: "feat/x" }, { kind: "pr_create" }])
  assert.deepEqual(titleActions("gh pr ready 5 && gh pr merge 5 --merge"), [{ kind: "pr_ready", number: 5 }, { kind: "pr_merge", number: 5 }])
  assert.equal(titleActions("git status && echo ok"), null)
  for (const command of ["cd ../wt && git push origin HEAD", "export GH_REPO=o/r && gh pr merge 5", "X=1 && gh pr merge 5",
    "pushd a && gh pr merge 5", "source env && gh pr merge 5", ". env && gh pr merge 5", "eval x && gh pr merge 5",
    "git push -n origin x && gh pr create", "gh pr create -R o/r && gh pr merge 5", "&& gh pr merge 3", "gh pr merge 3 &&",
    "true && && gh pr merge 3", "gh pr merge 3 || true", "true; gh pr merge 3", "gh pr merge 3 | tail", "gh pr merge 3 2>&1"])
    assert.equal(titleActions(command), null, command)
})

test("title actions accept quiet pushes and safe merge flags", () => {
  const sha = "a".repeat(40)
  assert.deepEqual(titleActions("git push -q origin feat/x"), [{ kind: "push", head: "feat/x" }])
  assert.deepEqual(titleActions("git push --quiet -u origin HEAD"), [{ kind: "push", head: "HEAD" }])
  assert.deepEqual(titleActions(`gh pr merge 5 --merge --match-head-commit ${sha} --subject 'S' -b body -F f`),
    [{ kind: "pr_merge", number: 5 }])
  assert.deepEqual(titleActions(`gh pr merge 5 --match-head-commit ${"b".repeat(64)}`), [{ kind: "pr_merge", number: 5 }])
  for (const command of ["gh pr merge 5 --match-head-commit abc", `gh pr merge 5 --match-head-commit ${"A".repeat(40)}`,
    "gh pr merge 5 --match-head-commit", "gh pr merge 5 --subject", "gh pr merge 5 --admin", "gh pr merge 5 --auto",
    "gh pr merge 5 -R o/r"])
    assert.equal(titleActions(command), null, command)
})
```

- [ ] **Step 2: Run it and see it fail**

Run: `node --test tests/plugin/pr-advice.test.js`
Expected: FAIL, `titleActions` is not exported.

- [ ] **Step 3: Implement `titleActions(command)` in `src/pr-advice.js`**

Parse with the strict rules of `simpleCommands(text, true)` except that a literal `&&` outside quotes ends a part; a lone `&` and every other separator still reject (add a chain option to `simpleCommands`). Reject an empty part. For each part: reject the call if its first word is a listed context builtin or matches `/^[A-Za-z_][A-Za-z0-9_]*=/`; after an optional leading `rtk`, if it is `git … push` or `gh pr create|merge|ready`, parse it with today's single-command rules (moved into a helper taking the part's words) and reject the call when that returns null; otherwise ignore the part. Return the collected actions, or `null` when none. Add the push and merge flags from Global Constraints.

- [ ] **Step 4: Run the tests**

Run: `node --test tests/plugin/pr-advice.test.js`
Expected: PASS (`session-titles.js` still imports `titleAction` until Task 2; do not run its tests yet).

- [ ] **Step 5: Commit**

```bash
git add src/pr-advice.js tests/plugin/pr-advice.test.js
git commit -m "feat: read delivery commands from && chains and safe flags"
```

### Task 2: Record every chained delivery action

**Files:**
- Modify: `src/session-titles.js`
- Test: `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: `titleActions(command)` from Task 1.

- [ ] **Step 1: Write the failing tests**

Next to "planless create, merge and remove in one turn requires verified creation", add:

```js
test("a chained create and merge in one call reaches five cells only with one verified creation URL", async t => {
  for (const url of [pull.url, `${pull.url}\n${pull.url}`]) {
    const h = await host(t, { cleanup: true, project: tmpdir() })
    h.facts.byNumber = { 7: { ...pull, state: "MERGED" } }
    await h.shell("gh pr create --draft && gh pr merge 7 --merge", "ses_1", created(url))
    rmSync(h.root, { recursive: true })
    await h.end()
    assert.equal(h.titles.get("ses_1"), url === pull.url ? compose("Fix login flow", 5, false) : undefined, url)
  }
})
```

In "explicit delivery checkout must match bound work and permit tracking", after the existing `cd ../wt && git push origin HEAD` assertion, add a fresh world or reuse it so that `await shell({ command: "git fetch origin && git push origin HEAD && gh pr merge 7 --merge", workdir: w.dirs.wt })` leaves `w.record().task.proof` with `pushedOid === "a".repeat(40)` and `mergedNumber === 7`, and that `"git push origin HEAD; gh pr merge 7 --merge"` with the same workdir records neither.

- [ ] **Step 2: Run them and see them fail**

Run: `node --test tests/plugin/session-titles.test.js`
Expected: FAIL (import of `titleAction` missing, or the chain is not recorded).

- [ ] **Step 3: Use `titleActions` in the shell hook of `src/session-titles.js`**

Replace the single `action` with the array from `titleActions(input.command)` under the same exit, foreground and working-directory guards. Give each action its `cwd` as today, set `created` on each `pr_create` from `createdPull(event.result)`, and enqueue one `record(sessionID, admitted, action, legacy)` per action in order; with no action and `legacy`, enqueue `record(..., null, legacy)` once as today.

- [ ] **Step 4: Run the affected tier**

Run: `node --test tests/plugin/pr-advice.test.js tests/plugin/session-titles.test.js tests/plugin/plugin.test.js tests/plugin/session-facts.test.js tests/plugin/agy-acp.test.js`
Expected: PASS, 0 fail.

- [ ] **Step 5: Commit**

```bash
git add src/session-titles.js tests/plugin/session-titles.test.js
git commit -m "feat: record each delivery action of an && chain"
```

### Task 3: State the rule for agents

**Files:**
- Modify: `skills/vibe-pull-requests/references/procedure.md`
- Modify: `docs/superpowers/specs/2026-12-15-planless-title-sync-design.md`
- Test: `tests/skills/pull-request-skill.test.js`

- [ ] **Step 1: Write the failing test**

```js
test("the procedure tells agents how to run delivery commands so Title Sync records them", async () => {
  const flat = (await read("references/procedure.md")).replace(/\s+/g, " ")
  for (const phrase of ["`git push`, `gh pr create` and `gh pr merge`", "joined only by `&&`", "Title Sync"])
    assert.ok(flat.includes(phrase), phrase)
})
```

- [ ] **Step 2: Run it and see it fail**

Run: `node --test tests/skills/pull-request-skill.test.js`
Expected: FAIL on the first phrase.

- [ ] **Step 3: Add the line**

At the end of "## Lifecycle" in `procedure.md`, add a sixth item: "**Run delivery commands plainly.** Run `git push`, `gh pr create` and `gh pr merge` on their own or joined only by `&&`, with no `;`, `||`, pipes, redirects or `cd`, so Title Sync can record them." In the planless design, after "Reject previews, help, undo, failed or background launches, all compound commands and repository overrides.", add: "(2026-12-18: `&&`-only chains are accepted; see `2026-12-18-title-sync-delivery-chains-design.md`.)"

- [ ] **Step 4: Run the affected tier**

Run: `node --test tests/skills/pull-request-skill.test.js && python3 -B scripts/validate.py`
Expected: PASS; `validation: passed`.

- [ ] **Step 5: Commit**

```bash
git add skills/vibe-pull-requests/references/procedure.md docs/superpowers/specs/2026-12-15-planless-title-sync-design.md tests/skills/pull-request-skill.test.js
git commit -m "docs: tell agents how to run delivery commands for Title Sync"
```
