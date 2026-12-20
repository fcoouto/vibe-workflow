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
- A session follows every PR it delivers, one per branch, including PRs from subagent worktrees that already route
  their evidence to the root session.
- The title shows the combined progress of those PRs, rounded down, and says how many there are when there is more
  than one.
- No more GitHub calls than needed: none when nothing was delivered and nothing is open, and no polling.

## Non-goals

- Changing the meaning of cells 1-4 for a task's own checkout (`cellsFor`).
- Following PRs the session did not deliver, PRs from forks, or PRs in other repositories than the delivering
  checkout's `origin`.
- Changing PR advice notes (`classify` in `src/pr-advice.js`) or the vibe-pull-requests procedure text.

## Anti-goals

- Crediting a PR this session did not make (a reused branch name, another session's PR on the same branch).
- A full meter while any followed PR is still open, or merged but not cleaned up when cleanup is on.
- New `gh` calls in sessions that deliver nothing, or a call per PR per turn when one call per repository would do.
- Title flicker: a meter that drops without a new PR joining.

## Constraints

- Ownership, admission fencing, the per-session queue, the 128-record storage cap and `restore` validation stay as
  they are. Stored records only carry validated fields within bounds.
- Stored records written by the current version must load and keep working (one followed PR).
- Lightweight Smart Router rule: on-demand reads, reuse existing data, no extra model calls, no polling.
- Chain rules that decide which checkout a delivery belongs to (only `git`/`gh` before a delivery, no context change
  after it) stay: the branch is still read from that checkout.

## Approaches

How Title Sync learns about delivery:

1. **Widen the parser again**: accept `--repo`/`-R`, `--force-with-lease=...` and so on. Smallest change, but the next
   form breaks it again.
2. **Verify the outcome (picked)**: recognise only the verb of a successful delivery command, then prove the PR on
   GitHub by the checkout's repository and branch, the PR's head commit, and its creation time. Flags stop mattering.
3. **Agent reports it**: the PR procedure tells the agent to report the PR number. Depends on one more instruction
   being followed, which is how gaps like this start.

What one title shows with several PRs:

1. Least advanced PR, with a count.
2. Most recent PR (close to today).
3. **Combined progress (picked)**: the user found it the most readable. Its cost equals the others: the expensive
   part is reading each PR's state, which every option needs.

## Design

### 1. Delivery hints

- A shell call that exits 0 and runs `git [-C <dir>] push ...` or `gh pr create|ready|merge ...` is a **delivery
  hint** for the checkout it ran in. Flags are ignored. Values that help verification are kept as hints only: a `-C`
  directory, a `--repo`/`-R` value, a positional PR number, and the PR URL that `gh pr create` prints when the hook
  exposes the output.
- A hint proves nothing on its own. It only marks that checkout's branch for verification at the next turn end.
- The existing chain rules and the preview (`--dry-run`-style) exclusion still apply. `gh pr ready --undo` and
  `gh pr merge --auto` are hints like any other; the PR state read from GitHub decides the meter.

### 2. Verifying a pull request

At turn end, for each checkout with a new hint, read its repository and branch (`deliveryHead`) and look up PRs whose
head is that branch, in any state. A PR is **followed** only when all hold:

- same repository as the checkout's `origin`, not cross-repository, `headRefName` equal to the branch;
- created at or after the session's binding time for that work (`bound`), so a PR opened before this work on a reused
  branch name never counts;
- its head commit is one this checkout had: equal to the local branch head while the checkout exists, or, once the
  checkout is gone, equal to the last head commit Title Sync recorded for that branch;
- exactly one PR meets the above. Zero or several: follow nothing and record a diagnostic.

A followed PR is pinned by number. A `--repo` or URL hint that names another repository is ignored.

### 3. Followed PRs per session

- The session record gains a bounded list of followed items, at most 8, keyed by repository and branch. Each item
  holds: repository, branch, checkout path, binding time, last recorded head commit, pinned number, last known state,
  its cells, and whether it is final (merged or closed, and cleaned up when cleanup is on).
- The task's own checkout (spec, plan or planless work task) is always one item, with today's `cellsFor` steps 1-4.
  Another branch joins only once a PR on it is followed.
- A branch reached through a subagent's worktree joins through the existing routing of child evidence to the root
  session.
- A ninth item replaces the oldest final item; with none final, it is not added and a diagnostic is recorded.

### 4. The title

- Each item's cells: 1-4 as today for the task's checkout before its PR; 4 for an open PR; 5 for a merged PR (or a
  closed `[SUPERSEDED]` one) whose checkout is cleaned up, gone, or the primary checkout, or when cleanup is off.
- Combined meter = floor(sum of item cells / number of items). It reaches 5 only when every item is at 5.
- Each item's cells never go down. The combined meter drops only when an item joins.
- With more than one item the title reads `<cells> [WAITING · ]<N> PRs · <topic>`. `PREFIX`, `strip` and ownership
  checks accept the count so a topic is never lost; a single item keeps today's form.
- When the combined meter reaches 5 the session retires as today.

### 5. GitHub reads

- At most one `gh` lookup per repository per turn end that covers every non-final item and every new hint in that
  repository (for example one `gh pr list` or `gh api graphql` query for several branches). Final items are never
  read again. No hint and no open item means no call.
- A failed or timed-out read changes nothing and records a diagnostic; the next turn end tries again.
- Cleanup state comes from local checks only (the checkout folder exists, the primary checkout, the cleanup setting).

### 6. Stored records

- `restore` accepts today's records: a work task's `proof` becomes one followed item with the same pinned number,
  branch and pushed commit. The planless `creation` record works the same way.
- The new list is validated field by field with the same bounds as `validProof` and `diagOf`; anything else is
  dropped on load.

## Testing

Each case starts with a failing test:

- `gh pr create --repo ...`, `git push --force-with-lease=<ref>:<oid> origin <branch>`, `gh pr merge <n> --repo ...`:
  the PR is followed and the meter reaches 5 after merge and cleanup (the #517 sequence).
- A merged PR found after its worktree is removed and the session moved to the primary checkout.
- A reused branch name with an older PR created before `bound`: not followed.
- A cross-repository PR, a different `headRefName`, or a head commit the checkout never had: not followed.
- Two matching PRs: none followed, diagnostic recorded.
- Two items, one merged and cleaned (5) and one open (4): `⚫︎⚫︎⚫︎⚫︎⚪︎ 2 PRs · <topic>`; both done: 5 and retire.
- Three items at 5, 5 and 1: meter 3; no item's cells ever drop.
- A subagent delivery in its own worktree joins the root session's list.
- No hint and no open item: no `gh` call. Two open items in one repository: one `gh` call.
- A failed `gh` read: no change, diagnostic recorded.
- A record written by the current version loads as one item and keeps its meter.
- The ninth item replaces the oldest final one, or is refused with a diagnostic.

## Left to the builder

- Field names and the exact shape of the stored list.
- How several branches are looked up in one call (search qualifiers or GraphQL), within the one-call-per-repository
  limit.
- Whether the shell hook exposes `gh pr create` output; if not, the PR URL hint is skipped.
