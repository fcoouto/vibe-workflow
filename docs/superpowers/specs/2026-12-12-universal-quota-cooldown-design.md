# One exhaustion rule for every Smart Router plan

The four-hour fallback in the [quota recovery design](2026-12-12-router-quota-reselection-design.md)
applies to all current and future providers. An exhausted quota should not
keep attracting recommendations or take unrelated routes out of service.

## Approaches

Use one shared deadline rule where each adapter still knows the observation
time, exact scope and strength of the evidence. A blanket pause at selection
time would lose that information and could restart on every pick. Separate
provider defaults would drift. Reuse existing records and the read-only
Antigravity cache, with a coverage check for every configured path.

## Rules

- For confirmed exhaustion use the provider's usable reset, otherwise
  14,400 seconds from the observation. Rereading stored evidence never
  restarts the clock. A genuinely newer confirmation starts its own interval.
  Respect longer active deadlines for the same stored meter. Expired known
  resets stay expired. Newer confirmed recovery clears only its own scope.
- Missing usage, contradictory or unattributable evidence, expired access,
  low headroom and generic failures never start a fallback. Estimated deadlines
  are for exclusion only, never for ranking, billing proof or spending.
- Keep Google AI and ChatGPT's existing confirmation and recovery checks,
  including legacy pauses, Google's separate one-hour ineligibility rule
  and ChatGPT's distinction between a usage estimate and verified recovery.
- Claude: require a confirmed full account window, family or model meter.
  OpenCode Go: use explicit rate-limited workspace windows. Per-model demand
  tracking does not turn a workspace reading into a model-specific quota.
  Keep account bindings, ordering and existing recheck budgets.
- Antigravity: zero remaining in a timestamped account/group cache is hard
  exhaustion. Count the fallback from the cache update, even after the
  ordinary 30-minute freshness period. A valid reset also lasts beyond
  that freshness period for zero only. Keep model-specific marks, the
  separate low-balance guard and the rule that every usable account must
  be blocked for that route. Never write the plugin's account file.
- Apply this to selection and council. No new probes, polling, inference,
  launch retries, notice classifiers or changes to permissions. Future plans
  must identify their authoritative signal, scope and recovery and exercise
  the same rule in the path coverage test.
