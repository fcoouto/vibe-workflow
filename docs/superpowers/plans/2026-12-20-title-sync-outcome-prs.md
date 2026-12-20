# Title Sync: outcome-verified PRs and combined progress Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Title Sync proves pull requests on GitHub instead of trusting command wording, follows every PR a session
delivers (one per branch), and shows their combined progress in one meter.

**Architecture:** The delivery parser in `src/pr-advice.js` stops refusing flags and only recognises verbs.
`src/session-facts.js` gains one batched GitHub lookup per repository and a pure PR verifier. A new
`src/session-prs.js` holds the session's followed items (validation, hints, cells, combined meter).
`src/session-titles.js` saves a hint at each successful delivery, refreshes items at turn end and folds them into
today's task meter.

**Tech Stack:** Node 24 ESM, `node:test`, `gh` CLI (`gh api graphql`), git.

**Spec:** `docs/superpowers/specs/2026-12-20-title-sync-outcome-prs-design.md`

**Tests:**
- Affected tier: `node --test --test-timeout=120000 tests/plugin/pr-advice.test.js tests/plugin/session-facts.test.js tests/plugin/session-prs.test.js tests/plugin/session-titles.test.js tests/plugin/plugin.test.js`
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test --test-timeout=120000 "tests/**/*.test.js" && out=$(mktemp -d) && python3 -B scripts/package.py --output "$out/dist" && python3 -B scripts/validate.py --root "$out/dist"; rm -rf "$out"`
- Full gate runs: `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` (`.github/workflows/check.yml`). About 5 minutes on CI, about 3 minutes locally. Node tests stop at 120 s each (`--test-timeout=120000`); Python tests have no per-test timeout, so the queue's `--deadline-minutes` is the only stop for a hung local run.

## Global Constraints

- At most 8 followed items per session; a ninth replaces the oldest final item, otherwise it is refused with a diagnostic.
- At most one `gh` call per repository per turn end; no call when there is no hint and no non-final item.
- Branch names reach GitHub only as `gh api graphql -f name=value` variables, never inside the query text.
- A PR is followed only when: same repository, `isCrossRepository === false`, `headRefName` equals the branch, its
  `headRefOid` is a head commit saved with a hint from this session or the checkout's current head, and
  `createdAt >= bound` unless its `headRefOid` is a commit this session pushed; exactly one PR qualifies.
- Cells per item: 4 for an open PR; 5 for a merged PR or a closed PR titled `[SUPERSEDED]...` when its checkout is gone,
  is the primary checkout, or cleanup is off; otherwise 4. A closed unmerged PR leaves the meter.
- Combined meter = `Math.floor(sum / count)` over counted items; it reaches 5 only when every counted item is 5.
- The title text keeps today's form `<meter> [WAITING · ]<topic>`. No PR count, no new text.
- No session retires while a subagent of it is running.
- Records written by the current version load and keep today's checks; stricter checks apply only to new items.
- Ownership, admission fencing, per-session queues, the 128-record storage cap and the chain rules stay as they are.
- A new shipped file is listed in both `package.json` `files` and `scripts/manifest.py` in the same change.

## Execution Strategy

Sequential, inline: `superpowers:executing-plans`. Each task consumes the previous task's interfaces, and Tasks 4-5
both edit `src/session-titles.js`, so nothing overlaps. One fresh whole-branch review at the end.

## Review Focus

1. A branch name with quotes, spaces-free odd characters (`feat/a"b`, `123`, `x$(id)`) must reach GitHub unchanged and
   never alter the query: pinned by Task 2's `lookupPRs passes branches as raw variables` test.
2. A branch reused after an old merged PR, with a new PR open on it: only the new PR is followed, the old one never
   counts: pinned by Task 2's `choosePR prefers the PR this work made` test.
3. A checkout whose `origin` is not GitHub (`deliveryHead` returns null): a delivery saves no hint and makes no `gh`
   call: pinned by Task 4's `a delivery from a non-GitHub checkout saves no hint` test.
4. The task's own PR seen both through today's proof path and as an item must count once, not twice: pinned by Task
   4's `the task's own PR counts once` test (the #517 sequence).
5. A subagent delivery from a checkout of another repository (different `commonDir`) must be ignored: pinned by Task
   5's `a delivery from another repository never joins` test.

---

### Task 1: Verb-only delivery parsing

**Files:**
- Modify: `src/pr-advice.js` (`deliveryOf`, around lines 190-226)
- Test: `tests/plugin/pr-advice.test.js`

**Interfaces:**
- Produces: `titleActions(command)` still returns `null` or an array of actions. Each action is
  `{ kind: "push" | "pr_create" | "pr_ready" | "pr_merge", dir?: string, head?: string, number?: number, repo?: string }`.
  `repo` is a lowercased `owner/name` from `--repo`/`-R` or a PR URL; it is a hint only.
- Unchanged: `classify`, `isPreview`, chain rules (`GH_SETUP`, only `git`/`gh` before a delivery, no non-delivery after
  one), `MAX_ACTIONS`.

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
    [{ kind: "push", head: "feat/x" }])
  assert.deepEqual(titleActions("git push --force --no-verify upstream HEAD:feat/y"), [{ kind: "push", head: "HEAD" }])
  assert.deepEqual(titleActions("git -C /w push -u origin feat/x"), [{ kind: "push", dir: "/w", head: "feat/x" }])
})

test("chain rules still refuse what could move the checkout", () => {
  assert.equal(titleActions("cd /x && gh pr merge 5"), null)
  assert.equal(titleActions("gh pr merge 5 && git switch main"), null)
  assert.equal(titleActions("gh repo set-default x && gh pr merge 5"), null)
})
```

- [ ] **Step 2: Run** `node --test tests/plugin/pr-advice.test.js`. Expected: the first test FAILS (`--repo` refused, `null`).

- [ ] **Step 3: Rewrite `deliveryOf(words)`** in `src/pr-advice.js`. Push: keep `-C <dir>`; skip every word starting
  with `-` (a `VALUE_OPTIONS` word also skips its value only for `gh`); the positionals are `[remote, refspec]`; `head`
  is the refspec's source side (text before `:`) when it matches `/^[\w][\w./-]*$/`; `-u`/`--set-upstream` stay
  accepted. gh: skip flags and the values of `VALUE_OPTIONS`; `--repo`/`-R` value sets `repo` when it matches
  `/^[\w-]+\/[\w.-]+$/`; `--head`/`-H` value sets `head` for `create`; the first positional that is a safe positive
  integer sets `number`, or a `https://github.com/<owner>/<repo>/pull/<n>` positional sets `number` and `repo`.
  Unknown flags never return `null`.

- [ ] **Step 4: Run** the affected tier command. Expected: PASS. Existing `pr-advice` and `session-titles` tests that
  asserted a refusal of a now-accepted flag are the only expected changes; update each such assertion to the new
  action and note it in the commit message.

- [ ] **Step 5: Commit** `git commit -m "fix(titles): count delivery verbs whatever their flags" -- src/pr-advice.js tests/plugin/pr-advice.test.js tests/plugin/session-titles.test.js`

### Task 2: Batched PR lookup and verifier

**Files:**
- Modify: `src/session-facts.js`
- Test: `tests/plugin/session-facts.test.js`

**Interfaces:**
- Produces:
  - `lookupPRs({ repo: string, branches: string[], run, cwd: string }) -> Promise<Map<string, PR[]>>` where
    `PR = { number, url, state, title, headRefName, headRefOid, isCrossRepository, createdAt }`. One
    `run("gh", ["api", "graphql", "-f", "query=<query>", "-f", "owner=<o>", "-f", "name=<n>", "-f", "h0=<b0>", ...], { cwd, timeout: 5000 })`.
    Throws on a failed run, unparsable output, more than 8 branches, or a `repo` not matching `validProof`'s pattern.
    Query: one aliased field per branch, `bN: pullRequests(headRefName: $hN, first: 5, states: [OPEN, MERGED, CLOSED], orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number url state title headRefName headRefOid isCrossRepository createdAt } }`.
  - `choosePR(prs: PR[], { repo, branch, oids: string[], pushed: string[], bound: number | null }) -> { number, state, title } | null`
    applying the Global Constraints rule; `bound === null` skips the date check only for PRs whose head is in `pushed`.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/session-facts.test.js`:
  - `lookupPRs passes branches as raw variables`: branches `["feat/a\"b", "123"]`; assert the `gh` args contain
    `"-f", "h0=feat/a\"b"` and `"-f", "h1=123"`, the query text contains neither branch, exactly one `run` call, and the
    returned map has both keys with the fake's nodes.
  - `lookupPRs throws on failure and on more than 8 branches`.
  - `choosePR follows only a PR this work made`: the base PR `{ number: 7, state: "MERGED", headRefName: "feat/x",
    headRefOid: A, isCrossRepository: false, url: "https://github.com/org/repo/pull/7", createdAt: "2026-12-20T10:00:00Z" }`
    with `bound = Date.parse("2026-12-20T09:00:00Z")` and `oids: [A]` gives `{ number: 7, state: "MERGED", title }`;
    each of these gives `null`: cross-repository, other `headRefName`, URL of another repository, `headRefOid` not in
    `oids`, `createdAt` before `bound` with `pushed: []`. `createdAt` before `bound` with `pushed: [A]` follows it.
  - `choosePR prefers the PR this work made`: an old merged PR (head B, before `bound`) and a new open PR (head A,
    after `bound`) on one branch with `oids: [A]` gives the new PR; two qualifying PRs give `null`.

- [ ] **Step 2: Run** `node --test tests/plugin/session-facts.test.js`. Expected: FAIL (`lookupPRs` is not exported).

- [ ] **Step 3: Implement** `lookupPRs` and `choosePR` in `src/session-facts.js`, reusing `validProof`'s repository
  pattern and the URL check from `verifiedPR`.

- [ ] **Step 4: Run** the affected tier command. Expected: PASS.

- [ ] **Step 5: Commit** `git commit -m "feat(titles): look up a repository's PRs in one call and verify them by outcome" -- src/session-facts.js tests/plugin/session-facts.test.js`

### Task 3: Followed items

**Files:**
- Create: `src/session-prs.js`
- Create: `tests/plugin/session-prs.test.js`
- Modify: `package.json` (`files`: add `"src/session-prs.js"` after `"src/session-facts.js"`), `scripts/manifest.py`
  (`RUNTIME` plugin list: add `"src/session-prs.js"` after `"src/session-facts.js"`)

**Interfaces:**
- Produces (all pure, no I/O):
  - `MAX_ITEMS = 8`
  - `Item = { repo, branch, top, bound, oids: string[] (newest last, max 4), pushed: string[] (max 4), number: number | null, state: "OPEN" | "MERGED" | "CLOSED" | null, title: string, cells: number (0 when not followed, else 4 or 5), final: boolean }`
  - `restoreItems(value) -> Item[]`: drops any item failing validation (repo and branch patterns from `validProof`,
    absolute `top`, finite or null `bound`, 40/64-hex oids, safe positive `number` or null, known `state`, `title`
    string of at most 200 characters, `cells` in {0, 4, 5}, boolean `final`), keeps at most `MAX_ITEMS`.
  - `addHint(items, { repo, branch, top, oid, at, pushed: boolean }) -> { items: Item[], added: boolean, refused: boolean }`:
    merges into the item keyed by `repo` and `branch` (appends `oid`, updates `top`, keeps the earliest `bound`); a new
    item gets `bound: at`, `cells: 0`, `final: false`; the cap rule from Global Constraints.
  - `applyPR(item, pr: { number, state, title } | null, { gone, primary, cleanupOn }) -> Item`: sets `number`, `state`,
    `title`, `cells`, `final`; a closed PR whose title does not start with `[SUPERSEDED]` clears `number` and sets
    `cells: 0`; `cells` never drops from 5 to 4 for the same `number`.
  - `combine(task: { cells: number, branch: string | null, counted: boolean } | null, items: Item[]) -> number`: an item
    whose `branch` equals `task.branch` folds into the task value with `Math.max`; other items with `cells > 0` count;
    the task counts only when `counted`; returns `Math.floor(sum / count)`, or `task.cells` when nothing counts.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/session-prs.test.js`: `restoreItems keeps only valid items`
  (one valid item, one with a bad oid, one with `cells: 3`, ten valid items -> 8); `addHint merges by repo and branch and
  keeps the earliest bound`; `a ninth item replaces the oldest final one or is refused`; `applyPR cells` (open -> 4;
  merged with `gone` -> 5; merged with checkout present and `cleanupOn` -> 4; merged with `cleanupOn: false` -> 5;
  `[SUPERSEDED]` closed with `primary` -> 5; plain closed -> `number: null, cells: 0`); `combine` (`{cells: 2,
  counted: true}` with items at 5 and 4 -> 3; task branch item at 5 folds into task cells 1 -> 5; three counted values
  5, 5, 2 -> 4; `counted: false` with one item at 5 -> 5; no items -> `task.cells`).

- [ ] **Step 2: Run** `node --test tests/plugin/session-prs.test.js`. Expected: FAIL (module not found).

- [ ] **Step 3: Implement** `src/session-prs.js` and add it to `package.json` and `scripts/manifest.py`.

- [ ] **Step 4: Run** the full command through the queue (manifest and package list changed):
  `python3 -B '<run_queued.py from the vibe-workflow notes>' --deadline-minutes 10 -- sh -c '<full command>'`.
  Expected: exit 0.

- [ ] **Step 5: Commit** `git commit -m "feat(titles): keep a bounded list of followed PRs" -- src/session-prs.js tests/plugin/session-prs.test.js package.json scripts/manifest.py`

### Task 4: Hints, turn-end refresh and the combined meter

**Files:**
- Modify: `src/session-titles.js` (`recordDelivery`, `load`/`save` record shape, `evaluate`)
- Modify: `docs/development.md` (the Title Sync section)
- Test: `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: `titleActions` actions (Task 1); `lookupPRs`, `choosePR`, `deliveryHead` (Task 2, existing); `restoreItems`,
  `addHint`, `applyPR`, `combine`, `MAX_ITEMS` (Task 3).
- Produces: the stored session record gains `items: Item[]` (top level, next to `task`), restored with `restoreItems`
  and saved with the entry; `entry.items` is always an array in memory.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/session-titles.test.js`, reusing `host`, `pull`, `created`,
  `success`, `SPEC`, `editWork`. Extend the fake `run` so `gh api graphql` answers from `facts.graph` (a map from branch
  to node arrays) and records its args in `calls.graph`.
  - `the task's own PR counts once`: the #517 sequence with `cleanup: true`, `project: tmpdir()`:
    `gh pr create --repo org/repo --draft` (output `pull.url`), `git push --force-with-lease=feat/x:<A> origin feat/x`,
    `gh pr merge 7 --repo org/repo --merge`, `facts.graph = { "feat/x": [{ ...pull, state: "MERGED", createdAt: <after bound> }] }`,
    remove `h.root`, `h.end()`: title is `compose("Fix login flow", 5, false)`.
  - `a merged PR found after its worktree is removed`: hint at push, `h.root` removed before turn end, PR found
    through the saved hint (`calls.graph` cwd is the project checkout).
  - `a delivery from a non-GitHub checkout saves no hint`: `facts.remote = "https://gitlab.com/org/repo.git\n"`; push;
    turn end: `calls.graph` is empty and the stored record has `items: []`.
  - `no hint and no open item makes no gh call; two open items in one repository make one call`.
  - `a failed graph read changes nothing`: `facts.graphFail = true`; the title and stored items are unchanged and
    `entry.diag.errors` has `{ step: "pr" }`.
  - `a record written by the current version keeps its meter`: seed storage with a record that has a work task
    `proof` and no `items`; it loads, `items` is `[]`, and the existing `verifiedPR` path still pins it.
  - `planning in the primary checkout drops out once a PR is followed`: a spec task with `project` equal to `h.root`,
    one followed open PR on another branch from a hint -> meter 4; after merge -> 5 and retire.
  - `a task worktree with code changes keeps the meter below 5`: task checkout with `facts.changed = ["src/a.js"]` and no
    PR, plus one merged followed PR on another branch -> meter `Math.floor((2 + 5) / 2) = 3`.

- [ ] **Step 2: Run** `node --test tests/plugin/session-titles.test.js`. Expected: the new tests FAIL.

- [ ] **Step 3: Save a hint at each delivery.** In `recordDelivery`, after `deliveryHead` succeeds, call `addHint` with
  `{ repo, branch, top, oid, at: Date.now(), pushed: action.kind === "push" }` and keep today's `proof` updates for
  the task's own checkout unchanged. A refused hint records a diagnostic and nothing else.

- [ ] **Step 4: Refresh at turn end.** In `evaluate`, when `ended`, collect items that are not `final` or got a hint
  since the last refresh, group them by `repo`, call `lookupPRs` once per repository (cwd: an existing item `top`, else
  `project ?? target.top`), then per item: when `item.number` is set, take the PR with that number from the lookup
  (pins survive rebases; no `choosePR`); otherwise `choosePR(prs, item)`. Then
  `applyPR(item, pr, { gone, primary, cleanupOn })`, where `gone` is "the item's `top` no longer exists". A thrown
  lookup pushes `{ step: "pr", code }` to the diagnostic and leaves items unchanged.

- [ ] **Step 5: Fold into the meter.** Let `own` be today's cells value (the existing `Math.max(task.cells, cellsFor(...))`).
  Compute `combined = combine({ cells: own, branch: facts.branch ?? task.proof?.branch ?? task.remembered, counted }, entry.items)`,
  where `counted` is false when at least one item has `cells > 0`, the task has no PR of its own, and
  (`task.top === project` or `own < 2`). The new cells are `combined` on a turn where an item first reached
  `cells > 0`, otherwise `Math.max(task.cells, combined)`; store them as `task.cells`.

- [ ] **Step 5b: Replace a task.** In `bind`, when a new spec or plan replaces the current task, drop the items with
  `cells === 0` and keep the rest. Test: `a new spec keeps followed PRs and drops unfollowed hints`.

- [ ] **Step 6: Run** the affected tier command. Expected: PASS, with no change to existing tests except where a
  now-accepted flag changed an expected title (note each in the commit message).

- [ ] **Step 7: Update `docs/development.md`** Title Sync section: verb-only delivery, outcome verification rules,
  followed items and the combined meter, the one-call-per-repository limit, and the accepted same-branch limit.

- [ ] **Step 8: Commit** `git commit -m "feat(titles): verify delivered PRs at turn end and combine their progress" -- src/session-titles.js tests/plugin/session-titles.test.js docs/development.md`

### Task 5: Deliveries from other checkouts, subagents and after retirement

**Files:**
- Modify: `src/session-titles.js` (`receive`, `recordDelivery`, `retire` call site in `evaluate`, `record`)
- Test: `tests/plugin/session-titles.test.js`

**Interfaces:**
- Consumes: everything from Task 4.
- Produces: no new exports.

- [ ] **Step 1: Write the failing tests:**
  - `a subagent delivery from its own worktree joins the root's items`: in `world(t, { folders: ["main", "wt", "wt2"] })`
    with `facts.common` equal for all three, the root's task bound in `wt`, a child shell `gh pr create` in `wt2` with a
    created URL for PR 8 on `feat/y`; turn end: the root's stored `items` has `feat/y` with `number: 8`, and its title
    meter is `Math.floor((task cells + 4) / 2)`.
  - `a delivery from another repository never joins`: same, but `wt2` has a different `common`; `items` stays empty.
  - `edits from another checkout never move the task's own cells`: a child `write` of `src/b.js` in `wt2` leaves the
    task's cells unchanged.
  - `no retirement while a subagent runs`: combined meter 5 with `facts.active = ["child_1"]`; turn end: the title shows
    5 cells and the stored record still has its items; after the child finishes and a later turn ends, the session
    retires.
  - `a delivery after retirement starts a new list`: after retirement, a `git push` hint and a followed open PR on a new
    branch make the title meter 4 with the previous topic, instead of being dropped.

- [ ] **Step 2: Run** `node --test tests/plugin/session-titles.test.js`. Expected: the new tests FAIL.

- [ ] **Step 3: Accept other checkouts for delivery only.** In `receive`, let `evidence.action` through when
  `task.top !== top` as long as `sameRepository(here, top)` holds; paths and spec/plan evidence keep today's rules. In
  `recordDelivery`, when `target.top !== top`, call `addHint` and skip the `proof` update.

- [ ] **Step 4: Guard retirement.** At the `cells === 5` retire call sites in `evaluate`, call
  `activity(sessionID, {})` first and skip retirement while `children` is non-zero; save the entry instead.

- [ ] **Step 5: Restart after retirement.** In `recordDelivery`, a hint for a retired session removes it from
  `retired`, creates an entry with `task: null`, `items` holding the hint and `topic` set to `strip(current title)`;
  `evaluate` treats an entry with items and no task like the planless `creation` entry, using `topic` for the title.
  `load` restores `topic` only as a string of at most 200 characters; otherwise the entry is dropped.

- [ ] **Step 6: Run** the affected tier command. Expected: PASS.

- [ ] **Step 7: Commit** `git commit -m "feat(titles): follow subagent and post-retirement deliveries" -- src/session-titles.js tests/plugin/session-titles.test.js`
