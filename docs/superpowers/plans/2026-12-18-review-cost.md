# Review Cost Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Cut review spend on the orchestrator's plan: a five-version level-3 anchor, author exclusion, price-bounded reviewer independence, a narrower critical tie-break for diff reviews, and a one-time note on fresh dispatches without a pick.

**Architecture:** Pure reviewer helpers go in a new `runtime/selection/review.py`; `selector.py` uses them in `_choose` and the held path. The anchor changes in `scores.py`. Plugin texts change in `index.js`; the fresh-dispatch bookkeeping goes in a new `src/dispatch-note.js` wired into `index.js` and `src/council.js`.

**Tech Stack:** Python 3.11+ standard library (`fractions.Fraction`), Node 22+ ES modules, `unittest`, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-18-review-cost-design.md` (decision record: `docs/vibe-workflow/council-sessions/2026-12-18_review-independence-and-level/result.md`). Read both before any task.

**Tests:**
- Affected tier (per task): `python3 -B -m unittest <modules> ` and/or `node --test <files>`, as each task names.
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js" && python3 -B scripts/package.py --output "$(mktemp -d)/dist"`
- Full gate runs on `ci test (ubuntu-latest, Python 3.11), test (ubuntu-latest, Python 3.x)` (`.github/workflows/check.yml`), about 5 minutes. No per-test timeout stops a hung test.

## Global Constraints

- Speak in levels and facts in every rule, note and doc text; model names only in examples and evidence.
- No new reads, model calls or polling: the price gate reuses the multipliers `_balance` already computes (`_multiplier`, `usage_balance.with_preference`).
- `BAND = Fraction(15, 8)` (existing, `usage_balance.py`); `ANCHOR_RANK = 5` (new, `routing.py`); `BAR = (0.55, 0.80, 1.0)` unchanged; near-price clause unchanged.
- Version key: drop every all-digit segment of 8+ characters, then strip one trailing `-batch`, `-fast` or `-free`.
- Keep each Python module within 1000 lines.
- A new shipped file is listed in both `package.json` `files` and `scripts/manifest.py` in the same change.
- Changing injected notes requires `python3 -B scripts/live_check.py --injection` (pre-authorized by `AGENTS.md`); if it fails, stop and report.
- `README.md` changes go through the `impeccable` skill only.
- The `smart_router_select` description stays under 2048 characters (`claude-agent` cuts it there).
- Exact note text (fresh dispatch): `vibe-workflow: no Smart Router pick in this session matches this fresh subagent's model. Before a fresh delegation, call smart_router_select; for a model the user named, pass it in constraints.included_models. Resuming a child keeps its model.`
- Exact notice text (price basis): `vibe-workflow: Smart Router chose a reviewer from the author's lab because reviewers from other labs cost much more at this level. It is not the author model.`

## Execution Strategy

Skill: `subagent-driven-development`, serial, one implementer at a time, each task reviewed before the next. Reason: Tasks 2–4 all edit `runtime/selection/selector.py`, Tasks 5–6 both edit `index.js`, and Tasks 2 and 6 both edit `package.json` and `scripts/manifest.py`, so overlap buys merge conflicts, not time. Order: 1 → 2 → 3 → 4 → 5 → 6 → 7. Each implementer and reviewer is picked through `smart_router_select` per fresh dispatch.

## Review Focus

1. A three-part `reviewing` ref (`provider/creator/model`) for a model the catalog does not list: the author's own route must still be excluded by `ref`.
2. Every reviewer from another lab paused for quota while a same-lab non-author is available: the pick must not be the author, and paused routes must not be priced by their exhausted reading.
3. `_settle(other)` dropping every route on an account change: the pick falls to non-author peers with `reviewer_basis: "level"`, never a stale `"price"`.
4. An AGY dispatch that errors before starting: no note, and the tool error is unchanged.
5. Smart Router turned off mid-session: offered models and council seats clear, and no note appears afterwards.

Each line has a test in the owning task (Tasks 2, 4, 3, 6, 6).

---

### Task 1: Five-version anchor

**Files:**
- Modify: `runtime/selection/scores.py` (`anchor`, new `version_key`)
- Modify: `runtime/selection/routing.py` (add `ANCHOR_RANK = 5`)
- Test: `tests/runtime/test_scores.py`; fixture updates in `tests/runtime/test_selector.py`, `tests/runtime/test_feedback.py` only where an expected level or bar changes because of the anchor

**Interfaces:**
- Produces: `scores.version_key(key: str) -> str`; `scores.anchor(cache) -> float | None` (fifth-best version, else lowest, else `None`).

- [ ] **Step 1: Write failing tests** in `tests/runtime/test_scores.py`, replacing `test_anchor_is_the_third_lab_best` and `test_anchor_with_fewer_labs`:
  - `test_version_key`: `version_key('claude-fable-5-2-batch') == 'claude-fable-5-2'`; `'gpt-6-1-terra-fast' → 'gpt-6-1-terra'`; `'x-free' → 'x'`; `'model-batch-20260101' → 'model'`; `'claude-sonnet-4-20250514' → 'claude-sonnet-4'`; `'gemini-4-neon-preview' → 'gemini-4-neon-preview'`; `version_key('20260101') == ''`.
  - `test_anchor_is_the_fifth_version`: scores a/x 65, b/y 64, c/z 62, b/y2 62, c/w 60, a/v 59 plus `-batch` copies of the first three at the same scores → `60`.
  - `test_anchor_folds_tiers_and_dates`: a/x 70, a/x-fast 70, a/x-free 70, a/x-batch-20260101 70, b/y 60 → fewer than five versions → `60`.
  - `test_anchor_keeps_labs_apart`: `a/m 70` and `b/m 69` count as two versions.
  - `test_anchor_with_fewer_than_five`: two versions → the lower; none scored → `None`.
  - Keep `test_anchor_ignores_malformed_creators_and_aggregator_aliases` (empty creator, `openrouter`, `~` prefix folded into its lab).
- [ ] **Step 2: Run** `python3 -B -m unittest tests.runtime.test_scores -v`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** `version_key` and `anchor` per spec §1: identity `(creator.removeprefix('~'), version_key(key))`, skip empty version keys, best score per identity, descending, rank `routing.ANCHOR_RANK`.
- [ ] **Step 4: Run** `python3 -B -m unittest tests.runtime.test_scores tests.runtime.test_routing tests.runtime.test_selector tests.runtime.test_feedback tests.runtime.test_council tests.runtime.test_select_cli tests.runtime.test_antigravity tests.runtime.test_readers`. Expected: PASS after updating only fixtures whose expectations depended on the third-lab anchor; note each changed expectation in the commit message body.
- [ ] **Step 5: Commit** `feat(router): anchor level 3 on the fifth-best model version`.

### Task 2: Reviewer helpers and author identity

**Files:**
- Create: `runtime/selection/review.py`
- Modify: `runtime/selection/selector.py` (`review_lab` → `review_author`, call site in `_select`)
- Modify: `scripts/manifest.py` (`"selection/review"` in `RUNTIME`), `package.json` (`"runtime/selection/review.py"` in `files`)
- Test: `tests/runtime/test_review.py` (new), `tests/runtime/test_selector.py` (including existing `review_lab` tests near line 2352, renamed to `review_author`), `tests/tooling/test_package.py` (hard-coded file list near line 140)

**Interfaces:**
- Consumes: `scores.version_key`, `scores.normalize`, `usage_balance.BAND`, `usage_balance._price_units`.
- Produces:
  - `review.Author = namedtuple('Author', 'lab key ref')` (any field may be `None`).
  - `review.ref_of(reviewing: str) -> str | None`: first and last `/` segments joined by `/`, `#effort` removed; `None` when malformed.
  - `review.is_author(item: dict, key: str | None, lab: str | None, author: Author) -> bool`: true when `version_key(key) == author.key` (both non-empty) and the labs match or either is `None`; or when `f"{item['provider']}/{item['model']}" == author.ref`.
  - `review.effective(price, multiplier: Fraction) -> Fraction`: `Fraction(_price_units(price)) / multiplier`.
  - `review.split(peers: list[dict], labs: dict[str, str | None], author_lab: str | None, prices: dict[str, Fraction]) -> tuple[list, list]`: returns `(qualified_other, other)`; `qualified_other` = peers whose lab is known and differs from `author_lab` (empty when `author_lab` is `None`); `other` = those with `prices[route] <= BAND * min(prices[p] for p in peers)`.
  - `selector.review_author(reviewing, models, *, state_dir) -> review.Author`: three-part → `lab=_known_lab(creator)`, `key=version_key(normalize(model))`; two-part → `_identity`, `key=version_key(resolved key)`; for a `claude-agent/...` ref whose `_identity` gives no creator (neither the native catalog nor the score cache knows it), `key=None`. A concrete id such as `claude-agent/claude-opus-5-5` that the score cache knows keeps its key, so its copies on other plans are excluded too. Never raises; on error `Author(None, None, ref_of(reviewing))`.

- [ ] **Step 1: Write failing tests** in `tests/runtime/test_review.py`:
  - `test_ref_of`: `'agy-acp/gemini-4-neon#high' → 'agy-acp/gemini-4-neon'`; `'openrouter/anthropic/claude-x' → 'openrouter/claude-x'`; `'nope' → None`.
  - `test_is_author_by_key_folds_tiers`: author key `'m-1'`, candidate key `'m-1-fast'`, same lab → True; other lab → False; candidate lab `None` → True.
  - `test_is_author_by_ref`: author key `None`, ref `'claude-agent/fable'`, candidate provider `claude-agent` model `fable` → True; model `opus` → False.
  - `test_split_band`: peers A(lab g, eff 16/3), B(lab a, eff 16), C(lab o, eff 10) with author lab g → `qualified_other == [B, C]`, `other == [C]` (10 ≤ 15/8 × 16/3 = 10, exact).
  - `test_split_unknown_author_lab`: author lab `None` → `([], [])`.
- [ ] **Step 2: Add failing tests** in `tests/runtime/test_selector.py`: `review_author` for a three-part ref of an unlisted model (`key` from `normalize`, `ref` set; Review Focus 1); for an unresolved Claude alias with no native catalog and no score entry (`key is None`, `ref == 'claude-agent/fable'`); for `claude-agent/claude-opus-5-5` known to the score cache (lab `anthropic`, key `claude-opus-5-5`); for a resolved two-part ref (lab and version key).
- [ ] **Step 3: Run** `python3 -B -m unittest tests.runtime.test_review tests.runtime.test_selector`. Expected: FAIL.
- [ ] **Step 4: Implement** `review.py` and `review_author`; replace the `review_lab` call in `_select` with `author = review_author(...)` and pass `author.lab` where `lab` was used (behavior unchanged in this task).
- [ ] **Step 5: Run** `python3 -B -m unittest tests.runtime.test_review tests.runtime.test_selector tests.runtime.test_select_cli tests.runtime.test_antigravity tests.runtime.test_readers tests.tooling.test_package && python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(router): add reviewer helpers and author identity`.

### Task 3: Price-bounded reviewer choice

**Files:**
- Modify: `runtime/selection/selector.py` (`_choose`, `_select` answer fields, `_usage_refresh` input, `_named_fallback` author exclusion)
- Test: `tests/runtime/test_selector.py`

**Interfaces:**
- Consumes: Task 2's `review.*` and `Author`.
- Produces: answer field `reviewer_basis: "price" | "level"` on selected, non-independent reviews only; `reviewer_independent` from the final pick's lab. `_choose(candidates, level, anchor, pool, reviewing, author)` returns `(chosen, below, independent, group, qualifies, basis, peers)` on every path, `_named_fallback` included (it returns `basis=None, peers=[]` when not reviewing). `peers` = the qualifying non-author candidates not excluded by any confirmation during this call (not the capped `chosen`); empty when the author won because every peer failed. `basis` is `None` unless the answer is a selected, non-independent review. Task 4 uses `peers`.

- [ ] **Step 1: Write failing tests** (selector fixtures with three plans, scores clearing level 3, list prices 6/8/16, a subagent-only path for the cheap lab):
  - `test_review_prefers_other_lab_in_band`: other-lab peer within 15/8 of the cheapest → independent, no `reviewer_basis`.
  - `test_review_same_lab_when_other_labs_out_of_band`: worked example (author lab g at price 6; peers g' at 8 subagent-only, a at 16, o at 16) → pick g', `reviewer_independent: false`, `reviewer_basis: "price"`.
  - `test_review_level_basis_when_no_other_lab_qualifies` → `"level"`.
  - `test_review_never_picks_author_when_peer_qualifies`, including a `-fast` tier of the author.
  - `test_review_author_only_qualifier` → author picked, `"level"`.
  - `test_review_settle_other_fails_falls_to_peers` (account change on every `other` route) → non-author same-lab pick, `"level"` (Review Focus 3).
  - `test_review_quota_penalty_pushes_out_of_band` and `test_review_subagent_preference_pulls_in`.
  - `test_review_near_price_model_never_reviewer`: a 97%-of-bar half-price model is neither route nor alternative.
  - `test_review_included_models_excludes_author`.
  - `test_review_named_fallback_order`: with `included_models`, order is qualifying non-authors, then the qualifying author, then below-level named models; with the author the only qualifier plus a below-level named model, the author wins.
  - `test_review_step7_confirms_out_of_band_other_lab`: same-lab peers all fail confirmation and an out-of-band other-lab peer survives → it is picked, `reviewer_independent: true`, no `reviewer_basis`.
  - `test_non_review_usage_refresh_keeps_band`: the existing non-review refresh behavior (list-price band) is unchanged.
  - `test_review_usage_refresh_sees_peers`: two plans among peers but only one in list-price band → `usage_refresh` still lists the due plan.
- [ ] **Step 2: Run** `python3 -B -m unittest tests.runtime.test_selector`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** spec §2 steps 1–7 in `_choose`: build peers from `qualifies`-filtered baseline minus `review.is_author`; prices via `_multiplier` × `with_preference` (failed read → 1); `review.split`; `_settle(other)`, then `_settle(peers′)`, then `_confirm` on qualifying baseline minus excluded; basis per spec. Pass `peers` to `_usage_refresh` for reviews only, and for reviews skip the list-price band check (≥2 plans among `peers` suffices); non-review picks keep today's `_group` band. Keep existing review tests passing except where the spec changes behavior (author exclusion, basis); note each changed expectation in the commit body.
- [ ] **Step 4: Run** `python3 -B -m unittest tests.runtime.test_selector tests.runtime.test_review tests.runtime.test_usage_balance tests.runtime.test_select_cli tests.runtime.test_antigravity tests.runtime.test_readers && python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(router): price-bounded reviewer independence`.

### Task 4: Paused routes under the review rule

**Files:**
- Modify: `runtime/selection/selector.py` (held path in `_select`, lines ~695–720)
- Test: `tests/runtime/test_selector.py`

**Interfaces:**
- Consumes: `_choose`'s `peers` and `author` (Task 3).

- [ ] **Step 1: Write failing tests:**
  - `test_held_review_reopens_in_band_other_lab`: available peers present, a paused other-lab route within band → it is `preferred` and reconsidered.
  - `test_held_review_out_of_band_other_lab_not_preferred`.
  - `test_held_review_priced_without_exhausted_reading`: a paused route with a 100% meter is priced at multiplier 1 × preference (Review Focus 2).
  - `test_held_review_no_available_peers_reopens_same_lab_non_author`: author won because every peer failed confirmation; a cheaper paused same-lab non-author reopens before an out-of-band other-lab route.
  - `test_held_review_only_author_copies_paused`: no available peers and every clearing paused route is the author → no error (no `min()` of an empty list), author kept.
  - `test_held_review_unknown_author_lab`: author lab `None` and the author won → the held path is still entered (condition is `reviewing is not None and not independent`, not `lab is not None`).
- [ ] **Step 2: Run** `python3 -B -m unittest tests.runtime.test_selector`. Expected: FAIL.
- [ ] **Step 3: Implement** spec §2 "Paused (held) routes". Enter the held path on `reviewing is not None and not independent`; guard every `min()` over an empty non-author list.
- [ ] **Step 4: Run** `python3 -B -m unittest tests.runtime.test_selector tests.runtime.test_quota_cooldown tests.runtime.test_select_cli tests.runtime.test_antigravity tests.runtime.test_readers && python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(router): apply the review rule to paused routes`.

### Task 5: Plugin texts and same-lab notice

**Files:**
- Modify: `index.js` (`definitions`, `ROUTER_NOTE`, `reviewing` description, `sameLabAdvice`)
- Test: `tests/plugin/plugin.test.js`

**Interfaces:**
- Consumes: answer field `reviewer_basis` (Task 3).

- [ ] **Step 1: Write failing tests:** the `definitions` tie-break, `ROUTER_NOTE`, `reviewing` description and price notice match spec §3 exactly (update the existing `ROUTER_NOTE` assertions near `plugin.test.js` line 1543); the `smart_router_select` description stays under 2048 characters; a selected review with `reviewer_basis: "price"` gets the price notice; `"level"` gets today's text; after either, a second same-lab answer in the session gets no notice (one per session, key `same_lab_review`).
- [ ] **Step 2: Run** `node --test tests/plugin/plugin.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the texts and pick the notice text by `answer.reviewer_basis`.
- [ ] **Step 4: Run** `node --test tests/plugin/plugin.test.js tests/plugin/rating-reminder.test.js tests/plugin/onboarding.test.js && python3 -B -m unittest tests.tooling.test_live_check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(plugin): narrower critical tie-break, fresh-pick rule and price notice`.
- [ ] **Step 6: Run** `python3 -B scripts/live_check.py --injection` and commit the updated `tests/tooling/opencode-verified.json` only if it changed. Expected: every model passes. On failure, stop and report.

### Task 6: Fresh-dispatch note

**Files:**
- Create: `src/dispatch-note.js`
- Modify: `index.js` (record offered models in `smart_router_select`; note in the `execute.after` subagent branch; note in `executeAgy` for fresh launches; clear in `forgetOff` and `forgetSession`)
- Modify: `src/council.js` (`registerCouncil(ctx, { roster, onRoster })`; after a roster answer, call `onRoster(sessionID, refs)` where `refs` are the `model` values of seats with `status: "ok"`)
- Modify: `src/advice.js` (export `appendNote`)
- Modify: `scripts/manifest.py`, `package.json` (`src/dispatch-note.js`)
- Test: `tests/plugin/dispatch-note.test.js` (new), `tests/plugin/plugin.test.js` (also its hard-coded file list near line 270), `tests/plugin/council.test.js`, `tests/plugin/onboarding.test.js` (hard-coded file list near line 1147), `tests/tooling/test_package.py` (hard-coded file list near line 120)

**Interfaces:**
- Produces: `createDispatchNotes({ now = Date.now, ttl = 48 * 3600 * 1000, maxSessions = 128, maxRefs = 64 })` (index.js passes its `PICK_TTL_MS`, `MAX_NOTICE_SESSIONS` and `MAX_PICKS`; `maxRefs` caps each session's offered, seat and noted lists, oldest first) returning `{ offered(sessionID, refs: string[]), seats(sessionID, refs: string[]), noteFor(sessionID, ref: string | null): string | null, forget(sessionID), clear() }`, and `export const DISPATCH_NOTE` (exact text from Global Constraints). `noteFor` returns the note at most once per session per ref (`null` counts as one ref) and only when `ref` matches no unexpired offered or seat ref.

- [ ] **Step 1: Write failing tests** in `tests/plugin/dispatch-note.test.js`: unmatched ref → note once, then `null`; matched offered ref → `null`; matched seat ref → `null`; `null` ref → note once; expired offered ref (fake clock past ttl) → note; `forget` and `clear` drop records; session bound evicts the oldest session; per-session bound evicts the oldest ref.
- [ ] **Step 2: Write failing wiring tests** in `tests/plugin/plugin.test.js`: a fresh `subagent` (no `input.sessionID`) after no pick gets the note appended to `content`; with a matching pick (model with `#high`, pick listing it as an alternative, unrateable pick included) → none; resume → none; Smart Router off → none, and turning it off clears records (Review Focus 5); fresh AGY `agy_subagent` launch without a pick → `note` in the JSON contains the text and the content parses as JSON; AGY resume via `session_id` → none; AGY call that errors before starting → no note, error unchanged (Review Focus 4); direct `task` fresh → note, `task` with `sessionID` → none; `subagent` with missing or empty `model` → note once; a council roster answer with an `ok` seat, then a fresh `subagent` on that seat's model → none; `vibe_council_roster` while Smart Router is off records nothing. In `tests/plugin/council.test.js`: `onRoster` receives the session and only `status: "ok"` seat refs.
- [ ] **Step 3: Run** `node --test tests/plugin/dispatch-note.test.js tests/plugin/plugin.test.js tests/plugin/council.test.js`. Expected: FAIL.
- [ ] **Step 4: Implement** per spec §4: record every selected answer's route and alternatives as `provider/model`; `onRoster` records `ok` seats (`model` field, without variant); `subagent` branch: when not resumed, `appendNote(event, notes.noteFor(sessionID, ref))` if non-null; `executeAgy`: when `!resumed`, set `launched.note` to `${BACKGROUND_NOTE} ${note}` if a note applies; all guarded by Smart Router being on.
- [ ] **Step 5: Run** `node --test tests/plugin/dispatch-note.test.js tests/plugin/plugin.test.js tests/plugin/council.test.js tests/plugin/agy-acp.test.js tests/plugin/onboarding.test.js tests/plugin/pr-hook.test.js && python3 -B -m unittest tests.tooling.test_package tests.tooling.test_live_check && python3 -B scripts/validate.py`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(plugin): note fresh dispatches without a Smart Router pick`.
- [ ] **Step 7: Run** `python3 -B scripts/live_check.py --injection` (the router note path is shared). Expected: pass.

### Task 7: Documentation

**Files:**
- Modify: `docs/development.md` ("Levels and reviews"), `docs/superpowers/specs/2026-11-23-router-levels-design.md`, `docs/superpowers/specs/2026-11-24-router-steering-design.md`, `README.md` (through the `impeccable` skill)

- [ ] **Step 1:** In `docs/development.md`, replace the third-lab anchor sentence with the five-version rule and add one paragraph on the review rule (author exclusion, 15/8 band on effective price, `reviewer_basis`) and the fresh-dispatch note (memory only, once per model per session).
- [ ] **Step 2:** Add one line to each older spec: `Superseded in part by docs/superpowers/specs/2026-12-18-review-cost-design.md (anchor and reviewer independence).`
- [ ] **Step 3:** Load the `impeccable` skill and update the README's Smart Router "Pick" step and the Independent Review paragraph per spec §5.
- [ ] **Step 4: Run** `python3 -B scripts/validate.py && python3 -B -m unittest tests.tooling.test_package && node --test tests/skills/council-skill.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** `docs: describe the review cost rules`.
