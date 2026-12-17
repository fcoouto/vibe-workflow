# Subagent-only plan preference

## Intent

Some plans can run only subagents. Antigravity is reached through the `agy` CLI and
never appears in OpenCode's model picker, so it can never run the main session.
Plans connected natively to OpenCode (Claude, ChatGPT, Go, `google-ai-plan`) serve
both the main session and subagents. Their quota is worth more: when it runs out,
the main session stops. Subagent-only quota that resets unused is simply lost.

Smart Router should therefore spend subagent-only plans first, among models that
already qualify, and keep native quota for the main session.

## Goals

- Among routes that clear the task's level and sit in the existing price band, a
  subagent-only route ranks as if its price were divided by 1.5.
- The preference stacks with the quota-expiry boost (1.25 or 1.5).
- A subagent-only route past the headroom limit (more than 90% used) gets the
  existing 0.8 penalty and no preference.
- A future subagent-only plan gets the preference through configuration only.

## Non-goals

- No change to level bars, the near-price clause, council seats, reviewer
  independence, effort, or named-model handling (`included_models` still wins).
- No preference for the community `antigravity-` models under OpenCode's `google`
  provider: they appear in OpenCode's picker, so they are native.
- No knowledge of which model the main session currently runs on.

## Anti-goals

- A weaker model winning because of the preference. Lowering the raw price would
  admit more below-bar models through the near-price clause, so the preference
  must never touch raw prices or qualification.
- Running a subagent-only plan dry: the headroom penalty must override it.

## Approaches

1. **Flag in `config/routes.json` (picked).** A boolean `subagent_only` on each
   path, `true` on `agy-acp-subscription` only. `_balance` in
   `runtime/selection/selector.py` multiplies that route's quota multiplier by 1.5
   unless the multiplier is the headroom penalty. Plan-agnostic; future CLI plans
   need only configuration.
2. Hard-code the `antigravity` family in `usage_balance.py`. Fewer lines, but
   ties the rule to one plan.
3. A separate reorder pass after balancing. Duplicates the band and account-drift
   checks in `_balance`; rejected.

The user picked approach 1 and the 1.5 strength.

## Design

- `config/routes.json`: add `"subagent_only": true` to `agy-acp-subscription`.
  Other paths omit it; absent means `false`.
- `runtime/selection/usage_balance.py`: a constant `SUBAGENT_ONLY = Fraction(3, 2)`
  and a pure helper that combines a quota multiplier with the flag: the penalty
  stays the penalty; anything else is multiplied by `SUBAGENT_ONLY` when the flag
  is exactly `True`.
- `runtime/selection/selector.py` `_balance`: apply the helper to each grouped
  route's multiplier. A non-neutral multiplier that no reading supports has no
  expiry; `pool['expires']` takes the earliest expiry among readings that do
  exist, and none when no reading supports the order. Wherever `pool['expires']`
  is read, `None` must mean "no reading expiry", not "expired".
- `_balance` still runs only when at least two subscription paths compete in band
  and the cheapest qualifies, so a lone plan or a below-level pick is unchanged.

## Tests (written first)

- Antigravity and a native plan both qualify, Antigravity's price up to 1.5x the
  native one: Antigravity ranks first with no quota readings.
- Antigravity's price above 1.5x the native one, no boost: native ranks first.
- Antigravity past 90% used: penalty applies, native ranks first.
- Preference stacks with a 1.5 expiry boost (effective 2.25 within band).
- Native routes and a route with `subagent_only` absent or non-boolean are
  unchanged.
- An Antigravity model below the level bar does not win through the preference.
- The cached reorder stays valid with no reading expiry.

## Left to the builder

- The helper's name and exact placement.
- How `pool['expires']` consumers treat `None`, following the rule above.
- A one-line note in `docs/development.md`.
- No README change unless the user asks; if so, through the `impeccable` skill.
