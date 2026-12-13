# AGY native permissions implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let OpenCode decide each identifiable forwarded operation, including the two failed batch edits.

**Architecture:** Translate ACP requests in `src/agy-acp.js`; keep OpenCode context and assertions in `index.js`. Use the existing synthetic ACP transport to check which resources the host sees and which decision the worker receives.

**Tech Stack:** OpenCode 2.3.2, Node ES modules, Python 3.11+ standard library.

**Spec:** `docs/superpowers/specs/2026-12-13-agy-native-permissions-design.md`

**Affected:** `node --test tests/plugin/agy-acp.test.js` for the adapter; `node --test "tests/plugin/*.test.js" "tests/skills/*.test.js"` for the entry and callers.

**Full gate:** ci Check `test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`, `test (macos-latest, Python 3.11)`, `test (macos-latest, Python 3.x)`. About 8 minutes. No global per-test timeout; use 10 seconds on new fake ACP integration tests. Baseline 566d15fd passed all four (49134558654). Full command on the final tree, with a fresh export path:

```sh
python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output dist && python3 -B scripts/validate.py --root dist
```

## Global constraints

No dependencies, config changes, live inference, installation or publishing. Keep the 120-minute deadline, session ownership, sandboxed review mode and notices. No blanket approvals, including on unavailable host or unknown input. Use isolated fixtures and no private session content.

## Review focus

- Named runner restrictions must survive removal of the extra launch target.
- Never save a wildcard from a literal filename, command or query.
- Reject extra target fields in an `Edits` item; never parse replacement text as a path.
- Links that change during approval must not redirect permission.
- Late approval must not affect a subsequent turn.

### Task 1: Translate and authorize forwarded actions

**Files:** `src/agy-acp.js`, `index.js`, `tests/plugin/agy-acp.test.js`.

**Interfaces:** Replace `hostAction` with `hostChecks(toolCall, directory, cwd, worktree)` returning ordered `{action, resources}` checks or a sanitized failure. Consume through the existing permission callback and `assert(check)`.

- [ ] Add fake ACP requests for `Path` plus two and three `Edits` with `Target` and `Replacement`. Check both return `allow_once`, with `assert.deepEqual(edit.resources, ["tests/run/test_adapters.py"])`. Deny the same requests, reject nested extra paths and missing targets, and verify no edit text leaks.
- [ ] Test reads with `ByteOffset`, writes, deletes, moves with descriptions and both ends, normalized parents, internal and external links, dangling links and retargeting. Assert `external_directory` precedes access and its denial stops the sequence. Check `grep`/`glob` patterns, fetch URL, search query, shell command and explicit working directory. Unknown, incomplete and conflicting inputs must not be approved.
- [ ] Cover sibling paths in a worktree, root `/` and mismatched locations, named and resolved resources, symlink swaps between valid files, new-file parents and shell directories. Test offline review rejection of web/external access, title-only calls, missing host, cancellation, progress before refusal and recovery. Assert sanitized `error` and `operation` without private input.
- [ ] Run `node --test tests/plugin/agy-acp.test.js`; expect rejected batch edits, missing native actions and the obsolete unhosted `accept-edits` mode.
- [ ] Implement the translator. Check named and resolved targets, including locations. Use `ctx.location.project.directory` only when non-root and `ctx.location.directory` matches the session. Reject ambiguous link traversal. Compare the complete ordered check list and path identities before granting. Keep raw shell text because the plugin API has no native scanner.
- [ ] Distinguish unsupported, malformed, changed and read-only requests from host denial (`agy_permission_unsupported`, `agy_permission_invalid`, `agy_permission_changed`, `agy_permission_read_only`, `agy_permission_denied`). Use a known operation or `unknown`, never tool text. Ignore pre-refusal progress as a final answer. Preserve successful recovery. Keep review checks local and offline. Remove the unhosted `accept-edits` and permissive fallback.
- [ ] Run `python3 -B scripts/validate.py` and `git diff --check`, commit by path, then run `node --test "tests/plugin/*.test.js" "tests/skills/*.test.js"`; expect zero failures.

### Task 2: Native launch and approval scope

**Files:** `index.js`, `tests/plugin/agy-acp.test.js`, `docs/development.md`.

**Interfaces:** Consume task 1 checks. Use `ctx.agent.get({agentID: agent})`, the originating session, and `ctx.permission.assert({sessionID, agent, source, action, resources, save})`.

- [ ] Test role allowlists (`assert.deepEqual(launch.resources, ["general"])`), targeted runner denies in caller and session rules, unavailable rule inspection, `explore` and denied resumes. Check literal saved scopes, no wildcard filenames or command/query saves, no ACP persistent grant.
- [ ] Run `node --test tests/plugin/agy-acp.test.js`; expect the extra launch target and missing saved scopes.
- [ ] Read `permissions` arrays from the caller agent and session, with `{action, resource, effect}` rules. Include the runner in the assertion for matching non-`*` patterns (test `agy_*` and exact), or unavailable rules. Leave the decision to OpenCode. In `index.js` derive optional `save: string[]` from check resources only for literal role/file targets and external directory boundaries; omit unsafe `*`/`?` inputs. Document mappings, limits and failure output.
- [ ] Run `python3 -B scripts/validate.py` and `git diff --check`, commit by path, then run `node --test "tests/plugin/*.test.js" "tests/skills/*.test.js"`; expect zero failures.
- [ ] Obtain independent whole-branch behavior/security review against `566d15fd`, resolve findings and run the full gate before integration.
