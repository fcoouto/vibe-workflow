# Title Sync: outcome-verified PRs and combined progress Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Title Sync proves pull requests on GitHub instead of trusting command wording, follows every PR a session
delivers (one per branch), and shows their combined progress in one meter.

**Architecture:** The delivery parser in `src/pr-advice.js` stops refusing flags and only recognises verbs (previews
still excluded). `src/session-facts.js` gains one batched GitHub lookup per repository and a pure PR verifier. A new
`src/session-prs.js` holds the session's followed items. `src/session-titles.js` saves a hint at each successful
delivery, refreshes items at turn end, and shows the combined meter everywhere it composes a title. Items become the
single PR source for new deliveries; a stored work-task `proof` or planless `creation` converts to an item on load.

**Tech Stack:** Node 24 ESM, `node:test`, `gh` CLI (`gh api graphql`), git.

**Spec:** `docs/superpowers/specs/2026-12-20-title-sync-outcome-prs-design.md`

**Tests:**
- Affected tier: each task names its own `node --test --test-timeout=120000 <files>` command (only files that exist
  by then). After Task 3 it is
  `node --test --test-timeout=120000 tests/plugin/pr-advice.test.js tests/plugin/session-facts.test.js tests/plugin/session-prs.test.js tests/plugin/session-titles.test.js tests/plugin/plugin.test.js`.
- Full command (fails fast, cleans up on exit):
  `set -e; out=$(cd "$(mktemp -d)" && pwd -P); trap 'rm -rf "$out"' EXIT; python3 -B scripts/validate.py; python3 -B -m unittest discover -s tests -t .; node --test --test-timeout=120000 "tests/**/*.test.js"; python3 -B scripts/package.py --output "$out/dist"; python3 -B scripts/validate.py --root "$out/dist"`
- Queued local run: `python3 -B scripts/run_queued.py --deadline-minutes 10 -- sh -c '<full command>'`, with each
  single quote inside the full command written as `'\''`.
- Full gate runs: `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` (`.github/workflows/check.yml`),
  once, on the final tree, at delivery (not a task). About 5 minutes on CI, about 3 minutes locally. Node tests stop at
  120 s each (`--test-timeout=120000`); Python tests have no per-test timeout, so the queue's `--deadline-minutes` is
  the only stop for a hung local run.

## Global Constraints

- At most 8 followed items per session. The task's own checkout is not an item, so the meter averages at most 9
  values. A ninth item replaces the oldest final item, otherwise it is refused with a diagnostic.
- At most one `gh` call per repository per turn end; no call when no item needs a read.
- Branch names reach GitHub only as `gh api graphql -f name=value` variables, never inside the query text.
- A new PR is followed only when: same repository, `isCrossRepository === false`, `headRefName` equals the branch, URL is
  `https://github.com/<repo>/pull/<number>`, its `headRefOid` is a commit saved with a hint from this session or the
  checkout's current head, and `createdAt >= bound` unless its `headRefOid` is a commit this session pushed to `origin`
  on that branch; exactly one PR qualifies. Zero gives diagnostic code `none`, several give `ambiguous`.
- A pinned item is refreshed by its number and keeps the pin through rebases; the refresh still requires the same
  repository, branch, URL and `isCrossRepository === false`.
- Cells per item: 4 for an open PR; 5 for a merged PR or a closed PR titled `[SUPERSEDED]...` when its checkout is gone,
  is the primary checkout, or cleanup is off; otherwise 4. A closed unmerged PR clears the pin and leaves the meter.
- Combined meter = `Math.floor(sum / count)` over counted values; 5 only when every counted value is 5.
- The task's own cells (`task.cells`) keep today's meaning and monotonic rule. The shown meter (`entry.shown`) drops only
  on a turn where an item first gets `cells > 0`; otherwise it never drops.
- The title text keeps today's form `<meter> [WAITING · ]<topic>`. No PR count, no new text.
- No session retires while a subagent of it is running.
- Records written by the current version load and keep their meter and checks.
- Ownership, admission fencing, per-session queues, the 128-record storage cap and the chain rules stay as they are.
- `"src/session-prs.js"` goes in `package.json` `files` and in `FILES` in `scripts/manifest.py`, in the same commit.
- "Primary checkout" and `project` below always mean the `project` path returned by `gitWorkflow.inspect()`.

## Execution Strategy

Sequential, inline: `superpowers:executing-plans`. Each task consumes the previous task's interfaces, and Tasks 4-5
both edit `src/session-titles.js`, so nothing overlaps. One fresh whole-branch review at the end, then the full gate.

## Review Focus

1. A branch name with quotes or digits only (`feat/a"b`, `123`, `x$(id)`) must reach GitHub unchanged and never alter
   the query: Task 2 `lookupPRs passes branches as raw variables`.
2. A branch reused after an old merged PR, with a new PR open on it: only the new PR is followed: Task 2
   `choosePR prefers the PR this work made`.
3. A checkout whose `origin` is not GitHub: a delivery saves no hint and makes no `gh` call: Task 4
   `a delivery from a non-GitHub checkout saves no hint`.
4. The task's own PR seen both by a rebase push and a merge must count as one item: Task 4
   `the #517 sequence reaches five cells with one item`.
5. A subagent delivery from a checkout of another repository must be ignored: Task 5
   `a delivery from another repository never joins`.

---

### Task 1: Verb-only delivery parsing

**Files:**
- Modify: `src/pr-advice.js` (`titleActions`, `deliveryOf`)
- Test: `tests/plugin/pr-advice.test.js`

**Interfaces:**
- Produces: `titleActions(command)` returns `null` or an array of
  `{ kind: "push" | "pr_create" | "pr_ready" | "pr_merge", dir?, head?, remote?, dest?, number?, repo? }`.
  `remote` and `dest` (refspec destination) are set for push; `repo` is a lowercased `owner/name` hint from
  `--repo`/`-R` or a PR URL.
- Unchanged: `classify`, chain rules (`GH_SETUP`, only `git`/`gh` before a delivery, nothing else after one),
  `MAX_ACTIONS`.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/pr-advice.test.js`:

```js
test("delivery verbs count whatever their flags", () => {
  assert.deepEqual(titleActions("gh pr create --repo Org/Repo --draft --title 't 12' --body-file f.md"),
    [{ kind: "pr_create", repo: "org/repo" }])
  assert.deepEqual(titleActions("gh pr merge 517 --repo org/repo --merge"), [{ kind: "pr_merge", number: 517, repo: "org/repo" }])
  assert.deepEqual(titleActions("gh pr merge https://github.com/org/repo/pull/9 --squash --admin"),
    [{ kind: "pr_merge", number: 9, repo: "org/repo" }])
  assert.deepEqual(titleActions("gh pr ready 12 -R org/repo"), [{ kind: "pr_ready", number: 12, repo: "org/repo" }])
  assert.deepEqual(titleActions(`git push --force-with-lease=feat/x:${"a".repeat(40)} origin feat/x`),
    [{ kind: "push", remote: "origin", head: "feat/x" }])
  assert.deepEqual(titleActions("git push --force --no-verify upstream HEAD:feat/y"),
    [{ kind: "push", remote: "upstream", head: "HEAD", dest: "feat/y" }])
  assert.deepEqual(titleActions("git -C /w push -u origin feat/x"), [{ kind: "push", dir: "/w", remote: "origin", head: "feat/x" }])
})

test("previews and chains that could move the checkout never count", () => {
  for (const command of ["gh pr merge 5 --dry-run", "gh pr create --help", "git push --dry-run origin feat/x",
    "git push -n origin feat/x", "cd /x && gh pr merge 5", "gh pr merge 5 && git switch main",
    "gh repo set-default x && gh pr merge 5"]) assert.equal(titleActions(command), null, command)
})
```

- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/pr-advice.test.js`. Expected: the first test FAILS.

- [ ] **Step 3: Implement.** In `titleActions`, return `null` when a delivery part is a preview: gh parts by `isPreview`,
  push parts with `--dry-run` or `-n`. Rewrite `deliveryOf(words)`: push keeps `-C <dir>`, skips every word starting
  with `-`, takes positionals `[remote, refspec]`, sets `head` to the refspec's source side and `dest` to its
  destination side when present and different, each only when it matches `/^[\w][\w./-]*$/`. gh skips flags and the
  values of `VALUE_OPTIONS`; `--repo`/`-R` sets `repo` when it matches `/^[\w-]+\/[\w.-]+$/`; `--head`/`-H` sets
  `head` for `create`; the first positional that is a safe positive integer sets `number`, or a
  `https://github.com/<owner>/<repo>/pull/<n>` positional sets `number` and `repo`. Unknown flags never give `null`.

- [ ] **Step 4: Run** `node --test --test-timeout=120000 tests/plugin/pr-advice.test.js tests/plugin/session-titles.test.js`.
  Expected: PASS. Update only assertions that expected a refusal of a now-accepted flag, and list them in the commit
  message.

- [ ] **Step 5: Commit** `git commit -m "fix(titles): count delivery verbs whatever their flags" -- src/pr-advice.js tests/plugin/pr-advice.test.js tests/plugin/session-titles.test.js`

### Task 2: Batched PR lookup and verifier

**Files:**
- Modify: `src/session-facts.js`
- Test: `tests/plugin/session-facts.test.js`

**Interfaces:**
- Produces:
  - `lookupPRs({ repo, branches: string[], numbers: number[], run, cwd }) -> Promise<{ byBranch: Map<string, PR[]>, byNumber: Map<number, PR> }>`,
    `PR = { number, url, state, title, headRefName, headRefOid, isCrossRepository, createdAt }`. Exactly one call:
    `run("gh", ["api", "graphql", "-f", "query=<q>", "-f", "owner=<o>", "-f", "name=<n>", "-f", "h0=<branch0>", ..., "-F", "n0=<number0>", ...], { cwd, timeout: 5000 })`.
    Fields: `bI: pullRequests(headRefName: $hI, first: 10, states: [OPEN, MERGED, CLOSED], orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ...PR fields } }`
    and `pI: pullRequest(number: $nI) { ...PR fields }`. Throws on a failed run, unparsable output, more than 8
    branches plus numbers in total, or a `repo` not matching `validProof`'s pattern.
  - `choosePR(prs: PR[], { repo, branch, oids: string[], pushed: string[], bound: number | null }) -> { pr: { number, state, title } | null, reason: null | "none" | "ambiguous" }`.
    `bound === null` admits only PRs whose head is in `pushed`. Ten nodes returned with no single match gives
    `ambiguous`.
  - `pinnedPR(pr: PR | undefined, { repo, branch }) -> { number, state, title } | null` (the pinned refresh check).

- [ ] **Step 1: Write the failing tests** in `tests/plugin/session-facts.test.js`:
  - `lookupPRs passes branches as raw variables`: branches `["feat/a\"b", "123"]`, numbers `[7]`; args contain
    `"-f", "h0=feat/a\"b"`, `"-f", "h1=123"`, `"-F", "n0=7"`; the query text contains neither branch; one `run` call;
    both maps filled from the fake response.
  - `lookupPRs throws on failure, bad output and more than 8 lookups`.
  - `choosePR follows only a PR this work made`: base PR `{ number: 7, state: "MERGED", headRefName: "feat/x", headRefOid: A,
    isCrossRepository: false, url: "https://github.com/org/repo/pull/7", createdAt: "2026-12-20T10:00:00Z" }`, `bound`
    09:00 that day, `oids: [A]` gives `pr.number === 7`; each of cross-repository, other branch, other repository URL,
    head not in `oids`, `createdAt` before `bound` with `pushed: []` gives `{ pr: null, reason: "none" }`; `createdAt`
    before `bound` with `pushed: [A]` follows it; `bound: null` with `pushed: []` gives `none`.
  - `choosePR prefers the PR this work made`: old merged PR (head B, before `bound`) plus new open PR (head A, after)
    gives the new PR; two qualifying PRs give `ambiguous`; ten non-matching nodes give `ambiguous`.
  - `pinnedPR keeps the pin through a new head but not across branches or forks`.

- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/session-facts.test.js`. Expected: FAIL (not exported).

- [ ] **Step 3: Implement** the three functions in `src/session-facts.js`, reusing `validProof`'s repository pattern
  and `verifiedPR`'s URL check.

- [ ] **Step 4: Run** `node --test --test-timeout=120000 tests/plugin/session-facts.test.js tests/plugin/session-titles.test.js`. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -m "feat(titles): look up a repository's PRs in one call and verify them by outcome" -- src/session-facts.js tests/plugin/session-facts.test.js`

### Task 3: Followed items

**Files:**
- Create: `src/session-prs.js`, `tests/plugin/session-prs.test.js`
- Modify: `package.json` (`files`: `"src/session-prs.js"` after `"src/session-facts.js"`), `scripts/manifest.py`
  (`FILES`: `"src/session-prs.js"` after `"src/session-facts.js"`)

**Interfaces:**
- Produces (pure, no I/O):
  - `MAX_ITEMS = 8`
  - `Item = { repo, branch, top, bound, oids: string[], pushed: string[], number: number | null, state: "OPEN" | "MERGED" | "CLOSED" | null, title: string, cells: 0 | 4 | 5, final: boolean, pending: boolean }`.
    `oids` and `pushed` keep the newest 4, newest last. `pending` means "a hint arrived since the last read".
  - `restoreItems(value) -> Item[]`: rebuilds each item from exactly the fields above (unknown fields dropped); drops
    an item that fails validation (repo/branch patterns from `validProof`, absolute `top`, finite or null `bound`,
    40/64-hex oids, arrays of at most 4, safe positive `number` or null, known `state`, `title` of at most 200
    characters, `cells` in {0, 4, 5}, boolean `final` and `pending`, `final` only with `cells === 5`, `cells > 0` only
    with a `number`), drops later duplicates of a repo+branch key, and keeps the first `MAX_ITEMS`.
  - `addHint(items, { repo, branch, top, oid, at, bound, pushed: boolean }) -> { items, refused: boolean }`: merges into
    the repo+branch item (appends `oid`, appends to `pushed` when `pushed`, updates `top`, keeps the earliest `bound`,
    sets `pending: true`); a new item gets `bound` (or `at` when `bound` is null), `cells: 0`, `final: false`,
    `pending: true`; the cap rule from Global Constraints. Never mutates its input.
  - `needsRead(item) -> boolean`: `item.pending || (item.number !== null && !item.final)`.
  - `applyPR(item, pr, { gone, primary, cleanupOn }) -> Item`: `pending: false`; `pr === null` keeps a pinned item
    unchanged and leaves an unpinned one at `cells: 0`; a closed PR not titled `[SUPERSEDED]...` clears `number`,
    `cells: 0`; otherwise cells per Global Constraints, never 5 to 4 for the same `number`; `final` when cells is 5.
  - `combine(task: { cells, branch: string | null, counted: boolean } | null, items) -> number`: an item on
    `task.branch` folds into the task value with `Math.max` (the task then counts even when `counted` is false); other
    items with `cells > 0` count; returns `Math.floor(sum / count)`, or `task?.cells ?? 1` when nothing counts.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/session-prs.test.js`: `restoreItems keeps only valid items`
  (valid item kept; bad oid, `cells: 3`, `final` with `cells: 4`, `cells: 4` with null `number`, five oids, non-array
  `pushed` dropped; an unknown field is not kept; a duplicate key keeps the first; ten valid -> 8); `addHint merges by
  repo and branch, keeps the earliest bound and never mutates`; `a ninth item replaces the oldest final one or is
  refused`; `needsRead`; `applyPR cells` (open -> 4; merged and `gone` -> 5 final; merged, present, `cleanupOn` -> 4;
  merged with `cleanupOn: false` -> 5; `[SUPERSEDED]` closed with `primary` -> 5; plain closed -> `number: null,
  cells: 0`; `pr: null` on a pinned item keeps it); `combine` (`{cells: 2, counted: true}` with items 5 and 4 -> 3;
  task-branch item 5 folds into task 1 -> 5; values 5, 5, 2 -> 4; `counted: false` with one item 5 -> 5; no items ->
  `task.cells`).

- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/session-prs.test.js`. Expected: FAIL (module not found).

- [ ] **Step 3: Implement** `src/session-prs.js`; add it to `package.json` `files` and `scripts/manifest.py` `FILES`.

- [ ] **Step 4: Run** the full command through the queue (the shipped file list changed). Expected: exit 0.

- [ ] **Step 5: Commit** `git commit -m "feat(titles): keep a bounded list of followed PRs" -- src/session-prs.js tests/plugin/session-prs.test.js package.json scripts/manifest.py`

### Task 4: Hints, turn-end refresh and the shown meter

**Files:**
- Modify: `src/session-titles.js` (`record`, `recordDelivery`, `restore`, `load`, `save`, `bind`, `evaluate`, and the
  four `compose(` call sites)
- Modify: `docs/development.md` (the Title Sync section)
- Test: `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: Task 1 actions; Task 2 `lookupPRs`, `choosePR`, `pinnedPR`, existing `deliveryHead`; Task 3 exports.
- Produces: the stored record gains `items: Item[]` and `shown: number | null` (top level, next to `task`);
  in memory `entry.items` is always an array. `shownCells(entry) -> number` (module-internal) =
  `entry.shown ?? entry.task?.cells ?? 1`.

- [ ] **Step 1: Extend the fake `run` in `host`** so `gh api graphql` answers from `facts.graph`
  (`{ branches: { [branch]: PR[] }, numbers: { [n]: PR } }`), records each call's args and cwd in `calls.graph`, and
  throws when `facts.graphFail` is true.

- [ ] **Step 2: Write the failing tests**, reusing `host`, `pull`, `created`, `success`, `SPEC`, `editWork`:
  - `the #517 sequence reaches five cells with one item`: `cleanup: true`, `project` a separate temp folder; a spec
    task; `gh pr create --repo org/repo --draft` (output `pull.url`); `facts.oid = B` then
    `git push --force-with-lease=feat/x:<A> origin feat/x`; `gh pr merge 7 --repo org/repo --merge`; graph answers PR 7
    merged with head B; `h.root` removed; turn end: title `compose("Fix login flow", 5, false)`, one `calls.graph` call
    from the project folder, and the stored record (if any) never held more than one item.
  - `a delivery from a non-GitHub checkout saves no hint`: `facts.remote = "https://gitlab.com/org/repo.git\n"`; push;
    turn end: `calls.graph` empty, stored `items` `[]`.
  - `reads happen only when needed`: no hint and no item -> no graph call; after one followed open PR and one followed
    merged final PR, the next turn end makes one graph call whose variables name only the open PR's number; a hint
    with no matching PR is read once, then not again until another hint.
  - `a failed graph read changes nothing and retries next turn`: `facts.graphFail = true`; title and items unchanged,
    `entry.diag.errors` has `{ step: "pr", code: <any> }`; next turn end with the read fixed follows the PR.
  - `ambiguous matches follow nothing`: two qualifying PRs -> no item gets a number, diagnostic code `ambiguous`.
  - `close and reopen`: a followed open PR closes -> it leaves the meter; a later push with the PR open again brings it
    back.
  - `repeated turns never inflate the meter`: task own cells 2 plus one open item 4 -> 3; three more turn ends with
    the same facts stay at 3; a late non-docs change does not lower it.
  - `planning in the primary checkout drops out once a PR is followed`: spec task with `project` equal to `h.root`, a
    followed open PR on another branch -> 4; merged -> 5 and retired.
  - `a docs-only worktree drops out once a PR is followed`: task in a worktree with `facts.changed = ["docs/a.md"]`.
  - `a task worktree with code changes keeps the meter below 5`: `facts.changed = ["src/a.js"]`, no PR there, one merged
    followed PR elsewhere -> `Math.floor((2 + 5) / 2) = 3`.
  - `mid-turn titles show the combined meter`: after an item is followed, a plan-progress relabel composes with
    `shownCells`, not `task.cells`.
  - `a stored proof or creation converts to one item`: seed a record with a work task `proof` `{ pinnedNumber: 7 }`
    and no `items`; it loads with one pinned item and reaches 5 after merge; seed a planless `creation` record with
    `createdNumber: 7`; same. A stored spec task with `remembered` and no items keeps today's `gh pr list` lookup.
  - `a new spec keeps followed PRs and drops unfollowed hints`.

- [ ] **Step 3: Run** `node --test --test-timeout=120000 tests/plugin/session-titles.test.js`. Expected: the new tests FAIL.

- [ ] **Step 4: Hints.** In `record`, forward every delivery action to `recordDelivery` for all task kinds (the
  `legacy` branch-remember path stays). In `recordDelivery`, after `deliveryHead`, call `addHint` with
  `{ repo, branch, top, oid, at: Date.now(), bound: target.bound ?? null, pushed }` where `pushed` is true only for a
  push whose `remote` is `origin` (or absent) and whose `dest` is absent or equal to `branch`. Stop writing `proof`
  for new deliveries. A refused hint pushes `{ step: "pr", code: "cap" }` to the diagnostic.

- [ ] **Step 5: Load and save.** `load` sets `entry.items = restoreItems(record.items)` and `entry.shown` (integer 1-5
  or null). A work task `proof` with `pinnedNumber` or `createdNumber` becomes one item with that `number`,
  `cells: 0`, `pending: true`; a proof with only `pushedOid` becomes an unpinned item with `oids` and `pushed` set to
  it and `bound: null`; a planless `creation` converts the same way into an entry with `task: null`. `save` writes
  `items` and `shown`. `restore` accepts `task.cells === 5` (a task waiting for a subagent).

- [ ] **Step 6: Refresh at turn end.** In `evaluate`, when `ended`: items where `needsRead` holds are grouped by `repo`;
  one `lookupPRs` per repository (cwd: an existing item `top`, else `project`, else `target.top`); per item, a pinned
  one uses `pinnedPR(byNumber.get(number), item)`, an unpinned one `choosePR(byBranch.get(branch), { ...item, oids:
  [...item.oids, <current head when top exists>] })`; then `applyPR(item, pr, { gone: <top missing>, primary: item.top
  === project, cleanupOn })`. A `reason` or thrown lookup pushes `{ step: "pr", code }`; a thrown lookup leaves those
  items unchanged. `readFacts` runs with `localOnly: true` when `entry.items` has an item on the task's branch,
  otherwise as today.

- [ ] **Step 7: Shown meter.** Let `own` be today's cells (`Math.max(task.cells, cellsFor(...))`), stored as
  `task.cells`. `counted` is false when an item has `cells > 0`, no item is on the task's branch, and (`task.top ===
  project` or `facts.changed` has no path outside `docs/`). `combined = combine({ cells: own, branch: facts.branch ??
  task.remembered, counted }, entry.items)`. `entry.shown = joined ? combined : Math.max(entry.shown ?? own, combined)`,
  where `joined` means an item went from `cells: 0` to `cells > 0` this turn. The four `compose(` call sites use
  `shownCells(entry)`; retirement and the `cells < 5 && waiting` check use the shown value.

- [ ] **Step 8: Replace a task.** In `bind`, when a new entry replaces one, copy over the old entry's items with
  `cells > 0` and reset `shown` to null.

- [ ] **Step 9: Run** `node --test --test-timeout=120000 tests/plugin/pr-advice.test.js tests/plugin/session-facts.test.js tests/plugin/session-prs.test.js tests/plugin/session-titles.test.js tests/plugin/plugin.test.js`.
  Expected: PASS. Existing tests that asserted a stored `proof` change to the stored item; list each in the commit.

- [ ] **Step 10: Update `docs/development.md`** Title Sync section: verb-only delivery and preview exclusion, the
  verification rules, followed items and the shown meter, one call per repository, record conversion, and the
  accepted same-branch limit.

- [ ] **Step 11: Commit** `git commit -m "feat(titles): verify delivered PRs at turn end and combine their progress" -- src/session-titles.js tests/plugin/session-titles.test.js docs/development.md`

### Task 5: Other checkouts, subagents and late deliveries

**Files:**
- Modify: `src/session-titles.js` (`receive`, `recordDelivery`, the retirement call sites in `evaluate`)
- Test: `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: everything from Task 4. Produces no new exports.

- [ ] **Step 1: Write the failing tests** in `world(t, { folders: ["main", "wt", "wt2"] })`, giving each copy its own
  settings object and each folder its own branch (`wt`: `feat/x`, `wt2`: `feat/y`), with `facts.common` equal for the
  three unless a test says otherwise:
  - `a subagent delivery from its own worktree joins the root's items`: root task bound in `wt`; child shell
    `gh pr create` in `wt2` with a created URL for PR 8 on `feat/y`, graph answers it open; turn end: root `items` has
    `feat/y` with `number: 8`; meter `Math.floor((own + 4) / 2)`.
  - `a delivery from another repository never joins`: `wt2` with a different `common`; `items` stays empty.
  - `edits from another checkout never move the task's own cells`: child `write` of `src/b.js` in `wt2`.
  - `no retirement while a subagent runs`: combined 5 with `facts.active = ["child_1"]`; turn end shows 5 and keeps the
    record; a restart (new `host` on the same storage) loads it; the child's later delivery on `feat/z` joins; once no
    child runs and every item is 5, the session retires.
  - `a delivery after retirement starts a new list`: after retirement and a new turn start, a push and a followed open
    PR on a new branch give meter 4 with the previous topic.

- [ ] **Step 2: Run** `node --test --test-timeout=120000 tests/plugin/session-titles.test.js`. Expected: the new tests FAIL.

- [ ] **Step 3: Other checkouts.** In `receive`, let `evidence.action` through for any task kind and any `top` for
  which `sameRepository(here, top)` holds; paths and spec/plan evidence keep today's rules. In `recordDelivery`,
  replace the `target.top !== top` refusal for actions with `addHint`; `task.cells` is never changed by another
  checkout.

- [ ] **Step 4: Guard retirement.** At each retirement site in `evaluate`, reuse the `busy` value it already computed
  (`busy.children`) and save instead of retiring while it is non-zero.

- [ ] **Step 5: Late deliveries.** In `recordDelivery`, when there is no `task` and no `creation`, create an entry with
  `task: null`, `items` holding the hint, and `topic` = `strip(current title)` (a string of at most 200 characters,
  validated the same way in `load`). `evaluate` treats such an entry like the converted planless entry and composes
  its title from `topic`.

- [ ] **Step 6: Run** `node --test --test-timeout=120000 tests/plugin/pr-advice.test.js tests/plugin/session-facts.test.js tests/plugin/session-prs.test.js tests/plugin/session-titles.test.js tests/plugin/plugin.test.js`. Expected: PASS.

- [ ] **Step 7: Commit** `git commit -m "feat(titles): follow subagent and late deliveries" -- src/session-titles.js tests/plugin/session-titles.test.js`
