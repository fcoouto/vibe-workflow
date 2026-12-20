import assert from "node:assert/strict"
import { test } from "node:test"
import { classify, createAdvisor, titleActions } from "../../src/pr-advice.js"

test("title actions accept a single foreground command only", () => {
  for (const command of ["false && gh pr merge 3 || true", "gh pr create &", "gh pr create; true",
    "git push -n origin HEAD", "git push origin $(branch)",
    "gh pr create '--dry-run'", "GH_REPO=x gh pr create", "gh pr create --help", "gh pr create >log", "git -C $dir push"])
    assert.equal(titleActions(command), null, command)
  assert.deepEqual(titleActions("gh pr ready 3"), [{ kind: "pr_ready", number: 3 }])
  assert.equal(titleActions("rtk gh pr create -t 'A & B' --body-file note --draft")[0].kind, "pr_create")
  assert.deepEqual(titleActions("git -C '../tree x' push -u origin HEAD"), [{ kind: "push", dir: "../tree x", head: "HEAD" }])
})

test("title actions accept && chains of strict parts and record every delivery part in order", () => {
  assert.deepEqual(titleActions("git fetch -q origin main && git push -u origin feat/x && gh pr create --draft -t T"),
    [{ kind: "push", head: "feat/x" }, { kind: "pr_create" }])
  assert.deepEqual(titleActions("gh pr ready 5 && gh pr merge 5 --merge"), [{ kind: "pr_ready", number: 5 }, { kind: "pr_merge", number: 5 }])
  assert.equal(titleActions("git status && echo ok"), null)
  assert.deepEqual(titleActions("git commit -m push && gh pr merge 3"), [{ kind: "pr_merge", number: 3 }])
  assert.deepEqual(titleActions("git checkout feat/x && git push origin HEAD"), [{ kind: "push", head: "HEAD" }])
  // A later part could move HEAD, the branch or gh's repository after the delivery ran; context builtins hide a cd or env.
  for (const command of ["builtin cd ../wt && git push origin HEAD", "command cd ../wt && git push origin HEAD",
    "declare -x GH_REPO=o/r && gh pr merge 7", "typeset -x GH_REPO=o/r && gh pr merge 7", "local x && gh pr merge 7",
    "readonly GH_REPO=o/r && gh pr merge 7", "X+=1 && gh pr merge 7", "git push origin HEAD && git checkout feat/b",
    "git push origin HEAD && git status && gh pr create", "gh pr merge 7 && git pull", "gh repo set-default up/r && gh pr merge 7",
    // Only git and gh may run before a delivery: anything else could change PATH, the folder or the environment.
    "hash gh=/tmp/gh && gh pr merge 7", "printf -v GH_REPO o/r && gh pr merge 7", "chdir ../wt && git push origin HEAD",
    "noglob gh pr merge 7", "echo x && gh pr merge 7", "env GH_REPO=o/r gh pr merge 7 && gh pr merge 8",
    "gh alias set m 'pr list' && gh pr merge 7", "gh config set git_protocol ssh && gh pr merge 7",
    Array(9).fill("gh pr merge 7").join(" && ")])
    assert.equal(titleActions(command), null, command)
  assert.equal(titleActions(Array(8).fill("gh pr merge 7").join(" && ")).length, 8)
  for (const command of ["cd ../wt && git push origin HEAD", "export GH_REPO=o/r && gh pr merge 5", "X=1 && gh pr merge 5",
    "pushd a && gh pr merge 5", "source env && gh pr merge 5", ". env && gh pr merge 5", "eval x && gh pr merge 5",
    "git push -n origin x && gh pr create", "&& gh pr merge 3", "gh pr merge 3 &&",
    "true && && gh pr merge 3", "gh pr merge 3 || true", "true; gh pr merge 3", "gh pr merge 3 | tail", "gh pr merge 3 2>&1"])
    assert.equal(titleActions(command), null, command)
})

test("title actions accept quiet pushes and safe merge flags", () => {
  const sha = "a".repeat(40)
  assert.deepEqual(titleActions("git push -q origin feat/x"), [{ kind: "push", head: "feat/x" }])
  assert.deepEqual(titleActions("git push --quiet -u origin HEAD"), [{ kind: "push", head: "HEAD" }])
  assert.deepEqual(titleActions(`gh pr merge 5 --merge --match-head-commit ${sha} --subject 'S' -b body -F f`),
    [{ kind: "pr_merge", number: 5 }])
  assert.deepEqual(titleActions(`gh pr merge 5 --match-head-commit ${"b".repeat(64)}`), [{ kind: "pr_merge", number: 5 }])
})

test("delivery verbs count whatever their flags", () => {
  assert.deepEqual(titleActions("gh pr create --repo Org/Repo --draft --title 't 12' --body-file f.md"),
    [{ kind: "pr_create", repo: "org/repo" }])
  assert.deepEqual(titleActions("gh pr merge 517 --repo org/repo --merge"), [{ kind: "pr_merge", number: 517, repo: "org/repo" }])
  assert.deepEqual(titleActions("gh pr merge https://github.com/org/repo/pull/9 --squash --admin"),
    [{ kind: "pr_merge", number: 9, repo: "org/repo" }])
  assert.deepEqual(titleActions("gh pr ready 12 -R org/repo"), [{ kind: "pr_ready", number: 12, repo: "org/repo" }])
  assert.deepEqual(titleActions(`git push --force-with-lease=feat/x:${"a".repeat(40)} origin feat/x`),
    [{ kind: "push", head: "feat/x" }])
  assert.deepEqual(titleActions("git push --force --no-verify upstream HEAD:feat/y"),
    [{ kind: "push", remote: "upstream", head: "HEAD", dest: "feat/y" }])
  assert.deepEqual(titleActions("git -C /w push -u origin feat/x"), [{ kind: "push", dir: "/w", head: "feat/x" }])
  // Hints only: GitHub's state decides the meter, so these forms are recorded too.
  assert.deepEqual(titleActions("gh pr ready 3 --undo"), [{ kind: "pr_ready", number: 3 }])
  assert.deepEqual(titleActions("gh pr merge --auto"), [{ kind: "pr_merge" }])
  assert.deepEqual(titleActions("gh pr merge --subject 12 --match-head-commit abc 5"), [{ kind: "pr_merge", number: 5 }])
  assert.deepEqual(titleActions("gh pr create -R remote"), [{ kind: "pr_create" }])
  assert.deepEqual(titleActions("git push --all"), [{ kind: "push" }])
  assert.deepEqual(titleActions("rtk git push origin HEAD:other"), [{ kind: "push", head: "HEAD", dest: "other" }])
})

test("previews and chains that could move the checkout never count", () => {
  for (const command of ["gh pr merge 5 --dry-run", "gh pr create --help", "git push --dry-run origin feat/x",
    "git push -n origin feat/x", "cd /x && gh pr merge 5", "gh pr merge 5 && git switch main",
    "gh repo set-default x && gh pr merge 5", "git push --help", "git push -h", "git push -qn origin HEAD",
    "git push -nu origin feat/x"]) assert.equal(titleActions(command), null, command)
})

test("pushes that do not update the checkout's branch say so", () => {
  for (const command of ["git push --tags origin", "git push origin :feat/x", "git push -d origin feat/x",
    "git push --delete origin feat/x", "git push origin --tags"])
    assert.equal(titleActions(command)?.[0].skipsHead, true, command)
  for (const command of ["git push --tags origin feat/x", "git push origin feat/x", "git push -u origin HEAD", "git push --all"])
    assert.equal(titleActions(command)?.[0].skipsHead, undefined, command)
})

const on = { state: "on", agent_merge: false }
const SHIP_PR = "vibe-workflow: before this pull request is reviewed or merged, its Security section must cover the " +
  "current head (vibe-security-review ship check). If it is missing or stale, run the check now; if a blocking finding " +
  "is open, keep or return the pull request to draft, titled [BLOCKED] when the git workflow is on."
function advisor(settings = on, extra = {}) {
  const calls = { settings: 0 }
  const value = createAdvisor({
    settings: async () => { calls.settings++; if (settings instanceof Error) throw settings; return settings },
    primary: async () => "/repo", checkout: async () => null, ...extra,
  })
  const advise = (command, sessionID = "ses_a", more = {}) =>
    value.advise({ tool: "bash", command, ok: true, directory: "/repo", ...more }, sessionID)
  return { ...value, advise, calls }
}

test("classify finds commands at command position only", () => {
  const kinds = (command) => classify(command).map(({ kind }) => kind)
  assert.deepEqual(classify('FOO=1 rtk gh pr create --draft --title "[BLOCKED] x"'),
    [{ kind: "pr_create", draft: true, title: "[BLOCKED] x" }])
  assert.deepEqual(classify('cd a && gh pr create -d -t "[BLOCKED] a"'), [{ kind: "pr_create", draft: true, title: "[BLOCKED] a" }])
  assert.deepEqual(classify('gh pr create --title="[BLOCKED] a"'), [{ kind: "pr_create", draft: false, title: "[BLOCKED] a" }])
  assert.deepEqual(classify("gh pr create --fill"), [{ kind: "pr_create", draft: false, title: null }])
  assert.deepEqual(classify("gh pr ready 3"), [{ kind: "pr_ready", undo: false }])
  assert.deepEqual(classify("gh pr ready --undo"), [{ kind: "pr_ready", undo: true }])
  assert.deepEqual(classify('gh pr edit 3 --title "[READY] a"'), [{ kind: "pr_retitle", title: "[READY] a" }])
  assert.deepEqual(classify("gh pr edit 3 --add-label x"), [])
  assert.deepEqual(classify("gh pr merge 3 --auto"), [{ kind: "pr_merge", auto: true }])
  assert.deepEqual(kinds("git push origin x"), ["push"])
  assert.deepEqual(kinds("git push --dry-run"), [])
  assert.deepEqual(kinds("git switch -c x"), ["checkout"])
  assert.deepEqual(kinds("git branch -m new"), ["checkout"])
  assert.deepEqual(kinds('git commit -m "fix gh pr merge"'), [])
  assert.deepEqual(kinds('echo "gh pr create"'), [])
  assert.deepEqual(kinds("echo gh pr create"), [])
})

test("classify handles newlines, heredocs, quoted bodies and prefixes", () => {
  assert.deepEqual(classify("ls\ngh pr create --draft"), [{ kind: "pr_create", draft: true, title: null }])
  const heredoc = `gh pr create --draft --title "[BLOCKED] a" --body "$(cat <<'EOF'\ngh pr merge 1\n) stray paren\nEOF\n)"`
  assert.deepEqual(classify(heredoc), [{ kind: "pr_create", draft: true, title: "[BLOCKED] a" }])
  assert.deepEqual(classify('gh pr create --title "[BLOCKED] a" --body "uses --draft here"'),
    [{ kind: "pr_create", draft: false, title: "[BLOCKED] a" }])
  assert.deepEqual(classify('FOO="a b" gh pr merge 2'), [{ kind: "pr_merge", auto: false }])
  assert.deepEqual(classify("git -C /elsewhere checkout -b x"), [{ kind: "checkout", dir: "/elsewhere", moved: false }])
  assert.deepEqual(classify("cd d && git switch x"), [{ kind: "checkout", dir: null, moved: true }])
  assert.deepEqual(classify("cat <<EOF\ngh pr merge 3\nEOF\ngh pr ready"), [{ kind: "pr_ready", undo: false }])
})

test("case 1 fires with a fix for each missing piece", async () => {
  const { advise } = advisor()
  const good = await advise('gh pr create --draft --title "[BLOCKED] a"')
  assert.match(good, /^vibe-workflow:/)
  assert.match(good, /\[BLOCKED\]/)
  assert.doesNotMatch(good, /gh pr ready --undo|gh pr edit --title/)
  assert.match(await advise('gh pr create --title "[BLOCKED] a"'), /gh pr ready --undo/)
  assert.match(await advise('gh pr create --draft --title "feat: a"'), /gh pr edit --title "\[BLOCKED\] <title>"/)
  const fill = await advise("gh pr create --draft --fill")
  assert.doesNotMatch(fill, /gh pr edit --title/)
})

test("PR ship guidance follows shipCheck and is independent of git workflow", async () => {
  const shipCheck = async () => true
  const command = 'gh pr create --draft --title "[BLOCKED] x"'
  const existing = await advisor().advise(command)
  assert.equal(await advisor(on, { shipCheck }).advise(command), `${existing}\n${SHIP_PR}`)
  assert.equal(await advisor(on, { shipCheck: async () => false }).advise(command), existing)
  const { advise } = advisor({ state: "off" }, { shipCheck })
  for (const cmd of ["gh pr create", "gh pr ready 3", 'gh pr edit 3 --title "[READY] x"']) {
    assert.equal(await advise(cmd), SHIP_PR)
  }
  for (const cmd of ["gh pr ready 3 --undo", "git push"]) assert.equal(await advise(cmd), null)
  assert.equal(await advise("gh pr create", "ses_a", { ok: false }), null)
  assert.equal(await advisor({ state: "off" }).advise(command), null)
  const throwing = async () => { throw new Error("boom") }
  assert.equal(await advisor(on, { shipCheck: throwing }).advise(command), existing)
  assert.equal(await advisor({ state: "off" }, { shipCheck: throwing }).advise(command), null)
  assert.equal(await advise("gh pr create && gh pr ready 3"), SHIP_PR)
  assert.equal(await advisor({ state: "off" }, { shipCheck: async () => false }).advise(command), null)
})

test("help and dry-run forms get no ship note, with the git workflow off or on", async () => {
  let asked = 0
  const shipCheck = async () => { asked++; return true }
  const previews = ["gh pr create --help", "gh pr create -h", "gh pr create --draft --dry-run", 'gh pr create --title "[BLOCKED] x" --dry-run',
    "gh pr ready --help", "gh pr ready 3 -h", "gh pr ready 3 --dry-run", "rtk gh pr create --help"]
  const off = advisor({ state: "off" }, { shipCheck })
  for (const command of previews) assert.equal(await off.advise(command), null, command)
  assert.equal(await off.advise('gh pr edit 3 --title "[BLOCKED] x"'), null)
  assert.equal(asked, 0, "the security review state is not read for a command that cannot get the note")
  for (const command of previews) {
    assert.equal(await advisor(on, { shipCheck }).advise(command), await advisor().advise(command), command)
  }
  // A quoted flag is text, not a flag, and a real command beside a preview still gets one note.
  assert.equal(await off.advise('gh pr create --title "--help"'), SHIP_PR)
  assert.equal(await off.advise("gh pr create --help; gh pr create --fill"), SHIP_PR)
  assert.deepEqual(classify("gh pr create --dry-run"), [{ kind: "pr_create", draft: false, title: null, preview: true }])
  assert.deepEqual(classify("gh pr ready --help"), [{ kind: "pr_ready", undo: false, preview: true }])
})

test("a help or dry-run word counts only as an option, never as another option's value", async () => {
  const shipCheck = async () => true
  const off = () => advisor({ state: "off" }, { shipCheck })
  // The value of a value-taking option is data: the pull request is really created.
  const values = ["--title", "-t", "--body", "-b", "--body-file", "-F", "--base", "-B", "--head", "-H", "--repo", "-R",
    "--label", "-l", "--assignee", "-a", "--reviewer", "-r", "--milestone", "-m", "--project", "-p", "--template", "-T"]
  for (const option of values) {
    for (const word of ["--help", "-h", "--dry-run"]) {
      assert.equal(await off().advise(`gh pr create ${option} ${word}`), SHIP_PR, `${option} ${word}`)
    }
  }
  assert.equal(await off().advise("gh pr create --title --help"), SHIP_PR)
  assert.equal(await off().advise('gh pr create "--title" --help'), SHIP_PR)
  assert.equal(await off().advise("gh pr ready 3 --repo --help"), SHIP_PR)
  assert.deepEqual(classify("gh pr create --title --help"), [{ kind: "pr_create", draft: false, title: "--help" }])
  // Quoting does not change the argument gh receives: a standalone quoted flag is still the option.
  for (const command of ['gh pr create "--help"', "gh pr create '--dry-run'", 'gh pr create "-h"', "gh pr create --dry-run",
    'gh pr ready "--help"', "gh pr create --title x --help", "gh pr create --title --help --help", "gh pr create --title=x --dry-run"]) {
    assert.equal(await off().advise(command), null, command)
  }
  assert.deepEqual(classify('gh pr create "--help"'), [{ kind: "pr_create", draft: false, title: null, preview: true }])
  // Existing notes keep their behavior: only the ship note follows the preview flag.
  for (const command of ["gh pr create --title --help", 'gh pr create "--help"', "gh pr create --draft --dry-run"]) {
    const existing = await advisor().advise(command)
    assert.match(existing, /open pull requests as \[BLOCKED\] drafts/, command)
    const both = await advisor(on, { shipCheck }).advise(command)
    assert.equal(both, command === "gh pr create --title --help" ? `${existing}\n${SHIP_PR}` : existing, command)
  }
})

test("the ship note needs a shipCheck answer of exactly true, and survives failing workflow settings", async () => {
  const command = 'gh pr create --draft --title "[BLOCKED] x"'
  const existing = await advisor().advise(command)
  for (const answer of ["true", 1, {}, [], null, undefined, false]) {
    const shipCheck = async () => answer
    assert.equal(await advisor({ state: "off" }, { shipCheck }).advise(command), null, JSON.stringify(answer))
    assert.equal(await advisor(on, { shipCheck }).advise(command), existing, JSON.stringify(answer))
  }
  const shipCheck = async () => true
  assert.equal(await advisor(new Error("boom"), { shipCheck }).advise(command), SHIP_PR)
  assert.equal(await advisor(new Error("boom"), { shipCheck }).advise("gh pr merge 3"), null)
  assert.equal(await advisor(new Error("boom")).advise(command), null)
  for (const settings of [null, { state: "blocked", reason: "project_settings_invalid" }]) {
    assert.equal(await advisor(settings, { shipCheck }).advise(command), SHIP_PR)
  }
})

test("case 2 is armed by cases 1 and 3, fires once on the next push, then disarms, per session", async () => {
  const { advise } = advisor()
  assert.equal(await advise("git push origin x"), null)
  await advise('gh pr create --draft --title "[BLOCKED] a"')
  assert.equal(await advise("git push origin x", "ses_b"), null)
  assert.match(await advise("git push origin x"), /\[BLOCKED\] draft/)
  assert.equal(await advise("git push origin x"), null)
  await advise("gh pr ready 3")
  assert.match(await advise("git push"), /gh pr ready --undo/)
  await advise("gh pr ready 3")
  await advise("gh pr ready --undo")
  assert.equal(await advise("git push"), null)
  await advise('gh pr edit 3 --title "[READY] a"')
  await advise('gh pr edit 3 --title "[BLOCKED] a"')
  assert.equal(await advise("git push"), null)
})

test("case 3 wording follows agent_merge", async () => {
  const user = await advisor({ state: "on", agent_merge: false }).advise("gh pr ready 3")
  assert.match(user, /awaits their merge/)
  const agent = await advisor({ state: "on", agent_merge: true }).advise('gh pr edit 3 --title "[READY] a"')
  assert.match(agent, /evidence cover the current head/)
})

test("disabled, not onboarded, unreadable or failing settings add nothing and never throw", async () => {
  for (const settings of [{ state: "off", agent_merge: false }, { state: "not_onboarded", agent_merge: null },
    { state: "blocked", reason: "project_settings_invalid" }, new Error("boom"), null]) {
    assert.equal(await advisor(settings).advise('gh pr create --title "x"'), null)
  }
})

test("settings are never read for a non-matching command, and failed or other-tool calls add nothing", async () => {
  const { advise, calls } = advisor()
  assert.equal(await advise("ls -la"), null)
  assert.equal(await advise('git commit -m "gh pr merge"'), null)
  assert.equal(calls.settings, 0)
  assert.equal(await advise("gh pr create --draft", "ses_a", { ok: false }), null)
  assert.equal(await advise("gh pr create --draft", "ses_a", { tool: "read" }), null)
  assert.equal(calls.settings, 0)
})

test("a missing sessionID skips case 2 only, and per-session state is bounded and clearable", async () => {
  const { advise, clear } = advisor()
  assert.match(await advise("gh pr ready 3", null), /vibe-workflow:/)
  assert.equal(await advise("git push", null), null)
  for (let i = 0; i < 260; i++) await advise("gh pr ready 3", `ses_${i}`)
  assert.equal(await advise("git push", "ses_0"), null)
  assert.match(await advise("git push", "ses_259"), /vibe-workflow:/)
  clear()
  assert.equal(await advise("git push", "ses_259"), null)
})

test("case 4 names the primary path and the fast-forward commands", async () => {
  const note = await advisor().advise("gh pr merge 3 --squash")
  assert.match(note, /\/repo/)
  assert.match(note, /git fetch origin main/)
  assert.match(note, /git merge --ff-only origin\/main/)
  assert.match(note, /chose to merge pull requests themselves/)
  assert.doesNotMatch(await advisor({ state: "on", agent_merge: true }).advise("gh pr merge 3"), /chose to merge/)
})

test("case 4 with auto-merge waits for completion, and a missing primary still advises", async () => {
  assert.match(await advisor().advise("gh pr merge 3 --auto"), /auto-merge completes/)
  const note = await advisor(on, { primary: async () => null }).advise("gh pr merge 3")
  assert.match(note, /git merge --ff-only origin\/main/)
})

test("case 5 names the branch once, stays silent on main, another repository, failure and cd", async () => {
  const seen = []
  let info = { top: "/repo", branch: "feat/x" }
  const { advise } = advisor(on, { checkout: async (dir) => { seen.push(dir); return info } })
  const note = await advise("git switch -c feat/x")
  assert.match(note, /feat\/x/)
  assert.match(note, /worktree/)
  assert.match(note, /Never touch the primary checkout; tell the user/)
  assert.equal(await advise("git checkout feat/x"), null)
  info = { top: "/repo", branch: "other" }
  assert.match(await advise("git checkout other"), /other/)
  info = { top: "/repo", branch: "main" }
  assert.equal(await advise("git checkout main"), null)
  info = { top: "/elsewhere", branch: "feat/y" }
  assert.equal(await advise("git checkout -b feat/y"), null)
  info = null
  assert.equal(await advise("git checkout -b feat/z"), null)
  info = { top: "/repo", branch: "feat/q" }
  assert.equal(await advise("cd /repo && git checkout -b feat/q"), null)
  assert.equal(await advise("git checkout -b feat/q", null), null)
  assert.deepEqual(seen.slice(0, 2), ["/repo", "/repo"])
  assert.equal(await advise("git -C /repo/sub checkout -b feat/q", "ses_c") === null, false)
  assert.equal(seen.at(-1), "/repo/sub")
})

test("a detached primary checkout is reported", async () => {
  const { advise } = advisor(on, { checkout: async () => ({ top: "/repo", branch: "HEAD" }) })
  assert.match(await advise("git checkout abc123"), /detached/)
})

test("case 4 adds the cleanup sentence only when worktree_cleanup is true", async () => {
  const sentence = /Cleanup is on: once the merge is confirmed, follow the worktree cleanup steps in the vibe-pull-requests skill \(detach, safe-delete the branch, remove the worktree last\)\./
  assert.match(await advisor({ state: "on", agent_merge: true, worktree_cleanup: true }).advise("gh pr merge 3"), sentence)
  for (const worktree_cleanup of [false, null, undefined]) {
    assert.doesNotMatch(await advisor({ state: "on", agent_merge: true, worktree_cleanup }).advise("gh pr merge 3"), /Cleanup is on/)
  }
  assert.equal(await advisor({ state: "off", agent_merge: true, worktree_cleanup: true }).advise("gh pr merge 3"), null)
  assert.equal(await advisor({ state: "not_onboarded", agent_merge: null, worktree_cleanup: true }).advise("gh pr merge 3"), null)
})

test("case 4 with auto waits for the auto-merge to complete before cleanup", async () => {
  const note = await advisor({ state: "on", agent_merge: true, worktree_cleanup: true }).advise("gh pr merge 3 --auto")
  assert.match(note, /Cleanup is on: once the auto-merge completes, follow the worktree cleanup steps/)
  assert.doesNotMatch(note, /once the merge is confirmed, follow/)
})

test("the user-merges and cleanup sentences appear together", async () => {
  const note = await advisor({ state: "on", agent_merge: false, worktree_cleanup: true }).advise("gh pr merge 3")
  assert.match(note, /chose to merge pull requests themselves/)
  assert.match(note, /Cleanup is on/)
})

const LINE = 'vibe-workflow: merged worktrees still on disk (JSON): [{"path":"/wt/x","branch":"feat/x","repair":false}]. ' +
  "Sweep them per the worktree cleanup steps in vibe-pull-requests."
const cleanOn = { state: "on", agent_merge: true, worktree_cleanup: true }
function fakeSweep(line = LINE) {
  const sweep = { calls: [], note: async (options) => { sweep.calls.push(options); return line } }
  return sweep
}

test("the sweep list follows the ready and merge notes only when cleanup is on", async () => {
  for (const command of ["gh pr ready 3", 'gh pr edit 3 --title "[READY] a"', "gh pr merge 3"]) {
    const sweep = fakeSweep()
    const note = await advisor(cleanOn, { sweep }).advise(command)
    assert.ok(note.endsWith(`\n${LINE}`), command)
    assert.equal(sweep.calls.length, 1, command)
  }
  for (const command of ["gh pr merge 3 --auto", "gh pr ready --undo", "gh pr create --draft", "git push"]) {
    const sweep = fakeSweep()
    await advisor(cleanOn, { sweep }).advise(command)
    assert.equal(sweep.calls.length, 0, command)
  }
  for (const worktree_cleanup of [false, null, undefined]) {
    const sweep = fakeSweep()
    const settings = { state: "on", agent_merge: true, worktree_cleanup }
    assert.doesNotMatch(await advisor(settings, { sweep }).advise("gh pr ready 3") ?? "", /merged worktrees/)
    assert.doesNotMatch(await advisor(settings, { sweep }).advise("gh pr merge 3") ?? "", /merged worktrees/)
    assert.equal(sweep.calls.length, 0)
  }
  const off = fakeSweep()
  assert.equal(await advisor({ state: "off", agent_merge: true, worktree_cleanup: true }, { sweep: off }).advise("gh pr ready 3"), null)
  assert.equal(off.calls.length, 0)
  const once = fakeSweep()
  const note = await advisor(cleanOn, { sweep: once }).advise("gh pr ready 3 && gh pr merge 3")
  assert.equal(once.calls.length, 1)
  assert.equal(note.split(LINE).length - 1, 1)
})

test("merge help forms never sweep and keep the existing merge note", async () => {
  for (const command of ["gh pr merge 3 --help", "gh pr merge -h"]) {
    const sweep = fakeSweep()
    const note = await advisor(cleanOn, { sweep }).advise(command)
    assert.equal(sweep.calls.length, 0, command)
    assert.equal(note, await advisor(cleanOn).advise(command), command)
    assert.match(note, /update the primary checkout/, command)
  }
  assert.deepEqual(classify("gh pr merge 3 --help"), [{ kind: "pr_merge", auto: false, preview: true }])
})

test("the sweep excludes the command's directory", async () => {
  const sweep = fakeSweep()
  await advisor(cleanOn, { sweep }).advise("gh pr merge 3", "ses_a", { directory: "/wt/x/src" })
  assert.deepEqual(sweep.calls, [{ exclude: ["/wt/x/src"] }])
})

test("a null sweep note or a missing sweep leaves the existing notes unchanged", async () => {
  const existing = await advisor(cleanOn).advise("gh pr merge 3")
  const nothing = { note: async () => null }
  const throws = { note: async () => { throw new Error("boom") } }
  assert.equal(await advisor(cleanOn, { sweep: nothing }).advise("gh pr merge 3"), existing)
  assert.equal(await advisor(cleanOn, { sweep: throws }).advise("gh pr merge 3"), existing)
  assert.equal(await advisor(cleanOn, { sweep: null }).advise("gh pr merge 3"), existing)
})

test("case 1 reminds about leftover files only when cleanup is on", async () => {
  const reminder = "Before marking it [READY], check the worktree's leftover files per the worktree cleanup steps in " +
    "vibe-pull-requests; delete nothing before the merge."
  const command = 'gh pr create --draft --title "[BLOCKED] a"'
  const sweep = fakeSweep()
  const withCleanup = await advisor({ state: "on", agent_merge: false, worktree_cleanup: true }, { sweep }).advise(command)
  assert.ok(withCleanup.includes(reminder))
  assert.equal(sweep.calls.length, 0)
  const withoutCleanup = await advisor({ state: "on", agent_merge: false, worktree_cleanup: false }, { sweep }).advise(command)
  assert.doesNotMatch(withoutCleanup, /leftover files/)
  assert.equal(sweep.calls.length, 0)
})
