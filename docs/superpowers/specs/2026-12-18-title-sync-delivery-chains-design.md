# Title Sync: record delivery commands in `&&` chains

## Why

Title Sync moves a planless task past two cells only on proof of a push, a PR creation or
a merge. Today that proof is taken only from a shell call that is exactly one delivery
command with listed flags (`titleAction` in `src/pr-advice.js`). Agents routinely chain
commands and use common flags, so real deliveries go unrecorded and the meter stays at
`2/5` with no signal. Observed on 2026-12-17: PR #495 was pushed, created and merged
in chained calls and its chat stayed at two cells; another session's lone
`gh pr merge --match-head-commit <sha>` was rejected for its flag. Nothing tells the agent
about the rule.

## Goal

A delivery command counts when it ran in a call whose success proves it ran and succeeded,
and agents are told how to run delivery commands so they count.

## Non-goals and anti-goals

- No PR lookup by branch name without command proof; the planless design forbids it
  (it could credit someone else's PR).
- No change to what a proof must contain or how the PR is verified (`validProof`,
  `verifiedPR`, `recordDelivery`).
- Not retroactive: chats already stuck stay stuck.
- Anti-goal: crediting a command that might not have run, or that acted on another
  folder or repository.

## Approaches

1. **Accept `&&` chains, widen safe flags, state the rule (chosen by the user).** A call
   whose parts are all joined by `&&` and that exits 0 proves every part ran and exited
   0, so the reason for rejecting compound commands does not apply to it. Reverses one
   line of `2026-12-15-planless-title-sync-design.md` ("Reject ... all compound
   commands") for `&&` only.
2. **Keep strict matching, only state the rule.** Smallest change, but relies on agent
   compliance; a lone command with a common flag still fails.
3. **Branch lookup at turn end.** Rejected: forbidden by the planless design.

## Design

- **Chains.** `titleAction` accepts a command made of simple commands joined only by
  `&&`. Any `;`, `||`, `|`, `&`, newline, subshell, grouping, redirect or substitution
  still rejects the whole call (unchanged strict parsing per part). Every delivery part
  in the chain is returned in order; the other parts are ignored.
- **Parts that change context reject the chain:** `cd`, `pushd`, `popd`, `export`,
  `unset`, `set`, `source`, `.`, `eval`, `exec`, `alias`, and any part that starts with a
  variable assignment. They could change which folder, repository or `gh` target a later
  delivery part acts on.
- **Recording.** The shell hook records each returned action in order through the
  existing path (`record` → `recordDelivery`), with the same exit, foreground and
  working-directory checks as today. `pr_create` keeps taking its number from the result
  only when the output holds exactly one URL (`createdPull`), so a noisy chain fails
  closed.
- **Flags.** `git push`: add `-q` and `--quiet`. `gh pr merge`: add `--match-head-commit
  <sha>` (40 or 64 hex), and `--subject`/`-t`, `--body`/`-b`, `--body-file`/`-F` with a
  value. `--auto`, `--admin`, `--repo`/`-R` stay rejected.
- **The rule, stated.** `skills/vibe-pull-requests/references/procedure.md` gets one line:
  run `git push`, `gh pr create` and `gh pr merge` on their own or joined only by `&&`,
  with no `;`, pipes, redirects or `cd`, so Title Sync can record them.
- **Docs.** Add a dated note to the planless design's compound-command line pointing here.

## Tests (builder's choice of shape)

`&&` chains with push, create and merge recorded in order; each rejected operator and
context-changing part; the new flags accepted, `--auto`/`--admin`/`--repo` and a
malformed `--match-head-commit` rejected; a failed chain records nothing; a chain whose
output has two URLs records no created number.

## Left to the builder

Helper names, how `titleAction` returns several actions (array or a new function), and
test layout.
