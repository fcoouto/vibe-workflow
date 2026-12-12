# Smart Router quota recovery

When a provider rejects a delegated launch, the task is still outstanding. A
review that never started should not consume the one review pass.

## Approaches

Use the existing pause stores and ask the coordinator for a fresh selection.
The user chose a fixed four hours instead of escalating delays, and guidance
instead of a replacement budget or an automatic dispatch loop. Reusing an old
alternative would skip current availability checks.

## Decisions

- For confirmed quota exhaustion without a usable reset, use 14,400 seconds
  from each new failure in both existing fallback paths (Google AI and ChatGPT).
  Preserve provider resets, longer active deadlines, account checks and existing
  recovery signals, including early clearance on Google success. Keep previously
  stored one-hour records valid until their original expiry. Google account
  ineligibility is separate and stays at one hour. No polling or new probes.
  A shorter reset on a later failure does not reduce a longer active pause.
  Older plugin copies cannot read new four-hour Google fallback records.
- If quota exhaustion or expired provider access prevents a router-selected
  launch, ask for a new recommendation with the same task and constraints.
  Add the failed `model_ref` to `constraints.excluded_models`. A failed launch
  is not a completed review. This is not a retry of an empty selection or a
  permission denial. Exact model choices and the caller's authority still apply.
  An expired-access exclusion is per route and request, not a provider-wide pause.
- No new failure classifier, rating changes, task replay, automatic launches,
  replacement count, or changes to permissions or spending.
