# Two required Linux checks and local macOS verification

## Decision

Keep the same two Ubuntu jobs for pull requests and pushes to `main`. Remove
hosted macOS from `Check`. Keep the full set of tests, validation and export
steps in each Ubuntu job. Move macOS verification to trusted local work and
the release checklist.

## Evidence

In [Check](https://github.com/fcoouto/vibe-workflow/actions/workflows/check.yml)
runs 61–160 (December 9–15, 2026), 90 runs were not cancelled. Of those, 25
had first-attempt problems. GitHub reported that a hosted Mac runner was not
acquired in 20 runs. Seven had a Node test failure; two had both problems.
[Run 160](https://github.com/fcoouto/vibe-workflow/actions/runs/49652887916)
took four attempts.

Both Ubuntu jobs passed on the first attempt for 48 of 49 non-cancelled PR
runs. On those same 48 runs, median time from creation to the last Ubuntu
finish was 4m21s, versus 8m24s to final workflow completion including retries.
The second Ubuntu job added a median 11.5s over Python 3.11 alone. These
are historical comparisons, not promises about future runs.

## Approaches

- **Keep four jobs.** Clean macOS coverage on every PR, but Mac capacity
  failures remain on the merge path. Fixing flaky tests cannot fix that.
- **Keep one Ubuntu job on `main` or add a manual Mac workflow.** One job
  saves compute but makes PR and `main` coverage differ. A manual workflow
  restores clean Mac coverage at the cost of another workflow to maintain.
- **Two Ubuntu jobs everywhere, local Mac verification.** The independent
  reviewer and author agree on this smallest option with the release
  safeguard below. It preserves both Python endpoints and existing Ubuntu
  check names without new conditions, triggers or infrastructure.

## Contract

Change only the OS list in `.github/workflows/check.yml` and correct its
comment. Keep Python `3.11` and `3.x`, Node `24`, the matrix job name,
read-only permissions, pinned actions, checkout credentials disabled,
concurrency and all commands. Preserve both Ubuntu requirements in active
ruleset `28358410`, including GitHub Actions as their source. Remove only
the corresponding macOS requirements after the two Ubuntu jobs pass on
the migration PR and before merging it. This requires a separately
authorized maintainer action. Do not disable the ruleset.

For changes affecting process shutdown, signals, file locking, permissions,
path resolution or worktrees, run the affected tests locally on macOS before
merge. Use Python 3.11 for the Darwin fallback. Before tagging a release,
verify the exact merged commit on a clean Mac checkout with Python 3.11 and
current stable Python 3, using Node 24 for both full runs. Confirm the
Darwin-only shutdown test passes rather than skips on 3.11. Record the SHA,
versions and results in the release PR. Missing or failed proof stops tagging.
This is a maintainer procedure, not an automated release gate.

Local Node defaults to 26 on the assessed machine; Node 24 is also installed.
Selecting Node 24 reduces drift, but a developer machine still differs from
a fresh runner. Mac regressions can reach `main` before release verification.
Never attach a personal Mac as a runner for public PRs or run untrusted PR
code there. Use reviewed, trusted revisions only.

## Follow-up and rollback

Compare first-attempt failures and median elapsed time over the next 20
non-cancelled PR runs. Revisit hosted coverage if a Mac regression escapes
or maintainers cannot produce local release proof. Restore the four-job
workflow first, verify all four jobs on the revert PR and `main`, then
restore the two Mac requirements.

Investigate the onboarding worker failure, refresh fixture cleanup and
wall-clock deadline assertion separately. No retries, test deletions,
profiling infrastructure, runtime changes or release workflow changes.
