import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { artifact, branchOf, choosePR, commonDir, declaredPaths, defaultRun, deliveryHead, lookupPRs, matchesWork, pinnedPR, placeOf, readFacts } from "../../src/session-facts.js"

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" })
const tmp = (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "session-facts-")))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const commit = (cwd, file, text = "x\n") => {
  mkdirSync(join(cwd, file, ".."), { recursive: true })
  writeFileSync(join(cwd, file), text)
  git(cwd, "add", file)
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file)
}
const pr = { state: "OPEN", title: "Add x" }
function recorder(table = { "feat/x": [pr] }) {
  const calls = []
  const run = async (command, args, options) => {
    if (command !== "gh") return defaultRun(command, args, options)
    calls.push({ args, cwd: options.cwd })
    return JSON.stringify(table[args[args.indexOf("--head") + 1]] ?? [])
  }
  return { calls, run }
}
function setup(t) {
  const root = tmp(t)
  const origin = join(root, "origin.git"), main = join(root, "main"), top = join(root, "work")
  git(root, "init", "-q", "--bare", "-b", "main", origin)
  git(root, "init", "-q", "-b", "main", main)
  commit(main, "README.md")
  git(main, "remote", "add", "origin", origin)
  git(main, "push", "-q", "-u", "origin", "main")
  git(main, "switch", "-q", "--detach")
  git(main, "worktree", "add", "-q", "--detach", top)
  return { root, main, top }
}

test("work paths require positive Git evidence even without a remote", async t => {
  const { top } = setup(t), { run, calls } = recorder()
  commit(top, "# branch.head not-a-branch")
  assert.ok(matchesWork(await readFacts({ top, run }), new Set(["# branch.head not-a-branch"])))
  git(top, "remote", "remove", "origin")
  git(top, "mv", "# branch.head not-a-branch", "new\nname")
  writeFileSync(join(top, "README.md"), "changed")
  writeFileSync(join(top, ".gitignore"), "ignored\n")
  writeFileSync(join(top, "ignored"), "x")
  writeFileSync(join(top, "a b.md"), "x")
  const facts = await readFacts({ top, run })
  assert.equal(facts.branch, null)
  assert.equal(facts.oid, git(top, "rev-parse", "HEAD").trim())
  for (const path of ["README.md", "a b.md", "# branch.head not-a-branch", "new\nname"])
    assert.ok(matchesWork(facts, new Set([path])), path)
  assert.equal(matchesWork(facts, new Set(["ignored", "other.md"])), false)
  git(top, "restore", "README.md")
  assert.equal(matchesWork(await readFacts({ top, run }), new Set(["README.md"])), false)
  git(top, "rm", "README.md")
  assert.ok(matchesWork(await readFacts({ top, run }), new Set(["README.md"])))
  assert.equal(calls.length, 0)
  for (const status of ["? x", "2 R. N... 100644 100644 100644 a b R100 x\0", null]) {
    const bad = await readFacts({ top, run: async (_, args) => {
      if (args[0] === "status" && status === null) throw Error()
      return args[0] === "status" ? status : ""
    } })
    assert.equal(matchesWork(bad, new Set(["x"])), false)
  }
})

test("delivery head uses only an unambiguous canonical GitHub origin", async t => {
  const { top } = setup(t)
  git(top, "switch", "-qc", "feat/x")
  git(top, "remote", "set-url", "origin", "https://github.com/Org/Repo.git")
  assert.deepEqual(await deliveryHead({ top }), { repo: "org/repo", branch: "feat/x", oid: git(top, "rev-parse", "HEAD").trim() })
  git(top, "remote", "set-url", "--push", "origin", "git@github.com:fork/repo")
  assert.equal(await deliveryHead({ top }), null)
})

test("strict delivery ignores a reused branch unless the exact PR or pushed head matches", async t => {
  const { top } = setup(t)
  const proof = { repo: "org/repo", branch: "feat/x", pushedOid: "a".repeat(40) }
  const row = { ...pr, number: 7, headRefName: "feat/x", isCrossRepository: false,
    url: "https://github.com/org/repo/pull/7", headRefOid: proof.pushedOid }
  const check = async (result, extra = {}) => (await readFacts({ top, remembered: "feat/x", proof: JSON.parse(JSON.stringify({ ...proof, ...extra })),
    run: (cmd, args, opts) => cmd === "gh" ? JSON.stringify(result) : defaultRun(cmd, args, opts) })).pr
  for (const bad of [{ state: "MERGED" }, { state: "CLOSED" }, { headRefName: "x" }, { isCrossRepository: true },
    { headRefOid: "b".repeat(40) }, { url: "https://github.com/other/repo/pull/7" }])
    assert.equal(await check([{ ...row, ...bad }]), null)
  assert.equal(await check([row, row]), null)
  assert.equal((await check([row])).number, 7)
  const merged = { ...row, state: "MERGED" }
  assert.equal((await check(merged, { mergedNumber: 7 })).state, "MERGED")
  assert.equal(await check(merged, { mergedNumber: 7, pushedOid: undefined }), null)
  assert.equal(await check(merged, { pinnedNumber: 8 }), null)
  assert.equal((await check(merged, { createdNumber: 7, pushedOid: undefined })).number, 7)
})

test("artifact recognizes specs and plans and derives top and slug", () => {
  assert.deepEqual(artifact("/w/a/docs/superpowers/specs/2026-11-20-session-titles-design.md"),
    { kind: "spec", top: "/w/a", slug: "session titles" })
  assert.equal(artifact("/w/a/docs/superpowers/plans/2026-11-20-x.md").kind, "plan")
  for (const path of ["/w/notes-docs/superpowers/specs/a.md", "/w/docs/superpowers/other/a.md",
    "/w/docs/superpowers/specs/a/b.md", "/w/docs/superpowers/specs/a.txt"]) assert.equal(artifact(path), null)
})

test("declaredPaths reads path-like backticked tokens inside Files blocks only", () => {
  const plan = "Intro `not/this.js`\n\n**Files:**\n- Create: `a.js`\n- Modify: `b/c.js:10-20` (`FEATURES`), through `impeccable`\n- Test: `tests/a.test.js`\n\nText `x.js`\n\n**Files:**\n- Modify: `a.js`, `README.md`\n"
  assert.deepEqual(declaredPaths(plan), ["a.js", "b/c.js", "tests/a.test.js", "README.md"])
  assert.deepEqual(declaredPaths("no files here"), [])
})

test("declaredPaths also reads paths on the Files line itself", () => {
  assert.deepEqual(declaredPaths("**Files:** Modify `a/b.md` (`FEATURES`), `tests/c.js`\n\nText `x.js`\n"), ["a/b.md", "tests/c.js"])
  assert.deepEqual(declaredPaths("**Files:** Modify `a.js:10-20`\n- Test: `t.js`\n\nText `x.js`\n"), ["a.js", "t.js"])
  assert.deepEqual(declaredPaths("**Files:** none here\n\nText `x.js`\n"), [])
})

test("readFacts follows the checkout through detached, branch, pushed and default states", async (t) => {
  const { top, main } = setup(t)
  const { calls, run } = recorder()
  const facts = (extra = {}) => readFacts({ top, fallback: main, run, ...extra })

  let got = await facts()
  assert.deepEqual([got.exists, got.branch, got.upstream, got.head, got.pr], [true, null, false, null, null])
  assert.equal(calls.length, 0)

  commit(top, "docs/superpowers/specs/s.md")
  commit(top, "src/app.js")
  writeFileSync(join(top, "README.md"), "edited\n")
  writeFileSync(join(top, "new.js"), "n\n")
  got = await facts()
  assert.deepEqual([...got.changed].sort(), ["README.md", "docs/superpowers/specs/s.md", "new.js", "src/app.js"])
  assert.equal(got.base, "origin/main")

  git(top, "switch", "-q", "-c", "feat/x")
  got = await facts()
  assert.deepEqual([got.branch, got.upstream, got.head], ["feat/x", false, null])
  assert.equal(calls.length, 0)

  git(top, "push", "-q", "-u", "origin", "feat/x")
  got = await facts()
  assert.deepEqual([got.branch, got.upstream, got.head, got.pr], ["feat/x", true, "feat/x", pr])
  assert.deepEqual(calls.at(-1).args, ["pr", "list", "--head", "feat/x", "--state", "all", "--json", "state,title,createdAt", "--limit", "1"])
  assert.equal(calls.at(-1).cwd, top)

  git(top, "switch", "-q", "--detach")
  assert.equal((await facts()).head, null)
  got = await facts({ remembered: "feat/x" })
  assert.deepEqual([got.branch, got.head, got.pr], [null, "feat/x", pr])

  git(top, "stash", "-u", "-q")
  git(top, "switch", "-q", "main")
  git(top, "branch", "-q", "-u", "origin/main")
  const before = calls.length
  got = await facts()
  assert.deepEqual([got.branch, got.upstream, got.head], ["main", true, null])
  assert.equal(calls.length, before)
  got = await facts({ remembered: "feat/x" })
  assert.deepEqual([got.branch, got.head, got.pr], ["main", "feat/x", pr])
  assert.deepEqual(calls.at(-1).args.slice(0, 4), ["pr", "list", "--head", "feat/x"])
})

test("local-only facts read a pushed checkout, declared paths and untracked files without gh", async (t) => {
  const { top, main } = setup(t)
  const { calls, run } = recorder()
  git(top, "switch", "-qc", "feat/x")
  commit(top, "src/app.js")
  git(top, "push", "-qu", "origin", "feat/x")
  writeFileSync(join(top, "src/new.js"), "untracked\n")
  writeFileSync(join(top, "README.md"), "**Files:** `src/app.js`, `src/new.js`\n")
  const facts = await readFacts({ top, fallback: main, plan: "README.md", localOnly: true, run })
  assert.equal(facts.pr, null)
  assert.deepEqual(facts.declared, ["src/app.js", "src/new.js"])
  assert.ok(facts.changed.includes("src/app.js"))
  assert.ok(facts.changed.includes("src/new.js"))
  assert.deepEqual(calls, [])
})

test("Git facts keep non-ASCII and newline filenames under docs", async (t) => {
  const { top, main } = setup(t)
  commit(top, "docs/café.md")
  writeFileSync(join(top, "docs/first\nsecond.md"), "untracked\n")
  const got = await readFacts({ top, fallback: main, localOnly: true })
  assert.deepEqual(got.changed.sort(), ["docs/café.md", "docs/first\nsecond.md"])
})

const dated = { state: "MERGED", title: "Add x", createdAt: "2026-11-25T10:00:00Z" }
const at = Date.parse(dated.createdAt)

test("seen is used only when the checkout is gone or detached", async (t) => {
  const { top, main } = setup(t)
  const { calls, run } = recorder({ "feat/x": [dated] })
  const facts = () => readFacts({ top, fallback: main, run, seen: "feat/x", bound: at })
  git(top, "switch", "-q", "-c", "feat/x")
  let got = await facts()
  assert.deepEqual([got.branch, got.via, got.head, got.detached, got.gone], ["feat/x", null, null, false, false])
  assert.equal(calls.length, 0, "an existing checkout on its unpushed branch makes no gh call")
  git(top, "switch", "-q", "--detach")
  got = await facts()
  assert.deepEqual([got.detached, got.via, got.head, got.pr], [true, "seen", "feat/x", { state: "MERGED", title: "Add x" }])
  rmSync(top, { recursive: true, force: true })
  got = await facts()
  assert.deepEqual([got.exists, got.gone, got.via, got.pr?.state], [false, true, "seen", "MERGED"])
  assert.equal(calls.at(-1).cwd, main)
})

test("a failed read holds the cells", async (t) => {
  const { top, main, root } = setup(t)
  const { calls, run } = recorder({ "feat/x": [dated] })
  const failing = async (command, args, options) => {
    if (command === "git" && args[0] === "status") throw Object.assign(Error("x"), { code: 128 })
    return run(command, args, options)
  }
  let got = await readFacts({ top, fallback: main, run: failing, seen: "feat/x", bound: at })
  assert.deepEqual([got.exists, got.detached, got.via, got.pr], [true, false, null, null])
  const file = join(root, "not-a-folder")
  writeFileSync(file, "x\n")
  got = await readFacts({ top: file, fallback: main, run, seen: "feat/x", bound: at })
  assert.deepEqual([got.exists, got.gone, got.via, got.pr], [false, false, null, null])
  const locked = join(root, "locked")
  mkdirSync(join(locked, "child"), { recursive: true })
  chmodSync(locked, 0o000)
  try {
    got = await readFacts({ top: join(locked, "child"), fallback: main, run, seen: "feat/x", bound: at })
  } finally { chmodSync(locked, 0o755) }
  assert.deepEqual([got.exists, got.gone, got.via, got.pr], [false, false, null, null], "a stat error other than ENOENT is not removal")
  assert.equal(calls.length, 0)
})

test("a PR created before the bind does not count through seen", async (t) => {
  const { top, main } = setup(t)
  const { run } = recorder({ "feat/x": [dated] })
  git(top, "switch", "-q", "--detach")
  const pr = async (bound) => (await readFacts({ top, fallback: main, run, seen: "feat/x", bound })).pr
  assert.equal(await pr(at + 30000), null)
  assert.equal((await pr(at))?.state, "MERGED")
  const unbound = await readFacts({ top, fallback: main, run, seen: "feat/x" })
  assert.deepEqual([unbound.via, unbound.pr], [null, null])
})

test("remembered still wins over seen and needs no date", async (t) => {
  const { top, main } = setup(t)
  const { calls, run } = recorder({ "feat/r": [{ state: "OPEN", title: "r" }], "feat/x": [dated] })
  git(top, "switch", "-q", "--detach")
  const got = await readFacts({ top, fallback: main, run, remembered: "feat/r", seen: "feat/x", bound: at + 99999 })
  assert.deepEqual([got.via, got.head, got.pr], ["remembered", "feat/r", { state: "OPEN", title: "r" }])
  assert.equal(calls.length, 1)
})

test("commonDir is equal for a checkout and its linked worktree and null on failure", async (t) => {
  const { top, main, root } = setup(t)
  const shared = await commonDir({ top: main })
  assert.ok(shared && shared.endsWith(".git"))
  assert.equal(await commonDir({ top }), shared)
  assert.equal(await commonDir({ top: join(root, "missing") }), null)
})

test("artifact finds the docs folder last when the checkout path contains one", () => {
  assert.deepEqual(artifact("/w/docs/superpowers/app/docs/superpowers/specs/2026-11-20-x-design.md"),
    { kind: "spec", top: "/w/docs/superpowers/app", slug: "x" })
})

test("readFacts reads declared paths from the plan under top", async (t) => {
  const { top, main } = setup(t)
  commit(top, "docs/superpowers/plans/p.md", "**Files:**\n- Create: `a.js`\n")
  const got = await readFacts({ top, plan: "docs/superpowers/plans/p.md", fallback: main, run: recorder().run })
  assert.deepEqual(got.declared, ["a.js"])
})

test("readFacts uses the remembered branch and fallback when top is gone", async (t) => {
  const { top, main } = setup(t)
  rmSync(top, { recursive: true, force: true })
  const { calls, run } = recorder()
  let got = await readFacts({ top, remembered: "feat/x", fallback: main, run })
  assert.deepEqual([got.exists, got.head, got.pr, got.changed], [false, "feat/x", pr, []])
  assert.equal(calls[0].cwd, main)
  got = await readFacts({ top, remembered: null, fallback: main, run })
  assert.equal(got.head, null)
  assert.equal(calls.length, 1)
})

test("branchOf is the checked-out branch, never the default branch, a detached head or a failed read", async (t) => {
  const { top, main, root } = setup(t)
  assert.equal(await branchOf({ top }), null)
  git(top, "switch", "-q", "-c", "feat/x")
  assert.equal(await branchOf({ top }), "feat/x")
  git(top, "switch", "-q", "--detach")
  git(main, "switch", "-q", "main")
  assert.equal(await branchOf({ top: main }), null)
  assert.equal(await branchOf({ top: join(root, "missing") }), null)
  assert.equal(await branchOf({ top, run: async () => { throw new Error("x") } }), null)
})

test("readFacts reports which read failed, as codes without messages", async (t) => {
  const { top, main } = setup(t)
  const failing = (status, gh) => async (command, args, options) => {
    if (command === "gh") throw gh
    if (args[0] === "status") throw status
    return defaultRun(command, args, options)
  }
  const missing = Object.assign(new Error("spawn git ENOENT /secret/path"), { code: "ENOENT" })
  const slow = Object.assign(new Error("Command failed: gh https://token@example.invalid"), { killed: true })
  let got = await readFacts({ top, remembered: "feat/x", fallback: main, run: failing(missing, slow) })
  assert.deepEqual(got.errors, [{ step: "status", code: "ENOENT" }, { step: "pr", code: "timeout" }])
  assert.doesNotMatch(JSON.stringify(got.errors), /secret|token|spawn/)
  got = await readFacts({ top, remembered: "feat/x", fallback: main,
    run: failing(Object.assign(new Error("x"), { code: 128 }), new SyntaxError("Unexpected token")) })
  assert.deepEqual(got.errors, [{ step: "status", code: "exit:128" }, { step: "pr", code: "error" }])
  got = await readFacts({ top, remembered: "feat/x", fallback: main,
    run: failing(Object.assign(new Error("x"), { code: "has space /secret" }), Object.assign(new Error("y"), { code: "ERR_X", killed: true })) })
  assert.deepEqual(got.errors, [{ step: "status", code: "error" }, { step: "pr", code: "timeout" }])
  assert.deepEqual((await readFacts({ top, fallback: main, run: recorder().run })).errors, [])
})

test("readFacts reports a failed diff and a missing plan by step and code", async (t) => {
  const { top, main } = setup(t)
  const run = async (command, args, options) => {
    if (args[0] === "diff") throw Object.assign(new Error("fatal: bad revision /secret/path"), { code: 129 })
    return defaultRun(command, args, options)
  }
  const got = await readFacts({ top, plan: "docs/superpowers/plans/missing.md", fallback: main, run })
  assert.deepEqual(got.errors, [{ step: "diff", code: "exit:129" }, { step: "plan", code: "ENOENT" }])
  assert.doesNotMatch(JSON.stringify(got.errors), /secret|revision/)
})

test("git is told not to take optional locks, so a tool-time read never writes the index", async () => {
  const env = await defaultRun(process.execPath, ["-e", "process.stdout.write(String(process.env.GIT_OPTIONAL_LOCKS))"],
    { cwd: tmpdir(), timeout: 5000 })
  assert.equal(env, "0")
})

test("readFacts resolves without rejecting outside a usable repository", async (t) => {
  const root = tmp(t)
  const { calls, run } = recorder()
  const plain = join(root, "plain")
  mkdirSync(plain)
  let got = await readFacts({ top: plain, fallback: root, run })
  assert.deepEqual([got.changed, got.pr, got.branch, got.head], [[], null, null, null])

  const lone = join(root, "lone")
  git(root, "init", "-q", "-b", "main", lone)
  commit(lone, "a.txt")
  writeFileSync(join(lone, "b.txt"), "b\n")
  got = await readFacts({ top: lone, fallback: root, run })
  assert.deepEqual([got.changed, got.pr], [[], null])
  assert.equal(calls.length, 0)
})

const A = "a".repeat(40), B = "b".repeat(40)
const node = (extra = {}) => ({ number: 7, url: "https://github.com/org/repo/pull/7", state: "MERGED", title: "Add x",
  headRefName: "feat/x", headRefOid: A, isCrossRepository: false, createdAt: "2026-12-20T10:00:00Z", ...extra })

test("lookupPRs passes branches as raw variables", async () => {
  const calls = []
  const run = async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd })
    return JSON.stringify({ data: { repository: { b0: { nodes: [node({ headRefName: 'feat/a"b' })] },
      b1: { nodes: [node({ headRefName: "123" })] }, p0: node() } } })
  }
  const found = await lookupPRs({ repo: "org/repo", branches: ['feat/a"b', "123"], numbers: [7], run, cwd: "/w" })
  assert.equal(calls.length, 1)
  const { command, args, cwd } = calls[0]
  assert.equal(command, "gh")
  assert.equal(cwd, "/w")
  assert.deepEqual(args.slice(0, 2), ["api", "graphql"])
  for (const pair of [["-f", 'h0=feat/a"b'], ["-f", "h1=123"], ["-F", "n0=7"], ["-f", "owner=org"], ["-f", "name=repo"]])
    assert.ok(args.some((arg, i) => arg === pair[0] && args[i + 1] === pair[1]), pair.join(" "))
  const query = args[args.indexOf("-f") + 1]
  assert.ok(query.startsWith("query="))
  assert.ok(!query.includes("feat/a") && !query.includes("123"))
  assert.equal(found.byBranch.get('feat/a"b')[0].headRefName, 'feat/a"b')
  assert.equal(found.byBranch.get("123")[0].headRefName, "123")
  assert.equal(found.byNumber.get(7).number, 7)
})

test("lookupPRs throws on failure, bad output and more than 8 lookups", async () => {
  const ok = async () => JSON.stringify({ data: { repository: {} } })
  await assert.rejects(lookupPRs({ repo: "org/repo", branches: ["a"], numbers: [], run: async () => { throw Error("x") }, cwd: "/w" }))
  await assert.rejects(lookupPRs({ repo: "org/repo", branches: ["a"], numbers: [], run: async () => "nope", cwd: "/w" }))
  await assert.rejects(lookupPRs({ repo: "org/repo", branches: ["a", "b", "c", "d", "e"], numbers: [1, 2, 3, 4], run: ok, cwd: "/w" }))
  await assert.rejects(lookupPRs({ repo: "org repo", branches: ["a"], numbers: [], run: ok, cwd: "/w" }))
})

test("choosePR follows only a PR this work made", () => {
  const bound = Date.parse("2026-12-20T09:00:00Z")
  const ask = (pr, extra = {}) => choosePR([pr], { repo: "org/repo", branch: "feat/x", oids: [A], pushed: [], bound, ...extra })
  assert.deepEqual(ask(node()), { pr: { number: 7, state: "MERGED", title: "Add x" }, reason: null })
  for (const bad of [{ isCrossRepository: true }, { headRefName: "feat/y" }, { url: "https://github.com/other/repo/pull/7" },
    { headRefOid: B }, { createdAt: "2026-12-20T08:00:00Z" }])
    assert.deepEqual(ask(node(bad)), { pr: null, reason: "none" }, JSON.stringify(bad))
  assert.equal(ask(node({ createdAt: "2026-12-20T08:00:00Z" }), { pushed: [A] }).pr.number, 7)
  assert.deepEqual(ask(node(), { bound: null }), { pr: null, reason: "none" })
  assert.equal(ask(node(), { bound: null, pushed: [A] }).pr.number, 7)
})

test("choosePR prefers the PR this work made", () => {
  const bound = Date.parse("2026-12-20T09:00:00Z")
  const opts = { repo: "org/repo", branch: "feat/x", oids: [A], pushed: [], bound }
  const old = node({ number: 3, url: "https://github.com/org/repo/pull/3", headRefOid: B, createdAt: "2026-12-01T00:00:00Z" })
  const fresh = node({ number: 8, url: "https://github.com/org/repo/pull/8", state: "OPEN" })
  assert.equal(choosePR([fresh, old], opts).pr.number, 8)
  assert.deepEqual(choosePR([fresh, node()], opts), { pr: null, reason: "ambiguous" })
  const misses = Array.from({ length: 10 }, (_, i) => node({ number: 20 + i, url: `https://github.com/org/repo/pull/${20 + i}`, headRefOid: B }))
  assert.deepEqual(choosePR(misses, opts), { pr: null, reason: "ambiguous" })
  assert.deepEqual(choosePR([fresh, ...misses.slice(0, 9)], opts), { pr: null, reason: "ambiguous" }, "a full page may hide a second match")
  assert.equal(choosePR([fresh, ...misses.slice(0, 8)], opts).pr.number, 8)
  assert.deepEqual(choosePR(undefined, opts), { pr: null, reason: "none" })
})

test("pinnedPR keeps the pin through a new head but not across branches or forks", () => {
  assert.deepEqual(pinnedPR(node({ headRefOid: B }), { repo: "org/repo", branch: "feat/x" }), { number: 7, state: "MERGED", title: "Add x" })
  for (const bad of [{ headRefName: "feat/y" }, { isCrossRepository: true }, { url: "https://github.com/other/repo/pull/7" }])
    assert.equal(pinnedPR(node(bad), { repo: "org/repo", branch: "feat/x" }), null)
  assert.equal(pinnedPR(undefined, { repo: "org/repo", branch: "feat/x" }), null)
})

test("placeOf tells main, worktree and other apart", async (t) => {
  const { root, main, top } = setup(t)
  mkdirSync(join(main, "src")); mkdirSync(join(top, "src"))
  const other = join(root, "other"), plain = join(root, "plain")
  git(root, "init", "-q", "-b", "main", other)
  mkdirSync(plain)
  assert.deepEqual(await placeOf({ dir: main, main }), { kind: "main", top: main })
  assert.deepEqual(await placeOf({ dir: join(main, "src"), main }), { kind: "main", top: main })
  assert.deepEqual(await placeOf({ dir: top, main }), { kind: "worktree", top })
  assert.deepEqual(await placeOf({ dir: join(top, "src"), main }), { kind: "worktree", top })
  for (const dir of [other, plain, join(root, "missing")])
    assert.deepEqual(await placeOf({ dir, main }), { kind: "other", top: null }, dir)
  assert.deepEqual(await placeOf({ dir: top, main: null }), { kind: "other", top: null })
  assert.deepEqual(await placeOf({ dir: null, main }), { kind: "other", top: null })
})

test("placeOf compares real paths", async (t) => {
  const { root, main, top } = setup(t)
  symlinkSync(top, join(root, "work-link")); symlinkSync(main, join(root, "main-link"))
  assert.deepEqual(await placeOf({ dir: join(root, "work-link"), main }), { kind: "worktree", top })
  assert.deepEqual(await placeOf({ dir: join(root, "main-link"), main }), { kind: "main", top: main })
  assert.deepEqual(await placeOf({ dir: top, main: join(root, "main-link") }), { kind: "worktree", top })
})
