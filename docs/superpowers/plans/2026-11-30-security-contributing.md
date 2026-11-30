# SECURITY.md and CONTRIBUTING.md Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a security policy and a contributing guide that GitHub surfaces on the repository's Security and Contributing tabs, and turn on private vulnerability reporting.

**Architecture:** Two Markdown files at the repository root, beside `README.md` and `LICENSE`. Neither ships in the npm package. One repository setting through the GitHub API.

**Tech Stack:** Markdown, `gh api`.

**Spec:** `docs/superpowers/specs/2026-11-30-security-contributing-design.md`

## Global Constraints

- Plain, client-neutral words for people outside the project; no personal name or email address.
- `SECURITY.md` about 15 lines, `CONTRIBUTING.md` about 30 lines.
- Requirements stated exactly: Git, Python 3.11 or later, Node 22 or later, macOS or Linux, no install step.
- The four checks, verbatim: `python3 -B scripts/validate.py`, `python3 -B -m unittest discover -s tests -t .`, `node --test "tests/**/*.test.js"`, `python3 -B scripts/package.py --output dist` then `python3 -B scripts/validate.py --root dist`.
- Neither file goes in `package.json` `files` or `scripts/manifest.py`.

## Review Focus

- A link in either file that does not resolve on GitHub (relative paths to `docs/development.md`, `SECURITY.md`, the advisory form): check each target exists.
- The reporting link pointing at a form that is off: verify the setting reads `enabled: true` after Task 2.
- The npm package picking either file up anyway: `tests.tooling.test_package` must still pass.

---

### Task 1: Write both files

**Files:**
- Create: `SECURITY.md`, `CONTRIBUTING.md`

- [ ] **Step 1:** Write `SECURITY.md`: supported versions (latest npm release of `@fcoouto/vibe-workflow`), how to report (https://github.com/fcoouto/vibe-workflow/security/advisories/new, never a public issue), what to include, what to expect (one-person project, first reply within 7 days: a call to confirm with the user), scope (plugin code, shipped scripts and skills, the release workflow; not OpenCode itself or other plugins).
- [ ] **Step 2:** Write `CONTRIBUTING.md`: welcome changes; open an issue first for larger features; setup and requirements; the four checks (CI runs them on every pull request); test first for behavior changes; small focused pull requests; the shipped-file rule; links to `docs/development.md` and `SECURITY.md`; MIT license note.
- [ ] **Step 3:** Run `python3 -B scripts/validate.py` and `python3 -B -m unittest tests.tooling.test_package`. Expected: `validation: passed`, `OK`.
- [ ] **Step 4:** Commit `docs: add a security policy and a contributing guide` with the spec and this plan.

### Task 2: Turn on private vulnerability reporting

- [ ] **Step 1:** `gh api -X PUT repos/fcoouto/vibe-workflow/private-vulnerability-reporting`
- [ ] **Step 2:** `gh api repos/fcoouto/vibe-workflow/private-vulnerability-reporting -q .enabled` prints `true`.

### Task 3: Pull request

- [ ] Open as a `[BLOCKED]` draft, wait for the required checks, mark `[READY]`, merge, clean up the worktree.
