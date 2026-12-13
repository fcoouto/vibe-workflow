# Smart Router: preserve named models across subscription routes

Approved direction, 13 December 2026. A user named a model, not a provider.
The coordinator searched only the native catalog, found an exhausted subscription
and offered a metered alternative. The same model was available through a local
subscription runner. A model name must not silently become a provider choice.

## Decision

Add `constraints.included_models` to `smart_router_select` v2. The user chooses
the permitted models; Smart Router still chooses the best eligible route. A
below-level warning is information, not permission to change the user's choice.
Keep one tool, one catalog and one effective-price calculation.

This revises [the steering decision](2026-11-24-router-steering-design.md) only
for models explicitly requested by the user or required by an active skill.
The user takes precedence. Coordinators must not invent a shortlist or pin
their own provider. This is a calling convention, not proof of who chose a name.

## Request and result

- With Smart Router enabled, send the usual task facts even for named work.
  Supply the model phrase as given. Do not first narrow it to the native catalog.
  With the router off, keep existing manual delegation.
- Omitted inclusion means normal selection. If present, require 1–256 nonblank
  printable strings of at most 256 characters each. Take their union, then apply
  `excluded_models` as today. Exclusions win. Never widen a failed filter.
- Match discovered IDs, catalog keys and display names. Ignore case and separator
  differences in names. A shortened name omitting version numbers may resolve
  only to one distinct model in the full catalog. Never choose by popularity,
  substring, shared lab, price or a borrowed score. Multiple subscription copies
  of the same identity are routes, not ambiguity. No hard-coded model names or aliases.
- A provider prefix restricts the route. An explicit `#effort` restricts the
  supported variant; otherwise use normal effort selection. Never silently drop
  a requested provider, model or effort. Provider-qualified exclusions remove
  just that route, not every subscription carrying the model.
- An ambiguous entry returns `no_selection` with bounded candidates for
  clarification. Report unknown inclusion entries separately from unmatched
  exclusions. Other unambiguous included models remain eligible. If none match,
  return `no_selection`. Distinguish an unknown name from a known but exhausted,
  unverified, unscored or incompatible model.
- Keep the normal result shape, `route.model_ref`, `route.runner` where applicable,
  and only in-scope alternatives. Selection never launches, retries or authorizes
  spending. `admission`, `reservation`, `spend_permit` all stay `false`.

## One selection engine

Resolve against the merged catalog before eligibility can hide a model or make
an ambiguous request seem unique. Apply the filter to active and paused routes,
including quota rechecks. Preserve billing, quota, context, scores, feedback,
review independence reporting, account confirmation and usage freshness checks.
Do not treat a missing price as zero or bypass a safety check.

For several requested models, keep normal quality and reviewer preferences
within that set. If none qualifies, keep the strongest eligible requested
identity and warn. When there is one requested identity, the task level cannot
veto it. **Compare its eligible subscription copies by effective price even
when below level or when no independent reviewer is possible.** Do not let a
discount select a weaker, different model during fallback. Preserve normal
tie-breaking, the price band, fresh usage adjustments, neutral stale data and
the final account recheck. Compute `below_level` from the actual pick; keep
the existing warning and no-rating rule for below-level work.

If quota prevents launch, a caller allowed to request another recommendation
keeps the original inclusions and excludes the failed provider/model. Never
retry a denial, change an explicit provider, switch to metered access, or
substitute an unrequested model. Explain why no eligible route remains.

## Approaches and proof

A separate resolver would duplicate the selection contract. Looking up native
models before selection would repeat the original failure. A request filter
lets the same engine compare all discovered routes without extra inference,
polling, persistent preferences or a parallel price formula.

Prove the winning subscription changes with fresh usage while the requested
identity stays fixed. Include a below-level case, an exhausted native route,
an unavailable variant, ambiguity across versions and an exclusion after a
failed launch. A plain-language live request must name no tool or provider.
Check actual calls and the child's answer. Unfiltered picks and Council behavior
must remain unchanged.
