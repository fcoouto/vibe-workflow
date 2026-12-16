# Antigravity CLI: avoid invalid Git reads and explain blocked reviews

Status: revised after independent design review; awaiting owner approval.
Scope: Vibe Workflow's AGY bridge.

## What changes for the caller

A reviewer successfully read a temporary script, then requested `.git/HEAD`
in a linked worktree. There `.git` was a regular file. The path walk raised
`ENOTDIR` before OpenCode could decide. AGY ended the turn with no verdict.
The parent saw only `agy_permission_invalid` and `read`, so it could not
tell which assumption failed without inspecting private conversation data.

1. **Before a review**, remind AGY that `.git` can be a file. Prefer supplied
   revision evidence. If the task requires independent revision verification
   and the permitted tools cannot provide it, report the gap.
2. **If this read still fails**, tell the parent that Vibe found a file
   where the request required a directory. For this incident the
   caller would see these fields alongside the usual session and model IDs:

   ```json
   {
     "status": "error",
     "stop_reason": "end_turn",
     "error": "agy_permission_invalid",
     "operation": "read",
     "reason": "git_metadata_is_file",
     "hint": "The first refused read treated a .git file as a directory. Vibe stopped that read before asking OpenCode."
   }
   ```

3. **After a review**, check the verdict and any limits it states. A completed
   reply can describe a verification gap. Report missing evidence; do not
   count it as approval. A parent may deliberately follow up within the
   original authorization, never bypass a refusal or automatically replay work.

## Approaches

Diagnostics alone cost no prompt tokens but leave the common mistake intact.
Choose a short preventive reminder plus a bounded failure explanation.
Automatically following the `.git` pointer, substituting a command or retrying
would change the requested resource or repeat work without a new decision.
The bridge must do none of these. AGY may still terminate after a rejection;
this design cannot guarantee the reviewer will finish.

## Contract

- Extend the existing prefix in `src/agy-acp.js` once on every launch and
  resume with `read_only: true` (reviews, exploration and Council). Proposed text:
  “Git: `.git` may be a file. Avoid direct `.git/…` reads; use supplied
  revision evidence or report what remains unverified.” Do not suggest
  commands. Accept this small fixed cost rather than detect task intent.
  Preserve the caller's prompt, sandbox, plan mode and existing instructions.
  No Git inspection, file reads, new processes or extra model calls to build
  this reminder. Leave implementation prompts alone.
- Add one shared sentence to the parent-facing `task` and `agy_subagent`
  descriptions in `index.js`: “For reviews, check the verdict; report missing
  verification, never infer approval from completion or automatically retry a
  refusal.” This advises the caller at runtime. The bridge does not parse
  prose or grant approval. Keep the prohibition on automatic replay in the
  runner and test it separately.
- For a forwarded `read` in either mode, add the reason and hint **only**
  when the initial `hostChecks` walk has both observations for the same
  target: `lstatSync` saw the session root's `.git` as a regular file, and
  the very next child lookup threw `ENOTDIR`. Use existing observations,
  not a second probe. This handles `HEAD`, `config`, `refs/...` and other
  children. A direct read of the `.git` file itself remains unchanged.
- Match an absolute request under the session directory as named or its
  already computed real root, or a relative request starting there from
  the validated cwd. Ignore repeated separators and `.` segments. Do not
  match `..`, home expansion, nested repositories, external roots or
  symlink aliases below the root. Do not infer the cause from a title,
  another target, or the exception message. A normal `.git` directory,
  unrelated non-directory, missing entry, malformed input, `EACCES`, `EPERM`,
  `ELOOP` or any other unproven case keeps its existing behavior and
  receives no new reason. Do not expose a general filesystem probe.
- In `index.js` keep the existing check order. An invalid initial decision
  rejects immediately; only a valid decision reaches `assert`. A failure on
  reinspection after approval remains `agy_permission_changed`. Do not
  relabel assertion failures as path errors or claim a human denied access.
  No change to external directory scopes, named and resolved targets,
  symlink checks, approval lifetime or CLI opt-in.
- Carry the first refusal's error, operation and optional reason together
  per turn through the permission callback and ACP listener. Preserve the
  first recorded failure, not necessarily the first request sent. Set
  `multiple_refusals: true` only if a second refusal was recorded on that
  failed turn. In that case the fields describe the first refusal only;
  never attribute termination to it or attach a later reason to it. Do not
  return a list of operations or targets. Only literal
  `true` grants access. Keep existing boolean and string callback behavior;
  accept only the new internal failure shape for this diagnosis. Derive
  output from closed constants, never reflect request or exception text.
  No new ACP permission response fields. Preserve rejection and cancellation.
- Surface diagnostics only where the existing runner returns that first
  permission failure: `end_turn` without a final answer. Preserve successful
  replies, incomplete replies, cancellation, timeout and quota precedence.
  Both `task` (Vibe) and `agy_subagent` return the same diagnostic in result
  JSON. The host can retain tool results in its transcript. Do not add a
  separate log, snapshot field, title, reminder or store for diagnostic data.
  Do not copy prompts, paths or commands into diagnostics.

## Acceptance and boundaries

Use synthetic ACP tests in `tests/plugin/agy-acp.test.js` before implementing.
Exercise the real path walker with a regular `.git` fixture and a directory
control. Verify both tool descriptions and the read-only prefix on launch
and resume, including a no-shell task. A permitted external script read
followed by a blocked `.git/HEAD` must produce the example on both entry
points, no assertion for the bad path,
no leaked fixture names, no automatic second turn and no completion rating.
Also cover `./.git/config`, absolute and nested paths, a symlink, OS denial,
an unrelated non-directory, malformed input, genuine denial, changed target,
mixed refusals in both orders and concurrent callbacks, a later final response,
cancellation and a fresh turn without stale diagnostics. Document the
caller guidance and result contract in `docs/development.md`.

The builder owns helper names and test fixture layout. Implementation needs
independent behavior and security review. No CLI changes, database readers,
new settings, routing changes or timeout changes. The separate CPU wait was
an application scheduling issue outside the AGY bridge.

## Independent review disposition

The reviewer flagged a HEAD-only match, confusing different OS failures,
mistaking a reply for approval, misattributing multiple refusals, and
recurring prompt cost or shell nudges. The revision covers the root `.git`
file boundary, narrows the diagnosis, gives both callers verdict guidance,
marks multiple failures and uses a short command-free reminder. Prevention
and verdict interpretation remain advisory. Tests can prove the text sent
and the error returned, not that every model will follow the advice.
