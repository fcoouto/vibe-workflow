# Review cost: anchor, reviewer independence, critical tie-break and caller rule

Decision record: `docs/vibe-workflow/council-sessions/2026-12-18_review-independence-and-level/result.md`.

## Intent

The user's Claude plan also runs the orchestrator, and its weekly quota is draining
fast. Most of the drain is reviews by the plan's most expensive model. Two rules
cause it:

- Reviews of work built by the cheapest level-3 model (Google's) must come from
  another lab at level 3. Only price-16 models qualify there, so the reviewer
  costs 2.7× the same-lab option, at any price.
- "Unsure whether it is critical: say critical" makes many diff reviews level 3.

Callers add to it. Over 9 days, 218 dispatches of that model: about 71% were fresh
child sessions with no router pick since the previous dispatch, 20% resumed the
same child, and 8% followed a pick of that model.

The change makes independence price-aware, narrows what counts as critical for
diff reviews, moves the level-3 anchor to a model count, and tells callers, in
text and with a one-time note, to ask for a fresh pick per fresh session.

## Goals

1. **Anchor.** The level-3 anchor is the fifth-best score among distinct model
   versions in the public catalog, whatever their lab (user's choice: per version,
   not per family). Batch, fast and free copies and dated releases are not separate
   versions. Levels 2 and 1 stay at 80% and 55% of the anchor.
2. **Author exclusion.** A review never picks the author model when another model
   qualifies for the level.
3. **Price-bounded independence.** Among qualifying non-author models, a reviewer
   from another lab is preferred only while its effective price is at most `BAND`
   (15/8) times the cheapest qualifying non-author's effective price. Otherwise the
   pick is the normal ranked pick among non-author models.
4. **Critical tie-break for diff reviews.** When reviewing a diff, "unsure whether
   it is critical" means shared. Critical stays for a concrete path to money,
   credentials, production or users' data, or an action a revert cannot undo,
   including config, flags, helpers or fixtures that feed such a path.
5. **Caller rule.** Each fresh child session asks the router first. Resuming the
   same child keeps its model. A re-review either resumes the earlier reviewer or
   asks for its own pick, rated by its own facts. A fresh dispatch with no matching
   pick gets a one-time advisory note.

## Non-goals

- No change to the level rule (`max` of base and facts), the work-kind bases, the
  80% and 55% ratios, the near-price clause (user's choice), effort, or named-model
  handling (`included_models` wins).
- Critical diff reviews and design and plan reviews stay level 3 (council I6, I7).
- Reviews stay delegated; the orchestrator does not review inline (council I9, I10).
- No knowledge of which model runs the main session (the subagent-only preference
  design already declined that).
- Council seats keep their own order (`routing.seats`); they do not use the anchor.

## Anti-goals

- A weaker model winning a review because of a price rule: every new rule acts
  only among models that already clear the level.
- The author reviewing itself while another qualifying model exists.
- New reads, model calls or polling: the price gate reuses the cached meters
  `_balance` already reads.
- A note that blocks work or blames the caller for the user's own choice.

## Approaches

1. **Picked: price-bounded independence inside `_choose`, reusing the balance
   band and effective price.** The independence filter gains a price gate. The
   existing `BAND` and the quota multipliers (`usage_balance.multiplier` and
   `with_preference`) define "effective price". Smallest change; quota pressure on a
   plan also counts against its reviewers.
2. **2× on list price** (the council majority's wording). Simpler, but ignores quota,
   and an inclusive 2× keeps a price-16 reviewer over a price-8 one (16 = 2 × 8). The
   user picked approach 1.
3. **Drop independence entirely.** Rejected by the council.

For the anchor: per version (user's choice), per family (anchor 59: the
orchestrator's model would clear level 3 and take reviews of Google-built work on
the Claude plan), or raw catalog entries (every `-batch` copy counts, lifting the bar
to 64 and dropping the level-3 Google model out of level 3).

## Design

### 1. Anchor (`runtime/selection/scores.py`, `anchor`)

- Consider each scored catalog entry whose lab, `creator.removeprefix('~')`, is not
  empty or `openrouter`, with a score from 0 to 100.
- Version key: from the entry's key, drop every 8+-digit date segment, then strip
  one trailing `-batch`, `-fast` or `-free` segment. Skip an entry whose version key
  is empty.
- Identity: `(lab, version key)`. Keep the best score per identity. Sort
  descending. The anchor is the value at rank `ANCHOR_RANK = 5` (in `routing.py`
  beside `BAR`); with fewer than five, the lowest value; with none, `None`
  (strongest-available fallback, unchanged).
- `-preview`, `-mini` and similar stay separate versions. Accepted residual (user's
  choice): a lab listing several versions near the top can lift the bar.
- Today's catalog: Fable 65, Astra 6.3 64, Neon 62, Astra 6.2 62, Carbon 60 →
  anchor 60; bars 60 / 48 / 33 (today 62 / 49.6 / 34.1).
- The orchestrator's model (59) stays below the level-3 bar. The unchanged
  near-price clause (`routing.order`: at least 97% of the bar, 58.2, and at most half
  the cheapest qualifier's price) could still admit it to non-review level-3 picks.
  Today it cannot: the cheapest qualifier costs 6, so the ceiling is 3 and that
  model costs 8. Reviews use strict qualification only (step 1 below).
- The anchor also feeds feedback caps (`feedback.adjustment(..., anchor=...)`).
  Accepted.

### 2. Reviewer choice (`runtime/selection/selector.py`)

**Author identity.** `review_lab` becomes `review_author`, returning
`(lab, key, ref)`:

- `ref` is `<provider>/<model>`: the first and last `/` segments of the `reviewing`
  value, with any `#effort` removed (a three-part ref drops its creator here).
- For `provider/creator/model`: `lab` from `creator`, `key = scores.normalize(model)`.
- For `provider/model`: through `_identity`, as today. When that only returns the
  raw provider alias (for example an unresolved Claude alias, because the native
  catalog is missing), `key` is `None`.
- `key` is the version key of section 1 (dates dropped, one tier suffix stripped).

A candidate is the author when either holds: its version key equals the author
`key` and the labs match or either lab is unknown; or its route's
`provider/model` equals `ref`. So an unresolved alias still excludes its own route.

**`_choose`, when `reviewing` is set and the pick is not below level:**

1. `peers` = candidates that clear the level bar strictly (`qualifies`; the
   near-price clause does not apply to reviews), in baseline order, minus the
   author.
2. If `peers` is empty: today's non-independent path (`_confirm` on the baseline
   order filtered by `qualifies`, which may pick the author). `reviewer_basis:
   "level"`. Every `_confirm` and `_settle` call for a review receives only routes
   that pass `qualifies`, so a near-price model never becomes a review's route or
   alternative.
3. Effective price of each peer = list price ÷ (quota multiplier × subagent-only
   preference), the same values `_balance` computes (`_multiplier`,
   `with_preference`), for every peer, not only those within the list-price band.
   A failed or stale reading is multiplier 1. No new read.
4. `cheap` = the lowest effective price among peers.
5. `qualified_other` = peers whose lab is known and differs from the author's.
   `other` = those with effective price ≤ `BAND × cheap` (exact `Fraction`
   comparison, as `in_band`).
6. If `other` is non-empty: `_settle(other, …)`. If it confirms a route, the pick is
   independent.
7. Otherwise, or if step 6 confirmed nothing: `_settle(peers′, …)`, where `peers′` is
   `peers` without the routes step 6 excluded. If that confirms nothing, fall back to
   `_confirm` on the qualifying baseline order without excluded routes (the author
   may win).

**Answer fields.**

- `reviewer_independent` = the final pick's lab is known and differs from the
  author's.
- `reviewer_basis`, only on a selected, non-independent review:
  - `"price"` when `qualified_other` was non-empty, `other` was empty, and the pick is
    not the author;
  - `"level"` in every other case.

**`_settle` and refresh.** `_settle` still reorders by quota only within the
list-price band (`weigh`), so a peer far above the list-cheapest keeps its raw
order inside the chosen group. Accepted: the gate already picked the group. The
usage-refresh check (`_usage_refresh`) receives `peers` and runs whenever `peers`
spans at least two subscription plans, regardless of the list-price band, so the
meter behind `cheap` can be refreshed. It still only schedules a due background
read.

**Paused (held) routes** (`_select`, lines ~695–720):

- Enter the held path when no pick, a below-level pick, or a review whose pick is
  not independent.
- A paused route's effective price uses multiplier 1 times the subagent-only
  preference, never its exhausted reading.
- "Available peers" means the peers that survived confirmation in `_choose`. When
  the author won because every peer failed confirmation, there are none.
- `cheap` is computed over available peers; when there are none, over the
  clearing paused non-author routes.
- `preferred` = clearing paused routes from another known lab, not the author,
  within `BAND × cheap`. When there are no available peers and `preferred` is empty,
  `preferred` is every clearing paused non-author route, so a cheaper paused
  same-lab non-author can reopen before an out-of-band other-lab route counts.

**Named models.** `included_models` keeps its precedence (`_named_fallback`). Inside
it, the author is excluded when another named model qualifies; the author still
ranks ahead of below-level named models.

### 3. Plugin texts (`index.js`)

These are injected notes, so `scripts/live_check.py --injection` must pass after the
change (pre-authorized by `AGENTS.md`).

The `smart_router_select` description must stay under 2048 characters (the
`claude-agent` bridge cuts it there; `plugin.test.js` checks it), and it has about
55 to spare. So only the tie-break stays in `definitions`; the caller rule goes in
`ROUTER_NOTE`, which rides on the `subagent` tool's `model` parameter schema and is
passed whole (coordinator's call after the plan review).

- `definitions` (rubric): replace "Unsure whether it is critical: say critical."
  with "Unsure whether it is critical: say critical (shared for a diff review)."
  The critical definition just before it already names the harms. Keep the rest.
- `ROUTER_NOTE`: replace "Smart Router is on: before delegating outside Council,
  call smart_router_select with files, spec and risk and wait for its result, even
  for a named model." with "Smart Router is on: before each fresh delegation
  outside Council, call smart_router_select with files, spec and risk and wait for
  its result, even for a named model. Resuming a child keeps its model. A re-review
  resumes the earlier reviewer or makes its own request, rated by its own facts."
  Keep it as `+`-joined double-quoted literals (`scripts/live_check.py` reads it).
- `reviewing` description, three sentences: "For a review, give the author's
  model_ref (provider/model or provider/creator/model). Smart Router excludes the
  author model and prefers a reviewer from another lab who meets the level, unless
  that reviewer costs more than 15/8 of the cheapest qualifying one. Do not exclude
  models solely because they share the author's lab."
- `sameLabAdvice`: text by `reviewer_basis`. Level: today's text. Price:
  "vibe-workflow: Smart Router chose a reviewer from the author's lab because
  reviewers from other labs cost much more at this level. It is not the author
  model." One same-lab notice per session, whichever basis comes first (user's
  choice); the existing `same_lab_review` key stays the dedup key.

### 4. Fresh-dispatch note (`index.js`, user's choice)

**Offered models.** Beside the pick book (`remember`), the plugin keeps, per
session, every `provider/model` a `smart_router_select` answer offered (route and
alternatives), whether or not the pick is rateable or has a `catalog_id`. It also
records each `vibe_council_roster` answer's seats with `status: "ok"`, as
`provider/model`. Both lists are bounded like the pick book, expire with
`PICK_TTL_MS`, and clear with it (Smart Router off, session deleted).

**Fresh dispatch.**

- `subagent` without `sessionID`. Its model is the `model` input with `#effort`
  removed; with no `model`, the child runs on the session's default model, which
  counts as unmatched.
- Direct `task` without `sessionID`, or `agy_subagent` without `session_id` (each
  tool's own resume field), whose result reports `status: "started"` (or a child
  session). Its model is the result's resolved `model_ref` with `#effort` removed;
  a `null` `model_ref` (no `model` given) counts as the missing model. Errors and
  resumes are skipped.

**Note.** No match among the session's offered models or council seats → the
`execute.after` hook adds this text (user-approved wording):

> vibe-workflow: no Smart Router pick in this session matches this fresh
> subagent's model. Before a fresh delegation, call smart_router_select; for a
> model the user named, pass it in constraints.included_models. Resuming a child
> keeps its model.

- `subagent`: appended to `content` as its own text part, like other notes.
- AGY tools, whose result is JSON: appended to the JSON's `note` string (added when
  absent), so the content stays valid JSON.

**Rules.**

- At most once per session per model; the missing-model case counts as one model.
  Never on a resume. Never when Smart Router is off. Never blocks, calls no model
  and reads nothing new.
- A user-named model is not exempt: the existing rule routes named models through
  `included_models`, which leaves a pick. The wording points to that path.
- Memory only (user's choice). After an OpenCode restart the lists are empty, so a
  correctly routed dispatch can get the note once per model per session. Accepted;
  stored picks are not scanned.

### 5. Documentation

- `docs/development.md` "Levels and reviews": the anchor rule, the review rule and
  the note.
- `docs/superpowers/specs/2026-11-23-router-levels-design.md` and
  `2026-11-24-router-steering-design.md`: a one-line pointer to this design.
- `README.md`, through the `impeccable` skill (`AGENTS.md`): the Smart Router "Pick"
  step ("A reviewer comes from a different lab than the code's author when one
  qualifies") and the Independent Review paragraph ("that reviewer comes from a
  different AI company when possible") say a reviewer from another lab is
  preferred when one is available at a similar price, and never the author model.

## Worked example (today's catalog and quota)

Review of a change built by the level-3 Google model, `files 3+`, `spec prose`,
`risk critical` → level 3, bar 60.

- Qualifying non-author peers: Fable 16, Astra 16 (if ChatGPT is not paused), Carbon
  8 (Antigravity copy effective 8 ÷ 1.5 = 5.33; plan copy 8).
- `cheap` = 5.33; band ceiling 15/8 × 16/3 = 10. `qualified_other` is Fable and
  Astra; `other` is empty. Pick: Carbon on Antigravity, `reviewer_independent:
  false`, `reviewer_basis: "price"`.
- Before: Fable at 16 on the Claude plan. After: Carbon at effective 5.33 on
  Antigravity; the Claude plan pays nothing for it.

Same review rated shared under the new tie-break → level 2: Terra (2) or Sonnet (4),
both from other labs.

Review of a change built by the level-1 Anthropic model, critical → level 3: other
labs' cheapest is Neon at effective 6 ÷ 1.5 = 4 (Antigravity) → Neon, independent.

## Reviews

- Builder check and design review: independent reviewers from another lab (level 3).
  Their findings are folded in above. Calls marked "user's choice" were asked of the
  user; the rest are the coordinator's calls.

## Testing

- `scores.anchor`: five versions; fewer than five; `-batch`/`-fast`/`-free` copies;
  a dated tier such as `model-batch-20260101`; `~` labs; empty version keys; a lab
  with many versions; unscored and `openrouter` entries.
- `review_author`: two- and three-part refs; unresolved alias (key `None`, route
  still excluded); tiers of the author.
- `_choose` with `reviewing`: other lab in band; other lab out of band (`"price"`);
  no other lab qualifies (`"level"`); `_settle(other)` confirms nothing; author the
  only qualifier; quota penalty pushing an other-lab peer out of band; subagent-only
  preference pulling one in; near-price model never a reviewer; held routes with
  and without available peers; `included_models`.
- Plugin: notice by `reviewer_basis`, one per session; rubric, router-note and
  `reviewing` strings.
- Fresh-dispatch note: fresh dispatch without a match gets it once; none with a
  matching offered model (any effort suffix, unrateable picks included), a matching
  `ok` council seat, a resume, an AGY error, Smart Router off, or a second dispatch
  of the same model; missing `model`; AGY JSON stays valid.
- `--injection` live check after the text change.

## Left to the builder

- Exact refactor of `review_lab` callers and where `ANCHOR_RANK` lives.
- Whether the effective-price helper lives in `usage_balance.py` or `selector.py`.
- Test fixture shapes.
