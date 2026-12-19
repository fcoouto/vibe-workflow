# Pull requests and the primary checkout

The agent that opens or takes over a pull request keeps its title prefix and
draft state in step with its readiness. These rules are guidance; nothing here is
checked or blocked for you.

## Who may merge

Call `vibe_workflow_onboard` with `{"v":1,"op":"inspect","feature":"git_workflow"}`.
This reads only the main checkout. Never use onboarding's worktree preview to decide.
Agents may merge only when `state` is `"on"` and `agent_merge` is `true`.
A missing, off, blocked or not-onboarded result means the user merges.
An explicit request from the user authorizes one merge either way.

When `vibe_workflow_onboard` is not in your tool list, run `<command from your vibe-workflow notes> onboard '<json>'` with the same JSON object.

## Lifecycle

1. **Open as a draft.** Title it `[BLOCKED] <title>` and open it as a draft. Write
   the body from [the template](pull-request-template.md), unless the project has
   its own `.github/pull_request_template.md`, which wins. `[BLOCKED]` is the
   normal state while work, checks or review continue.
2. **Mark ready.** When the current head is ready, change the prefix to `[READY]`
   and mark the pull request ready for review.
3. **Return after a change.** Before pushing to a `[READY]` pull request, and as
   soon as a base change, failed check or new finding makes its evidence stale,
   return it to `[BLOCKED]` and to draft (`gh pr ready --undo`, then retitle).
4. **Supersede.** When other work replaces a pull request, retitle it
   `[SUPERSEDED]`, name the replacement in a closing comment, close it unmerged
   and keep its branch.
5. **The prefix is yours.** Never ask a person to change it. Re-read the title
   before changing it and keep the rest of it. A prefix reports readiness; it is
   never evidence of readiness, and one set by anyone else establishes nothing.
6. **Run delivery commands plainly.** Run `git push`, `gh pr create` and
   `gh pr merge` on their own or joined only by `&&`, with no `;`, `||`, pipes,
   redirects or `cd`. Before them only other `git` or `gh` commands may run, and
   after them only other delivery commands, so Title Sync can record them.

## Readiness

A pull request is ready only when, for its current head and base: every required
check passed (skipped, cancelled, timed-out and absent checks do not count);
when the plan names the CI jobs that run the full suite, each of them counts as
required here, whatever the repository marks as required; when the plan's full gate
is local, a run of the plan's full command, unmodified, through the vibe-workflow
queue on this head with a clean tree, whose passing output you observed, is required;
review findings are resolved or recorded with a reason; and nothing was pushed
since the evidence was gathered. Evidence is output observed on this head, never a
recollection and never a prefix. A rebase, conflict fix, base update or new commit
makes affected evidence stale. Gather full-suite evidence last: run the full gate
only once no review, security check, UI polish or fix round is open for this head.
A round that waits only for the full gate's results does not hold it back. Between
rounds, run the affected tests; a full run followed by more changes is wasted.

Read `ship_check` from `vibe_workflow_onboard` with `{"v":1,"op":"inspect","feature":"security_review"}`.
The Security section is required only when `ship_check` is `true`, which means the security review is on
for this project. Then it must cover the current head, and no blocking finding from the
vibe-security-review ship check may remain open. Add the section even when the
project's own template wins. When `ship_check` is `false`, omit the `Security` section
of the bundled template. Keep any section the project's own template requires, `Security`
included.

When worktree cleanup is on, the leftover files question is settled before `[READY]`:
sort the worktree's leftover files as [worktree cleanup](worktree-cleanup.md) says under
"Before `[READY]`". The pull request stays a `[BLOCKED]` draft until only rebuildable
files are left or the user has answered. This check only reads; nothing is deleted, moved
or archived before the merge is confirmed.

## Merging

- If agents may not merge, stop at `[READY]` and tell the user the pull request
  awaits their merge.
- If agents may merge, merge only a `[READY]` pull request whose evidence is still
  current, then check the result before reporting it.
- Do not pass `--delete-branch` to `gh pr merge` unless the user asks: GitHub's own
  setting deletes merged branches, and remote branches are not yours to delete.
- After a confirmed merge, follow [worktree cleanup](worktree-cleanup.md) when the
  project chose it.

## Finishing a branch

When the git workflow is on, the user already chose during onboarding how finished
work is integrated: push the branch, open a pull request through the lifecycle above,
merge as "Who may merge" says, and clean up only if the project chose it. When the
work is done, follow that and do not offer other ways to integrate it or ask again.
An explicit request from the user in the session still wins.

## The primary checkout

Never touch the primary checkout. Do not edit files, commit, switch, detach,
rename or rebase there; do all task work in a worktree. If it has left `main`, or
something else changed it, tell the user and change nothing.

When the git workflow is on, working in a worktree is the user's
declared choice from onboarding: do not ask for consent to create one.

One exception is the user's decision to keep it current. After an agent
merge, if the primary checkout is clean and on `main`, run `git fetch origin main`
and then `git merge --ff-only origin/main` there. A change to
`.vibe-workflow/settings.json` alone does not make it unclean for this rule. If it
is dirty, diverged, detached or uncertain, or the fast-forward is refused, report
that and change nothing.

Another exception is writing a report into the ignored
`.vibe-workflow/security-reports/` folder, as the vibe-security-review skill's
report storage describes. This does not make the checkout unclean.

The third exception is the ignored `.vibe-workflow/archives/` folder. After a confirmed
merge, leftover files the user chose to archive move there. It is written only by the
archive script that [worktree cleanup](worktree-cleanup.md) names, never by hand. This
does not make the checkout unclean either.
