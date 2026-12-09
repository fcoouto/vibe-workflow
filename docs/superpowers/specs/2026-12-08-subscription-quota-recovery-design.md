# Subscription quota recovery

## Goal

Let the next routing request use an early quota reset when the subscription
provider has supplied evidence. A cached exhaustion record should not be the
last word on a route when the actual meter has recovered. This design covers
ChatGPT, Claude, and OpenCode Go. Deliver ChatGPT first; Claude and Go can
merge separately. Release `0.18.0` includes all three after the combined
release candidate passes its checks.

## Approaches

- **Refresh on demand (chosen).** Reuse supported usage readers for Claude
  and Go. Use the local Codex CLI as the reference for ChatGPT cooldown
  estimates, under the existing same-account assumption.
- **Poll all plans.** This adds work when nothing needs a route and still
  cannot read the ChatGPT app allowance. Keep reads tied to a routing
  decision.
- **Require proof from OpenCode traffic.** OpenCode does not expose a
  verified quota reader for its ChatGPT app allowance or an attestation of
  the credential that served a WebSocket response. This approach cannot
  reliably refresh the estimate before the next pick.

## Shared behavior

- On-demand quota recovery is a default in the shared selector and council
  paths for every client with an account-bound quota reader. Client adapters
  supply account proof, the native read, and its meter scope. An adapter with
  no supported reader keeps the existing eligibility rules and performs no
  probe. OpenCode is the current client; future clients, including Google
  Antigravity, use this policy when their quota evidence is supported.
- Check billing and quota separately. A quota read cannot repair unverified
  billing. Refresh credentials only through the existing account proof path.
  Recheck an exhausted route only when it otherwise fits the request and a
  named or automatic council seat, requested level, or preferred cross-lab
  review would go unmet. A pick that already meets the request needs no
  extra read.
- For Claude and Go, run at most one recheck per affected plan per request
  and one start per verified account per 60 seconds across requests.
  Keep the existing 300-second failure backoffs. If both plans could fill
  a gap, their reads may run in parallel within one request deadline.
  Use the same deadline for lock acquisition, reads, and publication; no
  phase renews the budget.
- The initiating request owns the read. A concurrent request uses evidence
  already published at its decision time and does not start a duplicate or
  wait on a busy reader. Cancellation or timeout stops the owned read; an
  unfinished recheck cannot publish afterward. No background polling,
  model probes, or extra reads on the unpaused path.
- Pass the withheld route's original opaque billing marker, the common
  deadline, and the request's cancellation through the client adapter.
  Selection never interprets the marker or renews the request budget.
- Bind any result to the current account and original meter scope. A newer
  valid observation may end a block. Missing, stale, malformed, or ambiguous
  evidence must not clear, extend, or renew a block. A known deadline still
  ends it. No quota decision grants launch authority or changes the existing
  paid-overflow status.
- Apply decisions through shared eligibility, including named and automatic
  council picks. Distinguish confirmed exhaustion, an estimated ChatGPT
  cooldown, and unverified billing. For confirmed Claude or Go exhaustion,
  report the earliest known blocking meter expiry as a time worth checking
  again. Other meters can still block the route at that time.

## ChatGPT: refresh the Codex estimate

This replaces the transport-proof approach in the original ChatGPT plan.
Keep OpenCode's usage-limit error as the only trigger for a pause. The local
Codex login is assumed to represent the same plan as OpenCode. Its plan
windows can update the estimate; they cannot verify OpenCode's app allowance.

- If an active Codex-derived pause would block an otherwise viable pick,
  reuse the local, usage-only Codex exchange. Do not query when no pause
  matters. Share its existing reader guard across sessions, with a five-second
  exchange bound, at least 60 seconds between starts, and 900 seconds after
  a failed or interrupted read. A concurrent caller can use the completed
  record; it cannot start another read while one is in flight.
- Store the recognized Codex bucket and window that supplied the estimate.
  A strictly newer reading for the same window can shorten its projected
  deadline. A confirmed transition from exhausted to available, or a new
  window that began after the limit and before the old deadline, can end the
  estimate early when no other valid Codex plan window reports exhaustion.
  Headroom alone does not clear a pause whose reference never showed
  exhaustion or a reset. Missing or conflicting readings leave it standing.
- Interpret old Codex marks using their recorded time span only when one
  supported window can explain it. A deadline more than five hours plus the
  existing clock margin after the mark cannot come from the five-hour window.
  Confirm a newer weekly window before releasing that estimate. An ambiguous
  legacy mark, or the one-hour fallback mark, keeps its original deadline.
- Check that the OpenCode token-sharing account binding and the recorded
  limit have not changed before publishing the refreshed estimate. A newer
  OpenCode limit always wins. Release no estimate from an older read or the
  wrong Codex bucket. Failed reads do not extend the pause.
- Apply the new estimate to the same selection when it arrives in time.
  Report that it came from Codex and that OpenCode quota is unverified even
  if a ChatGPT route becomes eligible. Keep billing, rating, and paid-overflow
  rules unchanged. No token-sharing request, automatic dispatch, or
  background poll is needed.

## Claude: recheck the native meter

Use the existing bounded native Claude usage exchange without forcing the
full account refresh or bypassing failure backoff. Reuse its account-generation
proof and conservative observation intervals; the native
client can cache usage for 60 seconds. A read clears a 5-hour, weekly, or
model-family block only when newer evidence shows the same meter has recovered
or a newer complete inventory proves that a scoped meter is gone. Other
active meters still gate the route. An incomplete read cannot erase an
omitted meter. If Claude subscription billing is unverified, report that
separately. This change does not relax the account reader's identity rules.

## OpenCode Go: recheck the workspace meter

Reuse Go's existing usage reader for the proved workspace, binding the result
to the current Go key, Console workspace, and account generation. Recheck
exhausted rolling, weekly, and monthly meters on demand, even if the cached
billing proof is still fresh. Keep an exhausted monthly meter when only the
rolling meter recovers. A partial response can clear an explicitly healthy,
newer meter and must preserve every omitted or invalid meter. If the
workspace changed, do not publish against the old binding.

## Proof

Use synthetic host events, transports, credentials, clocks, and private state.
Show a paused ChatGPT route reconsidered on the same pick after a qualifying
Codex recheck. Cover a legacy weekly estimate, an unchanged app-cap estimate,
another exhausted window, missing or conflicting meters, account rotation,
and a newer OpenCode failure while the old read is in flight. For each of
Claude and Go, prove early eligibility on the next pick when the route's
only exhausted meter recovers. Separately test a recovered meter with another
exhausted meter that still gates the route. Cover omitted and explicitly
healthy meters in partial data, concurrent picks, out-of-order results, an
unfilled automatic council seat, a timeout that includes lock time, and a
quiet unpaused path. No inference is needed for these tests.

Sources: [OpenAI's token-sharing error guidance](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery)
and [Codex App Server](https://developers.openai.com/codex/app-server/).
