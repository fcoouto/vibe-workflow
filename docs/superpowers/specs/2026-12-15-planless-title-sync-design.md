# Title Sync without a design or plan

**Status:** Approved 2026-12-16. Phases 1 and 2 only.

## What users see

When Title Sync is enabled, a chat that implements a change gets a progress bar even if
the agent never writes a design or plan. The bar belongs to the original chat, whether
the work comes from that chat, a native child or a delegated CLI. Keep the chat's topic.

| Example | Evidence |
| --- | --- |
| `Connections hardening` | Investigation, discussion or a review with no edits. |
| `▰▰▱▱▱ Connections hardening` | A confirmed project edit. Tests count. |
| `▰▰▰▰▱ WAITING · Connections hardening` | A matching PR exists and the chat is waiting for the user. |
| `▰▰▰▰▰ Connections hardening` | Verified delivery and the existing cleanup conditions are satisfied. |

Keep the existing `WAITING` rules independently of progress. Skip milestones without
evidence. Only a plan with declared files can show halfway progress. A review request,
passing tests, a push or a deleted worktree alone never means delivered.

This extends the [original scope](2026-11-20-session-titles-design.md) to quick fixes.
It preserves the [spec and plan triggers](2026-12-13-title-sync-patch-additions-design.md).

## Approaches

In a targeted sample of 11 unmetered development chats, all 11 had an edit matching a
file in the same step before PR creation. Only seven loaded TDD. Three loaded neither
TDD nor the review skill. This is evidence for choosing a trigger, not a coverage estimate.

- **Skill or worktree activity:** cheap but misses direct edits and can label read-only work.
- **Scan the checkout at every turn end:** sees other people's changes and costs Git
  processes even in discussions. A step snapshot alone can also include a whole rebase.
- **Chosen: match the session's actions to changed paths.** Use already delivered
  events first. Keep a narrow delivery fallback for work that leaves no edit event.
  Prefer a missed update to crediting the wrong chat.

## Phase 1: activate and finish planless work

### Recognize one attributable change

1. Keep the existing artifact path first. Otherwise, for a successful `edit`, `write`
   or `patch`, retain only candidate paths for the issuing session and step. Use actual
   patch results, including edits, additions, deletions and moves. Ignore failed,
   malformed and no-op results. Never parse patch bodies or tool prose.
2. Resolve relative and absolute paths against the emitting checkout. Require a
   repository-relative path inside that checkout. Reject traversal, symlink escapes,
   foreign roots, Git internals, temporary output and tool caches. For deletions,
   validate the nearest existing parent. Include source, tests, configuration and
   ordinary documentation edits. Exclude `.git/`, `.vibe-workflow/`, `.superpowers/`,
   `.impeccable/`, `docs/vibe-workflow/council-sessions/` and the reserved
   `docs/superpowers/{specs,plans}/` trees from fallback activation. Ignore
   Git-ignored untracked files. A temporary plan outside the checkout does nothing;
   a tracked `plan.md` elsewhere counts as documentation, never as a progress target.
3. Intersect candidates with `session.step.ended` files from the same session, step and
   checkout. Match exact normalized paths, not basenames. Consume the batch once.
   Verify correlation keys and hook ordering with host fixtures before relying on
   them. If a step cannot be identified, never join an edit to a later step.
4. On the first match, reuse the root's serial queue, settings and ownership checks.
   Check for a matched staged, unstaged, deleted, renamed or untracked path in Git
   status first. This works even on primary, detached and local-only checkouts.
   For already committed changes require a valid merge-base diff. Neither unrelated
   dirty paths nor failed reads count. Allow one early local verification per root
   turn. If that misses, batch later matches for one final check at turn end. Stop
   collecting activation evidence once bound. Confirmed docs-only work starts at two.

Bound the pending batches by the existing session cap and 128 paths per batch. Drop
excess evidence, never widen a match. Clear on consumption, turn end, move, disable,
deletion or shutdown. Candidates are memory-only.

### Remember the task

Use the existing storage record and queue in `src/session-titles.js`. Permit null
spec and plan only for an explicitly validated `kind: "work"` record. Preserve legacy
records. Save the verified checkout, binding time, progress, branch and any confirmed
PR identity before cleanup. Restore only within the owning project. Keep the visible
title text; use a neutral topic such as `Development` only for an empty/default title.

Show two cells early only after a prior idle boundary with a non-default topic, or
over our own completed meter. Otherwise wait for turn end to avoid racing initial
title generation. Recheck ownership, preference revision and
the current title before writing. Never undo manual prefix removal, even after a
restart. Respect the existing explicit new-spec reset; ordinary edits cannot reset
an active or silenced task. On the same verified checkout and non-default branch,
the first artifact upgrades active work to a standard planned record, preserving
topic, progress and delivery evidence. Without that branch identity, upgrade only
in the binding turn and same checkout. Otherwise a new explicit spec replaces the
task; an unrelated plan does not. After upgrade, use normal artifact rules.

On retirement invalidate queued work and pending batches, including child invocations.
Accept fallback activation again only from new operations in a new root turn. Keep a
silenced record until explicit replacement or session deletion, even after delivery.

### Keep the right PR through cleanup

Reuse `classify`, `record`, `branchOf` and `readFacts`. Only trust a completed,
single foreground delivery command with explicit zero exit. Reject previews, help,
undo, failed or background launches, all compound commands and repository overrides. (2026-12-18: `&&`-only chains are accepted; see
`2026-12-18-title-sync-delivery-chains-design.md`.)
Keep this stricter filter local to Title Sync; the advice classifier alone cannot
prove which part of a compound command ran.
Record a verified non-default branch at push, PR creation, ready or merge time, even
without an upstream. A push can preserve branch evidence but cannot start a meter.

For an unbound chat, successful PR **creation** can start tracking at four cells once
the PR and checkout match. Ready and merge commands alone may concern someone else's
PR. Capture the target before the checkout disappears. Reuse the normal gated PR
lookup, including when it must run from the surviving primary checkout. A single
opaque command that creates, merges and removes everything may leave no usable proof.

Pin the verified base repository and PR number. Verify the head repository and
branch too; ambiguous fork mappings fail closed. For creation, take a single
unambiguous PR URL from the successful result as a hint and verify its number
against the expected repository. Never follow an arbitrary output URL. Otherwise
require an open PR whose head commit matches the commit recorded after this
session's successful push of the checked-out head. Keep that commit until the
next verified push, even if local edits continue. A push to an unclear target
provides no such proof. A prior open PR can resume this way.

Never select the newest closed PR by branch name or infer identity from clocks.
Query by pinned number once known; otherwise look for a unique matching open PR.
For unpinned, already merged work require the exact creation result or a successful
explicitly numbered merge plus matching recorded head, repository and branch.
Apply these checks to live, remembered and last-seen branches. A confirmed branch
change invalidates incompatible evidence. A failed lookup holds progress. Keep
planless proof requirements on upgrade; preserve existing planned-task checks.

Only a verified merge or the existing superseded outcome qualifies for five cells.
When cleanup is required, distinguish a missing worktree from a failed filesystem
read. Never infer delivery from removal alone.

## Phase 2: follow ownership across execution methods

### Settings, child sessions and moves

- Read the checkout's explicit `session_titles` choice first, including `false`.
  Inherit from the primary checkout only when absent. Missing everywhere means off;
  invalid local settings or an unreadable required fallback block updates. Use the
  local reader first and the existing project reader only on `not_onboarded`.
  The onboarding overlay reads both unconditionally, so it is unsuitable here.
  Write no files. Fence queued updates against the local choice and, only while
  inheriting, the primary choice. Recheck the effective source before publication.
- The root's current plugin copy alone updates titles and storage. Resolve native
  parents with the existing bounded walk. Forward confirmed edit and delivery facts
  from another live copy to that owner in process, keyed by project and canonical
  location. Recheck parentage, generations, settings and shared Git directory on
  receipt. Require the source, owner and actual target checkout to permit tracking.
  Never rename a child.
- Keep the working checkout separate from the location of the chat. Resolve an
  explicit shell working directory or a single literal `git -C` for delivery.
  Verify the repository and checkout before recording. Direct native edits outside
  the emitting checkout lack a matching local step; use delivery evidence instead.
  Do not interpret shell `cd` or search sibling worktrees.
- On a move, invalidate old callbacks and restore saved evidence at the next owner
  event. The first verified checkout on the root queue wins. Reject a mixed batch
  with no unique checkout, evidence for competing checkouts and updates without a
  live owner. No cross-process registry, checkout scan or background recovery.

### One contract for delegated CLIs

Integrate at the runner boundary, not by recognizing CLI names, executable strings,
model IDs or chat output. A runner may supply either or both types of evidence:

| Evidence | What the adapter must establish |
| --- | --- |
| File mutation | A completed, successful file operation with its affected paths. |
| Delivery | A successful, attributable delivery action with its target checkout and available branch or PR identity. |

The host supplies the invoking session, unique invocation, validated working directory,
write permission and lifecycle generation. An adapter cannot choose the root session
or grant itself permission. Normalize facts into the same queue and validators as
native work. A resume is a new invocation. Deduplicate repeated updates and native
echoes. Drop late, malformed, read-only or denied evidence. A completed edit remains
valid if a later operation fails. Never infer an edit from permission, dispatch,
successful delegation, a dirty checkout or a model's summary.

For the first adapter, both existing launch paths share `executeAgy` in `index.js`
and the turn listener in `src/agy-acp.js`. Correlate structured tool updates by
invocation and call ID. Require successful completion and unambiguous operation paths;
permission requests alone are not completion. Do not depend on imported child chat
history. Keep provider-specific decoding inside the runner.

Flush the invocation's confirmed path batch into the root queue before releasing
the runner. Use the Phase 1 local verification budget for those exact paths,
without waiting for a host step that may arrive only after the tool returns.
Treat a later snapshot as an echo, never as a second activation. Forward delivery
evidence when observed, before cleanup if possible. Verify actual runner payloads
before enabling each capability: no path means no file evidence; no structured
zero exit means no shell delivery evidence. A pathless completion may use an
earlier validated operation path only with the same invocation and call ID.
A CLI that reports only text or a final success code cannot
activate tracking by itself. It still benefits from subsequent native edits or PR
creation. A future CLI needs only its adapter and contract tests, not a Title Sync
branch or a new setting. No generic CLI framework or second production runner.

## Cost and boundaries

Reuse current subscriptions, queues, settings, storage limits and GitHub gates.
No polling, inference, dependency, per-edit Git command or transcript scan. A local
facts read currently runs three Git commands; share its result within an evaluation.
Resolve cross-checkout ownership only on relevant evidence. Retain no prompts, CLI
output, command text or candidate path lists in storage. Title tracking is best effort;
its failures must not change permissions, tool results, dispatch or cleanup.

Defer shell-only edit inference, alternative default-branch discovery, new first-turn
question handling and unattended external merge reconciliation. Local-only work can
remain at two cells. The builder chooses internal helper names and data structures.

## Acceptance checks

- **Phase 1:** Replay synthetic direct edits, patch-only fixes, absolute paths,
  deletion, docs-only changes, temporary plans and a single-turn create/merge/remove.
  Assert labels, title preservation, restart, upgrade, retirement and opt-out.
  Test unrelated dirty files, rebase snapshots, reverted edits, stale PRs, resumed
  open PRs, invalid paths, failed commands and misleading preview flags.
- **Phase 2:** Exercise inherited and explicit settings, a disabled source, moves,
  late callbacks, same- and cross-checkout children, unrelated repositories and
  conflicting branches. Assert exactly one root writer and no child rename.
- **CLI compatibility:** Run identical fixtures through both current entry points
  and a fake non-ACP runner. Include split updates, duplicate completion, concurrent
  calls, resume, cancellation, read-only, missing paths, stale generation and absent
  snapshots. Prove the fake runner needs no changes to title logic.
- **Cost:** Count Git, GitHub, storage and rename calls. No extra Git or GitHub work
  for read-only chats, failed or unmatched edits, or repeated activation after binding.
  Keep existing planned-task, `WAITING` and cleanup tests green.
