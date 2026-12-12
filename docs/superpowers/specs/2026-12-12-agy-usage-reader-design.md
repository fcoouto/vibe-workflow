# Antigravity Usage Reader (`agy usage`)

**Status:** Draft for user review, 12 December 2026. Nothing is implemented, installed or activated.

**Basis:** The 12 December brainstorming session. The user chose to build this before the
[quota-weighted price](2026-12-12-quota-weighted-price-design.md) change, so that live Antigravity readings can
validate it. It amends the meter part of the merged
[Antigravity plugin route](2026-12-12-antigravity-plugin-route-design.md) (section 5a) and copies the ChatGPT
usage read described in `docs/development.md` ("Subscription usage balance: what is known").

## Intent

Smart Router ranks Antigravity with one reading per quota group, taken from the plugin's accounts file. That file
keeps one fraction and one reset per group and does not say which window it belongs to, so the window is guessed
from the time to reset. The Antigravity CLI already reports both windows by name. On 12 December
`agy usage --json` (CLI 1.5.30) returned, in 1.8 seconds with zero tokens:

```text
command.data.groups[].buckets[]: id, window ("5h" | "weekly"), remaining_fraction (0..1), reset_time (ISO, Z)
bucket ids seen: gemini-weekly, gemini-5h, 3p-weekly, 3p-5h
```

The same day, a level-3 subagent on an Antigravity Claude route stopped with "5-hour third-party usage limit
reached". The plugin file had no way to warn about that window. Real, named readings make the quota-weighted price
accurate for this plan, and are the readings the user will validate it with.

## Goals, non-goals, anti-goals

Goals:

- Named 5-hour and weekly readings per Antigravity quota group, with exact resets.
- Read only when a pick needs it, in the background, bounded, as the ChatGPT read does.

Non-goals:

- Pausing or unpausing Antigravity. The plugin's rate-limit marks and cache stay the only gate input.
- Calling Google endpoints or touching the plugin's or the CLI's tokens.
- Reading `agy` for the Google AI plan (`google-ai-plan`): it is a separate allowance (`docs/development.md`).
- Changing how readings rank. That is the quota-weighted price change.

Anti-goals:

- Any read on a pick where Antigravity cannot change the order.
- Storing anything from the output beyond percentages, resets and read times.

## Constraints

- Lightweight: one short-lived process, at most one at a time per state folder, no polling, timers or retries,
  zero tokens (memory note `smart-router-lightweight`).
- Advisory: answers keep `admission`, `reservation` and `spend_permit` false.
- Rules and notes speak in levels and facts, never model names.
- New code lives in `runtime/plans/antigravity/` (layout in `AGENTS.md`).

## Approaches

| Approach | Trade-off | Outcome |
| --- | --- | --- |
| Background `agy usage --json`, copying the Codex read | Named windows and exact resets; same safety model as ChatGPT. Assumes `agy` and the plugin share one Google account. | **Chosen** |
| Keep the plugin file only | No new process. The window stays a guess; a pace or sibling rule cannot be applied honestly. | Rejected |
| Call Google's quota endpoint with the plugin's token | Most direct. Makes Smart Router an OAuth client of the plugin. | Rejected by the route design |

## Design

### When a read happens

- A pick marks its internal reply for a background usage read when an Antigravity route takes part in usage
  ranking (today's decision group; after the quota-weighted change, the price band) beside another subscription,
  and the Antigravity read is due. The ChatGPT trigger is unchanged.
- **Due:** no stored reading for the current binding; or 900 s after a failed or interrupted read; or, after a
  success, once it is 900 s old or its earliest reset has passed. Never within 60 s of the previous start.
- The plugin (`index.js`) starts one `--usage-refresh` child for the plans named in the reply, at most one child at
  a time per plugin instance. The pick never waits.

### The read

- Find `agy` on the allowed `PATH`, as Codex is found. Missing: no read, recorded as a failed read.
- Run `agy usage --json` under the same guard process as the Codex read: allowlisted environment, `cwd='/'`, its own
  process group, a 5-second bound plus grace, killed with its group on the deadline. Refuse when `VCW_TEST_HOME` is
  set. Stdout bounded; stderr discarded.
- Accept only `status == "SUCCESS"`, zero total tokens, and `command.name == "usage"`. Anything else is a failed
  read.
- `earliest` is the whole second before the exchange and `latest` the whole second after it, as for Codex.

### Parsing

- Map buckets by `id` prefix, never by display names: `3p-` → the plugin's `claude` group; `gemini-` → `gemini-pro`.
  Other prefixes are ignored. Gemini flash models keep the plugin-file reading: `agy` does not list them.
- Map `window`: `"5h"` → key `5h`, duration 18000; `"weekly"` → key `7d`, duration 604800; `discrete = true`.
  Any other window is ignored.
- `used_percent = (1 - remaining_fraction) × 100`. Require `0 ≤ remaining_fraction ≤ 1` and a reset after `latest`
  and within one window length plus `storage.CLOCK_MARGIN`. A bucket that fails is dropped alone; two buckets with
  the same group and window that disagree are both dropped.

### Storage and binding

- Store the batch under the Antigravity part of the account store, bound to the current Antigravity account
  record's key and generation (its proof is the `/api/credential` row), like `chatgpt_usage`. Use its own lock file
  (`.antigravity-usage.lock`), never the store's write lock.
- Write a start record before the exchange, so a killed worker leaves a cooldown, not a retry. Publish only while the
  same key and generation are still proved, at start and at publication. A failed read keeps the batch already held,
  which still expires by age and at each reset.

### Ranking meters

`ranking_meters` for an Antigravity route returns, for the route's group:

1. Fresh `agy` meters for that group, when the plugin's accounts file shows exactly one usable account.
2. Otherwise the plugin-file meter, as today.

With several usable plugin accounts, both sources are ignored, as today: the plugin rotates accounts and `agy` sees
one.

`usage_balance.SIBLINGS['antigravity']` becomes `{'5h': ('7d',)}`. A 5-hour boost then needs a fresh weekly reading,
as for Claude and ChatGPT. A plugin-file meter, which is only one window, can still block a promotion through low
headroom but can no longer boost from a guessed 5-hour window.

### Code placement

- `runtime/plans/antigravity/agy.py`: command lookup, guarded exchange, parsing, due rule, refresh. It reuses the
  guard and process helpers of `runtime/plans/chatgpt/codex.py` and `runtime/processes.py`; move a shared helper to
  `runtime/processes.py` only if reuse would otherwise import across plans.
- `runtime/accounts/opencode_account.py`: a few lines in `ranking_meters` and the store's storable-usage list.
  It must stay under 1000 lines.
- `runtime/selection/selector.py`: the refresh trigger names plans. `scripts/select.py` and `index.js`: the child's
  input names the plans to read.

## Known-answer cases

Synthetic, fake `agy` command; no live read in tests.

1. The 12 December output shape yields `5h` and `7d` meters for `claude` and `gemini-pro`, none for `gemini-flash`.
2. Non-success status, nonzero tokens, wrong command name, malformed JSON, oversized output, timeout, missing
   binary, `VCW_TEST_HOME`: no meters, recorded as a failed read, cooldown 900 s.
3. A bucket with an unknown prefix or window, a fraction outside 0..1, or a reset in the past or beyond one window:
   dropped alone.
4. A killed worker leaves the start record and releases the lock; the next pick does not start another read for
   900 s.
5. An account rotation between start and publication discards the result.
6. Several usable plugin accounts: no meters from either source.
7. An Antigravity route with only a plugin-file 5-hour meter earns no boost; at more than 90% used it still blocks.
8. A pick where no Antigravity route takes part asks for no read; a council pick never asks.
9. A due ChatGPT and a due Antigravity read in one pick start one child that reads both.

## Accepted limits

- **Same account.** `agy` and the OpenCode Antigravity plugin are assumed to be signed in to the same Google
  account. The output names no account, so nothing checks it. With different accounts a pick can be misordered; it
  cannot be paused, authorized or charged by a reading.
- **Shared allowance.** Usage outside OpenCode changes the next reading.
- **CLI drift.** The output format is observed, not documented. A change makes reads fail, which only removes the
  readings.

## Live validation

Tests use fake commands only. A live `agy usage` run, and the live quota-weighted validation that follows, each need
the user's go-ahead per run.
