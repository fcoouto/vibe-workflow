# Subscription quota recovery

## Goal

Let the next routing request use an early quota reset when the subscription
provider has supplied evidence. A cached exhaustion record should not be the
last word on a route when the actual meter has recovered. This design covers
ChatGPT, Claude, and OpenCode Go. Deliver ChatGPT first; Claude and Go can
ship separately.

## Approaches

- **Refresh on demand and use native evidence (chosen).** Reuse supported
  usage readers for Claude and Go. For ChatGPT, use normal OpenCode traffic
  because the app allowance has no verified read API.
- **Poll all plans.** This adds work when nothing needs a route and still
  cannot read the ChatGPT app allowance. Keep reads tied to a routing
  decision.
- **Treat Codex reset as ChatGPT recovery.** This could recover sooner, but
  cannot see OpenCode's app cap. Keep Codex's existing role in estimating the
  cooldown and ranking candidates.

## Shared behavior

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
- Bind any result to the current account and original meter scope. A newer
  valid observation may end a block. Missing, stale, malformed, or ambiguous
  evidence must not clear, extend, or renew a block. A known deadline still
  ends it. No quota decision grants launch authority or changes the existing
  paid-overflow status.
- Apply decisions through shared eligibility, including named and automatic
  council picks. Distinguish confirmed exhaustion, an estimated ChatGPT
  cooldown, and unverified billing. Report the available deadline or next
  recheck time without promising capacity at that time.

## ChatGPT: use OpenCode evidence

- Keep the OpenCode limit signal and cooldown. While paused, observe
  successful ordinary OpenCode requests already being made. Only the exact
  working route can reopen. If all traffic honors the pause, recovery waits
  for cooldown expiry or for a user-directed ordinary OpenCode request on
  that route. Never issue that request automatically.
- Match the request to its assistant step and exact `openai` model. At the
  HTTP or WebSocket request boundary, prove the actual request bearer matches
  the active OpenCode `chatgpt-token-sharing` OAuth credential. Use the same
  opaque account key the router already derives. Never persist or return a
  bearer, raw account identifier, or response body. A successful step without
  that request proof, an API-key request, a different connection, ambiguous
  attribution, and missing host support do not qualify.
- Accept only a successful primary inference step whose verified request
  started strictly after the latest limit failure. A completion from an
  older in-flight request proves nothing about recovery. Use the actual
  request time on a reused WebSocket, not when the socket opened. A newer
  limit supersedes earlier recovery evidence even if it leaves the reset
  estimate in place. A delayed older failure never rolls that watermark
  back. Error, unknown, and content-filter outcomes cannot reopen a route.
- Store bounded recovery evidence in the existing private state directory
  with the pause. Use the same write lock and check the current pause and
  account binding again at publication. Check the binding when selecting.
  A restart must not discard a valid recovery or turn an existing pause into
  a recovery. A legacy pause keeps its deadline. Record when the new observer
  first sees it. Only a request started after that baseline, under a proved
  current account, can reopen its model. Never replay a past success into a
  legacy pause.
- Before implementing, verify that the supported OpenCode host can link the
  authenticated request to its successful step on the default WebSocket
  path. A synthetic fixture is not proof of this capability. If the link
  cannot be proved, report the missing host capability before shipping early
  recovery. Optional transports with no proven link keep their cooldown.
  OpenCode 2.3.2 exposes model and session in its transport hooks, and
  assistant message ID in step events; neither hook alone provides the
  complete link.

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
Show a paused ChatGPT model eligible on its next selection after a qualifying
success. A second model stays paused. Cover reused sockets, overlapping steps,
out-of-order failures, API keys, another account, and legacy state across
restart. For each of Claude and Go, prove early eligibility on the next pick
when the route's only exhausted meter recovers. Separately test a recovered
meter with another exhausted meter that still gates the route. Cover omitted
and explicitly healthy meters in partial data, account rotation, concurrent
picks, out-of-order results, an unfilled automatic council seat, a timeout
that includes lock time, and a quiet unpaused path. No inference is needed
for these tests.

Source: [OpenAI's token-sharing error guidance](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery)
and [OpenCode's server plugin hooks](https://opencode.ai/docs/build/plugins/server/).
