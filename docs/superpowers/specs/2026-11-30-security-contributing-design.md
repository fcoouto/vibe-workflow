# SECURITY.md and CONTRIBUTING.md

Short design, approved in chat on 2026-11-30.

## Intent

Visibility item 3: visitors and would-be contributors should find, on GitHub's own Security and Contributing
tabs, how to report a vulnerability privately and how to propose a change. Both files are for people outside
the project, so they use plain words and stay short.

## Goals

- `SECURITY.md` (about 15 lines): only the latest npm release gets fixes; report through GitHub private
  vulnerability reporting (no email address published); what a reporter can expect; scope (the plugin, its
  shipped scripts, the release workflow).
- `CONTRIBUTING.md` (about 30 lines): what is welcome (bug fixes, docs, platform fixes; larger features start
  with an issue); setup (Git, Python 3.11+, Node 22+, macOS or Linux, no install step); the four checks, which
  CI also runs; test first for behavior changes, small changes, a new shipped file goes in both
  `package.json` `files` and `scripts/manifest.py`; links to `docs/development.md` and `SECURITY.md`.
- Turn on private vulnerability reporting for `fcoouto/vibe-workflow`.

## Non-goals

- `opencode-predictions` (a later pass).
- README changes: GitHub surfaces both files itself.
- Shipping either file in the npm package.

## Approaches

1. Root `SECURITY.md` and `CONTRIBUTING.md` with private reporting (picked): the standard places, found by
   GitHub and by people, and no personal contact published.
2. Files under `.github/`: GitHub finds them too, but people browsing the root do not.
3. Email as the reporting channel: publishes a personal address; rejected.

## Left to the builder

The exact wording, a reply-time expectation for reporters (marked as a call to confirm), and the PR.
