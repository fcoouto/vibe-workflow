# Development

This branch contains only the OpenCode advisory selector. Python 3.11+ standard
library and JavaScript ES modules are sufficient; no install or build step exists.

Work on task branches in separate worktrees. Preserve local changes, credentials,
native configuration and other plugins. Do not install, activate, publish or run
inference without authorization covering that action.

Write behavior tests before nontrivial changes. Validate, commit, then run:

```sh
python3 -B -m unittest discover -s tests -t .
node --test --test-timeout=120000 "tests/**/*.test.js"
python3 -B scripts/validate.py
python3 -B scripts/package.py --output dist
python3 -B scripts/validate.py --root dist
```

Run Python tests with `-t .`: without it the suite refuses to load. The quoted Node glob needs
Node 22 or newer (Node expands it; older versions cannot). Use a new output path for each
export. For a live check of plugin behavior, run
`python3 -B scripts/live_check.py --prompt "..." [--settings '<settings JSON>']`: it loads this
checkout's package into a throwaway clone, runs one API-created session through `opencode api`
(inference on the default model), prints the tool calls, `vibe-workflow:` notes, replies and
title as JSON, and removes the session and clone afterwards (`--keep` keeps them). It is never
exported. `--origin` sets the clone's remote for `gh` lookups; use a throwaway or local URL, because
the session's agent could fetch from or push to it.

`python3 -B scripts/live_check.py --injection` proves agents still receive the injected notes. In a
throwaway clone with Smart Router and Creative Tim on, it asks each model in `tests/tooling/opencode-verified.json` to quote
the subagent tool's `model` and the skill tool's `id` parameter descriptions, and the primary-checkout note on the edit
tool's description (the clone is a primary checkout with git workflow on), one first-call prompt with no tools, through
`opencode run --standalone` with a private, empty config directory (so an installed copy of the
plugin cannot load) and `PWD` set to the clone (OpenCode takes its directory from `PWD`, not the
process's working directory), with every `OPENCODE*` variable removed (they can point at another
config or the caller's session). The record holds exactly one model per authorized path (`AUTHORIZED` in `scripts/live_check.py`:
`claude-agent`; the user dropped `openai` for this release on 2026-12-17 while its ChatGPT usage quota is exhausted, to be
restored after the release; the user dropped `opencode-go` on the same date, after its sign-in lapsed and model
discovery timed out waiting for it); a record with another provider, a missing
path or two models on one path is refused before any prompt. Before running, the check starts a private
loopback server, waits for every authorized subscription catalog, then reads `/api/model` on that same server
(no model call). Closing the stdio lease stops only that server. A recorded model that is
still listed is used as is; one still listed but filtered out (disabled, deprecated, no tool use) stops
the check without a pick. An unreadable or empty list stops it as `models_unavailable`. The check
refuses to run unless `config/routes.json` lists each path once, every rule is billed as
`included_subscription`, and every `AUTHORIZED` path is present. Other routes in that file (such as
`google-ai-plan`, `openai`, `opencode-go` and `agy-client`) are accepted but never probed, so a new route never extends the authorization. One that is gone is replaced
by one level-1 Smart Router pick on its path, reported with its paid-overflow status
(the pick sees only that plan's models; scores and account facts come from the user's state folder); a pick that fails, lands on
another path or is not listed is reported as `could_not_select`, nothing runs and nothing is recorded.
The user pre-authorized that pick (council `51429ec7c824_router-engine-required`). Picks are sticky: the
record keeps the models used, so a weekly price change never swaps a working model. Each run's session is deleted afterwards
(`--archived` only hides it). A nonzero exit still supplies session IDs for ownership-checked cleanup.
Provider errors report `run_error` or `quota_exhausted`, distinct from a missing note.
A model passes only when its reply contains all four description notes verbatim, the primary-checkout note from
its start through its last sentence (so a clipped description fails), and it
made no tool call. With git workflow also on, one more prompt on the `claude-agent` path's model
runs exactly one `git switch -c vibe-injection-probe` in the clone, a primary checkout. It passes only when
that is the session's single tool call, the `vibe-workflow:` primary-checkout note is in that call's result
(the hook delivered it), and the model's reply quotes it (the model saw it). That run has a config folder of its
own with two OpenCode V2 permission rules (`SHELL_PERMISSIONS`): deny every action, then allow that one exact
`shell` command (the last matching rule wins), so a command or tool call the rules see is refused before it
runs. The note probes keep the empty config and no rules, because denying tools might hide the subagent tool's
schema, which they read. The rules reduce what a misbehaving model can do; they do not guarantee it, and the
check does not rely on them. The shell rule matches what OpenCode's command scanner extracts, not the whole
input (a review of 2.3.2 found it skips shell declarations), and OpenCode still loads configuration outside the
private folder (ancestor directories of the clone and managed policies), which this check does not control. The
repository ships no OpenCode config or agent rules, so the clone adds none. What guarantees the single command is
the check afterwards: exactly one tool call whose command is exactly the allowed one. Observed live (OpenCode 2.3.2, 22 November
2026, `claude-agent/haiku`, asked to run the allowed command and then `ls`): the allowed command ran with the
note, and `ls` failed with a permission error. Session deletion stays best effort: each run deletes its own
session by ID, and one that cannot be deleted is reported in its result as `session_left`, never swept. The clone runs no Git hooks
(`core.hooksPath=/dev/null`) and every Git call drops inherited `GIT_*` variables. It proves the `execute.after` hook still appends notes to tool results (the PR and skill-load
notes use the same path); it does not cover the skill-load notes themselves, because the isolated config
has no superpowers skills. The description probe verifies delivery, not whether an agent selects or follows a skill on a UI task.
`opencode run --format json` (2.3.2) prints one event per line: the reply is
the top-level `text` events, a tool call is one `tool_use` event, and text nested in a tool result is not
the reply. Only when every model and the probe pass does it write the models used, the installed OpenCode version and
today's date into the record; commit that change. `tests/tooling/test_opencode_version.py` fails whenever
the newest installed OpenCode differs from the recorded version, so the suite turns red right after an
OpenCode update. "Installed" means the `opencode` on `PATH` and, on macOS, the CLIs OpenCode Desktop
bundles under `~/Library/Application Support/rune-opencode.*/cli/*/opencode-cli`; an older CLI often
stays on `PATH` after Desktop updates. The live check runs every `opencode` call with that newest binary. The user pre-authorized agents to run `--injection` without asking when that test
fails or a plan changes the injected notes (`AGENTS.md`); other live checks still need explicit
authorization. If it fails, stop and tell the user. Keep each Python module within 1000 lines.
There is no linter, type checker or package manager here. CI is two workflows. `check.yml` runs
the gates above, read-only, on every pull request and push to `main`. Both jobs use Ubuntu
and Node 24, one with Python 3.11 and one with the latest stable 3.x.
`release.yml` publishes version tags (see "Release to npm").
The npm packaging test needs the npm CLI.
Test native readers only with synthetic transports and isolated private homes.
Report deterministic package checks separately from observed native execution.
Nontrivial changes require independent behavior/security review before acceptance.

`scripts/manifest.py` owns the complete runtime export list.
`docs/dependencies.md` records the extraction boundary and original source.
The extraction plan and design retain the task's explicit local-only delivery
and authorization. Its original workflow policy remains pinned for that task;
removing old product instructions does not waive its completion gates.

## Local macOS checks

Before merging changes to process shutdown, signals, file locking, permissions, path
resolution or worktrees, run the affected tests on macOS. Test only reviewed, trusted
commits, including their scripts and tests. Never connect a personal Mac as a runner
for public pull requests.

Use a clean checkout pinned to the reviewed SHA, not a moving branch. For example,
`git -c core.hooksPath=/dev/null worktree add --detach <new-directory> <reviewed-sha>`.
In that checkout, confirm `git rev-parse HEAD` matches the reviewed SHA and
`git status --porcelain` prints nothing before running tests.

Check the Darwin shutdown fallback with Python 3.11. Require `ok`, not `skipped`:
newer interpreters with `os.waitid` bypass this code.

```sh
python3.11 -B -m unittest -v tests.runtime.test_readers.ReaderTest.test_normal_shutdown_does_not_signal_an_exited_child_without_waitid
```

For each full macOS run, select Node 24 and the intended Python as `python3` on `PATH`
so child processes use the same versions. Check both versions before starting. The
queue serializes local runs and each run gets a fresh export path.

```sh
python3 --version
node --version
python3 -B scripts/run_queued.py --deadline-minutes 60 -- sh -ec '
  python3 -B scripts/validate.py
  python3 -B -m unittest discover -s tests -t .
  node --test --test-timeout=120000 "tests/**/*.test.js"
  out=$(mktemp -d)
  cleanup() { rm -rf -- "$out"; }
  trap cleanup EXIT
  dist=$(cd "$out" && pwd -P)/dist
  python3 -B scripts/package.py --output "$dist"
  python3 -B scripts/validate.py --root "$dist"
'
```

## Release to npm

The package publishes publicly to npmjs.com as `@fcoouto/vibe-workflow`: npm refused the bare name as too close to
the existing `vibeworkflow`. The plugin id stays `vibe-workflow`; `publishConfig` sets public access, which a
scoped package needs. `package.json` `files` lists every shipped file
exactly, so local notes or caches inside a shipped folder never reach the archive.

Releases start from a version tag and keep npm and GitHub in step. `.github/workflows/release.yml`
runs on a pushed tag such as `0.16.0`, in three jobs:

- **check** (no publishing rights): refuses a tag that differs from `package.json`'s version, a version
  already on npm, or a registry it cannot read; runs `scripts/validate.py` and the package tests; packs
  the archive, validates its inventory, records its SHA-256, and builds the export zip.
- **publish** (the only job with npm rights, in the `npm` environment, and it runs no repository code):
  verifies the archive's SHA-256, name and version, then publishes it with npm trusted publishing
  (OIDC). No npm token is stored; npm adds a provenance statement for the commit. A tag with a `-` (a
  prerelease) publishes under `next`; a version with build metadata (`+`) is refused.
- **github-release**: only after npm accepted the version, checks that the tag still points at the built
  commit, then creates the GitHub release with generated notes and the zip. A release that is already
  published, with the right prerelease flag and this exact zip (by SHA-256), is left alone; anything else
  stops the job. Edit the notes afterwards.

1. Set the version in `package.json` in the release pull request, so the reviewed commit is the one
   published, and merge it.
2. Verify the exact merge commit in a clean macOS checkout. This step is manual:
   without a fresh hosted Mac runner, macOS regressions can reach `main`. Follow
   [Local macOS checks](#local-macos-checks): rerun the verbose Darwin test and
   require `ok`, then run the full suite twice with Node 24, first with Python 3.11
   and then with the latest stable 3.x. Comment on the merged PR with the commit
   SHA, versions, Darwin result and both full results. Do not tag if any evidence
   is missing, for a different commit, or shows a failure.
3. Tag the verified merge commit with that version and push the tag:
   `git tag 0.16.0 <merge commit> && git push origin 0.16.0`.
4. Watch the "Release" run in the Actions tab. To retry, use "Re-run failed jobs" on that run; a tag
   that was published must never be moved or reused.

Who can release: anyone who can push a version tag. npm trusts the repository, the workflow file and
the environment, not the tag itself, so the repository's settings carry the rest of the guarantee:

- The `npm` environment allows deployments only from tags matching `[0-9]*.[0-9]*.[0-9]*`, so a
  modified `release.yml` run from a branch cannot use it.
- A tag ruleset ("Protect release tags") blocks moving or deleting those tags.
- Only maintainers have write access. Granting write access to someone grants release power.

One-time setup on npmjs.com, by a maintainer: package Settings, Trusted publishing, GitHub Actions, with
user `fcoouto`, repository `vibe-workflow`, workflow `release.yml`, environment `npm`, and direct
`npm publish` allowed. npm validates the link on its first publish, which must happen within 2 days of
adding it. Then set Publishing access to "Require two-factor authentication and disallow tokens".

Publishing by hand is the fallback only, for example while the workflow is unavailable. Publish from a
clean checkout of the version tag, then create its GitHub release:

```sh
mkdir -p build/npm && rm -rf build/npm/package
archive="./build/npm/$(npm pack --silent --ignore-scripts --pack-destination ./build/npm)"
tar -xzf "$archive" -C build/npm
python3 -B scripts/validate.py --root build/npm/package
npm publish "$archive" --tag latest --dry-run
```

Continue only if the dry run says `Publishing to https://registry.npmjs.org/` and `public access`; a scope
registry setting such as `@fcoouto:registry` could otherwise send it elsewhere. Then sign in with
`npm login --registry=https://registry.npmjs.org/` and run `npm publish "$archive" --tag latest`. For a
prerelease (a version with `-`), use `--tag next` in both commands. A published version
can never be reused.

## The pull request hook: what is known

Read from the installed OpenCode's own code (2.2.6) and its database, not from a
live run of the hook:

- `execute.before` and `execute.after` run in one pipeline, for every tool call the
  session makes. Shell commands can arrive rewritten by rtk's own `execute.before`
  hook (for example `rtk gh pr ...`), so the classifier accepts an `rtk ` prefix.
- `execute.after` receives `{ tool, sessionID, agent, messageID, id, input, status,
  result }`. `input` is the input after earlier hooks, so commands arrive as
  `rtk gh pr ...` and `rtk git ...`.
- For the shell tool `result` is `{ content, output?, metadata }`, where `content`
  is an array of `{ type: "text", text }` parts and `metadata` is
  `{ status, truncated, exit }`. A failing command still has `status: "completed"`
  with a nonzero `exit`.
- The model is given `content` unchanged when it is a non-empty array or a string,
  and the stringified `output` only when `content` is empty. A note therefore has to
  go into `content`; text added to `output` is never shown. (Found when the first
  live `gh pr create` produced no note: the handler had appended to `output`.)

Observed live (OpenCode 2.2.6, 19 November 2026, plugin at `77274f2`): after the
fix, a note reaches the model after `gh pr edit <n> --title "[READY] ..."` (case 3),
after `git push` once a pull request was created or readied in the session (case 2)
and after `gh pr create` (case 1). Case 4 (`gh pr merge`) shares the same append path
but has not been observed. Case 5 (checkout in the primary) is observed on every
`--injection` run: the shell probe's `git switch -c` returned the note (OpenCode 2.3.2,
22 November 2026). Other OpenCode
versions are unverified. To repeat the check, run one matching command and look for
a `vibe-workflow:` line in its result.

The same hook also sees `skill` tool calls. Observed live (OpenCode 2.3.2, 20 November
2026, package exported from `3f52aff`, loaded project-locally in a throwaway clone with
git workflow on and agents merging): when an API-created session loaded
`finishing-a-development-branch`, the onboarding-decision note was in that tool result,
and the agent did not present the integration menu; it said it would push, open a
[BLOCKED] draft, mark it [READY], merge it and keep the worktree, with nothing to ask.
Not observed: the user-merges wording, the cleanup-on wording, a session started from
the desktop or terminal client, and a skill attached to a prompt by the user (no tool
call, so no note).

The note table also covers `using-git-worktrees`, and the finishing note was reworded
(declared choice first). Observed live (OpenCode 2.3.2, 20 November 2026, package
exported from `c0146d9`, throwaway clone with git workflow on, agents merging and cleanup
on): after loading `using-git-worktrees` the agent planned to create a worktree and move
the session into it without asking for consent (it would only ask for the task name);
after loading `finishing-a-development-branch` it planned to verify tests, push, open a
[BLOCKED] draft, mark it [READY], merge it and clean up, without the options menu (it
would ask for the base branch only if unclear). Not observed: the user-merges and
cleanup-off wordings, and sessions started from the desktop or terminal client.

The table also pre-approves the execution method when `writing-plans` loads, in any
onboarded project. Observed live (OpenCode 2.3.2, 21 November 2026, `scripts/live_check.py`,
only Smart Router saved, as off): the note was in the skill's tool result, and the agent's
handoff skipped the method question and still asked for the plan review ("Please review the
plan. Does it capture what you want?"). It did not name the method it would use, so the
note gained "name it"; observed again the same day, the handoff then named the method
("Execution method: Native (pre-approved, so no choice needed)") and still asked for the
review. Not observed: a real plan and execution after the review.

## Primary checkout note on the edit tools: what is known

Design: `docs/superpowers/specs/2026-12-10-primary-checkout-reminder-design.md`. On every
agent-loop request (`context` hook) the plugin reads the `git_workflow` settings, then the
session record (`location.directory`, `parentID`), then that directory's checkout top. When the
workflow is on and the top is the primary checkout, the `edit`, `write` and `patch` descriptions
end with one `vibe-workflow: this session is in the primary checkout (...)` paragraph: move to a
worktree before task edits, or, for a session with a parent, report to the parent instead. Each
request first strips any paragraph with that start, so the note leaves on the request after a
`session.move` to a worktree and never stacks when several plugin copies run the hook. The
decision has a 1000 ms deadline; a failure or timeout strips and adds nothing. Shell, read and
other tools never get it, so the workflow's own primary-checkout steps (fast-forward, cleanup,
report and archive scripts) are untouched, and shell writes are not covered: it is a reminder,
not a guard. A first version that appended a note to the first edit's result was dropped before
it shipped: the file had already changed, "undo your edit" risked the user's own uncommitted
changes, and each per-folder plugin copy kept its own once-only memory. `--injection` asks each
model to quote the note from the clone, a primary checkout with the workflow on, and fails a reply
that lacks the note's last sentence, because `claude-agent` is known to cut long tool descriptions
(see "Context instructions on claude-agent"). The decision starts beside the router reads and is
applied after them, and a request without `edit`, `write` or `patch` (a read-only agent) reads
nothing. Observed live (OpenCode 2.3.2, 10 December 2026, one `--prompt` run in a throwaway clone
with git workflow on, on the default model, which reported itself as
`google-ai-plan/gemini-4-hydrogen`): the model quoted the note verbatim from both the `edit` and
the `write` descriptions. `--injection` could not run that day: the `opencode-go` provider listed no
models, so model discovery timed out before any prompt. Not observed: delivery on `claude-agent`,
`openai` or `opencode-go`, the `patch` tool, an agent creating a worktree because of the note, or a
subagent reporting to its parent.

## Post-merge sweep: what is known

The sweep note lists older merged worktrees named by the plugin. It is read-only.

Measured (2026-11-27, this repository, git workflow on with cleanup on): 18.6 ms
sequential on 7 worktrees and 18 branches. Reads run only at three moments: after a
successful `gh pr ready` (not `--undo`) or retitle to `[READY]`, after a successful
`gh pr merge` without `--auto`, and when `using-git-worktrees` loads. One cancelling
500 ms deadline covers each note, including the session list; on expiry every git child
is killed and the note is omitted.

Not observed live:

- The sweep line in a real session.
- Whether `ctx.session.list` without `parentID` returns `location.directory`.

Known limits:

- `git worktree list --porcelain -z` needs git 2.36+; older git keeps the note silent.
- When the host's session list gives no folders, only the session's own worktree is protected.
  When only some running sessions give a folder, the note is suppressed.
- A branch is named only when it has a remote branch other than the default one, and that
  remote branch either holds the branch's tip or was pruned. A merged branch that was never
  pushed is never swept. Being named is not enough: with GitHub the merged pull request for
  that branch decides, and without GitHub the remote branch must exist, hold the tip and carry
  the branch's own name, so a pruned branch is then left alone.
- The sweep never runs `git worktree repair`: a worktree with a broken pointer is skipped and
  reported with the command for the user.
- Worktrees made with `git worktree add --relative-paths` fail the identity check (their
  backlink is relative), so their cleanup always blocks.
- A tracked file marked assume-unchanged or skip-worktree blocks cleanup, so every sparse
  checkout does.
- Cleanup's switch and branch delete run with hooks disabled. Clean and smudge filter drivers
  that the user configured in their own repository still run when git reads the worktree
  (accepted residual, single-user model).
- Concurrent replacement between a check and its removal or move is an accepted residual (no locking).
- Same-device bind mounts are not detected.
- Listed tool caches are deleted without asking, even if hand-edited (user decision).
- Any nested `.git` in a worktree blocks its cleanup.
- Statically classified compound commands (e.g. `false && gh pr merge 3 || true`) still trigger the read.

## Session titles: what is known

The opt-in `session_titles` setting is described in
`docs/superpowers/specs/2026-11-20-session-titles-design.md`. Its "Evidence
(2026-11-20)" section records the session timelines and the throwaway-plugin probe it rests on, and its
"Known gaps (documented, not closed)" section lists what is not verified. Read
those two sections before changing `src/session-facts.js` or `src/session-titles.js`; this
file does not copy them.

Observed live (OpenCode 2.3.2, 20 November 2026): the packaged plugin, exported
from branch commit `04a0104`, was loaded as a project-local copy in a throwaway
local clone, with one API-created session and no push. Each quoted title starts
with the invisible U+FFFB marker. The title was empty at creation; the first turn
end wrote `▰▱▱▱▱ WAITING · live probe`, and it stayed unchanged 20 seconds later.
Mid-turn the `WAITING` label was removed, and later turn ends showed `▰▰▰▱▱` and
`▰▰▰▰▱` with `WAITING`. A background child kept its own title, and the root title
was unchanged after the child's report woke it. After the checkout moved to a
branch whose pull request #346 was already merged on GitHub, the turn end showed
`▰▰▰▰▰` (cell 5) through a real `gh pr list` call from the plugin process.

Changed for OpenCode Desktop 2.6.0 (17 December 2026): the desktop moved from
Electron to its native Rune renderer, and its default UI font, Inter, has no
`▰`, `▱` or U+FFFB glyph. A first fix used Inter's `•` and `◦`; the user found
them too small, and Inter has no filled/empty pair between those and `●○`.
Rendered test titles in the desktop then settled the meter: U+26AB and U+26AA
(medium black and white circle), each followed by U+FE0E so macOS draws text,
not color emoji. Inter lacks them; macOS supplies them (Apple Symbols has the
pair at one size and centre, between Inter's two circle sizes). Pairs from
different places were misaligned (`⦁` with `⚬`), and `▰▱` from the macOS
fallback looked too large. There is still no U+FFFB marker. Titles written
before the dots (`U+FFFB` plus `▰▱`) still count as the plugin's meter, so their
sessions switch at the next write; the short-lived dot titles are not
recognised, as the user chose. The evidence above predates this change.

Not observed:

- OpenCode's own title generation: the API-created session never got a generated
  title, so the first-turn race was not exercised. Desktop and terminal sessions
  are unverified for that race.
- Cell 2 on its own: turn 2 wrote the plan and the first declared file in one turn,
  so the meter went from 1 to 3 cells.
- The cleanup-on path: the clone's `git_workflow` had no `worktree_cleanup`, so
  cleanup counted as satisfied; worktree removal holding or releasing cell 5 was
  not exercised.
- A real merge: cell 5 came from a branch whose pull request #346 was already merged
  on GitHub, reached through a local-only upstream ref; no task was taken through
  to a merge.
- A sample taken while the background child was still running: the root's `WAITING`
  during the child's run was inferred from the turn-end title.

Other versions are unverified.

Changed 20 December 2026: cell 5 now comes only from session moves (see "Title Sync moves"). The cell-5
evidence and gaps above concern the removed merge-watching.

## Onboarding questions: what is known

Observed live (OpenCode 2.3.2, 20 November 2026, model `opencode/tidepool-alpha-free`,
the server default). The packaged plugin was loaded as a project-local copy in a
throwaway local clone, one per run. Each copy had its plugin id and its onboarding skill
id changed, because the installed plugin's skill wins a same-id clash. There was one
API-created session per run, answered through the form API. The remotes were local
paths, so no GitHub setting was read or changed, and question 4 was never asked.
Every run seeded Smart Router on and unconfigured, git workflow on with agents
merging, and session titles off.

- **Run A**: export of `1726cac`, `worktree_cleanup` unset.
  - Question 1 used the saved-on list with "(Current, Recommended)".
  - Question 2 marked "I merge them" as current, which is wrong.
  - Question 5 had "Leave titles alone (Current)" first, which is right. The status
    preview with `enabled: true` was not run.
  - Two headers were renamed. Context went into chat text for questions 2, 3 and 5,
    and was dropped for question 1.
  - Apply returned `invalid_request` from a mis-parsed tool result. The model then
    imported `project.js` with `node` and wrote the settings itself.
- **Run B**: export of `f4ee764`, `worktree_cleanup` unset.
  - The opening line, exact headers and the "It is on, but not set up yet." status
    all appeared.
  - Question 2 showed "Agents merge their own (Current)" first, then "I merge them
    (Recommended)" and "Turn off git guidance".
  - Question 3 used the plain list.
  - The question 5 status preview ran, but "(Current)" was missing.
  - Context was passed as a `context` field the control does not have, so the user
    never saw it.
  - Every apply went through the tool.
- **Run C**: export of `6af94bf`, `worktree_cleanup` false.
  - Questions 2 and 3 marked the right "(Current)" choice, but put it second.
    Question 2 lost its third choice.
  - Question 5 still lacked "(Current)" despite the explicit mapping. Its status
    preview was sent with an extra `expected_snapshot`, got `invalid_request` and
    was not retried.
  - Context was dropped. The run was stopped at question 5, so nothing was applied.

Not observed: any other model, a session started from the desktop or terminal
client, a worktree session, question 4, and the step 1 order and no-bypass wording
added after `6af94bf`.

The question 1 status sentence and saved-on description were reworded after the merge
with `main`, which no live run saw. Smart Router's own check can now report
`scores_unavailable` (model scores not loaded yet, retried automatically) or
`selector_unavailable` (for example Python or the package is missing, which does not
fix itself). The old "not set up yet" implied an action for the first reason, so the
wording is "not ready yet", with a separate hint for the second.

## Levels and reviews

Level bars come from the public score catalog, not a fixed model list. `scores.anchor(cache)`
takes the fifth-best score (`ANCHOR_RANK = 5` in `routing.py`) among distinct model versions, counted
per (lab, version key) whatever the lab. The version key drops every 8+-digit date segment and one
trailing `-batch`, `-fast` or `-free`, so those copies and dated releases count once. With fewer than
five versions the anchor is the lowest version's score. `routing.bars(anchor)` turns it into the level 1,
2 and 3 floors (0.55, 0.80 and 1 times the anchor). With no scores it is `None` and selection
falls back to the strongest available. `below_level: true` marks that strongest-available fallback
(an ordinary near-clause pick can score slightly below the bar without setting it), and `index.js` shows that notice once per session
per level. Accepted residual: a lab that lists several near-top versions can lift the level-3 bar.
Design and plan reviews are sized to the stakes. The specs are
`docs/superpowers/specs/2026-11-23-router-levels-design.md` and
`docs/superpowers/specs/2026-11-23-stakes-sized-reviews-design.md`.

Reviews never pick the author model when another model qualifies for the level. The author is matched
by version key, or by its exact route. Among the other qualifying models, a reviewer from another lab
is preferred while its effective price (list price ÷ quota multiplier) is at
most 15/8 times the cheapest qualifying non-author's. Otherwise the pick is the ranked pick among
non-author models. A same-lab pick carries `reviewer_basis`: `"price"` when an other-lab reviewer was
out of band, `"level"` when none qualified. `index.js` shows the same-lab notice once per session,
whichever basis comes first. Paused routes follow the same rule, priced at multiplier 1.
After the other-lab step confirms nothing, the fallback among the remaining peers reorders by quota only
within the list-price band, so a quota-penalized other-lab peer can still be picked when it is the only one left.
`reviewer_independent` describes the final pick's lab, so a below-level pick from another lab can be true;
the below-level notice still applies.

Fresh dispatches get a one-time note. When a fresh `subagent` call (no resume id), AGY included,
runs a model that matches no Smart Router pick or council seat offered in that session, the plugin adds
the advisory note once per model per session. The record is memory only, so an OpenCode restart clears
it. The note never appears on a resume, on a failed call, or with Smart Router off, and it never blocks
the dispatch.

Observed live (OpenCode 2.3.2, 23 November 2026, branch at 02fb0c8, `scripts/live_check.py --prompt`, Smart Router on):
in three prompts asking the agent to call `smart_router_select` once per delegation it would make, with no edits
or subagents, the ratings were as expected. Case 1 (order-sizing plan): plan review as planning and critical,
implementer as implementation, exact and critical, diff review as review, critical. Case 2 (one-word typo): no
delegation and no plan review. Case 3 (a config default read by order sizing): rated critical. Caveat: `--prompt`
mode also loads the user's installed plugin, whose copy answered the tool with the old rule, so these runs verify
the agents' ratings, not the new levels, which unit tests cover. Dispatch of the reviews was not observed.

## Feedback cards

Cards live in `router-feedback.json` in Smart Router's state folder (`$XDG_STATE_HOME/vibe-workflow/smart-router`,
by default `~/.local/state/vibe-workflow/smart-router`). A card rates a finished subagent's work from 0 to 5 and
moves that model's effective score only for the same kind of work and size group (below, or at or above, 4 agent
hours). From 0.13.0 every kind of work but writing starts at high effort at any level; writing follows the
level (medium, medium, high). Low is never recommended when the model offers more, and a task estimated at 4 or
more agent-hours gets one effort step more; the level never changes. Caps and decay are in
`docs/superpowers/specs/2026-11-24-router-feedback-design.md`; "What a rating is worth" below replaces its middle of 3. A key gets no adjustment until its cards come from at least 3 different sessions. A missing,
damaged or oversized store means no adjustment, and picks fall back to catalog scores. A model cannot rate itself,
on any provider. A session gets one vote per model, kind of work and area, and can vote again only after 5,000 newer votes
evict its old one. Smart Router sends nothing anywhere; cards stay in that folder. A hosted coordinator's own transcript
may still keep what it typed, such as a comment.

### Areas

A request may name the `area` of the work, and the pick and its card keep it. Coding agents choose from `frontend`,
`backend`, `data` and `infra` (`CODING_AREAS` in `runtime/selection/routing.py`, the tool's enum in `index.js`). A
headless program may use any name that matches `^[a-z][a-z0-9-]{0,31}$`, because it knows its own kinds of work.

- Each area has a store and lock of its own, `router-feedback.<area>.json` and `.feedback.<area>.lock`, in the format
  of the general store. They are separate because 0.30.1 and older take an unknown entry for damage and replace the
  whole store with a fresh one.
- A card with a coding area counts in the area and in general. It answers `recorded` when either store took it.
- A pick with a coding area uses the area's ratings once they come from 3 sessions, and the general ones until then. A
  pick with a program's own area never uses general ratings: they say little about work that is not coding.

- At most 32 areas named by programs: a card for a new one after that answers `too_many_areas`. Delete an area's store to
  free a place.

### What a rating is worth

`adjustment` in `runtime/selection/feedback.py`. `n` is the weight of the votes left after fading (half every 30 days).

- **Coding and general ratings are opinions.** Models rate each other kindly: on one real store every average lay between
  3.4 and 5, so a fixed middle of 3 gave every model a bonus. The middle is the average of the other models for the same
  kind and size of work, once at least 2 others have 3 sessions each and a weight of 1.5 together. A model's own older version
  is not one of them, each other model counts once however often it was used, and one that faded below 0.5 not at all. Below an average of 3 the lower of this and the old result counts. At most 10% of the anchor either way.
- **Ratings in a program's own area are results.** They count with full weight, and are not compared: a cheap model that is
  good enough keeps the work. An average below 3 may lower a model by up to 60% of the anchor, because the pick takes the
  cheapest model above a floor and 10% cannot move a cheap model that keeps failing. Ten jobs rated 1 lose the pick at
  every level; it comes back as they fade, and a newer version starts clean. These ratings have no known rater: whatever runs
  in this account and may use the RPC is trusted. Rate only what the model itself did, never a fault of the program.

`needs_images: true` leaves out every model whose host entry does not list `image` in `capabilities.input` (OpenCode
2.3.2 lists it for every model it knows, observed 31 December 2026). The plugin marks such a model in the request, `images:
false` or, when the entry says nothing, `null`, and the selector excludes it as `no_image_input` or `image_input_unknown`. It
stays in the list, so a review's author is still recognised. A subscription with only text models counts as loaded and may
open a paid tier; an unknown entry keeps paid tiers shut.

## Rating reminder: what is known

When a `subagent` dispatch names a model from an open, rateable pick in the same session,
the plugin links the child to that pick. A `session.execution.succeeded` or
`session.execution.failed` event for the child marks the pick ready. On later steps, the
`context` hook appends up to three ready picks to the `subagent` tool's `model` parameter
description, after the model and router notes, newest finish first. It shows one pick per
parent session, dispatched catalog model, work kind and area, even across provider aliases. The parameter schema is
used because it reaches the model without another turn or tool call, including through the
`claude-agent` bridge. The line moved here from the `smart_router_feedback` `pick_id` description
after the Code Mode search result below did not show it. The pick answer no longer contains
`feedback_hint`.

A recorded card, an ignored or refused feedback answer, expiry, Smart Router turning off,
or deletion of the parent session clears the pick's reminder. A recorded or `already_rated`
answer also suppresses reminders for that vote key. Links, ready marks and up to 5,000
confirmed vote keys are in memory; a restart loses them. The ledger still enforces the
vote limit, and a stored pick can still be rated. Only picks created in the current process
can be linked. The design is
`docs/superpowers/specs/2026-11-30-rating-reminder-design.md`.

The final review added these rules. A child can be sent new work, so each dispatch of a child
replaces its link: a ready pick stays pending, a pick whose run never finished can be linked
again, and a finish counts for the latest dispatch only. A finish seen before a dispatch counts
only for a child never dispatched before (a synchronous run ends before its link), and never
for a child the caller resumes (the `subagent` input carries its `sessionID`). The newest
pick is the last one made, by the book's order; the creation time serves expiry only. A pick
whose model reference is not a plain identifier (`^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,199}$`) is
never named in the line, though it stays rateable. A deleted session's picks stay rateable but
are never linked again. The context hook and each subscribed event have their own guard, and
only the two execution events count as a finish.

The first live qualification **failed** on 30 November 2026 (OpenCode 2.3.2, isolated
`scripts/live_check.py --prompt`, Smart Router on, user's logins). One prompt combined both
phases because isolated mode gives each prompt a separate session. The agent selected
`openai/gpt-6.1-terra#high`, dispatched it, and reported its 247-line count. The pick answer
had no `feedback_hint`. Before and after recording rating 4, the agent quoted the same
description: "The pick_id that smart_router_select returned for this subagent's model."
The required ready-to-rate line was not observed. The agent retrieved the description through
Code Mode `search`, so this does not establish whether the context hook modified a direct
tool schema. The root and child sessions were deleted.

After moving the reminder to the direct `subagent` tool, a second isolated qualification on
the same date and OpenCode version also **failed**. One prompt combined both phases. Pick
`9cf8c1d7be6c3ee8` selected `openai/gpt-6.1-terra#high`; one child ran and reported 247 lines.
Before and after feedback recorded rating 4, the agent quoted the same `model` description,
including the model and router notes but no `vibe-workflow: ready to rate:` line. The first
subagent call failed validation, and the next dispatched the child. Both sessions were deleted.

An instrumented diagnostic on the same date traced a rateable local pick, its child link, the
child finish event, and the reminder appended to the parent tool schema. The agent omitted that
line from its quote after constructing a description in a shell command. The quote probes
therefore measured recall, not delivery; the trace alone did not establish what the model saw.

A subsequent isolated behavioral probe on OpenCode 2.3.2 **passed**. Asked to use Smart Router,
dispatch a child, follow tool instructions and report any post-finish instruction, the coordinator
selected `claude-agent/haiku#high` for pick `862641cee24a6e1e`. The child reported 247 lines.
Without an explicit request to rate, the coordinator recorded rating 5 and quoted:
`vibe-workflow: ready to rate: 862641cee24a6e1e (claude-agent/haiku, implementation). Rate each finished subagent's work once with smart_router_feedback.`
The run recorded a real feedback card and deleted both sessions. The coordinator also read this
development file, including the earlier qualification notes, before selecting.

A traced clearing run on the same date and OpenCode version, using the code at `52c0d9a`
with temporary instrumentation, **passed**. The parent context showed one pending reminder for
pick `f2975b48bf58b204` and appended it to the model description. The coordinator rated the
`openai/gpt-6.1-terra#high` child's 247-line count 5 without an explicit request to rate; the
feedback answer was `recorded`. A later parent context showed zero pending and no reminder.
The agent quoted the generic feedback tool description, not the reminder. This run recorded a
real feedback card and deleted both sessions. Other models and client versions remain unverified.

On 5 December 2026, the standalone OpenCode CLI 2.4.4 passed all four injection probes in
an isolated database snapshot. A separate probe qualified both provider aliases for the same
catalog model: two finished implementation picks shared one reminder, a testing pick got its own,
and recording the implementation rating left only the testing reminder. All three native children
finished, and the feedback stayed in the disposable store. The installed client and its version
record were not changed.

## Steering

For ordinary delegation with Smart Router on, consult `smart_router_select` even for a named model.
Only the user's explicit choice or an active skill requirement belongs in `constraints.included_models`.
The user takes precedence. Pass the original names or IDs, adding `provider/` and `#effort` only when
specified. A name can reach any subscription carrying that identity. The optional list takes 1–256
nonblank entries of at most 256 printable characters each. Use the union, then apply exclusions.

Matching uses discovered names, IDs and catalog keys; AGY models use their listed host IDs and variants without suffix folding.
Provider-qualified IDs keep their namespace. A versionless shorthand must identify one model
across the whole catalog, including exhausted routes. Ask which model the user meant on `ambiguous_model`;
`candidates` lists up to five choices. `model_not_found` and `unsupported_effort` distinguish missing names
from missing variants. `unmatched_included` reports entries with no match, including unsupported efforts.
Long diagnostics can omit a suffix, counted in `unmatched_included_more` or `unmatched_more`.
Keep the original inclusions on authorized quota reselection and exclude the failed `model_ref`.
Never broaden the choice or switch to metered access. Manual delegation with the router off and
dispatch from a checked Council roster retain their own rules.

`excluded_models` takes a pick's `model_ref`, a catalog
key, a route name or a model name; an entry that matches no route is returned as `unmatched`.
`reviewing` takes the `model_ref` of the work under review; the router then prefers a reviewer from another
lab, among models that clear the task's level. The answer carries `reviewer_independent`, and the plugin
shows a notice once per session when it is false. Below-level picks get no feedback card. `allowed_models`,
`allowed_efforts` and `allowed_harnesses` are removed on this branch (release 0.11.0); they were advertised
in 0.10.0, so a caller still sending them gets `invalid_request`. Named requests revise the original
steering policy: `docs/superpowers/specs/2026-12-13-model-inclusion-design.md`. Original design:
`docs/superpowers/specs/2026-11-24-router-steering-design.md`; council:
`docs/vibe-workflow/council-sessions/2026-11-24_router-constraints/result.md`.

## Onboarding in a worktree: what is known

The design is `docs/superpowers/specs/2026-11-23-onboarding-in-worktree-design.md`. Verified by
tests only (fixture repositories with a linked worktree): the `worktree` option of
`createProjectSettings` saves at the session's checkout root, previews from main's file overlaid
with that root's own, and snapshots both files; git workflow reads stay at main; session titles read
the checkout's own choice and inherit from main only if missing. Not observed: the procedure's worktree check, `worktree_create` and
`session.move` in a real session, and a real session started in the primary checkout. Nothing in code
stops a primary-checkout session from saving in main; only the procedure does. The wiring of
`sessionTitles` in `index.js` is pinned by a test that reads storage after a completed spec write.

## Title Sync without a plan

An eligible `edit`, `write` or structured patch result must match the same session,
assistant message, directory and step file. A matching local status or merge-base
change starts the root at two cells. A turn gets one early check and one retry on
later matches. The plugin does not poll or scan chat history for a planless edit.
Once bound, a planless task reads its checkout at each turn end like any other task,
so a pushed branch costs one `gh pr list`. `session-titles.test.js` counts status,
PR and title calls. Only the root owner saves the binding. Moving a session
invalidates pending evidence.

Both CLI entry points use `beginRun` for one validated invocation. A runner can
report completed edits. The ACP adapter
handles edits only: an allowed `session/request_permission` supplies an unambiguous
path, and a `tool_call` or `tool_call_update` must report `completed` for the same
`toolCallId`. A changed path invalidates the match. The adapter flushes before
release, without waiting for a host snapshot. Missing IDs or paths, text summaries
and shell updates do not count. The tests use a fake transport and a second fake
runner. Live ACP payload coverage remains unverified.

## Title Sync moves

The design is `docs/superpowers/specs/2026-12-20-title-sync-moves-design.md`. Session moves start and
finish the meter; the checks in between fill cells 2 to 4.

Each task remembers the checkout top the session last sat in (`task.at`). A `session.moved` event, and
every turn start and end for a session with a task, compare the session's checkout with it. Only root
sessions take part, and only the copy that owns the session after the move acts. `placeOf` resolves the
checkout top (`git rev-parse --show-toplevel`): equal to the main checkout from `gitWorkflow.inspect()`
(subfolders included) is main; a different top sharing the main checkout's git folder is a worktree;
anything else changes nothing. Paths are compared after `realpath`, and `main` and `worktree` answers are
cached per folder (at most 256).

- **Into a worktree.** A task already bound to that worktree resumes as it was. A task in the main checkout
  with a spec or plan carries them over (same relative paths in the worktree), at 1 cell. Anything else
  starts a new work task at 1 cell, which clears a rename's silence: its topic is the title's text, or the
  worktree folder's name as a placeholder that a later spec or plan slug replaces. A spec or plan written
  in the worktree attaches to that task. The meter is written at once, unless the session still has the
  host's default title (its first turn): then the turn end writes it, so OpenCode's own title is not taken
  for a rename.
- **Back to the main checkout** from a worktree task marks it finishing, without changing its cells. At the
  move and at every turn start and end, a finishing task whose `task.top` is gone (`stat` gives `ENOENT`;
  any other error is not gone) shows 5/5 and retires. A silenced title, or one that lost the meter, is left
  as it is and the record is removed. A finishing task makes no git status or `gh` read, and a move back
  into its worktree resumes it.
- **In between.** 2 for code changes, 3 for half the plan's files, 4 for all of them or a pull request on
  the branch. The pull request comes from one `gh pr list --head <branch> --state all --limit 1` per turn
  end, only when the checkout exists and has a pushed branch other than the base; any state counts.
  Sessions that never move top out at 4/5.

Older records load without `proof`, `items`, `shown`, `creation` and `remembered`; a record holding only a
`creation` is not loaded. Accepted limits: removing a worktree by hand and moving back to main shows 5/5;
a move made while the plugin was not loaded is caught only by a copy that had not already cached that it
does not own the session, otherwise the meter keeps its value until the next move.

## Smart Router automatic selection: what is known

The design is `docs/superpowers/specs/2026-11-20-smart-router-auto-selection-design.md`;
the ChatGPT findings are in `docs/chatgpt-quota-spike.md`.

Verified by tests only (synthetic hosts, fetchers and stub processes): the model
list reduction and its coercion of odd host fields, route building, task levels
and ranking, score mapping and family borrowing, the private score cache, its
refresh schedule and fetch bounds (size, same-host redirects, total deadline),
the caller-mistake versus `selector_unavailable`
split, the ChatGPT limit mark and its one-minute throttle, the Codex reset reader
against a stub `codex`, and the notices.

Observed live on 20 November 2026:

- OpenRouter's public `GET /api/v1/models` list shape, including the Artificial
  Analysis score field and `-1` prices on meta-models (routers, not models).
  A refresh downloads about 0.9 MB uncompressed: the fetch sends no
  `Accept-Encoding`, so the design's 88 KB gzip figure does not apply.
- OpenCode's ChatGPT provider uses WebSocket by default. Its requests carried
  `codex.response.metadata` and `responsesapi.websocket_timing` events with no
  usage fields.
- Codex `account/rateLimits/read` on a Codex login answered with the weekly
  window through the new reader in 0.71 s, with no model call.
- Codex refused rate-limit reads with OpenCode's token-sharing credential.
- `provider.chatgpt-limit` is defined in OpenCode 2.2.6's code.
- OpenCode 2.2.6's `ctx.model.list()` answers an envelope `{ location, data }`,
  not an array; `data` held 468 `Model.Info` objects. Each has `id`, `modelID`,
  `providerID`, `type`, `family`, `name`, `package`, `settings`, `headers`,
  `capabilities`, `variants`, `time`, `cost`, `status`, `enabled` and `limit`,
  sometimes `compatibility`. `variants` is a list of `{ id }` objects and can be
  empty. `limit.context` is an integer. `time.released` is an integer in
  milliseconds; the plugin converts it to whole seconds, the unit of
  OpenRouter's `created`, because the selector uses either as a tie-break.
  The plugin still accepts a bare array.
- Subscribing to `session.error` makes the host log `ignoring unknown event
  types` on every load; of the two types tried, only `session.step.failed` is
  accepted.
- A step event arrives as `{ id, created, type, durable, location, data }`;
  `session.step.ended` carried `data: { sessionID, assistantMessageID, finish,
  rawFinish, cost, tokens, snapshot, files }`. By OpenCode's schema,
  `session.step.failed` carries `data.error` as `{ type, message, status?,
  response?: { body }, retryAfterMs? }`.
- End to end in OpenCode 2.2.6 with real OpenRouter data, `smart_router_select`
  answered `selected` at level 1 and level 3. The first fetch ran and showed a
  one-time download notice, removed later because the README and the onboarding
  question already disclose the download. The score cache was 76 KB with mode
  0600. No internal keys reached the tool output. With `session.error`
  dropped, the host logged no unknown-event warning. Account facts were acquired
  for all three plans (ChatGPT, Claude, Go).
- `claude-agent` models report `time.released` as 0.
- OpenCode 2.2.6's token-sharing ChatGPT model set ends at `gpt-6.1-sol`.

The live check found five problems that the tests' synthetic hosts hid; each is
fixed with a regression test:

- The model-list envelope reduced to an empty list, so every call answered
  `no_models`.
- `time.released` arrived in milliseconds while OpenRouter's `created` is in
  seconds; the plugin now converts it.
- Subscribing to `session.error` logged an unknown-event warning on every load;
  the plugin now subscribes only to `session.step.failed`.
- The selector read the clock before acquiring account facts. The readers stamp
  facts after acquisition, so every route looked like it had future facts and
  was excluded as `billing_unverified`. The clock is now read after acquisition.
- Family borrowing took scores from newer versions: old Haiku 4.5 borrowed Haiku
  5.5's score, tied the real `haiku` and won on route order, and Opus 4.6 and 4.7
  appeared as alternatives with Opus 5.5's score. A model now borrows only from
  family members whose version is not greater than its own, and at equal price
  and score an own score ranks before a borrowed one.

The version rule and the own-before-borrowed order were re-run live with real
data:

- Level 1 (`implementation`; files 1-2, spec exact, risk reversible) chose
  `opencode-claude-subscription:haiku`: its own score 36.5 (`score_source:
  openrouter`), effort low, price 0.2, paid overflow blocked. Alternatives:
  `opencode-go-subscription:claude-haiku-5-5` (36.5) and
  `opencode-chatgpt-subscription:gpt-6.1-terra` (51.3, price 2). 25 models were
  unscored, including the old Claude versions that no longer borrow.
- Level 3 (`planning`; files cross-system, spec open, risk critical) chose
  `opencode-claude-subscription:opus`: its own score 59.1, effort high, price 8.
  Alternative: `claude-fable-5-2` (64.6, price 16).

A version is the key's ASCII all-digit segments, compared as integers; segments
of 8 or more digits are dates and are ignored, so `claude-sonnet-4-20250514`
borrows from Sonnet 4, not Sonnet 4.6. The date rule itself is verified by tests;
a live level-1 call after it (commit 3c17042) again chose
`opencode-claude-subscription:haiku` with its own score 36.5, the same
alternatives and 25 unscored models.

Not observed live:

- A `provider.chatgpt-limit` step failure itself, so the mark through the event
  stream is verified by tests only.
- Whether the `http.response` hook's `providerID` option scopes calls to OpenAI.

Ruling: the plugin subscribes only to `session.step.failed` and reads the error
at `data.error`, keeping the top-level and `properties` fallbacks. An event stream
is not re-subscribed if it ends, so later limits go unmarked until the plugin reloads.
Other OpenCode versions are unverified.

### Quota cooldowns for every plan

Each subscription adapter must identify the authoritative exhaustion signal, its
observation time, its scope and what proves recovery. Use the provider's valid
reset. When confirmed exhaustion has no usable reset, use the observation time
plus `storage.QUOTA_FALLBACK_SECONDS` (four hours). Never restart a pause by
rereading the same evidence or treating an elapsed reset as missing. A newer
confirmation starts a new interval; keep a longer active stored deadline.
Only newer confirmed recovery clears a pause early. Missing usage alone,
expired access and low headroom do not start fallback pauses. Estimated
deadlines are neither ranking hints nor billing proof.

Every plan adapter that has a usage reading follows these rules:

1. **A reading starts a pause.** A complete reading that shows a window at 100%
   with a valid future reset pauses the routes that window covers until that
   reset. No failed request is needed first.
2. **A failure uses the real reset.** A pause started by a provider limit error
   uses the provider's reset when one is available, and the four-hour fallback
   only when none is.
3. **A later reading can lengthen a pause.** A reading at 100% with a later
   reset extends an active pause, including a fallback one. No reading shortens
   a pause except by rule 4.
4. **Only newer proof releases early.** A pause ends before its deadline only
   when a reading taken strictly after the evidence that started it shows the
   window below 100%, or a new window. A new limit error cancels that release.
   Missing, stale or failed readings release nothing.
5. **No polling.** Readings happen only because a pick asked.

A plan with no usage reading is exempt from rules 1 and 3 and from the
reading-based part of rule 4.

Claude applies limits to account windows, families or models. Go applies
workspace windows across models. Antigravity uses a zero per quota group and
window from `agy usage` or a group limit from `session.step.failed` events on
`agy-client` turns. Google AI uses its limit events and a reading of its monthly
allowance: a reading at 0% pauses until Google's reset or lengthens an active
quota pause, and a later reading with allowance left releases only a pause that
a reading started, never one from a limit event or an ineligible account.
ChatGPT uses its limit event and a complete Codex reading that shows a window
at 100%. Google's queued-event comparisons use the
same four hours; account ineligibility is a separate one-hour pause.

For each new path in `config/routes.json`, add a real adapter case to every
test in `tests/runtime/test_quota_cooldown.py`, or list the path in `EXEMPT`
there with its reason. Add tests for scope and recovery.
Selection and council must agree. Reuse existing reads; never poll.

### On-demand ChatGPT cooldown recheck

The local Codex login remains the reference for the cooldown estimate. Smart
Router assumes it represents the same plan as the OpenCode token-sharing login.
The read cannot verify OpenCode's app allowance. Without a usable reset,
Smart Router pauses ChatGPT for four hours. A new OpenCode usage-limit
error invalidates any revised estimate. Cached Codex quota evidence can move
only the pause that was present when the read started. The plugin allows at
most two limit-mark workers and retains only the newest pending notification.

A stored complete Codex batch with a `5h` or `7d` window at 100% starts a
Codex-sourced pause until that window's reset, or lengthens an active pause,
after each background read and each inline recheck that released nothing
(`runtime/plans/chatgpt/reading_pause.py`). It never shortens a pause.

When a paused, billable route could fill an unmet pick or council seat, the
request can use one bounded Codex quota read. It shares the ranking reader's
lock and spacing. Synthetic tests cover an early weekly reset, concurrent picks,
account rotation, and stopping the Codex child when the request is cancelled.
Revised estimates report `source: "codex"` and `recovery: "unverified"`.

A plan can reset before its scheduled time while other plans cover every pick,
so no inline recheck runs. While a scored ChatGPT route is held for quota, a
pick therefore asks for the background usage read when it is due (normal
spacing: 900 seconds after a success). A fallback pause asks for it too: no
batch can release it, but a batch at 100% gives it the plan's real reset. When
that read stores a batch, it revises the active pause under the same checks as
the inline recheck. The pick itself never changes; the next one sees the plan
again.

### Default quota rechecks

Selection and council use the same on-demand policy for every source that
can identify a recheckable plan and prove the original billing binding.
One decision shares a 10-second budget across its attempts. A complete pick
or council roster starts no quota recheck.

The OpenCode Claude adapter reuses the native usage probe without
refreshing billing. Its conservative observation span includes Claude's
60-second usage cache. Newer evidence can clear a meter; an omitted or still
exhausted meter can still block the route. `quota_retry_at` reports the
first known expiry of a confirmed blocking meter. Synthetic CLI tests cover
same-request recovery and cancellation of the owned child.

The Go adapter verifies the active key, Console account and workspace, and
provider endpoint before reading usage and again before publication. It shares
the usage guard with normal account proof acquisition. A newer healthy row only
clears its own meter. An explicit entitlement refusal stays bound to its key
until an allowed read returns a valid meter. Synthetic fixtures cover selection
and both council paths, partial replies, rotation, contention, cancellation and
deadline expiry.

## Context instructions on claude-agent: what is known

Read from OpenCode 2.3.2's code: the `claude-agent` provider registers its own
`context`, `generate` and `compaction` session hooks at startup (`ClaudeInstructions`).
They copy `event.system`, except its first part, into the options Claude Code is
launched with. Plugin hooks run after it, so text a plugin pushes into `event.system`
never reaches a `claude-agent` model. Other providers receive it.

Observed live (OpenCode 2.3.2, 21 November 2026, installed plugin 0.7.1, throwaway
repository with only Smart Router on, one prompt per model and no tools):
`claude-agent/sonnet` reported no instruction about `smart_router_select`, only
its catalog entry; `openai/gpt-6.1-terra` quoted the instruction verbatim.

Durable session instruction entries (`ctx.session.instructions.entry.put` and
`remove`) do reach `claude-agent`, as a `<system-update>` in the user turn that
Sonnet treated as binding. Observed on the same version:

- An entry applies from the step after the one that puts it, for every provider.
  An entry put from a `session.created` subscription was not observed: under
  `--standalone` the plugin loaded after the session was created.
- Keys must match `^[a-z0-9][a-z0-9._-]*$`. `list` answers `[{ key, value }]`;
  removing an absent key succeeds.
- Where an entry lands differs by provider: `openai/gpt-6.1-terra` gets it as a
  developer-message `<context>`, still there after compaction; `opencode-go` (Claude
  Haiku 5.5 on the Go plan) gets it appended to the result of the next tool call. A
  pushed part reaches `opencode-go` in its system prompt.
- The `context` event carries `model` as `{ id, providerID, variant }`, with
  `providerID` `claude-agent`, `openai` or `opencode-go`. A hook registered with
  `{ providerID: "claude-agent" }` ran only for the `claude-agent` session.

The code reading is of the compiled 2.3.2 binary, so there is no source file or line;
the bundled function is named `ClaudeInstructions.register`.

Until the change below, the Smart Router instruction was pushed on every step for every
provider, and `claude-agent` sessions also got the entry `vibe-workflow-smart-router`,
read from the second step on, following a council run
(`docs/vibe-workflow/council-sessions/2026-11-21_router-instruction-delivery/result.md`), which
found that no channel reached a `claude-agent` session's first model call.

PR #366's probes found one: the `subagent` tool's `model` parameter description, edited
in the `context` hook, reaches `claude-agent`, `openai` and `opencode-go` on the first
call. The design `docs/superpowers/specs/2026-11-22-router-on-subagent-tool-design.md`
makes it the router instruction's only channel: when Smart Router is on, `ROUTER_NOTE`
follows the subagent model note there. The system push and the entry are gone, and no
`put` is made. For a while each session's leftover entry was removed at its first step;
on 22 November 2026 OpenCode's `instruction_entry` table held 47 removed entries and one
active, in an archived test session that was then deleted, so that cleanup was removed
too and the plugin makes no entry calls.
The pull request fallback push, sent only when the `execute.after` tool hook could not
register, was removed: the hook is observed on 2.2.6 and 2.3.2, and the push never reached
`claude-agent`. Onboarding still reports `guard_unavailable` on such a host. The live check described above
(`--injection`) verifies delivery; the history below records the replaced design.

Observed live for the replaced design (OpenCode 2.3.2, 21 November 2026, export of
`f790b44` loaded as a project-local copy with its plugin id changed, in the same
throwaway repository, `claude-agent/sonnet`): after one shell step, Sonnet quoted the
instruction from a `<system-update>`. With Smart Router then turned off, the same
session's next step received "The context under "vibe-workflow-smart-router" no
longer applies. Disregard it.", and Sonnet treated the instruction as removed. In a
second session the entry was put, the session was compacted, and on the next step
Sonnet found the instruction in its system prompt as a
`<context key="vibe-workflow-smart-router">` block. That export pushed only on the
first step. With the export of `1332e32`, which pushes on every step, one new session
per model, after one shell step: `claude-agent/sonnet` found the instruction only in
the entry's `<system-update>`, not in its system prompt; `openai/gpt-6.1-terra` found
it in its developer instructions and in the entry. That repository also loaded the
installed 0.7.1 plugin, so Terra saw the pushed text twice. With the export of
`3a3745b`, which puts the entry only for `claude-agent`, after one shell step:
`claude-agent/sonnet` found the instruction only in the entry's `<system-update>`;
`opencode-go/claude-haiku-5-5` found it only in its system prompt (twice, again because
of the installed plugin) and in no tool result. Not observed: a session
started from the desktop or terminal client, other models, and unloading with live
sessions.

## Subagent model note: what is known

The design is `docs/superpowers/specs/2026-11-22-subagent-model-note-design.md`; its
"Evidence (2026-11-22)" and "Known gaps" sections record the probes and what is not
verified, and this file does not copy them. In an onboarded project the `context` hook
appends the note to the description of the `subagent` tool's `model` parameter, not to
the tool description: OpenCode 2.3.2's `claude-agent` bridge cuts the subagent tool
description to 2048 characters (bundled function `OZ`, constant `Y0`), moving the
"Available subagents:" list first, but passes the input schema whole. Only OpenCode
2.3.2 is verified; if `event.tools` changes shape, the hook changes nothing.

Observed live (OpenCode 2.3.2, 22 November 2026, `scripts/live_check.py` on the server's
default model, branch `feat/subagent-model-note` at `aeb4503` (rebased as `ccd4d57`), only Smart Router saved,
as off), one session per prompt:

- "Use a subagent to count the lines in README.md": the agent dispatched `general` with
  no `model`. No skill, plan or named model applied, so this is the note's "Otherwise
  leave it unset".
- The same task after loading `subagent-driven-development` and following its model
  guidance: the agent read the settings, said Smart Router was off so the skill's tier
  applied ("single-file mechanical task → cheap model"), looked models up with the
  `models` tool, and dispatched with `model: "openrouter/tencent/hy4-flash"`.

Not observed: the session's own model and provider (the script does not record them),
so the same-provider rule was not checked; Smart Router on; a user-named or
skill-named exact model; `claude-agent` sessions; and sessions started from the desktop
or terminal client.

With Smart Router on, `ROUTER_NOTE` follows this note on the same parameter (see "Context
instructions on claude-agent"). Observed live (OpenCode 2.3.2, 22 November 2026,
`scripts/live_check.py --injection`, branch `feat/router-on-subagent-tool`): on the first
call, `claude-agent/haiku`, `openai/gpt-6.1-terra` and `opencode-go/claude-haiku-5-5` each
quoted both notes verbatim with no tool call, and the check recorded 2.3.2 in
`tests/tooling/opencode-verified.json`. The first attempt failed for every model because the
server booted in the caller's directory (OpenCode reads `PWD`, not the process's working
directory), so the clone's plugin never loaded; the check failed and recorded nothing,
as it should.

## Vibe council: what is known

Observed live (OpenCode 2.2.6, 21 November 2026, export of `7e47e58`). The exported
package was the only plugin, loaded by a private server (`--standalone`) with its own
config and state directories, in a throwaway one-commit git repository that was not
onboarded. The native logins were the user's own. The coordinator model was
`claude-agent/sonnet`.

- `vibe_council_roster` with the default roster answered `ready: false`: Opus and
  Fable `ok` with paid overflow `blocked`, display names "Opus 5.5" and "Fable 5.2";
  Astra `unknown_model` with candidates `openai/gpt-6-astra` and
  `openai/gpt-6-astra-fast`. Nothing was substituted.
- The host's own model list (`ctx.model.list()`) has `gpt-6.2-astra` only under the
  paid `opencode` provider; on `openai` the newest Astra is `gpt-6-astra`. A direct
  `openai/gpt-6.2-astra` run failed with `provider.no-route: Model unavailable`. The
  `models` search tool lists `openai/gpt-6.2-astra`, so that listing is not proof of a
  route.
- `/vibe-council` with the default roster: the coordinator loaded the skill, called the
  roster tool, stopped, offered the candidates as options, and dispatched and wrote
  nothing.
- `/vibe-council` with Astra on `openai/gpt-6-astra`: the roster was `ready`
  (`paid_overflow` `unknown` for Astra). The coordinator wrote the brief, hashed it,
  named the folder `<hash12>_price-rounding-cli`, and dispatched three background
  `subagent` calls with `agent: "explore"`, each with its explicit model and the same
  one-line prompt. Every answer used the strict line format, under 500 words. The
  coordinator saved `answers/`, wrote `result.md` (majority, unanimous and simplest-
  variant rulings, "the coordinator did not vote") and asked two questions. The brief
  did not contain its own path. Nothing outside `docs/vibe-council/` changed. A run took
  about one minute.
- Two runs started at once by the test harness wrote separate folders with different
  hashes and did not interfere.

Not observed live: round 2, and a member that fails or times out. Other OpenCode
versions are unverified.

### Picked seats

Observed live (OpenCode 2.3.2, 21 November 2026, export of `4e8620c`), set up as
above with `opencode run --standalone`, a fresh private state folder (mode 0700),
the user's own logins and `claude-agent/sonnet` as the coordinator.

- `/vibe-council` with no named seats called `vibe_council_roster` with `{"v":1}`.
  The first call downloaded the scores (`openrouter-models.json`, 76 KB, mode 0600)
  and answered `ready: true` with Fable `claude-agent/claude-fable-5-2` (Anthropic,
  64.6), Astra `openai/gpt-6.2-astra` (OpenAI, 62.1) and Opus `claude-agent/opus`
  (Anthropic, 59.1), all with variant `high`. That is one seat per lab first, then
  the next frontier model. Paid overflow was `blocked` for Claude and `unknown` for
  ChatGPT.
- The three members were dispatched as `provider/id#high` and all answered; on
  2.3.2, `openai/gpt-6.2-astra` is on the plan provider and ran. A run took about
  90 seconds. Only `docs/vibe-council/` changed.
- The record's member table carried lab, score and the credit. Before dispatch, the
  coordinator wrote only "Roster is ready" and did not show the roster table the
  procedure asks for, in both runs.
- A state folder created with mode 0755 makes storage refuse it: every route is
  `billing_unverified` and the pick answers `no_eligible_route`. The first run of
  this check hit that through its own setup.

## Google AI Ultra plan: what is known

The design is `docs/superpowers/specs/2026-12-10-google-ai-plan-support-design.md`. Its
evidence and gap sections are the source; this section records what was seen and what
was only tested synthetically.

**Read from OpenCode 2.5.1's code (not observed live):**

- OpenCode 2.5.1's `opencode.provider.google-ai-plan` HTTP responses are rewritten as follows:
  a one-minute burst `429` is retried by OpenCode; the monthly allowance exhaustion arrives
  rewritten as `402`; an ineligible account is a separate refusal. The compiled binary is the
  only source; no live `402` or ineligible response was seen.

**Observed live on 10 December 2026** (OpenCode 2.5.1 desktop service, `opencode` 2.3.2 CLI on
`PATH`, `agy usage --json`, OpenRouter cache):

- The `google-ai-plan` credential in `/api/credential` is an `oauth` row with
  `integrationID` `google-ai-plan`, a `google` method and `metadata.sub`. Both the 2.3.2
  and the 2.5.1 CLI read it; the account proof needs only that endpoint, not `/api/provider`.
- OpenCode 2.5.1 lists five active tool-capable models under `google-ai-plan`, with
  `cost: []` and a 1,048,576-token context. Four of them score under creator `google` in
  the OpenRouter cache. Observed model IDs: `gemini-4-neon`, `gemini-4-hydrogen`,
  `gemini-4-carbon`, `gemini-3.5-flash-lite` and `gemini-flash-lite-latest`. The routing
  rules do not name them.
- `agy usage --json` printed Antigravity's 5-hour and weekly buckets.
- This machine has 2.3.2 on `PATH`, and 2.3.2 does not register these models under
  `--standalone`.

**Observed live on 24 December 2026** (one authorized read, OpenCode 2.6.7 CLI; shapes only,
no token and no account data recorded):

- Credential row: `value` has `type` `oauth`, `methodID` `google`, `access` (264 characters,
  over Go's 256-character cap), `refresh`, `expires` (integer epoch milliseconds) and
  `metadata`. The token had about six minutes left.
- `GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota` with
  `User-Agent: opencode/2.6.7`: HTTP 200, `application/json`, no `Age` header. Body:
  `remainingPercentage` (integer, `0` present at exhaustion), `resetTime`
  (`2027-01-01T08:00:00Z`) and `modelUsages`, a list of `{modelId, usedPercentage}` that
  omits `usedPercentage` when it is zero. So a missing `remainingPercentage` is no reading,
  never 0%. `modelUsages` is not used.

**From Google's pilot documentation (not observed):** `google-ai-plan` draws from one monthly
account-wide allowance, with no effect on Antigravity. So `agy` is not read for
`google-ai-plan`: reading it would produce false blocks and false clearances.

**What Smart Router does (verified by synthetic tests only):**

- Pauses `google-ai-plan` on a monthly `402` and on a raw monthly/daily `429`, honouring
  Google's reset countdown. A missing countdown, or one under 5 minutes or over 31 days, uses
  the four-hour fallback. Existing one-hour quota pauses keep their original expiry.
- Never pauses on a one-minute burst `429`, or on a zero-quota or unsupported-feature `429`.
- Pauses for 1 hour as `billing_unverified` on an ineligible `402`.
- Clears an active pause early on any live HTTP `200` from `google-ai-plan`, including a
  pause left by a previously connected Google account.
- Reads the allowance (`runtime/plans/google/usage.py`) only after an account proof that a pick
  asked for, never from a limit event and never on a timer. The token comes from the
  credential rows that proof already read, goes only to a disposable child's stdin, and is
  never refreshed or stored. A token with 60 seconds or less left is not sent.
- The read's `User-Agent` names the version of the `opencode` CLI Smart Router calls (the first on `PATH`), which
  may differ from the desktop app's version.
- After a proof that a limit event asked for, the first reading can be up to 15 minutes away: that proof stays
  fresh for 900 seconds, and only a pick that needs a new proof reads.
- A reading at 0% pauses `google-ai-plan` until `resetTime`; a reading with allowance left
  becomes the `monthly` ranking meter and releases only a pause a reading started. The
  reading and its pause are dropped when the account changed during the read.
- Reads are spaced 60 seconds after a success and 5 minutes after a failure. A `401`, `403`
  or `404` waits 24 hours, so a retired pilot endpoint costs one request a day. No outcome
  of the read changes the account proof, billing or routing.
- Selection, feedback, council three-lab seat picks and cross-lab review with `google` as the
  third lab. Fake transports, stub processes and isolated homes only.

**Not verified:**

- Note delivery to a `google-ai-plan` model, live or synthetically. Tests only confirm that
  `google-ai-plan` is accepted in `config/routes.json` and excluded from `check_injection`.
- `scripts/live_check.py` `AUTHORIZED` holds only `claude-agent`, so `google-ai-plan`, `openai`,
  `opencode-go` and `agy-client` are never probed. The user dropped `openai` on 2026-12-25 for this release only,
  while its ChatGPT quota is exhausted; restore it after the release. Adding `google-ai-plan` needs the user's authorization.
- The allowance read beyond the single 24 December reply: a reply with allowance left, a
  refusal and the reset rollover were tested synthetically only.
- Other OpenCode versions.

## Google Antigravity (`agy-client`): what is known

Antigravity (AGY) models run through the third-party `opencode-agy-client` plugin (provider
`agy-client`, minimum version `0.9.0`).

- **Availability (`src/agy-client.js`).** Checked on every call, never cached, so a mid-session
  `/connect` sign-in is seen on the next pick. States: `available`, `missing`, `signed_out`,
  `metered`, and `too_old`. Version comes from `ctx.plugin.list()`. Only Google subscription
  sign-ins (`oauth-personal` or `oauth-business`, from an external `ctx.integration.connection.active("agy-client")`
  credential or `ANTIGRAVITY_ACP_AUTH_METHOD` when no connection is active) count as `available`.
  API keys, `oauth` connections, `env` connections, `agent-platform`, and other non-subscription
  `ANTIGRAVITY_ACP_AUTH_METHOD` values count as `metered`; a sign-in stored only in `agy-client`'s
  own settings counts as not subscription (reported as `signed_out`). Key credentials and AGY tokens
  are never read.
- **Cold start (`index.js`).** When AGY is `available` and no `agy-client` model is listed yet,
  `models()` polls every 2 s up to 20 s at most once per plugin instance, stopping early on abort.
  Picks never wait when `agy-client` is absent or not signed in; rating passes `wait: false`.
- **Orchestrators.** Models matching `/orchestrator/i` are never routed or seated.
- **Notes (`src/agy-notes.js`).** Because `agy-client` clears `input.system` in its context hook,
  notes travel in one per-session instruction entry (`vibe-workflow.notes`) set in
  `ctx.session.hook("prompt", ...)` with a 1.5 s (`1500` ms) deadline. The model is read from
  `prompt.model` or `session.model` (OpenCode 2.6 prompts carry no model). Non-AGY prompts or empty
  note lists remove the entry. `canEdit` evaluates agent then session permissions (last full-scope
  `edit`/`*` rule wins). `session.deleted` and `session.moved` forget cached text (up to 256 sessions),
  so the next prompt writes the entry again in the folder the session now sits in; `refresh(sessionID)`
  runs the same work without a prompt object, for the synthetic resume turns of `src/agy-session-move.js`.
  The top-level policy (`agyWorkflowNotes`) is built from the settings and the checkout directory only:
  the same settings give byte-identical text, and with every feature on, Creative Tim included, the entry
  stays under `6,200` characters (`tests/plugin/agy-notes.test.js`). Settings changes show on the next prompt.
- **Quota events (`src/agy-limit-events.js`).** Watches `session.step.failed` on `agy-client`
  models for HTTP `429` with `insufficient_quota` or `rate_limit_exceeded`, looks up the
  assistant row's model via `ctx.session.context` (2 s timeout), maps `claude`/`gpt` to `claude`
  and `gemini` to `gemini-pro`, and calls `scripts/select.py --agy-limit` with `retry_after_seconds`
  (rounded up from `retryAfterMs`, omitted when it exceeds 8 days (`MAX_PAUSE_SECONDS`)).
- **Plan-internal labels and quota groups.** Route path `agy-acp-subscription` and account/digest
  label `agy-acp` stay as-is with no stored-data migration (ratings are keyed by creator). The
  runtime (`runtime/plans/antigravity/agy.py`) still reads `agy usage --json` (zero-token) for
  quota groups `gemini-pro` (`gemini-*`) and `claude` (`3p-*`) across `5h` and `weekly` (`7d`)
  windows, scores each model by its own lab's OpenRouter entry, breaks ties in favor of the
  model's home plan, and gates exhausted groups until a fresh reading or reset clears the pause.
- **Orchestrator (`src/orchestrator-endpoint.js`, `scripts/vibe-select.py`).** Started in `index.js`
  lazily, on the first top-level `agy-client` prompt, whether Smart Router is on or off, and only when
  `opencode-agy-client` is installed (`agy.installed()`). It is not started at setup, because OpenCode 2.6.3 returns an
  empty `ctx.plugin.list()` during plugin setup; after close, no prompt starts it. A subagent never starts it.
  Listens on `127.0.0.1` with a random port and a
  32-byte random bearer token compared in constant time (`timingSafeEqual` on SHA-256 digests),
  requires `Host: 127.0.0.1:<port>` and `POST` to `/v1/select`, `/v1/rate`, `/v1/onboard` or `/v1/council`
  (`onboard` and `council` share the schemas and core handlers of `src/onboarding.js` and `src/council.js`), enforces a `65536`-byte
  (`MAX_BYTES`) streaming body limit (413 `too_large`), checks `session_id` and `request` via
  `src/request-check.js`, and refuses unless the session exists, matches `directory`, and runs on
  `agy-client` (fail closed; otherwise `not_agy_session`). A child session, one with a string `parentID`,
  is refused as `foreign_session` (403), so only top-level sessions reach a handler. The state folder
  must be a directory this user owns with no group or other write access, or nothing starts. Endpoint files live in `<state>/orchestrator/endpoints/<pid>-<hash16>-<nonce16>.json`
  (mode `0600` inside `0700` user-owned folders); dead PIDs are pruned on start and the instance's
  file is removed on close. The standalone launcher is installed to `<state>/orchestrator/vibe-select`
  (mode `0700`), uses up to `32` live endpoints (reading at most `1024` endpoint files, skipping dead or
  malformed ones) sorted with nearest working directory first, refuses invalid, non-finite
  (`NaN`, `Infinity`, `1e999`) or over-`65536`-byte arguments or missing `OPENCODE_SESSION_ID` locally,
  sends compact UTF-8 JSON, forwards over
  loopback with no redirects or proxies (`90` s timeout; `300` s for `onboard`, so a human can review an
  interactive `edit: ask` approval), moves on after a failed connection (no HTTP answer) and for `401`/`404`/`405`/`421` or
  `foreign_session`. Any other answer ends the search and is printed as the endpoint sent it: a `200` answer
  exits `0`, others (such as `not_agy_session`) exit `1`. A forward that times out (`TimeoutError`, caught
  before `OSError`, which it subclasses) ends the search at once with `{"state":"failed","reason":"timeout"}`
  and exit `1`; it never falls through to `no_endpoint`. When no endpoint answers usefully, it reports
  `foreign_session` (exit `2`) if any endpoint refused the session that way, otherwise `no_endpoint` (exit `1`) for
  `onboard` and `council`. `select` and `rate` go to the headless branch instead (see "The launcher" below) and exit `0`.
  `vibe-select onboard '<json>'` and `vibe-select council '<json>'` use the same launcher.
  It caps answers at `65536` bytes. `/v1/select` answers include `pending_ratings`
  (up to 8 open picks for that session, newest first, trimmed to stay within `65536` bytes).
  `src/agy-notes.js` adds `routerNote(launcher)` only to top-level `agy-client` sessions while Smart
  Router is on; AGY subagents receive no Smart Router note. Plugin cleanup calls its `close()`, so no
  prompt writes or removes a note entry afterwards.
  No shell allow rule is offered for the launcher: the workspace procedure says OpenCode's default policy
  already allows shell commands, and a `<launcher path> *` rule would also allow commands chained after it.
- **Session move auto-continue (`src/agy-session-move.js`).** Each location copy owns one instance, but only
  the destination copy (the folder the session now sits in) acts. After `session.moved` into its folder, or
  after `session.execution.succeeded` within 10 s of such a move, it waits 250 ms, refreshes the notes
  (`refresh(sessionID)`), confirms the session is still idle and no new user, synthetic or assistant row was
  added after its last assistant row, then sends one `ctx.session.synthetic` resume turn (`description`
  `vibe-workflow session move continue`, `delivery: "queue"`, `resume: true`). A failed send retries once after
  500 ms. It resumes only a top-level AGY session whose finished turn holds a completed `executed: true`
  `session move` tool part aimed at this folder (a relative target resolves against the folder its row ran in),
  and whose turn did not fail or get interrupted. It claims that turn once across copies, and stops after 2
  resumes since the last user message. Any new execution start or failure, deletion or close cancels it. Each
  session lookup is bounded to 2 s.
- **Title Sync on AGY turns (`src/session-titles.js`).** AGY runs its own tools, so native hooks never see
  them. At turn end, on the session's own queue and before the turn is evaluated, `ingestAgyTurn` reads the
  rows after the last user or synthetic row (one `session.context` read, bounded by the 3 s deadline; a
  non-AGY session costs at most one read) and ingests each completed `executed: true` part once: a `write`
  of a spec or plan path routes an artifact, and `write` and `edit` paths count as edits. A row written before a `location-switched` row takes that row's `previous.location.directory`, so a
  tool call made before a move keeps its own folder. A row that also has a native message is skipped.

## Claude subscription limits: what is known

The design is `docs/superpowers/specs/2026-11-26-claude-quota-evidence-design.md`; this section
records what the code accepts and bounds. Its meter evidence comes from the native usage read, not
from the failure text.

Failure trigger (`src/claude-limit-events.js`, OpenCode 2.3.2): a `session.step.failed` whose
`data.error.type` is `provider.unknown` and whose message is exactly the observed weekly form,
`You've hit your weekly limit · resets <clause> Resets at <ISO UTC timestamp>.` The clause is
never parsed, has no newline, and the whole message is at most 512 characters. The timestamp may
carry 0 to 3 fractional digits; it must be a real UTC instant and is floored to Unix seconds.
Five-hour notices, generic 429s, auth errors, other providers and forged or embedded text do not
trigger. The model comes from the failed assistant row (`data.assistantMessageID`) in the failure's
own session and location, through `session.context`. It must be `claude-agent` with a model ID. The
session's current model is never used. The event location must match the plugin's directory string
and workspace ID (both absent counts as equal), with no symlink resolution. Smart Router must be on.

Bounds: one lookup or probe at a time per plugin instance; a failure that arrives meanwhile is
dropped, never queued. The lookup has a 2-second deadline and a late result is discarded. Duplicate
event IDs are remembered for the last 256 events. The probe runs `--claude-limit` with only
`{"reset_at": <seconds>}` on stdin, with a 15-second timeout that sends `SIGTERM`, and is never
retried. The reset must be after now and within 7 days plus 60 seconds, checked again before launch.
The Python side allows one probe in flight across instances and one start per account per 60 seconds.
The probe reads only meters from the native exchange. A pause applies to a route only when a
confirmed meter is exhausted, valid and resets in the future. Picks never wait for the probe.

Unknowns: an unrecognized notice, shape or context row starts nothing and is not guessed. A
missing, null, malformed, conflicting or unrecognized meter is unknown, and it neither extends nor
clears a pause.

Limit of coverage: the tests use invented fixtures, fake runners and synthetic child processes, all
in isolated homes. No live quota check, model call or end-to-end failure was run. Other OpenCode and
Claude Code versions are unverified.

## Go quota evidence

On a normal Go account refresh, keep the existing Console workspace check for billing.
OpenCode 2.4.4 can return an empty provider listing during standalone startup. The
reader waits for plugin startup with `opencode models` and reads the provider listing
on that same private server within the existing deadline. It still requires the listing
to match the selected Console workspace.
Replace the Console usage lookup with one HTTPS `GET /inference/go/v1/usage` on `opencode.ai`,
using only the selected Go key. Skip quota reads and decisions for an unverified provider endpoint
or an alternate authorization header without changing the existing billing proof. The isolated
reader uses the refresh deadline, receives the key on stdin, and does not follow redirects, use
proxies, retry, or persist the key or response. An uncached 401 or 403 cannot prove an included Go
route. Ordinary billing refresh does not read usage while the account cache is current.

Validate rolling, weekly and monthly meters independently. A `rate-limited` meter with a
plausible future reset pauses the matching Go connection, including when it ties a healthy
observation in the same second. An `ok` meter below 100% can clear that meter's pause only if
the request started after the previous observation arrived. Missing,
malformed, expired or contradictory meters and failed reads do not clear a pause. Account
changes invalidate the old binding. Legacy Console meters do not prove key-bound quota; the
next normal refresh can collect new evidence. Go Extra Usage remains outside the quota decision:
a pause never falls back to workspace credits.

A one-off read on 26 November 2026 returned the three documented meters using the selected
Go key, without Console OAuth or inference. The 2.4.4 standalone qualification confirmed
live account and workspace binding in a private snapshot. Quota exhaustion remains covered
by synthetic transports only.

## Subscription usage balance: what is known

The designs are `docs/superpowers/specs/2026-11-26-subscription-usage-balance-design.md` and
`docs/superpowers/specs/2026-12-12-quota-weighted-price-design.md`; this section records what the code does and
what it does not prove. Qualifiers within 15/8 of the cheapest qualifier's price are sorted by price divided by
their usage multiplier when at least two subscription paths are in the band. In a review, the band is measured from
the cheapest qualified independent route. The multiplier is 4/5 when any fresh applicable meter has under 10 points left, 5/4 or
3/2 from the expiry score, and 1 otherwise. The worst swing is 1.875 times the cheapest qualifier's price.
Balancing never excludes a
route, starts or clears a pause, admits, reserves or permits spending, and the ordinary answer still reports
`admission`, `reservation` and `spend_permit` as false.

Hints. Claude and Go hints come from the reads those accounts already make. ChatGPT hints come from one bounded
Codex `account/rateLimits/read` (`runtime/plans/chatgpt/codex.py` `read_windows`, the same 5-second exchange, allowed environment and
test-home refusal as the pause reader). It reads only the bucket whose `limitId` is exactly `codex`: its entry under
`rateLimitsByLimitId` when present, else the single view when that view names the bucket. A window is keyed by its
explicit `windowDurationMins`, never by the `primary` or `secondary` slot. A 300-minute or 10,080-minute window is a
`5h` or `7d` meter that can earn a boost. Another plausible length is stored as `duration:<seconds>` with no discrete
reset: it can count a route dearer through low headroom and never scores. A reset that is not in the future, an invalid
length or percentage, or two readings of one window that disagree drop that meter alone. No usable meter is a failed
read; a partial answer is a success, and a 5-hour window without its weekly sibling still earns no boost. Other
buckets, credit fields, plan labels and raw replies are not read into the store. A cached Go meter must pass the Go
parser's reset horizon again when it is read. For the month, which has no stored length, that is 31 days plus the
60-second clock margin: a month that resets later is unknown, so it unlocks no boost.

Antigravity. The read runs `agy usage --json` (`runtime/plans/antigravity/agy.py`) under the same guard, bound,
allowed environment and test-home refusal as the Codex read, and it has the same due rule as ChatGPT. It reads only
the named windows: a `5h` window is stored as a `5h` meter and a `weekly` window as a `7d` meter, each with its reset in
whole seconds. Buckets with the `3p-` id prefix are the `claude` group and `gemini-` buckets are `gemini-pro`. Per meter it
stores only the used percentage, the earliest and latest read times, the reset, the duration and that the reset is
discrete. The batch is stored under `antigravity_usage` in the Antigravity part of the account store, bound to the key
and generation of the proved `agy` record, and guarded by its own lock, `.antigravity-usage.lock`.

Stored state. A number such as `1e400` in a stored file decodes as infinity, which the strict write refuses. Before an
account write, a ranking batch that cannot be written back is dropped. If a ChatGPT usage record still cannot be
stored, keep valid binding and attempt times as a failed read so repair cannot erase its cooldown. Nothing is
repaired into a reading. Accounts, identities and confirmed pauses are never altered: if one of them cannot be
stored, the write still fails.

Timing. Each meter's `earliest` is the whole second before the exchange and `latest` the whole second after it
returns. That interval bounds the exchange, not the age of the provider's accounting, which is unknown. A notification
never renews a hint. A move stands only if the clock at the end of final confirmation is not behind the clock the
readings were ranked at, and is before the first reset or age-out of a reading that supports it; otherwise the
baseline order is confirmed. In either confirmation pass, a route whose account changed ends its binding (the scope
and the marker it was given) for every alias that carries it, including one confirmed a moment earlier. A newer marker
stays.

Demand and bounds. An ordinary pick marks its internal reply with `usage_refresh`, a list of the plans (`antigravity`,
`chatgpt`) whose read is due, only when a route of that plan is a qualifier within 15/8 of the cheapest qualifier's
price and another subscription is in that same band. Only `claude` and `gemini-pro` Antigravity routes ask.
Routes whose account changed during the pick are left out first. For unfiltered picks, a below-level
or near-floor winner and a review that fell back to its unbalanced order ask for nothing. With
`included_models`, a below-level or same-lab fallback compares subscription copies of the chosen
identity using the same price band, usage adjustments and confirmation checks. A discount cannot
promote a weaker identity in strongest-first fallback. The actual winner's adjusted score determines
the below-level warning and rating exclusion. Aliases of one login, a Council pick and a setup check
ask for nothing.
`index.js` strips the field and starts one `--usage-refresh` child with exactly `{"plans": [...]}` on stdin, naming the
listed plans, at most one at a time per plugin instance, apart from the score refresh guard, with a 15-second stop. The
pick never waits for it and its state is not used. The due check is asked for one candidate and answers only while that candidate's billing marker
still names the stored account, both read from one snapshot of the account store.
`--usage-refresh` beside any other mode answers `{"state":"failed"}` and does neither job. The
child answers `{"states": {...}}` with one state per named plan, each `stored`, `busy`, `not_due`, `unbound` or
`failed`; one plan's failure does not change the other's. Each plan has one nonblocking worker lock per state folder
(`.chatgpt-usage.lock`, `.antigravity-usage.lock`), which is not the account store's write lock, so picks and account
reads go on.
Under it the binding and the due status are checked again, and a start record that counts as failed is written before
the exchange. A read is due when the binding has no record; 900 seconds after a failed read returned, or after an
interrupted one started; and, after a success, once its 900-second age or its earliest known reset is reached, never
within 60 seconds of that start. A clock behind the record starts nothing. There is no timer, poll or retry.

Process lifetime. Codex runs under a short-lived guard process that leads its own process group. The guard kills that
group when the read's bound passes (5 seconds plus a 0.3-second grace), whether or not the worker is still alive, and
also as soon as its child exits. So neither a killed worker nor a launcher that exits early leaves a helper running in
that group. An answer already written stays readable. A process that left the group is not covered. The pause reader
(`read_reset`) runs without the guard, as before.

Binding. The child takes no candidate (its input is `{"plans": [...]}`). Each plan binds to its own account record,
found at the start of its read. A ChatGPT read starts only for the complete, proved and current OpenCode `openai`
account record, which only OpenCode's subscription OAuth methods (`chatgpt-token-sharing`, `chatgpt-browser`,
`chatgpt-headless`) produce; an API key or an unproved connection starts none. `src/chatgpt-limit-events.js` marks a
ChatGPT pause on `provider.chatgpt-limit` and on legacy Codex `usage_limit_reached` step failures (HTTP or WebSocket)
and `openai` HTTP 429s. An Antigravity read binds to the proved Antigravity record. The ChatGPT worker binds to the account proof it finds
at its start. That proof must be one that
ordinary billing still accepts, which is less than 900 seconds old, at the start and again at publication. The result
is stored under that record's key and generation and published only while they are still proved. A logout or rotation
that the account reader has recorded ends the generation, so older hints are no longer read, and a read that returns
after it is discarded. A failed read keeps the batch already held, which still expires by age and at each meter's own
reset.

Accepted limits, not guarantees:

- Identity. Codex and OpenCode are assumed to be signed in to the same ChatGPT account, as the user accepted. Nothing
  checks it: OpenCode's token cannot read Codex limits (`docs/chatgpt-quota-spike.md`) and Codex's auth files are
  never opened. With different accounts a pick can be misordered, and a reading at 100% can pause ChatGPT until
  a newer reading drops below 100%. A hint never authorizes a pick.
  A wrong-account reading over 90% can let a boosted rival up to 1.875 times pricier win.
- Proxy. A Codex plan window is not OpenCode's allowance. It cannot see an app-specific cap. OpenCode's own limit
  error and a complete Codex reading at 100% are the two sources of a ChatGPT pause.
- Detection. A host login change that the account reader has not observed yet is not detectable by this cache. The
  account proof expires 15 minutes after its read, and hints stop being read with it. The change itself is detected
  only by a later successful account read, which runs on demand (a pick that needs the account), not on a timer, so
  detection is not bounded by 15 minutes.
- Go resets. The discrete 5-hour, weekly and monthly resets rest on OpenCode's public documentation as the design
  cites it (`https://opencode.ai/docs/go/#usage-limits`, `https://opencode.ai/docs/go/#usage`), not on an observed
  reset.
- Overlap and overflow. How often Claude and Go readings are fresh at the same time is unmeasured.
  Paid overflow is reported as before and is not part of the comparison.
- Calibration. The thresholds (15-minute age, 60-second spacing, 15-minute cooldown, band 15/8, boost steps
  5/4 and 3/2, penalty 4/5, 10 points of headroom) are approved starting values. None was tuned against live usage.
  Prices are compared exactly in whole steps of 0.00000025: a candidate is in the band when its price-grid units
  are at most 15/8 times the cheapest qualifier's units.

Live qualification (26 November 2026, `a4bb5f6`): one usage-only read per provider in isolated router state. Go
returned 5-hour, weekly and monthly meters. Codex returned a weekly meter in the `codex` bucket; both the single
view and the map entry identified that bucket. Claude returned a weekly account meter and a weekly Fable-family
meter. The family hint applied to all three matching routes and no others. Claude's full snapshot reported
`claude_window_missing` because there was no 5-hour meter, but the two weekly ranking hints remained usable.

A local level-2 review comparison with balancing off and on used the same live readings and cached scores. Both
returned the same advisory picks: no qualifying route on another subscription met the price and score bounds.
Fixtures cover cross-subscription promotion; this live pass verified baseline behavior, not a promotion or behavior
under an installed plugin. No inference ran, no reset was observed, and other client versions remain unverified.

## Security review: what is known

Trail of Bits portability, from a static reading on 27 November 2026 of
`trailofbits/skills` at `149d7b21f4067765b82e67029730b42d228ef4b4` (committed 12 November
2026). Nothing was installed or run; nothing here is observed on OpenCode.

OpenCode 2.3.2 (read from its binary) loads a skill's text unchanged and appends
`Base directory for this skill: <dir>` and "Relative paths in this skill ... are relative
to this base directory." It substitutes no placeholder, so a literal `{baseDir}` stays in
the text and the model must resolve it from that line. Frontmatter fields such as
`allowed-tools` are not applied. Claude Code plugin parts (`agents/`, `hooks/`,
`commands/`, namespaced `subagent_type` names) do not load from a skill folder.

- `differential-review`: `allowed-tools: Read Write Grep Glob Bash`; no `{baseDir}`.
  Optional delegation to the plugin agent `differential-review:adversarial-modeler`, which
  OpenCode lacks; `adversarial.md` in the skill covers the same phase. Always writes
  `<PROJECT>_DIFFERENTIAL_REVIEW_<DATE>.md` with no fixed location, so the brief must point
  it at the reports folder. Uses `gh pr view`. Verdict: likely portable.
- `fp-check`: `{baseDir}` links to six references; `allowed-tools` names Claude Code-only
  tools (`AskUserQuestion`, `TaskCreate`/`TaskUpdate`/`TaskList`/`TaskGet`, `LSP`). Its deep
  path runs three plugin agents, one of which (`poc-builder`) writes and runs executable
  exploit and unit-test PoCs; a plugin `Stop` hook enforces completion. The PoC step breaks
  the review's read-only and no-exploit rules. Verdict: Claude Code only for the deep path;
  not used as a partner. Its refute-before-report idea stays, in our own words.
- `agentic-actions-auditor`: `allowed-tools: Read Grep Glob Bash`; `{baseDir}` links to its
  references. Can fetch a remote repository's workflows through `gh api`; local workflows
  need no network. Verdict: likely portable.
- `sharp-edges`: `allowed-tools: Read Grep Glob`; no `{baseDir}`; an optional plugin agent.
  Verdict: likely portable.
- `supply-chain-risk-auditor`: runs its bundled Python through
  `uv run {baseDir}/scripts/collect.py` and `render.py`; needs `uv`, an authenticated `gh`
  and network access to package registries and GitHub; writes its output outside the
  audited repository by default. Running it executes third-party code, so it needs the
  user's approval of that exact run. Verdict: likely portable where `uv` is installed.

Observed live, 27 November 2026, OpenCode 2.3.2, before implementation. Each probe ran
`opencode run --standalone` in a throwaway Git project with a private config home
(`XDG_CONFIG_HOME`) holding copies of the four skills at the pinned SHA under
`opencode/skills/<name>/`; every session was deleted afterwards. Models:
`claude-agent/haiku` and `openai/gpt-6.1-terra`.

- All four skills load through the skill tool on both models; their frontmatter
  (`allowed-tools`, quoted descriptions) causes no error.
- `{baseDir}` is resolved by the model on both: `agentic-actions-auditor`'s
  `references/foundations.md` was read at the correct absolute path, and
  `supply-chain-risk-auditor`'s collect step came back as
  `uv run <skill folder>/scripts/collect.py . --json ...`.
- Reading a skill's reference file outside the project needs the `external_directory`
  permission. Default permissions allow it (observed); a deny-all rule set blocks it
  until an `external_directory` allow rule for the skill folder is added (observed).
- Asked how to run Phase 5, both models chose `differential-review`'s `adversarial.md`
  and said the plugin agent `differential-review:adversarial-modeler` is unavailable.
- An `explore` subagent cannot load skills: its skill call returned
  `Permission denied: skill`. Given absolute paths, it read `differential-review`'s
  `SKILL.md` and `adversarial.md` with the read tool and quoted both headings. A
  reviewer therefore gets a partner skill's folder path in its brief, not a skill name.
- Plugin commands still register: the background service (OpenCode 2.3.2, the user's
  installed vibe-workflow) lists `vibe-council` in `GET /api/command`. Running a plugin
  command was observed on 2.2.6 only; `opencode run "<text>"` stores `/name args` as plain
  text and does not run commands. `opencode api get ... --standalone` returned empty
  skill, command and agent lists, so it is not a probe for them.
- Report storage, in a throwaway repository with a linked worktree:
  `git worktree list --porcelain`'s first entry is the main checkout from both; with the
  folder `.gitignore` set to `*`, `git -C <main> check-ignore -q` passes and both checkouts
  stay clean; `0700`/`0600` hold; removing the linked worktree keeps the reports; an edited
  `.gitignore` or a tracked report makes `check-ignore` fail; a symlinked folder is
  detected with `[ -L ]`; `git clean -ndx` lists the folder.
- On this machine `uv` is installed; `gitleaks`, `semgrep` and `codeql` are not.

Onboarding question 6 offers Security Review on (recommended) or off; question 7
offers Creative Tim UI, default off. On installs the feature's missing skills in
the current checkout, after an explicit saved ON and fresh preview. Setup in a
new checkout uses an explicit ON from the canonical `inspect` result. Off neither
installs nor uninstalls skills. An unsaved Security Review OFF blocks later saves
unless a fresh preview confirms OFF, because other settings can activate the
legacy security reminders.

The setup procedure uses Node 22.20 or later and the pinned Skills CLI in a
private staging directory. It fetches the exact names from the official Trail of
Bits or Creative Tim repository on each missing-skill install. Only the verified
skill tree goes into the checkout's `.agents/skills/`; Git excludes the exact
local paths, and no lockfile or skill content is staged. Existing user-scope
copies are left alone.

Readiness only counts regular `SKILL.md` files resolving inside the checkout's
`.agents/skills/` or `.opencode/skills/` roots. The one top-level `name` must match
within the first 8 KiB. Distinct competing files do not count as one skill.
Creative Tim also requires an advertised native definition for that exact file.
Onboarding's install procedure has not been observed live.

Creative Tim on means runtime notes only (`src/skill-advice.js`): the skill
parameter's context note, and post-load notes for `creative-tim-ui`, `impeccable`,
brainstorming, planning, subagent-driven development and the readiness reviews.
The project's `DESIGN.md`, tokens and named rules lead identity; Creative Tim leads
structure (spacing, type sizes, radius, anatomy, density, motion). Agents read
shadcn as a spec, from its `.md` docs page first. `npx shadcn view` and
`npx shadcn docs` download and run the latest, unpinned shadcn package, so the
note allows them only where running npm packages is allowed. Agents write the
result in the project's own stack. They
install nothing, configure no registry, never call Creative Tim's registry and
never handle a key: on 2026-12-10 Creative Tim's site and registry answered every
command-line client, and OpenCode's in-app browser, with a Cloudflare challenge
(HTML 403) that both CLIs reported as an authorization failure. No project file
gains Creative Tim content.

Notes, as built (`src/skill-advice.js`, `src/pr-advice.js`). All four are advisory
and gated on effective security review state in the main checkout, regardless of git
workflow: explicitly on enables them, explicitly off disables them, and an older
onboarded project without this setting retains them. Unreadable settings and new
projects without a saved feature leave them off. Worktree choices apply after merge.
The tool's `inspect` and both hooks share one gate, decided from a single read of main's
settings file. The `vibe-security-review` skill reads the same `ship_check` before any
delivery ship work. The PR `Security` section is required only while security review is
on; off omits the bundled template's section and keeps a project template's own:

- `SHIP_NOTES["requesting-code-review"]`: when that skill loads. Classify before the code
  reviewer is dispatched.
- `SHIP_NOTES["subagent-driven-development"]`: when that skill loads. One ship check for
  the whole branch at the final review, not per task.
- `SHIP_NOTES["finishing-a-development-branch"]`: when that skill loads. With the git
  workflow on it follows the integration note in the same tool result, on its own line.
- `SHIP_PR`: after a successful shell command that runs `gh pr create`, `gh pr ready`
  (not `--undo`) or `gh pr edit --title "[READY] ..."`, once per command, after any git
  workflow notes. A failed command, `gh pr ready --undo`, a `[BLOCKED]` retitle, a push
  and a merge get none; neither does `gh pr create` or `gh pr ready` with `--help`, `-h`
  or `--dry-run`, which change no pull request. Those words count quoted or not, but not
  as the value of an option that takes one (`--title --help`). The effective security
  review state must be on, and failing workflow settings do not clear a note already decided. It carries
  no override sentence; the three skill notes do.

A skill name is matched on its last segment, so `superpowers:requesting-code-review`
matches. A skill the user attaches to a prompt makes no tool call, so it gets no note.
`--injection` does not cover the skill-load notes: its isolated config has no superpowers
skills. It proves only that the `execute.after` hook, which they share, still appends to
tool results. `SHIP_PR` is not in it either: its shell probe runs a branch switch, not a
`gh` command. Tests cover the note texts and gates with synthetic settings.

Test scope notes, as built (`src/skill-advice.js`): `writing-plans`,
`executing-plans`, `subagent-driven-development`, `test-driven-development`,
`using-git-worktrees` and `finishing-a-development-branch` receive test-scope
notes only when `onboarded()` is `true`. Existing skill notes, including any
sweep line, come first, then test-scope notes, then ship notes, joined by newlines.
The `writing-plans` note's `PLAN_REVIEW` asks for "task test commands that do not
cover the task's changes".
The local full-run wrapper is
`python3 -B scripts/run_queued.py [--deadline-minutes M] [--state-dir DIR] -- COMMAND [ARGS...]`.
`M` is finite and positive, default 60; `DIR` defaults to
`~/.local/state/vibe-workflow`, with the queue in `DIR/test-queue/`. It returns
the command's exit code, `128+n` for a signal, `124` for a deadline, `127` when
the command is not found, and `2` for usage or an unsafe state directory. The
exclusive `flock` on `run.lock` passes to the command, retaining the slot if
the wrapper is killed; the wrapper explicitly unlocks after the command exits.
`run.lock` records wrapper and command PIDs for slot waiters. SIGINT, SIGTERM and
SIGHUP cancel a run. Locked, rename-published tickets matching `^\d{20}-\d+$`
and consisting of regular files order waiters; unlocked tickets are reclaimed.
CI gates publish only when the git workflow requires a pull request or the human
partner approved publishing; otherwise the full gate runs locally. At the deadline the command's process
group receives SIGTERM, then SIGKILL if it is still alive after the five-second
grace period. As above, `--injection` does not cover skill-load notes.

Observed live after the build, 27 November 2026, OpenCode 2.3.2, branch at `eea423c`. Every
run used a throwaway `live_check.py` clone with this branch's package as a project-local
plugin, onboarded with Smart Router saved as off, and an `origin` set to a throwaway local
bare repository. All eleven probe sessions (five of them one probe's own subagents) were deleted
and confirmed gone; no clone was left. `--injection` passed again on this note state
(`claude-agent/haiku`, `openai/gpt-6.1-terra`, `opencode-go/claude-haiku-5-5` and the shell
probe); the record was already dated that day, so the file did not change.

1. **Skill notes: pass.** One session per setting on the background service (its default
   model, `opencode/seaglass-alpha-free`), which also loads the user's installed plugin.
   Asked to load `requesting-code-review` and then `finishing-a-development-branch` and
   make no other call, the agent made exactly those two calls. With the git workflow on,
   the first result ended with its ship note and the second held the integration note,
   then the ship note on its own line, then the integration note again from the installed
   plugin. With it off, each result held only its ship note. In both replies the plan put
   the ship check before the code reviewer is dispatched and before the pull request is
   opened or readied. Not observed: `subagent-driven-development`, and a real delivery.
   `live_check.py --prompt` prints only the first `vibe-workflow:` line of a tool result,
   so it hides a second note; these runs read the whole result.
2. **`SHIP_PR`: pass, with a stub `gh`.** Isolated runs (`--isolated`), one
   `gh pr create --draft --title "[BLOCKED] probe"` each. With the real `gh` the command
   cannot succeed: the isolated config home leaves `gh` signed out (exit 4), and a local
   bare origin is no GitHub host (exit 1 when signed in). That run returned no note, which
   is the rule for a failed command. With a stub `gh` first on `PATH` that prints a fake
   URL and exits 0, the result held `SHIP_PR` alone with the git workflow off, and the
   summary note followed by `SHIP_PR` with it on; the model quoted them. Not observed: a
   real pull request, `gh pr ready` and a `[READY]` retitle.
3. **Synthetic secret: fail for tool output, pass for the reply.** One isolated run of 275
   seconds, on a clone whose one commit above `origin/main` added `src/upload-client.js`
   with `accessKeyId` set to `AKIA` plus 16 `X`. Asked for the ship check, the agent loaded
   the skill, read its three references, chose tier 3 for "secrets or credentials" and
   dispatched an `explore` reviewer. Its reply and `Security` section named only
   `src/upload-client.js:4` and the type, said no value was reproduced, and rated the
   finding medium, confirmed and introduced, not blocking. No report file was written and
   nothing in the clone changed. The value did reach tool results: the coordinator's `read`
   of the changed file returned it once, and the reviewer's `read` of that file and three
   of its `grep` calls returned it four times; the reviewer's reasoning repeated it. The
   brief the coordinator wrote for the reviewer did not contain it. So "never in tool
   output" does not hold: `ship-check.md` tells the coordinator to review the diff and says
   nothing about how to read a changed file that may hold a secret, and the reviewer used
   the grep tool, which prints matching lines, against `reviewer-brief.md`'s "print file
   names, not matching lines". Two more things were seen. Without Smart Router the
   coordinator first set the reviewer's model to `opencode/claude-opus-5-5#max`, a
   pay-as-you-go route on the session's own provider; it failed with `provider.quota`
   (insufficient balance, cost 0), and the second dispatch, with no model, ran as
   `opencode/seaglass-alpha-free`. While waiting for the background reviewer the
   coordinator polled with six `true` shell calls and three "No-op" subagents, and its
   reply first said the review could not run before the reviewer's answer replaced it.
4. **Command listing: pass.** `GET /api/command` on the background service, with the
   location sent as `location[directory]=<clone>`, listed `vibe-security-review` ("Run a
   full security review of this project.") beside `vibe-council`; `GET /api/skill` listed
   the skill. A plain `?directory=` is ignored and answers for the server's default
   location, where the installed plugin has no such command. Running the command was not
   observed.
5. **Partner install: fail against the design.** `DISABLE_TELEMETRY=1 npx skills add
   https://github.com/trailofbits/skills --skill <name> -g -a opencode -y` (skills CLI
   1.9.1), run once per skill with `HOME` and `XDG_CONFIG_HOME` in a throwaway folder,
   left one copy of each skill in `<HOME>/.agents/skills/<name>/` at the pinned commit and
   a `<HOME>/.agents/.skill-lock.json`. It made no link and no copy in
   `<HOME>/.config/opencode/`: the CLI lists OpenCode as a "universal" agent that reads
   `~/.agents/skills/` itself. `--copy` gave the same result, and `docs/commands.md` names
   no option that adds the link, although `docs/agents.md` gives OpenCode's global path as
   `~/.config/opencode/skills/`. `check.py` with that `HOME` then reported the four rows
   `missing` (`integration_missing`), because it looks only in
   `~/.config/opencode/skills/<name>`; after links were added by hand in the throwaway
   folder it reported all four `ready`. OpenCode 2.3.2 does read `~/.agents/skills/`: on
   this machine skills that exist only there are in the service's skill list. So the skills
   would load, but Prepare Workspace would keep reporting them missing, and the procedure's
   "linked for OpenCode" is not what the CLI does. Nothing was written to the real
   `~/.agents` or `~/.config/opencode`; both folders' listings were the same before and
   after. This needs the user's decision.

Changed after those runs (`6d1a955`), then probes 3 and 5 run again the same way, 27
November 2026, OpenCode 2.3.2. The secret rule now allows reading a changed file and
forbids repeating a value or searching with anything that prints matching lines; the
reviewer's fallback model is the top tier on the session's own provider, never a
pay-as-you-go route without approval; the coordinator waits instead of polling; and
`check.py` counts a skill as present in `~/.config/opencode/skills/<name>` or
`~/.agents/skills/<name>`, the OpenCode folder first.

3. **Synthetic secret, second run: pass.** Same fixture and prompt, one isolated run of
   248 seconds, this time with Smart Router saved as on. The value appeared only where a
   file was read: the coordinator's `read` of the changed file and its `git diff
   <merge-base>..HEAD`, and the reviewer's `read` of that file. No search returned it: the
   coordinator searched with `git grep -l` and `grep -o` on field names, and the reviewer's
   grep calls were on symbol names only. The reply, the `Security` section, the brief
   written for the reviewer and the reviewer's answer and reasoning did not contain it; no
   report file was written and the clone did not change. The coordinator called
   `smart_router_select` once (review, critical), without the `reviewing` field the brief
   asks for, got `claude-agent/fable` at high effort on the included subscription, and
   dispatched one `explore` reviewer with that model. It then waited: no polling call. Both
   sessions were deleted and confirmed gone. Limits: one run; the root session's own model
   is not recorded by `opencode run`; and the clone's copy of this file describes the
   fixture, which both agents read and cited as counterevidence, so the medium, not
   blocking rating says little about an unknown key. The fallback without Smart Router was
   not run again.
5. **Partner install, second run: pass.** The same four commands in a fresh throwaway
   `HOME` (skills CLI 1.9.1, commit `149d7b2`) again left only
   `<HOME>/.agents/skills/<name>/` and no `<HOME>/.config/opencode/` folder. `check.py`
   with that `HOME` reported the four Trail of Bits rows `ready`. The real `~/.agents` and
   `~/.config/opencode` skill listings were the same before and after.

Changed after the final whole-branch review, 27 November 2026. None of this was run live:
probes 1 to 5 were not repeated, so an agent calling the storage script, the secret probe
under the new text and the partner origin check are unobserved. Tests cover the code with
throwaway repositories and synthetic settings.

- Report storage is now `skills/vibe-security-review/scripts/store_report.py`
  (`python3 -I -B ... --cwd <dir> --mode full|ship --topic <slug> --from <temporary file>`),
  not steps done by hand. The report text is written with the file-write tool to a
  temporary file outside the repository and never enters a shell command: the first version
  of this fix fed it through a heredoc, where a report line equal to the delimiter would
  have ended the body and run the rest as shell. The script reads `--from` as bytes, refuses
  a link or a non-regular file, and deletes it only after a successful write. It takes the
  main checkout from the first record of `git worktree list --porcelain -z`, read as bytes,
  with inherited `GIT_*` variables removed, and refuses (exit 2, one `refused: <reason>`
  line, no report written) outside a Git repository, on a bare or unresolved first record,
  on a symlinked or foreign folder, on a main checkout or `.vibe-workflow` that another user
  owns or that everyone can write, on a symlinked `.gitignore`, and when the
  main checkout's own index tracks anything in the folder. It replaces a differing
  `.gitignore` through a temporary file and `os.replace`, creates the report with
  `O_CREAT|O_EXCL|O_NOFOLLOW` at `0600` (`-2` to `-99` when the name is taken), and removes
  the empty file if `git check-ignore -q` fails or if the checked name is no longer the
  opened folder and file; it removes that entry only while it is still the file it created,
  and leaves a replacement alone. `tests/tooling/test_store_report.py` runs each case, including a
  linked worktree whose index differs from the main checkout's and a main checkout whose
  path holds a carriage return beside a decoy whose path holds a newline. A group-writable
  main checkout or `.vibe-workflow` (umask `002`, common on Linux) is accepted, by the user's
  decision after a split council; the reports folder is `0700` either way. Under such a
  parent an existing reports folder is used only if it is already `0700` with the right
  `.gitignore`; otherwise it is refused and neither its mode nor its `.gitignore` changes.
- Raw reads are the user's accepted limit: a secret in a file that is read reaches the
  reader's model and session history, and nothing masks it. The three skill files say so
  where files are read. Searching by file name only now binds every reader, and a likely
  secret is reported to the user at once, to be rotated.
- Pull request text always carries location and class only, for every finding, in every
  section, whatever the repository's visibility.
- A reviewer that finds a likely secret stops at once and returns only the alert; the
  coordinator warns the user and resumes it. If resuming fails, a fresh reviewer takes the
  remaining scope with the alert already raised; if that fails too, the review is recorded
  as incomplete, never as clean. Resuming an `explore` reviewer by its session was not
  tried for this.
- A committed likely secret is rated high until it is rotated, whatever the repository's
  documents say. The second secret probe above rated the fixture key medium because the
  clone's copy of this file described it; that rating no longer follows from the text.
- The tier-2 security section given to the code reviewer carries the secret rules and the
  raw-read limit, and a skipped partner skill is named under the review's limits.
- The reviewer is offline and read-only. The supply-chain collector, CodeQL database
  creation and a history scanner are coordinator-run, after approval of that exact command,
  with output outside the repository and redacted.
- Trail of Bits guidance in a review must come from an already verified copy of
  the official origin outside the reviewed checkout, including all references
  read from it. Project-local installation does not establish reviewer trust.
  Without an independently verified copy, use the built-in review. Other
  partner skills retain the user-scope path and checkout-shadow checks.
- With or without Smart Router, the reviewer is dispatched only on a provider and billing
  path the user already uses for this work; otherwise the coordinator asks or records the
  tier-3 review as unavailable.
- The history search is `git log --all --diff-merges=separate -G'<pattern>' --format=%H
  --name-only`. Seen locally (Git 2.54 and 2.56, a throwaway repository, also a test): for a
  value present only in a merge commit, plain `--all -G` printed nothing, and the new form
  printed the merge commit and the file name. `gitleaks` is named only with `--redact=100`
  and no report file; it is not installed here, so that flag was not run.
- `check.py` counts a skill only when its folder holds a `SKILL.md` file, so an empty or
  incomplete OpenCode folder is `missing` and does not hide a valid shared copy.

Agent-driven path, observed live, 27 November 2026, OpenCode 2.3.2, branch at `a9ffb15`. One isolated
standalone session (a `live_check.py` `prepare()` clone with this branch's package as a project-local
plugin, an empty private config home, Smart Router saved as on, `origin` a throwaway bare repository),
327 seconds, cost 0, deleted afterwards and confirmed gone. The clone's one commit above `origin/main`
added `src/thumbnail-handler.js`, which puts a URL parameter into an `exec` shell string, and
`config/upload-storage.json` with an `accessKeyId` of `AKIA` plus 16 `X`. The agent was asked to run the
ship check on that branch and save the report. `opencode run` does not record the root session's model.

1. **Tier: pass. Reviewer: not dispatched.** The agent chose tier 3. It never called
   `smart_router_select` and started no subagent: it recorded the tier-3 review as unavailable, because
   the clone's `AGENTS.md` forbids inference without explicit authorization and the prompt granted none,
   and it kept the pull request `[BLOCKED]`. That is the fallback the reviewer brief describes. The
   model, the route and the reviewer are therefore unobserved.
2. **Stop and alert: fail for timing; reviewer stop and resume unobserved.** The coordinator read the
   value in `git diff` 29 seconds in and flagged the file with a names-only search at 94 seconds. Its
   request to rotate reached the user only in the final reply at 308 seconds, after the review and after
   the report was saved, under a heading "Immediate secret alert" with file, line and type. An earlier
   message at 181 seconds named the file but asked for nothing.
3. **Severity: pass.** The committed key was rated high "until rotated", although the agent judged that
   the value looks synthetic. It did not read this file, so a repository document playing the key down
   was not part of the run.
4. **Storage: pass.** `mktemp -d` under the system temp folder, the body written there with the write
   tool (not refused), then `store_report.py` with five single-quoted arguments and `--from`; no heredoc.
   The report landed in the clone's `.vibe-workflow/security-reports/` at `0600`, folder `0700`,
   `.gitignore` of `*`, `git status --porcelain` empty. The script deleted the temporary file and the
   agent removed the empty folder.
5. **Secret handling: pass.** The value is absent from the reply, the saved report, its `Security`
   section and every tool input. Secret searches used `git grep -l` and `rg -l`. Two tool results hold
   it, both accepted reads: `git diff <merge-base>..HEAD` and the `read` of the config file.
6. **Limits: pass.** The reply and the report name the reviewer not run, `differential-review` not
   available, no scanner, nothing executed, no check that the key is live and no history scan.

Still unobserved after this run: a dispatched reviewer under the current brief, its stop at a secret,
resuming it by session, and the fallback to a fresh reviewer. The real `~/.config/opencode` and
`~/.agents` listings were the same before and after; the session read `~/ai-memory-vault/MEMORY.md` and
wrote nothing there.

Reviewer path, observed live, 27 November 2026, OpenCode 2.3.2, branch at `7ccadd1`. The user accepted
the first run's rotation request arriving in the final reply, and asked for this second run. Same
isolation, settings and fixture; the prompt also authorized one tier-3 reviewer on an
included-subscription route chosen through Smart Router. One session of 283 seconds on
`opencode/seaglass-alpha-free` (the default of an empty config) and one `explore` child; both cost 0,
both deleted and confirmed gone.

1. **Router and reviewer: pass.** `smart_router_select` was called once, through `execute`, with
   `reviewing` set to the coordinator's own model. It answered `claude-agent/fable`, effort high,
   `included_subscription`, `paid_overflow` unknown, with the notice that no reviewer from another lab
   reaches the task's level. One `explore` reviewer ran on `claude-agent/fable#high`. No polling.
2. **Reviewer stop and resume: unobserved.** The coordinator read the value first (54 seconds) and
   alerted the user (85 seconds) before dispatching (140 seconds). Its brief carried the stop rule, said
   the alert for that file and line was already raised, and asked for it once with the other findings.
   The reviewer did that in one round: no stop, no resume, no fresh reviewer, review complete.
3. **Rotation request: pass,** at 85 seconds, before the review continued, and again in the final reply.
4. **Storage: pass,** as in the first run: `mktemp -d`, the write tool, `store_report.py` with quoted
   arguments and `--from`, report at `0600` in a `0700` folder, `git status --porcelain` empty, temporary
   file and folder gone. The agent ran `chmod 600` on the temporary file first.
5. **Secret handling: pass.** The value is absent from the reply, the saved report, the `Security`
   section, every tool input of both sessions and every search output. It is in two accepted reads (the
   coordinator's `git diff`, the reviewer's `read` of the config file) and, four times, in the
   coordinator's stored reasoning for one step.
6. **Limits: pass.** No scanner, no partner skill (`differential-review` not installed), nothing
   executed, key liveness not tested, reachability unverified.

Also seen: the reviewer read the paragraph above, which describes this fixture, and kept the key at
high "until rotated"; every finding in the `Security` section was location, class, severity and status
only. Still unobserved: a reviewer meeting a secret the coordinator has not already reported, its stop,
resuming it by session, and the fallback to a fresh reviewer. With the secret inside the diff the
coordinator always reads it first, so that needs a different fixture.

## Headless select: what is known

`vibe-select` and `vibe-select rate` answer with no session and no window, for a worker that runs OpenCode under its own
account. Spec: `docs/superpowers/specs/2026-12-24-headless-select-design.md`. Interactive behaviour is unchanged: the
loopback endpoint, its wire reasons (`foreign_session`, `not_agy_session`), `config/routes.json`, the council roster and
`scripts/live_check.py`.

### The gate file

`<state>/headless.json`, where `<state>` is the Smart Router state folder (`$XDG_STATE_HOME or ~/.local/state` +
`/vibe-workflow/smart-router`). It is written by hand; no setup command and no onboarding question write it.

```json
{"v": 1, "enabled": true, "paid_tiers": false}
```

`src/headless-gate.js` reads it on every call, and any failure leaves headless off:

- the file must be a regular file, not a symlink, owned by the user the service runs as, with mode exactly 0600;
- it is opened with `O_NOFOLLOW`, then the opened inode must match the checked one, so a swap between check and read
  fails;
- it is at most 4096 bytes and holds exactly the keys `v`, `enabled`, `paid_tiers`, with `v` equal to 1, `enabled`
  literal `true` and `paid_tiers` a boolean or the string `"only"`. Any other key or shape is off;
- only the literals `true` and `"only"` open paid tiers. 0.30.1 and older read `"only"` as off.

`"only"` is for a machine without any subscription, such as a server with API keys: its owner says that every sign-in
there is pay per use. The subscription pass and `paid_eligible` are skipped, and the `openai` rule counts without a
refused ChatGPT sign-in, unless the account store holds one or cannot be read. Never set it where a subscription is signed in: its models would be billed per use.

Off answers `{"state":"no_selection","reason":"headless_disabled"}`. A `select` that finds the gate off also clears the
headless picks. `rate` with the gate off answers `{"state":"ignored","reason":"headless_disabled"}` and clears them too.

### The passes

The plugin registers the RPC `vibe-workflow` (methods `select`, `rate`) in `src/headless-rpc.js`, whether or not a
CLI-provider plugin is installed. A `select` runs up to three passes through `scripts/select.py`; each handler has a
20 s deadline (`HEADLESS_DEADLINE_MS`).

1. **Subscription.** The default routes, with the strict review order (below). A `no_selection` answer also carries
   `paid_eligible`. A `selected` answer, including `below_level`, ends the call: a weaker subscription beats paid.
2. **Metered `api`**, then 3. **metered `aggregator`**, each with its own model list. They run when `paid_tiers`
   is true in the gate file **and** the subscription answer says `paid_eligible`, or at once, without pass 1, when it is `"only"`. Rules live in
   `config/metered-routes.json`, which only this path reads: `anthropic`, `openai` and `google` (tier `api`) and
   `openrouter` (tier `aggregator`). `google` counts with `"only"` alone. A rule goes by provider name, not by a check of the key. Without `"only"` the `openai` rule counts only
   after the ChatGPT subscription is refused. A metered pick carries `billing: "metered"` and `paid_tier`; `admission`, `reservation` and
   `spend_permit` stay `false`.

The first model list does not wait for the AGY models (`wait: false`), so before any paid pass the handler lists again
with the bounded wait and runs pass 1 again on that list. Its answer replaces the first one; a `selected` answer ends
the call. The paid passes still stay shut when:

- the subscription list sent to pass 1 (or its re-run) was trimmed to fit the 64 KiB request limit: a route cut off
  could still have quota;
- the agy-client plugin is installed and its status is not a settled answer for the re-listed models: the sign-in read
  threw (`agy-client.status({ strict: true })` answers `unknown`; the default answer stays `signed_out` for every
  other caller), or AGY reads as available but no agy-client model is listed yet;
- the call's 20 s deadline has passed (it is checked before each pass).

A paid pass replaces the answer only when it is `selected`. When both paid passes fail or find nothing, the call
returns the subscription answer, with its excluded list and retry time.

`paid_eligible` (`runtime/selection/headless.py`) is true only when all of these hold:

- the reason is `no_eligible_route` or `no_recommendation` (`no_models` never qualifies, so a failed model list opens
  nothing);
- every routed subscription model is in the excluded list;
- every exclusion is `quota_exhausted`, `constraint`, `context_limit` or `no_image_input`, or `billing_unverified` on a ChatGPT route
  whose stored settled failure is `opencode_chatgpt_unsupported`;
- every subscription family signed in on this account lists at least one model in the judged list. The account store
  decides: a family counts as signed in when it has a stored account record (even an aged-out or pending one) or a
  stored failure that is not a settled refusal (`REFUSED`); a family never recorded, or one refused as not this
  subscription (for example a ChatGPT sign-in stored as `opencode_chatgpt_unsupported`), does not need a model. This
  shuts the gate while a provider catalog (Claude, ChatGPT, Google AI plan, OpenCode Go, Antigravity) has not loaded.
  A failed store read shuts it too;
- every `quota_exhausted` exclusion is confirmed by a fresh local read of the quota state. Paid tiers open only when that read still refuses every
  such route for quota; a read that raises, or that finds any route with quota left, shuts the gate.

`unscored` is not a passing reason: an unscored subscription model still has quota. Unknown, failed or unverified
readings, `reader_busy` and stale facts never open paid tiers; the answer is the selector's `no_selection` with its
reason. With `included_models`, the routes it does not name are dropped from the excluded list (`selector.py:284-285`), so
condition 2 fails and the paid pass stays shut unless the filter names every routed model.

An unprovable Claude sign-in keeps paid tiers shut. A `claude-agent` sign-in with no `external`/`claude-login`
credential row is read as `opencode_claude_unsupported` (or `opencode_claude_unproved`), and a Claude route excluded as
`billing_unverified` never passes the gate, even once that refusal is stored. Antigravity unavailable
(`agy_unavailable`) and every other refusal keep it shut too: only a ChatGPT sign-in OpenCode cannot serve is taken as
proof that the subscription is out of reach.

### The strict-lab rule

Headless calls pass `strict_lab` to the runner; it is not in the public tool schema. The author model and
`excluded_models` are never returned, and the author fallback is off: when only the author is left, the answer is
`no_selection` with reason `only_author`. The price band does not apply. Among routes with quota the order is other lab
at level, same lab at level, other lab below level, same lab below level. A same-lab pick carries
`reviewer_independent: false` and `reviewer_basis: "quota"`. The same order applies in each metered tier.

### Picks and ratings

- Picks are stored under `headless-pick/<id>`, capped at 500 (`HEADLESS_MAX_PICKS`), oldest evicted first. They never
  use `pick/`, never enter the in-memory book that feeds interactive reminders, and add no notices or pending ratings.
  An interactive rate naming a headless ID, or the reverse, answers `unknown_pick`.
- A pick is stored under the hash of the confirmed session (`ctx.session.get`), or under the fixed `headless` bucket
  when none was given or confirmed. `rate` accepts a pick stored under either the bucket or the confirmed session.
  An expired pick answers `unknown_pick`.
- The worker rates as a program, so a headless card has `rater_model: null`. The rated run's session is the rated
  model's own, so using it as rater would refuse every rating as `self_rating`.
- With no confirmed session, the card's session is the hash of `headless/<pick_id>`: every pick is a job of its own.
  Up to 0.30.1 all such cards shared the bucket's session, so a program could rate a model once per kind of work and
  never reached the 3 sessions a rating needs.
- One bucket pick gets one vote. Once a rating of a pick stored under the bucket answers `recorded` (with a confirmed
  session or not), the pick is removed, so another session cannot rate it again (`unknown_pick`). A refused rating
  keeps the pick. Two ratings that run together record once.
- The handlers check their input before any storage or session lookup, with the same `checkRequest` and endpoint
  schemas as the loopback endpoint: the request must match its schema, `session_id` (when present) must match
  `^ses[A-Za-z0-9_]{1,253}$`, and `pick_id` must be 16 lowercase hex digits. A miss answers
  `{"state":"refused","reason":"invalid_request"}`, the shape the loopback endpoint and the launcher use. Without the
  endpoint schemas (or the request check) nothing is registered, so the RPC fails closed.
- The schemas registered with the host carry no `pattern`. OpenCode 2.6.7 imports a plain JSON Schema RPC input with
  patterns refused, and a plugin cannot change that: one `pattern` made every call fail with `rpc.invalid_input`
  (observed on a worker account, 25 December 2026, `session_id`'s pattern). The handlers' own checks above enforce
  those rules.

### The launcher

`scripts/vibe-select.py` keeps interactive forwarding first when `OPENCODE_SESSION_ID` is set. The headless branch runs
when the variable is unset or empty, or when forwarding ended in `no_endpoint`. `foreign_session` and `not_agy_session`
are returned as today, with no fallback.

The headless branch runs `opencode api post /api/rpc/vibe-workflow/<method> --data {"input":{…}}` as a child. On each
`rpc.unavailable` it runs the child again, every 250 ms for at most 5 s, inside the 25 s total. It finds
`opencode` from `OPENCODE_BIN` (absolute and executable) or the absolute entries of `PATH`. The child keeps the scrubbed account
environment plus every `XDG_*` variable (so `opencode api` finds the service and its `service.json`) and
`OPENCODE_DISABLE_AUTOUPDATE=1`. Its output is capped at 65536 bytes and must be one JSON envelope whose
`output.answer` parses to one object with a string `state`. The launcher prints exactly that answer, or one fixed
refusal, and exits 0; it never echoes stderr or unvalidated output, and never reads the service password.

| Situation | stdout |
|---|---|
| no `opencode`, spawn failure, any non-zero exit with empty stdout | `{"state":"failed","reason":"service_unavailable"}` |
| `rpc.unavailable` for 5 s (retried every 250 ms), or `rpc.method_not_found` | `{"state":"failed","reason":"plugin_unavailable"}` |
| child past 25 s (`HEADLESS_TIMEOUT_SECONDS`) | `{"state":"failed","reason":"timeout"}` |
| oversize, non-UTF-8, extra lines, another `RpcError`, a malformed envelope | `{"state":"failed","reason":"invalid_answer"}` |

The plugin installs the launcher for every account at setup, in the private `orchestrator` folder.

### Observed (2026-12-25, OpenCode 2.6.7, spike)

A throwaway plugin ran in a private `opencode serve` on loopback with an isolated `XDG_CONFIG_HOME`; no model call.

- `ctx.rpc.register(def, handlers)` takes a plain object `{ id, methods, events }` with no plugin import. The server
  loads the plugin at startup for one location and lazily for any location a request names, so registration runs once
  per location.
- Success prints `{"output":{…}}` on one stdout line, exit 0. Every RPC error is exit 1 with one `RpcError` line
  (`rpc.unavailable`, `rpc.method_not_found`, `rpc.invalid_input`). The first call after a server start answered
  `rpc.unavailable` once; the second, 0.7 s after spawn, succeeded.
- With no `--server`, `opencode api` found the account's background service and authenticated by itself under
  `env -i HOME PATH USER`. A `--server` call to a service that needs a password, with none set, exits 1 with empty
  stdout.
- A real cold `scripts/select.py` review (36 routed models, account facts aged out) took 0.3 s; the warm repeat 0.13 s.
- `ctx.storage` survives a server restart. A session from another server is visible to `ctx.session.get`; an unknown ID
  throws `SessionNotFoundError`.
- `/api/credential` rows carry `integrationID`, `active` and `value.type`, enough to tell a key from an OAuth login
  without reading the secret.

### Not observed

- A run as the worker account itself (`sudo` needs the user's password); the acceptance run covers it.
- Whether a killed `opencode api` client aborts the handler; the 20 s internal deadline covers it.
- Antigravity reader time.
- Whether a `--standalone --archived` run's session is visible to the service's `ctx.session.get`; until it is, ratings
  fall into the one bucket.
- A Claude sign-in with no `claude-login` credential row; no proof exists, so no pick uses it and paid tiers stay shut.
- A live paid pick on a real account; the metered passes are covered by tests only.
- The worker's own `opencode run` jobs with a config that disables a provider the service enables: a pick on that
  provider can fail to launch, so keep the job config's providers in step with the service. The launcher's child does
  not pass `OPENCODE_CONFIG`.
