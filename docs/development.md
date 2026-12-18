# Development

This branch contains only the OpenCode advisory selector. Python 3.11+ standard
library and JavaScript ES modules are sufficient; no install or build step exists.

Work on task branches in separate worktrees. Preserve local changes, credentials,
native configuration and other plugins. Do not install, activate, publish or run
inference without authorization covering that action.

Write behavior tests before nontrivial changes. Validate, commit, then run:

```sh
python3 -B -m unittest discover -s tests -t .
node --test "tests/**/*.test.js"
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
`google-ai-plan`, `openai`, `opencode-go` and `agy-acp`) are accepted but never probed, so a new route never extends the authorization. One that is gone is replaced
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
  node --test "tests/**/*.test.js"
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
is preferred while its effective price (list price ÷ quota multiplier × subagent-only preference) is at
most 15/8 times the cheapest qualifying non-author's. Otherwise the pick is the ranked pick among
non-author models. A same-lab pick carries `reviewer_basis`: `"price"` when an other-lab reviewer was
out of band, `"level"` when none qualified. `index.js` shows the same-lab notice once per session,
whichever basis comes first. Paused routes follow the same rule, priced at multiplier 1.
After the other-lab step confirms nothing, the fallback among the remaining peers reorders by quota only
within the list-price band, so a quota-penalized other-lab peer can still be picked when it is the only one left.
`reviewer_independent` describes the final pick's lab, so a below-level pick from another lab can be true;
the below-level notice still applies.

Fresh dispatches get a one-time note. When a fresh `subagent` (or a direct `task` or `agy_subagent`
start with no resume id) runs a model that matches no Smart Router pick or council seat offered in
that session, the plugin adds the advisory note once per model per session. The record is memory only,
so an OpenCode restart clears it. The note never appears on a resume, on an AGY error, or with Smart
Router off, and it never blocks the dispatch.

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
more agent-hours gets one effort step more; the level never changes. The formula, caps and decay are in `docs/superpowers/specs/2026-11-24-router-feedback-design.md`; this file
does not copy them. A key gets no adjustment until its cards come from at least 3 different sessions. A missing,
damaged or oversized store means no adjustment, and picks fall back to catalog scores. A model cannot rate itself,
on any provider. A session gets one vote per model and kind of work, and can vote again only after 5,000 newer votes
evict its old one. Smart Router sends nothing anywhere; cards stay in that file. A hosted coordinator's own transcript
may still keep what it typed, such as a comment.

## Rating reminder: what is known

When a `subagent` dispatch names a model from an open, rateable pick in the same session,
the plugin links the child to that pick. A `session.execution.succeeded` or
`session.execution.failed` event for the child marks the pick ready. On later steps, the
`context` hook appends up to three ready picks to the `subagent` tool's `model` parameter
description, after the model and router notes, newest finish first. It shows one pick per
parent session, dispatched catalog model and work kind, even across provider aliases. The parameter schema is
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

Matching uses discovered names, IDs and catalog keys. A concrete AGY ID retains its effort suffix.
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
later matches. The plugin does not poll, scan chat history or check GitHub for a
planless edit alone. `session-titles.test.js` counts status, PR and title calls.
Only the root owner saves the binding. Moving a session invalidates pending evidence.

An exact creation result or a unique open PR matching an explicit push to the
same GitHub origin can pin delivery. Branch names alone cannot. Compound commands,
unknown exits, ambiguous remotes and forks do not qualify. Only a pinned or otherwise
verified PR and the existing cleanup rules can finish the meter.

Both CLI entry points use `beginRun` for one validated invocation. A runner can
report completed edits or structured delivery with exit zero. The ACP adapter
handles edits only: an allowed `session/request_permission` supplies an unambiguous
path, and a `tool_call` or `tool_call_update` must report `completed` for the same
`toolCallId`. A changed path invalidates the match. The adapter flushes before
release, without waiting for a host snapshot. Missing IDs or paths, text summaries
and shell updates do not count. The tests use a fake transport and a second fake
runner. Live ACP payload coverage and structured shell exits remain unverified.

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

Claude applies limits to account windows, families or models. Go applies
workspace windows across models. Antigravity uses a zero per quota group and
window from `agy usage` or a group limit from `agy acp`. Google AI and ChatGPT
use their existing limit events. Google's queued-event comparisons use the
same four hours; account ineligibility is a separate one-hour pause.

For each new path in `config/routes.json`, add a real adapter case to
`tests/runtime/test_quota_cooldown.py` and tests for scope and recovery.
Selection and council must agree. Reuse existing reads; never poll.

### On-demand ChatGPT cooldown recheck

The local Codex login remains the reference for the cooldown estimate. Smart
Router assumes it represents the same plan as the OpenCode token-sharing login.
The read cannot verify OpenCode's app allowance. Without a usable reset,
Smart Router pauses ChatGPT for four hours. A new OpenCode usage-limit
error invalidates any revised estimate. Cached Codex quota evidence can move
only the pause that was present when the read started. The plugin allows at
most two limit-mark workers and retains only the newest pending notification.

When a paused, billable route could fill an unmet pick or council seat, the
request can use one bounded Codex quota read. It shares the ranking reader's
lock and spacing. Synthetic tests cover an early weekly reset, concurrent picks,
account rotation, and stopping the Codex child when the request is cancelled.
Revised estimates report `source: "codex"` and `recovery: "unverified"`.

A plan can reset before its scheduled time while other plans cover every pick,
so no inline recheck runs. While a scored ChatGPT route is held for quota, a
pick therefore asks for the background usage read when it is due (normal
spacing: 900 seconds after a success). A fallback pause, which no Codex batch
can revise, asks for nothing. When that read stores a batch, it
revises the active pause under the same checks as the inline recheck. The pick
itself never changes; the next one sees the plan again.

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
- Selection, feedback, council three-lab seat picks and cross-lab review with `google` as the
  third lab. Fake transports, stub processes and isolated homes only.

**Not verified:**

- Note delivery to a `google-ai-plan` model, live or synthetically. Tests only confirm that
  `google-ai-plan` is accepted in `config/routes.json` and excluded from `check_injection`.
- `scripts/live_check.py` `AUTHORIZED` holds only `claude-agent`, so `google-ai-plan`, `openai`,
  `opencode-go` and `agy-acp` are never probed. `openai` is out for this release only, while its ChatGPT quota is exhausted. AGY cannot be: its models are not OpenCode chat models,
  and it never sees OpenCode's tool descriptions. Adding `google-ai-plan` needs the user's authorization.
- Google's own usage meter (it is "coming soon") is unobserved.
- Other OpenCode versions.

## Google Antigravity (`agy acp`): what is known

The route (`agy-acp-subscription`, provider `agy-acp`) uses the local official `agy` CLI for
delegated subagents and Council seats via `agy_subagent` (`src/agy-acp.js`), alongside OpenCode's
native `google-ai-plan` connection.

The direct `/vibe-agy-cli` command reports the user's permission, not sign-in.
Only `on` and `off` write `$XDG_STATE_HOME/vibe-workflow/agy-cli/enabled.json`
(default state root: `$HOME/.local/state`). The command makes no model or
CLI call. Project settings and `state_dir` cannot enable AGY. Missing or
unsafe grants mean off, including on upgrade. The plugin and Python reader
check independently, including cached routes and queued usage reads.
Opt-out blocks new turns and resumes, not cleanup or already dispatched
turns. It does not erase quota pauses or govern unrelated shell processes.

Project onboarding can check for an executable on absolute `PATH` entries
before opt-in, without starting `agy` or reading sign-in. Its AGY feature is
read-only and points users to `/vibe-agy-cli on` when they ask to enable it.
While permission is on, a first-onboarding or requested sign-in check uses the
same bounded usage reader and returns only a readiness state, without storing
quota or account proof. Repeat onboarding skips the probe.

**Observed live on 12 December 2026** (`agy` 1.5.30):

- `agy models` prints tab-separated `<id>\t<Name>` rows covering Gemini 4 and Claude models with
  effort suffixes (`-low`, `-medium`, `-high`, `-xhigh`). `src/agy-acp.js` caches and folds them
  into base `agy-acp` entries with ordered `variants`.
- `agy usage --json` returns zero-token (`usage.total_tokens == 0`) quota buckets for two groups:
  `gemini-*` (`gemini-pro`) and `3p-*` (`claude`), with `5h` and `weekly` (`7d`) windows.
- `agy acp --stdio --process-per-session` accepts JSON-RPC 2.0 `initialize`, `session/new`,
  `session/load`, `session/set_config_option` (`model`, `thought_level`, `mode`), `session/prompt`,
  `session/cancel`, and `session/request_permission`.
- With live inference authorized, OpenCode 2.3.2 in a disposable clone checked a named Council
  seat and called `agy_subagent` through Code Mode. The returned model reference, completion
  status and arithmetic answer matched. The test session was deleted.
- With a local tool harness and the real CLI, Gemini and Claude each read a scratch file,
  recalled a random code on resume and answered a writable-mode prompt. A different parent
  could not resume either session. A cancelled Gemini turn was followed by a successful new
  session. A read-only edit attempt and an edit denied by the harness left scratch files intact.
  Approving an edit for one exact path changed the expected text in that file.
- With only the local CLI catalog, Smart Router selected an `agy_subagent` route and the Council
  returned both named and automatic seats. All three responses kept the authority flags false.

**What Vibe Workflow does (verified by synthetic tests and fake ACP/CLI harnesses in isolated homes):**

- Proves local `agy` sign-in directly via bounded, zero-token `agy usage --json` without touching
  OpenCode's `/api/credential` endpoint; an unavailable or unauthenticated CLI refuses as
  `agy_unavailable` (`billing_unverified`).
- Scores each base model by its own lab's OpenRouter entry. An unrecognised base model never
  borrows another lab's score; a unique exact-key or dated OpenRouter row still scores it.
- Gates a quota group (`claude` or `gemini-pro`) when fresh `agy usage --json` meters report
  0% remaining with a future or unknown reset, or when `agy_subagent` records a live ACP quota pause
  (`--agy-limit`), until a fresh reading confirms recovery or the reset passes. A bucket without
  a reset can prove sign-in but cannot clear a pause. Conflicting readings cannot clear it either.
  A partial reading cannot clear an exhausted window it omits. A failed delegation waits for the
  group pause write attempt before reporting the quota failure. Missing balances suspend billing
  without clearing the previous binding's pauses. Explicit sign-out ends that binding.
  A quota error after observed work delivers `agy_quota_interrupted` with `work_started: true`;
  never replay it as a failed launch.
- Ties at equal price and score go to the model's home plan (Claude models on the Claude plan,
  Gemini models on `agy-acp-subscription`). Smart Router can then reorder ties within the band
  using fresh `agy` `5h` and `7d` meters; the Council keeps the home-plan rule only.
- On launch and resume, OpenCode checks the caller's `subagent` permission for `general`
  (implementation) or `explore` (`read_only: true`). The assertion also includes `agy_subagent`
  when a non-`*` rule targets it or the caller's rules are unavailable. Forwarded requests
  use the child role in the originating session. OpenCode owns prompts and saved approvals.
  Like native OpenCode, “Always allow” proposes the role for delegation, `*` per action for
  file and search tools and `websearch`, and the site (`origin` and `origin/*`, as OpenCode's
  `Permission.site`) for `webfetch`. For `external_directory` it proposes the enclosing
  `.git` or `.hg` project or the directory itself, including `/*` at the filesystem root.
  These are choices in OpenCode, not automatic grants. They apply to the current project
  and do not override configured denials. Shell requests use existing rules without proposing
  new command prefixes. AGY receives only one-time approvals. Cancellation stops new checks
  and prevents late approvals reaching AGY. OpenCode 2.3.2 cannot withdraw a pending prompt
  through the plugin API;
  choosing “Always allow” there can still save a project rule.
- Keep the working directory within the parent session directory. Forwarded file requests
  check all named and resolved paths, including both ends of moves. OpenCode checks
  `external_directory` before access outside the session and its non-root worktree.
  An approval cannot follow a link retargeted while waiting. `..` after a link resolves
  from the link's target, as the file system does, and both spellings are checked. A path
  through a file is asked about like any other; the access itself then fails, as it would
  natively. The bridge cannot lock
  paths after handing control back to the CLI. `read` covers file reads and `edit` covers
  writes, moves, deletes and both single and batched replacements. Edit text is never a
  permission resource. Searches use `grep` or `glob` patterns; web operations use `webfetch`
  URLs or `websearch` queries. Shell requests check explicit external working directories
  and the full command as `shell`. The plugin cannot call OpenCode's native shell scanner
  to check embedded commands and inferred directories separately. A rule denying one
  command may not match a compound command containing it. Both roles use the same
  translation and ask OpenCode about each supported request, including sensitive paths.
  `read_only: true` requests a review with AGY `--sandbox` and `mode: "plan"`.
  This is not a guarantee against writes. Explore may allow shell commands, and AGY
  can restrict tools independently. When the sandbox blocks a command (network, for
  example), AGY retries it with `BypassSandbox: true`; a native subagent has no sandbox,
  so that retry is an ordinary `shell` request that OpenCode's rules decide.
- The goal is parity with a native `general` or `explore` subagent: where native OpenCode
  allows or asks, the bridge must not refuse on its own. Like native `subagent`, a launch or
  resume from a session that already has `experimental.subagent_depth` ancestors returns
  `agy_depth_limit` before any check. Plugins cannot read that setting, so the bridge uses
  OpenCode 2.6.0's default, 2; a raised limit still stops AGY at 2. Remaining refusals:
  unknown tool kinds, unknown shell or file input fields (which could name another path),
  dangling links, and malformed input. AGY's own rules control actions that never ask the host:
  the CLI read a synthetic `.env.example` in the workspace without requesting permission.
- Both `agy_subagent` and Vibe's direct `task` (`agent: "Vibe"`) start the turn in the background
  and return `{ status: "started", session_id, model_ref, note }` once `session/prompt` is sent
  (`task` also returns `metadata: { runner: "agy_subagent" }`). Setup errors, permission
  refusals, and launch-signal aborts before the prompt is sent still come back from the tool call
  (`task` throws; `agy_subagent` returns JSON). Once started, the tool's abort signal no longer
  cancels the turn; the outcome arrives later as one `<background-result kind="subagent">`
  message in the parent session. Each turn closes its ACP session to release the worker. Loading
  its history requires the same OpenCode parent, project/location/workspace, working directory
  and mode. A pre-prompt abort, the 120-minute prompt deadline, or
  `agy_subagent { session_id, cancel: true }` sends `session/cancel` and retires the session ID.
  A pre-prompt abort returns `status: "cancelled"` with `stop_reason` `"timeout"` (for a caller's
  `TimeoutError`) or `"cancelled"`. The 120-minute prompt deadline delivers `state="cancelled"`
  with `stop_reason: "timeout"`. Calling `agy_subagent { session_id, cancel: true }` from the
  parent returns `{ status: "cancelled", session_id }` and delivers no `<background-result>`.
  For live validation, let the plugin own the prompt deadline. Use `--prompt` or `run_model`
  without a timeout; do not wrap `agy_subagent` in `AbortSignal.timeout`. Only nonblank `end_turn`
  replies count as `completed` and qualify for a rating. The bridge adds no output size limit.
  Refused or cut-off turns deliver `agy_incomplete_reply`. With no final text after a refusal,
  `end_turn` delivers the first failure and a safe `operation` label:
  `agy_permission_unsupported`, `agy_permission_invalid`, `agy_permission_changed`,
  `agy_permission_unavailable` or `agy_permission_denied` (OpenCode rejected the check). Without a
  refusal, an empty reply delivers `agy_no_final_reply`. Approval waits count toward the deadline.

### Package updates

On a same-process OpenCode package update, admitted turns keep their existing
worker, permissions and cancellation signal until they finish. The replacement
version takes new calls immediately. The old runner closes its own workers after
the bounded ACP close attempts settle. Captured tools that were not yet admitted
return `agy_plugin_reloading`. Completion notices keep the existing plain
fallback if the Desktop bridge cannot finish the handoff.

OpenCode 2.6.0 (Rune Desktop) no longer loads legacy `.cjs` GUI bundles: the server logs
`legacy Electron .cjs GUI bundle is no longer supported` for `src/agent-desktop.cjs`, so no
window can import a transcript. The server reads `ctx.plugin.list()` once and skips the handoff
when this plugin is listed without the `gui` feature; an unknown answer keeps the old 3-second
claim wait. Without a link, Rune Desktop opens the parent's newest child whose title starts with
the task label, which can be an unrelated native child. Restoring links needs the bridge ported
to a Psychoscript `plugin.toml` GUI entry; not done.

The replacement runner remembers owned AGY IDs in process memory, with at most
64 idle IDs per mode. It rechecks consent and native launch permission. A resume
waits for the old `session/close` before calling `session/load` with the same ID.
No prompts, replies, credentials or grants are carried in the ownership map.
This does not apply to a full OpenCode reload or process restart. Apply the first
release with this support while AGY is idle; the previous version cannot drain
its workers or hand over its session IDs.

Observed live on 14 December 2026: OpenCode 2.5.1, AGY 1.5.30, runtime
commit `f09858f2`. A private OpenCode server used two local npm fixtures with
the same plugin implementation and different package versions. The native
`plugin update` command ran while the old AGY turn waited for an actual
OpenCode file permission prompt. A new worker finished a separate turn before
the old prompt was answered. After approval, the old worker edited only the
scratch file, returned once, and acknowledged its `session/close`. The new
worker loaded the same AGY ID and recalled a code supplied only to the initial
turn. Wrong parent, directory and mode sent no load or prompt. The coordinating
model was a local fixture; all three AGY turns were real. The live test did not
open a Desktop transcript; tests cover both linked and plain notices.

### Process restarts

Background runs survive an OpenCode restart through on-disk run records (`src/agy-runs.js`).

- **Background launch and delivery.** Once `session/prompt` is sent, `executeAgy` writes a run
  record and returns `{ status: "started", session_id, model_ref, note }` at once (`task` also
  returns `metadata: { runner: "agy_subagent" }`). When the turn finishes, `settleRun` calls
  `ctx.session.synthetic` on the parent with the run's pre-generated `deliveryID`, `description`,
  `metadata: { source: "subagent", agent: "Vibe", state }`, and `resume` left enabled so OpenCode
  wakes the parent and replays the wake after a crash. The text is one
  `<background-result kind="subagent" state="<state>" description="<label>">` block containing
  `AGY session_id: <id>` and the reply or JSON error summary. Every `</background-result` in the body
  is escaped (any letter case), and the session ID keeps only `[A-Za-z0-9._:-]`, other characters
  becoming `_`, at most 128 characters. It never carries a `sessionID`
  attribute or `metadata.childID` for an AGY session ID (Desktop promotes those to clickable
  OpenCode child sessions). `SyntheticConflictError` counts as already delivered.
- **Run records.** Records live under `<state>/agy-runs/<sha256(sessionId).slice(0, 32)>.json`
  (folder mode `0700`, file mode `0600`, written atomically via temp file and rename). A folder that is
  a symlink, not owned by this user, or open to group or others is not trusted: `list` and `orphans`
  return nothing and writes throw (a `remove` does nothing). Each file
  holds `v` (`1`), `owner` (`{ pid, start }` from `ps -o lstart=`), `created`, `state` (`"running"`
  or `"delivering"`), `location`, `parent`, `ownerScope` (`[projectID, directory, workspaceID]`),
  `cwd`, `readOnly`, `role`, `sessionId`, `modelRef`, `label`, `nativeLaunch`, `deliveryID`,
  `source` (`{ type: "tool", messageID, id }`), and `worker` (`{ pid, start }`). No prompts,
  replies or credentials are written to disk. A file is read only when every field has the type a launch
  writes (`state` is `running` or `delivering`, `cwd` is absolute, `deliveryID` is a `msg_` upstream ID,
  `label` and `worker` are optional); any other file is ignored by `list` and `orphans` and left on disk.
- **States `running` and `delivering`.** Runs start as `running`. Only a `completed` outcome
  marks the record `delivering` before calling `ctx.session.synthetic`. An error outcome whose
  delivery fails stays `running` so the next start continues the turn. A `delivering` record whose
  delivery fails stays on disk so the next start repeats only the delivery. Once delivery succeeds
  or hits `SyntheticConflictError`, the record is removed. Only the session's newest turn removes it.
  That turn is tracked per process (shared by every plugin instance in the process, like the running-turn
  map), so an older instance reloaded in the same process never removes a newer turn's record.
- **Claiming per location.** Recovery is deferred one macrotask (`setImmediate`) after setup; an
  immediate unload leaves records untouched. Each plugin instance scans `<state>/agy-runs/` and
  claims only records matching its `ctx.location.directory` whose owner process is provably gone
  (`ESRCH`, or a live PID whose `ps -o lstart=` differs from `owner.start`; an unknown start or
  failed `ps` while the PID lives counts as alive). Claiming uses an atomic rename to a claim
  file (dead claimants' stale claim files are also recoverable). The owned copy replaces the claim
  first, then the claim is renamed to the record, so no crash leaves a claim beside its record.
  Claimed runs enter memory immediately so cancel or `session.deleted` reaches them while queued,
  and are recovered one at a time. A plugin that closes while a claimed run is still unstarted
  returns that record to its dead owner (`release`), so the next start claims it. Before running,
  recovery verifies the parent session and `ownerScope` via `ctx.session.get` (removing mismatched
  records), checks `agyEnabled()` (delivering `agy_disabled` if off), checks the permission service
  (delivering `agy_permission_unavailable` if absent, as a launch does), and registers the session via
  `adopt` so another owner in the same process is left untouched. A record whose `cwd` is the
  session's own directory resumes under that directory as given, not its real path. It sends `SIGTERM` to `-worker.pid` only when `sameProcess` confirms
  both PID and start identity match; otherwise it leaves the process alone. A recovery stands aside, keeping the record and returning its claim, when another run of this process has registered the session since the claim, or when a newer turn of this process owns the session's record.
- **Recovery prompts and history.** Recovery always sets `requireHistory: true` on `session/load`
  for both `running` and `delivering` records. If `session/load` fails with an ACP error or
  replays no non-slash `user_message_chunk`, no prompt is sent and the parent receives
  `<background-result>` with `state="error"` and `agy_restart_lost`. Otherwise `running` records send `CONTINUE_PROMPT`
  (`"OpenCode restarted and interrupted your previous turn. Continue the task from where you stopped and give your final answer."`),
  and `delivering` records load in plan mode (`planMode: true`) and send `REPEAT_PROMPT`
  (`"Your final answer was not delivered. Repeat your final answer exactly. Do no other work."`).
  Read-only records keep AGY's read-only prefix before either prompt. Recovered runs update the
  record's `worker` on `onStarted`, ask `ctx.permission.assert` with the `explore` role for read-only
  records and `general` otherwise, and with the saved `source` reduced to `{ type: "tool", messageID, id }`
  (only the string `messageID` and `id` are kept), and get no Desktop transcript offer (prompts are not stored).
  The saved label is cleaned with `agyLabel` before it reaches the delivery.
- **Cancellation and `session.deleted`.** `agy_subagent { session_id, cancel: true }` from the
  launching parent aborts an active background run that this process runs, in any plugin instance
  in the process (the run map is shared per process, keyed by AGY session ID; sending `session/cancel`) or
  deletes an on-disk record for that parent, returns `{ status: "cancelled", session_id }`, and
  delivers no `<background-result>`. A record another live OpenCode process owns is left alone: the cancel
  returns `agy_run_elsewhere` (the run belongs to another live OpenCode process; cancel it there).
  `session.deleted` aborts in-setup launches and background runs
  for that parent, deletes its on-disk records, and delivers nothing. Full server shutdown leaves
  unfinished records on disk for the next start.
- **Not covered.** OpenCode's native `cancel` tool and job list do not see AGY runs. Recovered
  runs have no Desktop transcript link. If AGY loses its session history, recovery delivers
  `agy_restart_lost` and cannot continue or repeat the turn.

Observed live on 17 December 2026: OpenCode 2.6.1 (the CLI Desktop bundles), AGY 1.6.0.
A private `opencode serve` loaded the packaged plugin from a throwaway clone, with isolated config
and state. A local fixture model called `agy_subagent` once, through Code Mode's `execute`; the AGY
turn (read-only, `gemini-4-hydrogen`) was real. Four seconds after the run record appeared, the
server got SIGTERM. It exited with the record still on disk, and the AGY worker still running in
its own process group. After the server started again, the plugin claimed the record and stopped
the old worker (PID and start matched). It then loaded the AGY session and continued the turn. The
parent got one `<background-result kind="subagent" state="completed">` and woke once; there was one
launch and one Started notice, and the record folder ended empty. On AGY 1.6.0, `session/load`
replays history before its response, so no replayed chunk reaches the reply. Told to continue, the
model restated its partial list and started over; AGY's safety filter then cut the second pass, and
that text came back as the answer.

### Process restarts: live checks (17 December 2026)

Two checks the background-run design depends on, on OpenCode 2.6.1 (the CLI Desktop
bundles) and AGY 1.5.32:

- **A permission request on an idle session.** A private `opencode serve` with
  a throwaway local plugin called `ctx.permission.assert` (`read`, rules set to ask) on a
  session that never ran a turn. `GET /api/session/<id>/permission` listed the request, and
  `assert` resolved only after `POST …/reply` with `once`. No model call. Desktop's permission
  dock draws from the pending queue and does not check whether the session is running
  (`session-view/src/dock/mod.rs`, v2.6.1).
- **History of a killed turn.** `agy acp --stdio --process-per-session --sandbox`: a
  plan-mode prompt was sent, and the worker's process group got SIGKILL at the first
  `agent_message_chunk`. A new worker's `session/load` replayed `user_message_chunk` with
  the prompt, the partial `agent_message_chunk` and an `agent_thought_chunk`. Setting the mode
  also replays as a user chunk (`/plan`), so a history check must ignore such slash markers.

**Not verified:**

- A real quota exhaustion or a change of signed-in account during a session. The account key
  identifies the local CLI home, not an individual Google login.
- `scripts/live_check.py --injection` checks the native paths only.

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

Subagent-only plans. A path flagged `"subagent_only": true` in `config/routes.json` (only Antigravity, which cannot
run the main session) multiplies its usage multiplier by 3/2, except the 4/5 penalty, so subagents spend it before
plans that also run the main session. It needs no reading, so a reorder resting on it alone has no expiry. It never
changes qualification, the near-price clause or the band, so the worst swing stays 15/8. It decides every exact tie
with another plan's copy, ahead of the home rule. Design:
`docs/superpowers/specs/2026-12-17-subagent-only-plan-preference-design.md`.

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
account record, which only browser OAuth (`chatgpt-token-sharing`) produces; an API key or an unproved connection starts
none. An Antigravity read binds to the proved Antigravity record. The ChatGPT worker binds to the account proof it finds
at its start. That proof must be one that
ordinary billing still accepts, which is less than 900 seconds old, at the start and again at publication. The result
is stored under that record's key and generation and published only while they are still proved. A logout or rotation
that the account reader has recorded ends the generation, so older hints are no longer read, and a read that returns
after it is discarded. A failed read keeps the batch already held, which still expires by age and at each meter's own
reset.

Accepted limits, not guarantees:

- Identity. Codex and OpenCode are assumed to be signed in to the same ChatGPT account, as the user accepted. Nothing
  checks it: OpenCode's token cannot read Codex limits (`docs/chatgpt-quota-spike.md`) and Codex's auth files are
  never opened. With different accounts a pick can be misordered; it cannot be paused or authorized by a hint.
  A wrong-account reading over 90% can let a boosted rival up to 1.875 times pricier win.
- Proxy. A Codex plan window is not OpenCode's allowance. It cannot see an app-specific cap, so OpenCode's own limit
  error stays the only source of a ChatGPT pause, and a hint at 100% creates none.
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
