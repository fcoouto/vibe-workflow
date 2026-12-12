# Antigravity Plugin Route in Smart Router

## Intent and Why

Users who connect Google Antigravity to OpenCode through the community plugin
[`opencode-antigravity-auth`](https://github.com/NoeFabris/opencode-antigravity-auth) get a
subscription-backed pool of models from two labs (Google and Anthropic) under the `google`
provider. Smart Router does not see them today. This change adds them as their own route, with
their own account proof, usage reading and effort handling, so picks, feedback, cross-lab review
and council seats can use that allowance.

The plugin does not fit the existing route model in four ways, so it gets a dedicated adapter
rather than extra rules in the shared code:

1. Its provider ID is `google`, the same ID as a pay-per-use Gemini API key.
2. Effort is baked into the model ID (`...-low`, `...-medium`, `...-high`, `...-xhigh`); every
   model lists `variants: []`.
3. One provider carries models from two labs.
4. Its quota is per quota group (claude, gemini-pro, gemini-flash) and per pooled Google
   account, cached by the plugin in its own accounts file.

## User Decisions

- **Automatic when detected.** Like Claude, ChatGPT and Go, the route is eligible whenever the
  plugin's models are listed and its credential is proved. No onboarding opt-in and no risk
  prompt. The plugin's own warning ("Unofficial plugin. Google may restrict accounts using
  third-party clients.") is disclosed in the docs, not gated.
- **Approach A:** fold the effort suffixes into virtual variants, map the chosen effort back to the
  exact model ID, and read quota per group from the plugin's cache.
- **Ties: home plan first, then usage for picks.** When the same model is on two plans, the tie
  starts on the lab's home plan (Claude models on the Claude plan, Gemini models on Antigravity).
  For `smart_router_select`, the existing expiry balancing can then move it to the plan whose
  allowance would otherwise reset unused. The Council keeps the home-plan rule only, with no
  balancing.
- **No cache is not a block.** When the plugin has no quota cache yet, the route stays eligible and
  relies on pausing after limit errors (the same kind of exception `google-ai-plan` got). This
  relaxes the earlier "usage reading required for every plan" rule for this route only.

## Goals

- Route `google/antigravity-*` models through `smart_router_select`, `smart_router_feedback`,
  cross-lab review preference and `vibe_council_roster` (automatic seats and named seat checks).
- Choose effort through the existing `routing.effort_for` and return the exact concrete model ID,
  with no `#effort`, in `model_ref`.
- Attribute each model to its own lab (Anthropic models count as `anthropic`, Gemini models as
  `google`) for scores, ratings and cross-lab review.
- **Every available model resolves to its own OpenRouter entry (user requirement).** Levels 1-3 are
  assigned from OpenRouter's intelligence scores, and the Council seats models by score and lab.
  Each folded base must match its exact OpenRouter key under the right creator
  (`score_source: "openrouter"`, never family borrowing), so the Claude models in this pool compete
  as Anthropic models and the Gemini models as Google models. The coverage test pins this for
  every model observed today. A model Google adds later goes through the normal fallback (an
  older version's score, never a newer one's, else `unscored`), and the selector's `excluded` list
  and check-setup report make it visible (our call). No hand-written alias table: the key always
  comes from the backend ID.
- Block only the quota group that is exhausted or rate-limited, and only when every enabled pooled
  account is blocked for it; report `quota_retry_at` from the earliest known reset.
- Break exact ties with other plans by usage (section 5a).
- Stay zero-token and zero-network: one bounded local file read plus the existing `/api/credential`
  read.

## Non-Goals

- Routing native `google` models (Gemini API key, pay-per-use) or `openrouter/google/*`.
- Calling Google endpoints (`retrieveUserQuota`, `fetchAvailableModels`) or refreshing the plugin's
  OAuth tokens. Rejected: it would make Smart Router handle the plugin's refresh tokens and act as
  its OAuth client.
- Writing to the plugin's files or settings.
- Adding the route's provider to `scripts/live_check.py` `AUTHORIZED` or `--injection`.
- An onboarding question or opt-in for this route.

## Anti-Goals

- Never route a `google` model whose ID lacks the `antigravity-` prefix, and never route the prefix
  when the active `google` credential is not the Antigravity OAuth method.
- Never read, copy, log or persist refresh tokens, access tokens, emails, project IDs or account
  IDs in clear text from either the credential row or the accounts file.
- Never let a stale cache block the route. Only two things block: a fresh cache reading with a
  future reset, or a rate-limit mark in the future (section 5).
- Never pick an effort the model does not offer, and never send `#effort` to a model whose effort is
  in its ID.
- Never block a whole route because one quota group is exhausted.
- Never name models in routing rules, injected notes or policy copy; names stay in evidence,
  labelled examples and fixtures.

## Constraints

- Python 3.11+ standard library and JavaScript ES modules only.
- Each shipped Python module stays at or under 1000 lines. `runtime/opencode_account.py` is at 998
  lines, so new account logic lives in a new module; any lines added there must be offset.
- `scripts/validate.py` allows only single-level `runtime.<module>` imports; avoid new import cycles
  (`opencode_account` already has two).
- New shipped files go in both `package.json` `files` and `scripts/manifest.py` in the same change.
- `config/routes.json` rules are keyed by provider and must stay unique per provider
  (`scripts/live_check.py` refuses a provider listed twice).
- Deterministic tests only: synthetic catalogs, credential rows, accounts files and clocks in
  isolated homes. Live checks need explicit user authorization per run; any inference needs it.
- `README.md` edits go through the `impeccable` skill.

## Evidence (observed 2026-12-12)

OpenCode CLI 2.3.2 on `PATH`, plugin `opencode-antigravity-auth` 2.1.2 installed and signed in.
Read-only: `opencode models`, `/api/model` and `/api/credential` on a private loopback server, and
the plugin's compiled `dist/`. No inference ran.

- **Catalog.** 20 models under provider `google` with IDs `antigravity-<backend id>`. Examples
  (labelled, not rules): `antigravity-claude-opus-5-5-{low,medium,high}`,
  `antigravity-claude-sonnet-5-5-{low,medium,high}`, `antigravity-gemini-4-carbon-{low,medium,high}`,
  `antigravity-gemini-4-neon-{low,medium,high,xhigh}`,
  `antigravity-gemini-4-hydrogen-{low,medium,high,xhigh}`,
  `antigravity-gemini-4-hydrogen-tiered-{high,xhigh}`, `antigravity-gemini-3.5-flash-lite`.
  Every entry has `variants: []`, `cost` all zeros, `time.released: 0`, `family: null`,
  `capabilities.tools: true`, `status: active`, and a `package` path inside the plugin's install.
- **Duplicate display names.** `...-hydrogen-high` and `...-hydrogen-tiered-high` are both named
  "Gemini 4 Hydrogen (High) (Antigravity)". The plugin drops IDs ending in `-tiered` ("tier
  routers") but keeps `-tiered-<effort>`. Their meaning is unknown.
- **Native catalog.** `google-ai-plan/*` is listed by `opencode models` but not by `/api/model` on
  2.3.2; no native API-key `google/*` models are listed while Antigravity OAuth is selected (the
  plugin hides them by design).
- **Credential.** `/api/credential` holds one active row with `integrationID: "google"`,
  `type: "oauth"`, `methodID: "antigravity"` and `metadata` keys `antigravityAccountId`, `email`.
  The `google-ai-plan` row is separate (`integrationID: "google-ai-plan"`, `methodID: "google"`).
  This was observed through the account reader's own path (`opencode_account._api`: standalone
  server, empty `OPENCODE_CONFIG_DIR`, plugin not loaded), so the proof does not depend on the
  plugin loading.
- **Accounts file.** `~/.config/opencode/antigravity-accounts.json` (mode 0600) holds `version`,
  `activeIndex` and `accounts[]` with `id`, `enabled`, `refreshToken`, `email`, `projectId`,
  `managedProjectId`, `addedAt`, `lastUsed`, `verificationRequired`. On this machine it has no
  quota cache yet.
- **Plugin quota code (read, not observed).** On a quota check the plugin writes per account
  `cachedQuota` = `{ claude | gemini-pro | gemini-flash: { remainingFraction (0..1), resetTime
  (ISO), remainingFractionResetTime?, modelCount? } }` and `cachedQuotaUpdatedAt` (ms). On a 429 it
  records `rateLimitResetTimes[key] = <epoch ms>` with key `claude` for Anthropic models and
  `gemini-antigravity` or `gemini-antigravity:<model>` for Gemini, and persists it with the
  account. Model to group: name contains `claude` → `claude`; Gemini with a flash family →
  `gemini-flash`; other Gemini → `gemini-pro`. It skips accounts at or above a soft threshold
  (default 90% used) and refreshes quota in the background every 15 minutes by default
  (`quota_refresh_interval_minutes`); its cache TTL default is `max(2 × interval, 10)` minutes.
- **OpenRouter match.** The local score cache (`openrouter-models.json`, 464 entries, refreshed
  2026-12-11) has an exact entry for every base (labelled evidence, not rules):

  | Antigravity base (efforts) | OpenRouter entry | Score |
  | --- | --- | --- |
  | `claude-opus-5-5` (low, medium, high) | `anthropic/claude-opus-5-5` | 59 |
  | `claude-sonnet-5-5` (low, medium, high) | `anthropic/claude-sonnet-5-5` | 55 |
  | `gemini-4-neon` (low, medium, high, xhigh) | `google/gemini-4-neon` | 62 |
  | `gemini-4-carbon` (low, medium, high) | `google/gemini-4-carbon` | 60 |
  | `gemini-4-hydrogen` (low, medium, high, xhigh) | `google/gemini-4-hydrogen` | 54 |
  | `gemini-3.5-flash-lite` (none) | `google/gemini-3-5-flash-lite` | 12 |

  `scores.normalize` already turns `gemini-3.5-flash-lite` into `gemini-3-5-flash-lite`. Exact
  lookup with the creator avoids the `-batch` entries, which share the score at a different price.
  Without the effort suffix, the raw IDs would not match exactly (for example
  `claude-opus-5-5-high`) and would fall back to family borrowing or `unscored`, so the fold is
  what makes the match exact.
- **Separate allowance.** Antigravity's quota is separate from `google-ai-plan`'s monthly allowance
  (see the 2026-12-10 Google AI plan design), so it needs its own pool.

## Approaches

- **A. Fold effort, read the plugin's cache (chosen).** One base model per family of IDs, with the
  suffixes as virtual variants. Existing effort selection applies; one score per base model; quota
  per group from the cache, pause from the plugin's own rate-limit marks.
- **B. Flat IDs, read the cache.** Each ID is its own model with no variants. Fewer changes, but all
  efforts of a model share one score, so the tie-break chooses the effort and level-3 work can land
  on `-low`. Fixing that rebuilds A. Rejected.
- **C. Live quota through Google endpoints.** Rejected (see Non-Goals).

## Design

### 1. Route rule

Add to `config/routes.json`:

```json
{"path": "opencode-antigravity-subscription", "provider": "google", "model_prefix": "antigravity-",
 "harness": "opencode plugin opencode-antigravity-auth", "billing_class": "included_subscription",
 "account": "antigravity-pool", "pool": "antigravity-subscription", "windows": ["group"],
 "window_unit": "utilization_thousandths", "demand_scope": "per_group"}
```

- `routing_paths.routes` honours an optional `model_prefix`: a rule with one matches only IDs that
  start with it. A `google` model without the prefix gets no route.
- `index.js` builds its provider set from this file, so `google` models reach the selector; the
  Python filter is authoritative.
- `scripts/live_check.py` accepts the rule (unique provider, included subscription) and never
  probes it.
- A named council seat on a `google` model without the prefix must come back as that one seat's
  `provider_not_on_plan`, not fail the roster. Today `src/council.js:131` passes it on by provider,
  `routes()` drops it, and `runtime/council.py:17-18` raises on the length mismatch, so the whole
  roster returns `roster_unavailable`. Filter by the rule's prefix before the Python call, or make
  the length check tolerate dropped seats.
- The `windows` and `demand_scope` values are the builder's to settle against how the gate and
  notices consume them; the behaviour below is what matters.

### 2. Effort fold (`runtime/antigravity.py`, new)

- Parse each routed ID as `antigravity-<base>[-<effort>]`, where `<effort>` is a member of
  `routing.EFFORTS` and is the last hyphen segment. IDs without an effort suffix are bases with no
  variants.
- A `-tiered` segment just before the effort (`<base>-tiered-<effort>`) folds into the same base
  (our call), so it scores as that base. When the base offers the same effort without `-tiered`,
  `targets` keeps the plain ID; a tiered ID is the target only for an effort the base offers
  nowhere else. On today's catalog that means the tiered IDs are never returned. Their meaning is
  unknown; this keeps them scored without guessing that they differ.
- Group by base: one route entry per base, route ID `opencode-antigravity-subscription:antigravity-<base>`,
  `variants` = the offered efforts in `EFFORTS` order, `context_limit` = the minimum across the
  group, and a private `targets` map effort → concrete ID.
- After `effort_for` picks an effort, the answer's `model` is the concrete ID for that effort and
  `effort` is reported for display. `model_ref` is `google/<concrete id>` with no `#effort`.
  `index.js` `modelRef` must not append `#` for these routes (the selector marks them, for example
  `effort_in_id: true`).
- A base with no variants returns its only ID, effort `null`.
- `unfold(id)` maps any concrete ID back to its base, for ratings, rater identity, `review_lab` and
  named council seats. Ratings and scores pool across efforts of one base.

### 3. Lab and score identity

- Score key: `scores.normalize(<base>)` (for example the base `claude-opus-5-5` matches OpenRouter
  `anthropic/claude-opus-5.5`).
- Creator per model from the base's leading token: `claude-` → `anthropic`, `gemini-` and
  `gemma-` → `google`, `gpt-oss-` → `openai`; anything else → `None` (lookup without a creator, so
  it cannot borrow across labs).
- `scores.CREATOR` stays per path for the other routes; the selector asks the adapter for this
  path's creator. The three call sites are `runtime/selector.py:109`, `:199` and `:213`.
- The lookup is exact by `<creator>/<key>`. A base whose exact entry is missing still goes through
  the normal fallback (family borrowing, else `unscored`), but the coverage test below fails, so a
  new or renamed backend model is noticed rather than mis-levelled silently.
- Council: automatic seats and named seat checks use the same per-model creator, so a Claude model
  from this pool can fill the Anthropic seat and a Gemini model the Google seat. Each seat names
  the concrete ID; the scoring and lab come from its base.
- Cross-lab review works per model: a Claude model on this route is lab `anthropic`, so it does not
  count as a different lab from the Claude plan.

### 4. Account proof

- Family `antigravity`, path `opencode-antigravity-subscription`, pool `antigravity-subscription`.
- From `/api/credential`: exactly one active row with `integrationID == "google"`,
  `value.type == "oauth"`, `value.methodID == "antigravity"` and a non-empty string
  `value.metadata.antigravityAccountId`. The binding is the usual digest of that ID and the row ID.
  An API-key `google` row, a missing row or another method raises
  `opencode_antigravity_unsupported` and ends continuity.
- `billing_fact` sets `paid_crossover = "unknown"` (our call; Antigravity's paid credit overflow is
  unattested).
- `ranking_meters` comes from the plugin's cache (section 5a).
- `opencode_account.py` is at 998 lines: put the family's parser, quota gate and meters in the new
  module and register them with the fewest possible lines, offsetting any growth. The builder picks
  the split; it must not add an import cycle.

### 5. Usage reading and gate

Reader in `runtime/antigravity.py`, called by the quota gate for this route only:

- File: the plugin's accounts file in OpenCode's config directory
  (`~/.config/opencode/antigravity-accounts.json`). The plugin's `getConfigDir`
  (`dist/src/plugin/storage.js:133-141`, 2.1.2) uses `OPENCODE_CONFIG_DIR` if set, else
  `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`; it has no project-local accounts file.
  Mirror that order.
- Bounded read (regular file, no symlink, at most 1 MiB, JSON). Keep only, per account: `enabled`,
  `verificationRequired`, `cachedQuota.<group>.{remainingFraction, resetTime,
  remainingFractionResetTime}`, `cachedQuotaUpdatedAt`, `rateLimitResetTimes`. Drop everything
  else immediately; never persist any of it.
- A usable account is `enabled !== false` and `verificationRequired !== true`. A file that reads
  cleanly with zero usable accounts excludes the route as `billing_unverified`, with no
  `quota_retry_at` (our call: the plugin cannot serve). A missing or unreadable file does not.
- Group of a base: `claude` if it contains `claude`; `gemini-flash` if Gemini and `flash`;
  other Gemini → `gemini-pro`; else no group (never blocked by the cache).
- A usable account is blocked for a group when either:
  - a rate-limit mark for that group is in the future (the plugin's own pause-on-error). The key
    is `claude` for Anthropic models. For Gemini it is `gemini-antigravity` or
    `gemini-antigravity:<model>`, where `<model>` is the `/models/<x>` segment of the request URL
    (read from the plugin's `extractModelFromUrl`, not observed). A model-scoped mark counts for
    the base when `<model>` equals any of the base's concrete IDs, either with or without the
    `antigravity-` prefix. Tests cover both forms, because which one the SDK sends is unverified;
    or
  - its cache is fresh (age ≤ 30 minutes, our call, matching the plugin's default TTL) and
    `remainingFraction ≤ 0.10` (our call: the plugin's default soft guard skips accounts at 90%
    used) with a reset time in the future.
- The route's group is blocked only when every usable account is blocked. `quota_retry_at` is the
  earliest known reset among them (the mark, or `remainingFractionResetTime`, else `resetTime`).
- Missing file, missing cache, unknown group, malformed fields: not blocked (user decision). A
  stale cache counts as missing (our call, the same reasoning: no current evidence), even if it
  showed a low reading with a future reset. A rate-limit mark still blocks until its time,
  whatever the cache's age.
- Antigravity has 5-hour and weekly buckets (`agy usage`, 2026-12-10), but the plugin caches one
  fraction and reset per group. The gate uses them as given; `quota_retry_at` is a lower bound
  and may arrive while another window is still exhausted. After it passes, the next pick
  re-reads the file. An unreadable file is not a billing failure; account proof comes from the credential.
- A blocked group reports `quota_exhausted` with `quota_retry_at`; other groups stay eligible.

### 5a. Ties and usage balancing

**Status:** The meters in this section are amended by the [`agy` usage reader design](2026-12-12-agy-usage-reader-design.md),
which adds named 5-hour and weekly readings for the `claude` and `gemini-pro` groups and makes the plugin-file 5-hour meter alone unable to boost.

Today an exact tie is decided last by route name (`routing._cheapest_first`), and
`opencode-antigravity-subscription` sorts before every other path. Because the same model has the
same OpenRouter score and price on both plans, and both report `released: 0` where it applies,
Antigravity would win every such tie and the Anthropic council seat. Expiry balancing would also
stop: an Antigravity baseline winner has no meters, so `_balance` keeps the baseline order
(`runtime/selector.py:356-358`).

User decisions: home plan first; selection balances by usage; the Council does not. Design:

- **Baseline tie-break: each lab's home plan.** At equal price, score, score source and release,
  the route on the model's home plan ranks first: `anthropic` → the Claude plan, `openai` → the
  ChatGPT plan, `google` → this Antigravity route (user decision). It replaces the route-name
  tie-break only among routes for the same model; everything else keeps today's order. A
  stronger model, or a pause or exhaustion on the home plan, still decides first.
- **Selection balances; the Council does not.** `smart_router_select` already filters by level,
  ranks, then lets `_balance` reorder comparable candidates by expiry. Antigravity joins that
  through the meters below, so a tie can move away from the home plan when another plan's
  allowance would reset unused. Council seats (`runtime/council.py` `pick`, through
  `routing.seats`) do not run `_balance`, and this change does not add it (user decision: keep
  the Council simple). A seat uses the home-plan tie-break only: a Claude model sits on the Claude
  plan, a Gemini model on Antigravity, unless that plan is blocked or offers a weaker copy.
- **Antigravity meters.** `ranking_meters` for this route returns one meter per quota group,
  built from the plugin's cache, so `_balance` can move a tie to Antigravity when its allowance
  would reset unused:
  - Only when the pool has exactly one usable account (the common case; our call). A pool with
    several accounts rotates in ways a single meter cannot describe, so it gets no meter and
    keeps the baseline order.
  - Only from a cache younger than `storage.FRESH_SECONDS` (900 s), because
    `usage_balance.fresh_meter` drops anything older; the gate's 30-minute window is separate. Needs a valid
    `remainingFraction` and a future reset.
  - Shape (`usage_balance` `FIELDS`): `used_percent = (1 - remainingFraction) × 100`,
    `earliest = latest = cachedQuotaUpdatedAt` in seconds, `reset_at` = the group's
    `remainingFractionResetTime`, else `resetTime`, `discrete = true`.
  - Window and `duration`: the plugin does not say which bucket the fraction belongs to. Infer
    `5h` (18000 s) when the reset is at most 5 hours after the reading, else `7d` (604800 s) when
    at most 7 days, else no meter. This is an inference, not a verified window length, which
    `usage_balance` assumes for a scored meter. Accepted (our call): misreading a weekly bucket
    near its reset as `5h` still steers toward spending an allowance that is about to reset. The
    pace veto is what can misfire; it is covered by tests and noted under Unknowns.
  - `SIBLINGS['antigravity']` is empty: there is no longer window to require, so the boost rests
    on the one reading. The existing 90%-used headroom rule still blocks a boost.
- **Group to model.** The meter for a route is the meter of its base's quota group.
- Nothing here can make Antigravity eligible when the gate blocks it; meters only reorder
  candidates that already qualify.

### 6. Pause on error

v1 relies on the plugin's persisted `rateLimitResetTimes`, which the plugin writes when it sees a
429. Smart Router adds no hook. This safeguard is unverified: the plugin rotates accounts and
waits up to 300 s before failing, and it batches saves. Provoking limits is out of bounds, so it
is verified only if a limit happens naturally. If marks prove late or absent, a follow-up adds
Smart Router's own pause for the group. The trigger is chosen from evidence then:
`google_limit` uses `http.response` because `session.step.failed` races the next pick, but
whether the plugin's own transport passes through OpenCode's HTTP hooks is unknown.

### 7. Docs

- `docs/development.md`: a "Google Antigravity plugin: what is known" section with the evidence
  above, what is tested synthetically and what is not verified.
- `README.md` (through `impeccable`): name the plugin as a supported plan source, with the plugin's
  account warning in one line.

## Testing

- Coverage (user requirement): a fixture of the 20 observed IDs plus a synthetic OpenRouter cache
  holding the six entries above; assert every base resolves with `score_source: "openrouter"`, the
  expected creator and key, none borrowed and none unscored, and that each model lands at the
  level its score implies.
- Synthetic catalog: folding, `-tiered` folding and target choice, bases without a suffix, odd suffixes, the
  512-model cap, and that a non-prefixed `google` model never routes.
- Effort: each level picks an offered effort and returns its concrete ID; `model_ref` has no `#`.
- Lab: per-model creator for scores, ratings, `review_lab` and council seats.
- Account proof: Antigravity OAuth row accepted; API-key row, other method, missing
  `antigravityAccountId`, two active rows all refused.
- Gate: per-group block, all-accounts rule, disabled accounts ignored, stale cache ignored, future
  and past marks, `quota_retry_at` choice, malformed and oversize files, symlink refusal, and that
  no secret field leaves the reader.
- Ties: with no Antigravity meter, a tied Claude model goes to the Claude plan and a tied Gemini
  model goes to Antigravity over the Google AI plan. Council seats follow the home plan whatever
  the meters say. With a fresh one-account meter close to reset and enough headroom,
  balancing moves the tie to Antigravity. A multi-account pool, a stale cache, a reset beyond 7
  days, or over 90% used gives no boost. Window inference at the 5-hour and 7-day edges.
- Package: new files in `package.json` and `scripts/manifest.py`; `validate.py` line limits.

## Live Verification (needs the user's authorization per step)

1. No inference: run a pick at levels 1, 2 and 3 on this machine and check route, effort and
   concrete ID. Confirm all six bases show `score_source: "openrouter"` with the expected creator
   and none appear as `unscored` in `excluded`. Check `vibe_council_roster` with three seats, so a
   Claude and a Gemini model from this pool can each take their lab's seat.
2. The user runs `/ag` → "Check quotas" in OpenCode; confirm `cachedQuota` appears and the gate
   reads it.
3. Inference (only with explicit approval): one subagent dispatch with a returned `model_ref`, to
   confirm OpenCode accepts the concrete ID with no variant.
4. Observe whether a rate-limit mark is persisted to the accounts file after a 429, if one occurs
   naturally. Do not provoke limits.

## Unknowns

- What `-tiered-<effort>` IDs mean; they are folded and scored as their base, but not returned
  while a plain ID covers the effort.
- Whether the background quota refresh fills `cachedQuota` without `/ag`.
- How promptly the plugin persists `rateLimitResetTimes`.
- Antigravity's reset windows per group, and which bucket the cached fraction belongs to. The gate
  uses reset times as given. Balancing infers the window from the time to reset.
- Behaviour when the user switches the `google` connection to an API key: the prefix models may
  still be listed. The credential check refuses the route in that case.
- Other OpenCode and plugin versions.

## Left to the Builder

- The exact module split around `opencode_account.py`'s line limit.
- How the selector marks effort-in-ID routes for `index.js` and the council.
- The `windows`/`demand_scope` values and notice wording, within the behaviour above.
