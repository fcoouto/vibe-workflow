# Smart Router model inclusion implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Respect user-selected models while comparing their subscription routes by effective price, including below the requested level.

**Architecture:** Resolve optional inclusions against the merged catalog in the existing Python selector. Restrict its candidate pool before ranking. Share pricing, account checks and dispatch metadata with normal picks.

**Tech Stack:** Python 3.11+, standard library, Node.js 22+, OpenCode V2.

**Spec:** [Approved model inclusion design](../specs/2026-12-13-model-inclusion-design.md)

**Affected tier:** `python3 -B -m unittest <modules>` and `node --test <files>` as listed below. Run the new case first to see the failure. For each task run `python3 -B scripts/validate.py` and `git diff --check`, commit only its files, then run its affected tier. Fix any failures before continuing.

**Full gate:** `ci Check / test` (Ubuntu and macOS, Python 3.11 and 3.x, Node 24). Local-only delivery: run once on the final tree through the queue, also covering the plugin schema change. Duration unknown; 60-minute queue deadline, no universal per-test timeout. Use a fresh export path.

```sh
python3 -B scripts/run_queued.py --deadline-minutes 60 -- sh -ec '
python3 -B scripts/validate.py
python3 -B -m unittest discover -s tests -t .
node --test "tests/**/*.test.js"
out=$(mktemp -d "$PWD/.superpowers/inclusion.XXXXXXXX")
python3 -B scripts/package.py --output "$out/dist"
python3 -B scripts/validate.py --root "$out/dist"
'
```

## Global constraints

- Work only in the designated AGY worktree. No installation, activation, push or release. Preserve private state and native configuration.
- One optional v2 field. No new tool, model-name constants, alias table, pricing formula, dependency, persistent setting, polling or model call for selection.
- Preserve `admission: false`, `reservation: false`, `spend_permit: false`. Never substitute outside the included set or widen it on failure.
- Preserve behavior for omitted inclusions, including exclusions, the Council, reviewer preference, ratings and retry restrictions.

## Review focus

1. A paused or unverified version still makes a shorthand ambiguous (Task 1).
2. A route-specific exclusion after launch failure must leave another copy eligible, never restore the excluded route (Task 1).
3. A below-level or same-lab choice must still compare subscriptions without claiming independence or quality (Task 2).
4. Account drift or meter expiry during confirmation must invalidate a price advantage (Task 2).
5. A missing catalog, unsupported effort or oversized diagnostic must not turn a restricted pick into an unrestricted one (Tasks 1 and 3).

---

### Task 1: Resolve names and restrict every candidate path

**Files:** `runtime/selection/{routing,selector}.py`, `scripts/select.py`, `tests/runtime/test_{routing,selector,select_cli}.py`.

**Interfaces:** Extend `routing.check_constraints(constraints)` with `included_models`. Add `selector._inclusions(models, routed, keys, entries, cache)` returning a route-to-allowed-efforts map (unrestricted effort represented by `None`) and diagnostics. Keep `excluded(item, key, entries)` semantics.

`unmatched_included` lists original entries with no catalog match for the complete request, including `#effort`. `unmatched` remains exclusion-only. When trimming, add to `unmatched_included_more` and `unmatched_more` respectively.

- [ ] Extend `test_constraints_are_bounded_lists` and `test_allowed_fields_are_gone`. Accept 1–256 nonblank printable strings of 1–256 characters for inclusion. Reject empty, wrong types, blank names, empty provider or effort, and removed `allowed_*` fields. Preserve empty exclusions.
- [ ] Add `test_inclusion_is_a_union_with_route_exclusions` in `SelectionTest`. Use `self.request`, `self.run_select` and existing catalog fixtures. With two copies and a cheaper outsider assert:

  ```python
  self.assertEqual(answer["route"]["provider"], remaining_provider)
  self.assertEqual(answer["alternatives"], [])
  self.assertFalse(any(answer[k] for k in ("admission", "reservation", "spend_permit")))
  ```

- [ ] Cover both catalog orders, duplicate aliases, one unknown plus one valid entry, all unknown, all excluded, and blocked/paused copies. Assert a rejected route cannot reappear through `_reconsider`. Assert explicit `#effort` is preserved or rejected when unsupported. Include a display name unlike its ID and a shorthand matching two versions, one exhausted: `reason == "ambiguous_model"`, `route is None`.
- [ ] Test that one provider's unique display name resolves to all copies of its identity, even with different aliases. An explicit provider restricts that expansion. Test a conflicting creator, a mistyped version, and excluding `provider/org/model#effort` without losing the same model elsewhere. Reverse six ambiguous identities and assert the same five suggestions.
- [ ] Assert identical cold and warm results with a provider lacking a fixed creator. Ambiguous plus valid stops for clarification. Unsupported plus valid leaves only the valid entry. For missing price, insufficient context and unverified billing, assert the in-scope failure despite a runnable outsider.
- [ ] Test explicit efforts across providers, two advertised variants outside `routing.EFFORTS`, and overlapping restricted and unrestricted entries. An unrestricted entry permits ordinary effort choice on that route only. Assert a rejected variant appears verbatim in `unmatched_included` on partial success. If only an exhausted route advertises it, assert quota exhaustion, not `unsupported_effort`.
- [ ] Test a known model without a usable score, including a copy without a fixed creator, beside a scored outsider. Expect `unscored`, never ambiguity solely because one creator is missing.
- [ ] Run `python3 -B -m unittest tests.runtime.test_routing tests.runtime.test_selector tests.runtime.test_select_cli tests.runtime.test_council`. Expect rejection of valid inclusions before implementation.
- [ ] Extend `CONSTRAINT_FIELDS` and validation. In `_candidates`, retain the entire alias-resolved route list for matching, exclusion diagnostics and author identification. Resolve included identities with `_creator` and `_fixed` against the same snapshot used for scoring, after any existing cold-cache fetch. Eligibility may run first but must never hide identities from matching. Run matching even on empty eligibility, before returning an eligibility error. No additional score fetch.
- [ ] Split a qualified reference at the first slash only. Match exact IDs, folded members, normalized keys and display names first. For a versionless query only, try equal token sequences with numeric version tokens omitted from catalog names. Never remove digits the caller supplied. Group copies by creator and canonical key, not family score. Respect provider qualification before disambiguation and during expansion. Never merge conflicting creators.
- [ ] Apply the union and existing exclusions to live and held candidates before scoring them. Restrict eligibility diagnostics and counts to the requested set. Keep excluded routes out of recovery and refresh demand. Preserve the existing exclusion-only path.
- [ ] For matching only, group equal canonical keys when known creators do not conflict. Missing creator evidence neither creates a second identity nor bridges two known creators. Never infer a score, lab or feedback eligibility from grouping.
- [ ] Intersect requested efforts with advertised variants in request order. Use `effort_for` within that intersection, or its first entry if all are nonstandard. An empty intersection rejects the route. Verify the exact `#effort` in the plugin's `model_ref` in Task 3.
- [ ] For ambiguity, stop with `ambiguous_model`: sort qualified references, keep one per identity, then cap `candidates` at five. With no matches return `model_not_found`, or `unsupported_effort` if a name matched but no copy advertises any requested effort. Once a copy advertises it, preserve the actual eligibility failure. Never widen the filter.
- [ ] Extend `scripts/select.py:encode` truncation and test both lists with multibyte names: `len(encoded) <= 65536`, no loss of the selected route. Never truncate a filter to fit.
- [ ] Validate, commit `feat(router): constrain picks to discovered model identities`, then run the Task 1 command. Expect all tests passing.

### Task 2: Keep effective pricing for explicit choices

**Files:** `runtime/selection/selector.py`, `tests/runtime/test_selector.py`, `tests/runtime/test_usage_balance.py`. Reuse `routing.py` and `usage_balance.py` without copying their arithmetic.

**Interfaces:** Carry inclusion state in `_candidates`' pool. Keep `_choose(candidates, level, anchor, pool, reviewing, lab)` and `_settle(ordered, pool, qualifies)` as the shared decision path.

- [ ] Add `test_named_below_level_balances_copies` beside `test_balancing_moves_tie_to_antigravity`. Use synthetic score rows, `Hinted` and `fresh` for two equal-price copies below the bar. At base price 6, 93% usage gives a multiplier of 4/5: effective price 7.5 loses to a neutral 6. Switch the fresh reading to the other route and assert the winner reverses.

  ```python
  self.assertTrue(answer["below_level"])
  self.assertEqual(answer["route"]["route"], neutral_route)
  self.assertEqual({r["model"] for r in [answer["route"], *answer["alternatives"]]}, {requested_id})
  ```

- [ ] In `test_usage_balance.py`, assert the fresh 93% usage multiplier equals `Fraction(4, 5)` literally. Repeat the winner reversal for a qualifying same-lab review with `reviewer_independent == False`. Stale readings must restore baseline order for both named fallback cases.
- [ ] Test a below-level shortlist with a cheaper weaker identity, expiry during confirmation, changing account markers, quota recovery, and a single eligible subscription with no ranking reads.
- [ ] Extend the near-floor control: a score-59 winner against a level-2 floor of 60 with a qualifying alternative warns only for an included pick. Separately, when every qualifying route fails account confirmation, assert the remaining eligible included identity wins with a warning and failed routes stay excluded.
- [ ] Run `python3 -B -m unittest tests.runtime.test_selector tests.runtime.test_usage_balance tests.runtime.test_council`. Expect the named fallback to ignore fresh usage initially.
- [ ] In `_choose`, retain normal ranking for qualifying choices. For included reviews without an independent reviewer, retain `routing.order` between qualifying identities. Below level, retain `routing.strongest`. In both fallbacks pass only eligible copies of the chosen identity to `_settle` with a route-group predicate independent of the quality bar. A predicate alone is insufficient: `weigh` sorts its entire input. Use the same path after quota reconsideration.
- [ ] If all initially qualifying routes fail confirmation, reconsider only surviving included candidates in strongest-first order. Never restore drifted bindings. Derive `below_level` from the confirmed included winner's adjusted score against the original bar, including near-floor winners. Keep `reviewer_independent` separate. Do not reuse the balancing predicate as proof of quality.
- [ ] Feed the actual decision group into `_usage_refresh`. Let existing `_balance`, `usage_balance.weigh` and `_confirm` own the price band, tie order, freshness and account checks. Never activate fallback balancing for unfiltered picks. Preserve the below-level feedback exclusion.
- [ ] Validate, commit `fix(router): balance subscription copies for named fallback picks`, then run the Task 2 command. Expect all tests passing.

### Task 3: Expose the filter and verify real delegation

**Files:** `index.js`, `tests/plugin/plugin.test.js`, `docs/development.md`. Inspect `tests/tooling/test_live_check.py` and the existing disposable live harness. Do not edit the native gate or manually change its record.

**Interfaces:** Add optional `constraints.included_models: string[]` to the existing tool. Return the existing `route.model_ref`, `runner`, alternatives and notices plus Task 1 diagnostics.

- [ ] Extend the existing plugin schema, empty-catalog, mixed-catalog, note lifecycle and reminder tests. Check explicit inclusion reaches Python along with discovered names, untrusted caller `models` cannot override discovery, unsupported filters fail closed, and no below-level rating reminder appears. Verify the tool description stays below 2048 characters.
- [ ] Verify `included_models` and a failed route's `excluded_models` reach Python together. Check notices for `model_not_found`, `ambiguous_model` and `unsupported_effort` and ensure ambiguity asks for clarification.
- [ ] Test an explicit nonstandard variant in `model_ref`, an included near-floor winner without a rating reminder, and a successful near-limit reply with both multibyte diagnostic lists. Assert the final UTF-8 reply fits 65536 bytes after adding runner, references, pick ID and notice. Preserve the route and cumulative counts of omitted entries.
- [ ] Run `node --test tests/plugin/{plugin,agy-acp,council,rating-reminder}.test.js`. Expect schema and forwarding failures.
- [ ] In `index.js` share list validation and bounded diagnostics on the no-model fast path. Forward display names only for inclusions. Bound the final decorated response by trimming diagnostics, never the incoming filter. Add actionable notices for unknown names, ambiguity and unsupported effort.
- [ ] Update `MODEL_NOTE`, `ROUTER_NOTE` and selector help together, preserving the note boundaries in `tests/tooling/test_live_check.py`. For ordinary delegation when enabled, always consult the selector. Keep router-off manual delegation and dispatch checked Council seats exactly as returned by the roster. Send only user- or skill-specified names, user first. Qualify a provider or effort only if explicitly specified.
- [ ] Require clarification on ambiguity. Preserve inclusions on permitted quota reselection; exclude only the failed route. Never authorize a launch, override a denial or substitute metered access. Update steering and usage balancing in `docs/development.md`.
- [ ] Validate, commit `feat(plugin): route explicit model requests through Smart Router`, then run the Task 3 Node command and `python3 -B -m unittest tests.tooling.test_live_check tests.tooling.test_opencode_version tests.runtime.test_select_cli`. Expect all tests passing. If the version tripwire fails, run the injection check immediately.
- [ ] Use the private `.superpowers/sdd/agy-fixes/ordinary.py` harness with Smart Router enabled, isolated config and disposable plugin state. Name a dynamically discovered shared display name in an ordinary review prompt without tool/provider hints. Verify the inclusion request, quota-safe route, matching child model and effort, read-only dispatch, useful reply and unchanged fixture before cleanup. Run independent behavior/security review. Record any unavailable check honestly.
- [ ] Run `python3 -B scripts/live_check.py --injection` once for the final notes. A successful tripwire-triggered run counts if notes and client are unchanged. If it fails, stop and tell the user. On success, commit only the generated verification record if changed.
- [ ] Run the queued full gate in the header once on the final local tree. Expect no test failures and successful source and export validation.
