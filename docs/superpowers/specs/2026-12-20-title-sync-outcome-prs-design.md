# Title Sync: outcome-verified pull requests and combined progress

## Why

Title Sync keeps a five-cell meter in each session title. It learns about delivery only by parsing the exact text of
`git push`, `gh pr create` and `gh pr merge` commands (`src/pr-advice.js`, the delivery parser around lines 190-226),
and a session follows one task at a time (`entry.task` in `src/session-titles.js`).

Both break often. On 2026-12-20 a merged and cleaned-up PR (#517) left its session short of five cells because every
delivery command used a form the parser rejects:

- `gh pr create --repo <owner>/<repo> ...`: `--repo` is refused for `create`, so no PR number was recorded.
- `git push --force-with-lease=<ref>:<oid> ...`: only the bare `--force-with-lease` is accepted, so the recorded
  pushed commit stayed at the pre-rebase head.
- `gh pr merge 517 --repo <owner>/<repo>`: `--repo` is refused for `merge`, so no merge was recorded.

With no pinned number, `verifiedPR` (`src/session-facts.js`) can only search for an open PR, and after the merge there
is none. Earlier fixes (`&&` chains, safe flags, AGY tool events, CLI runners) each widened the parser. Every new flag
or command form reopens the gap.

Sessions also often deliver more than one PR: the workflow gives each task its own worktree, branch and PR, and a
session may move between worktrees or run subagents that each deliver from their own worktree. Today a new task
replaces the old one and its PR record is lost.

## Goals

- A successful delivery verb counts whatever its flags; the PR itself is proven on GitHub.
- A session follows every PR it delivers, one per branch, including PRs from subagent worktrees.
- The title shows one meter: the combined progress of what the session is delivering, rounded down. The title text
  never shows a PR count; it keeps today's form.
- No more GitHub calls than needed: none when nothing was delivered and nothing is open, and no polling.

## Non-goals

- Changing the meaning of cells 1-4 for a task's own checkout (`cellsFor`).
- Following PRs the session did not deliver, PRs from forks, or PRs in other repositories than the delivering
  checkout's `origin`.
- Changing PR advice notes (`classify` in `src/pr-advice.js`) or the vibe-pull-requests procedure text.

## Anti-goals

- Crediting a PR on evidence older than this work (a reused branch name with an earlier PR).
- A full meter while any followed PR is still open, merged but not cleaned up when cleanup is on, or while a task
  worktree still has code changes with no PR.
- A full meter, and retirement, while a subagent of the session is still running.
- New `gh` calls in sessions that deliver nothing, or a call per PR per turn when one call per repository would do.
- Title flicker: a meter that drops without a new item joining.
- A PR count, or any other new text, in the title.

## Constraints

- Ownership, admission fencing, the per-session queue, the 128-record storage cap and `restore` validation stay as
  they are. Stored records only carry validated fields within bounds.
- Stored records written by the current version must load and keep today's behavior.
- Lightweight Smart Router rule: on-demand reads, reuse existing data, no extra model calls, no polling.
- Chain rules that decide which checkout a delivery belongs to (only `git`/`gh` before a delivery, no context change
  after it) stay.

## Approaches

How Title Sync learns about delivery:

1. **Widen the parser again**: accept `--repo`/`-R`, `--force-with-lease=...` and so on. Smallest change, but the next
   form breaks it again.
2. **Verify the outcome (picked by the user)**: recognise only the verb of a successful delivery command, then prove
   the PR on GitHub by the checkout's repository and branch, the PR's head commit, and its creation time. Flags stop
   mattering.
3. **Agent reports it**: the PR procedure tells the agent to report the PR number. Depends on one more instruction
   being followed, which is how gaps like this start.

What one title shows with several items:

1. The least advanced item.
2. The most recent item (close to today).
3. **Combined progress (picked by the user)**: the most readable. Its cost equals the others: the expensive part is
   reading each PR's state, which every option needs. The user ruled out showing a PR count.

## Design

### 1. Delivery hints

- A shell call that exits 0 and runs `git [-C <dir>] push ...` or `gh pr create|ready|merge ...` is a **delivery
  hint** for the checkout it ran in. Flags are ignored. A `-C` directory, a `--repo`/`-R` value, a positional PR
  number, and the PR URL that `gh pr create` prints (when the hook exposes the output) are kept as hints only.
- At the hint, Title Sync reads that checkout's repository, branch and head commit right away (`deliveryHead`, as
  `recordDelivery` does today), because cleanup may detach or remove the checkout before the turn ends. The hint and
  those facts are saved; nothing is proven yet.
- The existing chain rules and the preview exclusion still apply. `gh pr ready --undo` and `gh pr merge --auto` are
  hints like any other; the PR state read from GitHub decides the meter.
- Hints from a subagent's worktree reach the root session through the existing child-evidence routing. The two
  checks that refuse another checkout today (`receive` and `recordDelivery` in `src/session-titles.js`) accept a
  delivery hint from any checkout of the same repository (equal `commonDir`). Edits from another checkout still never
  move the task's own cells.

### 2. Verifying a pull request

At the next turn end, for each saved hint, look up PRs whose head is that branch, in any state. A PR is **followed**
only when all hold:

- same repository as the checkout's `origin`, not cross-repository, `headRefName` equal to the branch;
- its head commit equals the head commit saved with a hint from this session, or the checkout's current branch head;
- created at or after the item's `bound`, unless its head commit equals a commit this session pushed (then the session
  delivered to an existing PR and it counts). `bound` is the time of the session's first edit or delivery hint in that
  checkout;
- exactly one PR meets the above. Zero or several: follow nothing and record a diagnostic.

Once followed, a PR is pinned by number and keeps its pin through rebases and later pushes, as pins do today; the
commit match applies only when first finding it. A `--repo` or URL hint naming another repository is ignored.

Accepted limit: if another session pushes the same branch and commit, both sessions follow that PR. Each task has its
own worktree and branch in this workflow, so this is rare.

### 3. What counts toward the meter

The session record gains a bounded list of items, at most 8, keyed by repository and branch. An item is one of:

- **A followed PR**, with repository, branch, checkout path, `bound`, last saved head commit, pinned number, last known
  state, cells, and whether it is final.
- **The current task's own checkout** before it has a PR (spec, plan or planless work task, today's `cellsFor` steps
  1-4). Before any PR exists anywhere, it is the only item, so the meter behaves as today.
- **A task checkout with code changes but no PR yet** (cells 2-3 by `cellsFor`: non-docs changes on its branch).

Rules:

- Once at least one PR is followed, a task checkout with no code changes of its own (planning only: docs, or the
  primary checkout) leaves the list. It no longer holds the meter back.
- A task checkout's item becomes its PR's item when a PR on its branch is followed.
- A new spec or plan replaces the current task as today (topic and first meter). Items without a PR from the old task
  leave; followed PRs stay until final.
- A PR closed without merging leaves the list. A later hint on that branch checks it again, so a reopened PR returns.
  A closed `[SUPERSEDED]` PR counts as final, as today.
- A ninth item replaces the oldest final item; with none final, it is not added and a diagnostic is recorded.

### 4. The title

- Each item's cells: 1-4 as today for a task checkout; 4 for an open PR; 5 for a merged PR (or a closed
  `[SUPERSEDED]` one) whose checkout is cleaned up, gone, or the primary checkout, or when cleanup is off.
- Combined meter = floor(sum of item cells / number of items). It reaches 5 only when every item is at 5.
- Each item's cells never go down. The combined meter drops only when an item joins.
- The title text is unchanged: `<meter> [WAITING · ]<topic>`, with the current task's topic. No count is shown.
- The session retires at 5 only when no subagent of it is running (the `activity` children check). A delivery hint
  that arrives after retirement starts a new list rather than being dropped.

### 5. GitHub reads

- At most one `gh` lookup per repository per turn end, covering every non-final item and every new hint in that
  repository. Final items are never read again. No hint and no open item means no call.
- A failed or timed-out read changes nothing and records a diagnostic; the next turn end tries again.
- Cleanup state comes from local checks only (the checkout folder exists, the primary checkout, the cleanup setting).

### 6. Stored records

- `restore` accepts today's records and keeps today's checks for them: a work task's `proof` becomes one followed item
  with its pinned or created number, branch and pushed commit; `remembered`/`seen` lookups and the planless
  `creation` record work as today. The stricter commit and `bound` checks apply only to PRs found from now on.
- The new list is validated field by field with the same bounds as `validProof` and `diagOf`; anything else is
  dropped on load.

## Testing

Each case starts with a failing test:

- `gh pr create --repo ...`, `git push --force-with-lease=<ref>:<oid> origin <branch>`, `gh pr merge <n> --repo ...`:
  the PR is followed and the meter reaches 5 after merge and cleanup (the #517 sequence).
- Merge, worktree removal and move to the primary checkout in one turn: facts saved at the hint still find the PR.
- A reused branch name with an older PR created before `bound` and an unpushed head: not followed. Pushing to an
  existing PR from this session: followed.
- A cross-repository PR, a different `headRefName`, or a head commit the session never saw: not followed.
- Two matching PRs: none followed, diagnostic recorded.
- One merged and cleaned PR (5) and one open (4): meter 4, title text without a count; both done: 5 and retire.
- Planning in the primary checkout while a subagent delivers one PR: the planning item leaves once the PR is
  followed; meter follows the PR alone.
- A task worktree with code changes and no PR, plus a merged PR: meter below 5 until that task's PR is merged.
- Three items at 5, 5 and 2: meter 4; no item's cells ever drop.
- Meter at 5 while a subagent runs: no retirement; its later delivery joins the list.
- A closed unmerged PR leaves the list; a later push on that branch with the PR reopened brings it back.
- A new spec replaces the task: its items without a PR leave, followed PRs stay.
- No hint and no open item: no `gh` call. Two open items in one repository: one `gh` call.
- A failed `gh` read: no change, diagnostic recorded.
- A record written by the current version loads and keeps its meter and today's checks.
- The ninth item replaces the oldest final one, or is refused with a diagnostic.

## Calls made by the designer

These were settled without the user and can be corrected:

- What counts toward the meter (section 3): PRs, plus task worktrees with code changes but no PR; planning-only
  checkouts leave once a PR is followed.
- Pushing to an existing PR from this session counts it, even if the PR predates `bound`.
- A PR closed without merging leaves the list instead of counting as done.
- Pins survive rebases; the commit match applies only when first finding a PR.
- Same-branch, same-commit pushes from another session are an accepted limit.
- Older records keep today's checks.

## Left to the builder

- Field names and the exact shape of the stored list.
- How several branches are looked up in one call (search qualifiers or GraphQL), within the one-call-per-repository
  limit.
- Whether the shell hook exposes `gh pr create` output; if not, the PR URL hint is skipped.
