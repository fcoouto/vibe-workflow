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
diff reviews, moves the level-3 anchor to a model count, and tells callers to ask
for a fresh pick per fresh session.

## Goals

1. **Anchor.** The level-3 anchor is the fifth-best score among distinct models in
   the public catalog, whatever their lab. A model counts once per family. Batch,
   fast and free copies are not separate models. Levels 2 and 1 stay at 80% and 55%
   of the anchor.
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
   asks for its own pick, rated by its own facts.

## Non-goals

- No change to the level rule (`max` of base and facts), the work-kind bases, the
  80% and 55% ratios, effort, or named-model handling (`included_models` wins).
- Critical diff reviews and design and plan reviews stay level 3 (council I6, I7).
- Reviews stay delegated; the orchestrator does not review inline (council I9, I10).
- No knowledge of which model runs the main session (the subagent-only preference
  design already declined that).
- Council seats keep their own order (`routing.seats`); they do not use the anchor.

## Anti-goals

- A weaker model winning a review because of a price rule: every rule here acts
  only among models that already clear the level.
- The author reviewing itself while another qualifying model exists.
- New reads, model calls or polling: the price-bound check reuses the multipliers
  `_balance` already computes from cached meters.
- A version-heavy lab raising the bar by listing many variants of one model.

## Approaches

1. **Picked: price-bounded independence inside `_choose`, reusing the balance
   band and effective price.** The independence filter gains a price gate. The
   existing `BAND` and the quota multipliers (`usage_balance.multiplier` and
   `with_preference`) define "effective price". Smallest change; quota pressure on a
   plan also counts against its reviewers.
2. **2× on list price** (the council majority's wording). Simpler, but ignores quota,
   and an inclusive 2× keeps a price-16 reviewer over a price-8 one (16 = 2 × 8). The
   user picked approach 1 instead.
3. **Drop independence entirely.** Rejected by the council; cross-lab review is kept
   where it is cheap.

For the anchor: one model per family (picked) versus raw catalog entries. Raw
entries count every `-batch` copy, which today lifts the bar to 64 and drops the
level-3 Google model out of level 3.

## Design

### 1. Anchor (`runtime/selection/scores.py`, `anchor`)

- For each scored catalog entry (creator not empty or `openrouter`, score 0–100),
  take its key, strip one trailing `-batch`, `-fast` or `-free` segment, and drop
  8+-digit date segments. Its identity is `(creator, stripped key)`: one model per
  version (user's choice, 18 December 2026), not per family.
- Keep the best score per identity. Sort descending. The anchor is the fifth value;
  with fewer than five, the lowest value; with none, `None` (strongest-available
  fallback, unchanged).
- Constant `ANCHOR_RANK = 5` in `routing.py` beside `BAR`.
- Today's catalog: Fable 65, Astra 6.3 64, Neon 62, Astra 6.2 62, Carbon 60 →
  anchor 60; bars 60 / 48 / 33 (today 62 / 49.6 / 34.1). The orchestrator's model
  (59) stays level 2.
- Accepted residual (user's choice): a lab listing several versions near the top
  can lift the bar.
- The anchor also feeds feedback caps (`feedback.adjustment(..., anchor=...)`), so
  rating adjustments scale slightly with it. Accepted.

### 2. Reviewer choice (`runtime/selection/selector.py`)

`review_lab` becomes `review_author`, returning `(lab, key)` through the same
identity rule (`_identity`), either part `None` when unknown. When `reviewing` is set
and the pick is not below level, `_choose` does:

1. `peers` = qualifying candidates in baseline order whose identity is not the
   author's (`_is_self` semantics: same key, and same lab when both are known). When
   the author key is unknown, `peers` is every qualifying candidate.
2. If `peers` is empty, keep today's no-independent path (`_confirm` on the
   baseline order, which may pick the author) and report `reviewer_independent:
   false`.
3. Effective price of each peer = list price ÷ (quota multiplier × subagent-only
   preference), computed as `_balance` does (`_multiplier`, `with_preference`).
   A failed read is multiplier 1.
4. `cheap` = the lowest effective price among peers.
5. `other` = peers from another known lab with effective price ≤ `BAND × cheap`
   (exact `Fraction` comparison, as `in_band`).
6. If `other` is non-empty: `_settle(other, …)`, `reviewer_independent: true`.
7. Otherwise: `_settle(peers, …)` (balanced, author excluded),
   `reviewer_independent: false`, with a new reason field
   `reviewer_basis: "price"` so the plugin can explain it. Today's case where no
   other lab qualifies reports `reviewer_basis: "level"`.

The withheld-route path in `_select` (routes paused for quota, lines ~695–720)
uses the same rule: `preferred` = other-lab, non-author routes within the band of
the cheapest qualifying non-author, instead of every other-lab route.

`included_models` keeps its current precedence (`_named_fallback`); the author
exclusion still applies inside it when another named model qualifies.

### 3. Plugin texts (`index.js`)

These are injected notes, so `scripts/live_check.py --injection` must pass after the
change (pre-authorized by `AGENTS.md`).

- `definitions` (rubric): replace "Unsure whether it is critical: say critical."
  with "Unsure whether it is critical: say critical, except for a diff review: say
  shared unless a concrete path reaches those harms." Keep the rest.
- `definitions`: after "One request per delegated task…", add "A fresh child session
  is a new task: request a pick first. Resuming the same child keeps its model. A
  re-review resumes the earlier reviewer or makes its own request, rated by its own
  facts."
- `ROUTER_NOTE`: change "before delegating outside Council, call
  smart_router_select" to "before each fresh delegation outside Council, call
  smart_router_select" and add "Resuming a child keeps its model."
- `reviewing` description: "Smart Router excludes the author model and prefers a
  reviewer from another lab who meets the level, unless that reviewer costs more
  than 15/8 of the cheapest qualifying one."
- `sameLabAdvice`: two texts keyed by `reviewer_basis`. Level: today's text. Price:
  "vibe-workflow: Smart Router chose a reviewer from the author's lab because
  reviewers from other labs cost much more at this level. It is not the author
  model." Shown once per session, like today.

### 4. Fresh-dispatch note (`index.js`, user's choice)

**When.** A fresh dispatch is a `subagent` call without `sessionID`, or a direct
`task` or `agy_subagent` call that starts a new session (no session ID to
resume). Its model, with any `#effort` suffix removed, is matched as
`provider/model` against the session's in-memory pick book (`remember` in
`index.js`): every unexpired pick's route and alternatives (`pickRefs`), settled
or not. A `vibe_council_roster` answer in the same session also counts as a match
for its seats' models, so council runs stay quiet. No match → the note.

**Text** (user-approved wording, appended to that dispatch's tool result by the
`execute.after` hook):

> vibe-workflow: no Smart Router pick in this session matches this fresh
> subagent's model. Before a fresh delegation, call smart_router_select; for a
> model the user named, pass it in constraints.included_models. Resuming a child
> keeps its model.

**Rules.**
- At most once per session per model. Never on a resume. Never when Smart Router
  is off. Never blocks, calls no model and reads nothing new.
- A user-named model is not exempt: the existing rule already routes named models
  through `included_models`, which leaves a pick. The wording points to that path
  instead of blaming the caller.
- Memory only (user's choice). After an OpenCode restart the book is empty, so a
  correctly routed dispatch can get the note once per model per session. Accepted;
  the stored picks are not scanned.

### 5. Documentation

- `docs/development.md` "Levels and reviews": the anchor rule and the review rule.
- `docs/superpowers/specs/2026-11-23-router-levels-design.md` and
  `2026-11-24-router-steering-design.md`: a one-line pointer to this design.
- `README.md`: "that reviewer comes from a different AI company when possible"
  becomes "…when one is available at a similar price". README edits go through the
  `impeccable` skill (`AGENTS.md`).

## Worked example (today's catalog and quota)

Review of a change built by the level-3 Google model, `files 3+`, `spec prose`,
`risk critical` → level 3, bar 60.

- Qualifying non-author peers: Fable 16, Astra 16 (if ChatGPT is not paused), Carbon
  8 (Antigravity copy effective 5.33 with the subagent-only preference; plan copy 8).
- `cheap` = 5.33; band ceiling 10. No other-lab peer in band. Pick: Carbon on
  Antigravity, `reviewer_independent: false`, `reviewer_basis: "price"`.
- Before: Fable at 16 on the Claude plan. After: Carbon at effective 5.33 on
  Antigravity; the Claude plan pays nothing for it.

Same review rated shared under the new tie-break → level 2: Terra (2) or Sonnet (4),
both other-lab.

Review of a change built by the level-1 Anthropic model, critical → level 3: other
labs' cheapest is Neon at effective 4 (Antigravity) → Neon, independent.

## Builder check: coordinator's calls

An independent builder check (level-3 reviewer from another lab) raised these. Each
is the coordinator's call unless marked as the user's.

- **Identity includes the lab.** Anchor and author identity use `(creator, key)`
  so two labs' same-named families never merge. Only `-batch`, `-fast` and `-free`
  are stripped, as the user asked; `-preview`, `-mini` and similar stay separate
  models (accepted residual: a lab can still list several previews).
- **Author identity folds tiers.** The author key is compared after stripping
  `-batch`/`-fast`/`-free` and 8+-digit date segments, so a tier of the author
  model counts as the author. An author that cannot be resolved (for example a
  missing native catalog) leaves the key unknown: `peers` is every qualifier,
  today's behavior.
- **Effective price is unconditional.** Every qualifying peer's list price is
  divided by its multiplier (quota reading × subagent-only preference), not only
  those in band of the list-cheapest as `weigh` does. A failed or stale reading is
  multiplier 1.
- **Gate safety.** The gate reads the same cached meters `_balance` reads; it adds
  no read. The chosen group then goes through `_settle`, which keeps its account
  recheck and expiry rollback for the winner. The gate decision itself is not
  rolled back if the cheap same-lab peer's reading expires during the pick
  (accepted residual: one pick at most, readings expire on their own). The
  usage-refresh check receives `peers`, not only `other`, so the peer that set
  `cheap` can be refreshed.
- **Paused (held) routes.** `cheap` comes from available candidates only. When
  deciding which paused routes to recheck, a paused route's effective price uses
  multiplier 1 times the subagent-only preference, never its exhausted reading,
  so a reset reviewer is not priced out of its own recheck. When `peers` is empty
  and the author is the only pick, paused non-author routes may reopen, as today's
  non-independent path allows.
- **Fallbacks and basis.** If `_settle(other)` confirms nothing, fall through to
  `_settle(peers)`. `reviewer_independent` is computed from the final pick's lab.
  `reviewer_basis: "price"` only when the author key is known and the pick is a
  non-author model from the author's lab; otherwise `"level"`. With
  `included_models`, `_named_fallback` keeps its precedence and the author is
  excluded inside it when another named model qualifies.

## Testing

- `scores.anchor`: five families, fewer than five, duplicate `-batch`/`-fast`/`-free`
  copies, a lab with many versions, unscored and `openrouter` entries.
- `_choose` with `reviewing`: other lab in band; other lab out of band (same-lab
  cheaper pick, `reviewer_basis: "price"`); author the only qualifier; author key
  unknown; quota penalty pushing an other-lab peer out of band; subagent-only
  preference pulling one in; withheld-route reconsideration with the new
  `preferred`.
- Plugin: notice text per `reviewer_basis`; rubric and router-note strings in
  `tests/plugin`.
- Fresh-dispatch note: fresh dispatch without a pick gets the note once; none with
  a matching pick (route or alternative, any effort suffix), a matching council
  roster seat, a resume, Smart Router off, or a second dispatch of the same model;
  AGY `task` and `agy_subagent` paths.
- `--injection` live check after the text change.

## Left to the builder

- Exact refactor of `review_lab` callers and where `ANCHOR_RANK` lives.
- Whether the effective-price helper lives in `usage_balance.py` or `selector.py`.
- Test fixture shapes.
