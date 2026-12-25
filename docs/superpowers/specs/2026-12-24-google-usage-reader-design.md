# Google AI plan usage reader

## Intent

Smart Router routes subagents to `google-ai-plan` but has no usage reading for it. It pauses
only after a quota error (`runtime/plans/google/limit.py`) and guesses four hours when Google
gives no countdown. Google now answers a per-account allowance read that opencode-quota 6.7.0
already uses:

```
GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota
Authorization: Bearer <google-ai-plan OAuth access token>
-> { "remainingPercentage": <number 0..100>, "resetTime": "<RFC 3339>" }
```

The user wants Smart Router to read this directly (not every user has opencode-quota), so a
Google route stops being picked once the allowance is spent, waits for the real reset, and
ranks like other plans while it has allowance left. Their memory record also asks for
readings that stay lightweight: on demand, reused, never polled.

## Goals

- Read the Google allowance on demand, under the same rules every plan with a reading follows
  (`docs/development.md`, "Quota cooldowns for every plan", rules 1 to 5).
- 0% remaining with a valid future reset pauses `google-ai-plan` until that reset.
- A reading taken strictly after the pause's evidence that shows allowance left releases a
  pause a reading started. A later 0% reading with a later reset lengthens any active quota
  pause.
- Feed a standard `monthly` meter to ranking (`runtime/selection/usage_balance.py`), exactly as
  Go's monthly window: headroom protection only, never an expiry boost.
- Share the parts of the Go reader that are generic: the secret-on-stdin HTTPS child and the
  per-account spacing and failure backoff. Go keeps its behavior unchanged.

## Non-goals

- No new plan, route, model or catalog change.
- No change to how ranking or pauses are calculated. Google joins the existing standard.
- No change to Go's parsing, meter store, merge or pause rules.
- No generalizing of ChatGPT's pause-revision code; Google follows the same pattern in its own
  module.
- No reading of `agy` for Google (separate quota, see `docs/development.md`).

## Anti-goals

- Never refresh, rotate or write the OAuth token. Only OpenCode refreshes it; a refresh here
  could replace the token OpenCode is using.
- Never send the token anywhere but `generativelanguage.googleapis.com`, never log, store,
  print or pass it on argv or in the environment.
- Never poll. No background timer of our own.
- A missing, failed, stale or unparseable reading never starts, extends or releases a pause.
- Never break the existing error-driven pause: with no reading, behavior is exactly today's.

## Constraints

- Pilot: the endpoint is `v1alpha` and Google's third-party pilot ends 9 January 2027. Any
  non-200, unknown shape or removal must degrade to today's behavior silently.
- Shape not yet observed live by us. Implementation is gated on one authorized live read that
  confirms field names and types (see "Before building").
- `runtime/accounts/opencode_account.py` is 999 lines, over the 600-line target. New logic goes
  in `runtime/plans/google/usage.py`; the account module gets only minimal wiring. Flag the
  account module as a split candidate.
- New shipped files are listed in `package.json` `files` and `scripts/manifest.py` `RUNTIME`.

## Approaches

1. **Python reader on a shared transport (chosen).** Extract Go's secret-on-stdin HTTPS child
   and its spacing and backoff guard into one shared runtime module. Go uses it with no
   behavior change. A thin `runtime/plans/google/usage.py` supplies host, path, headers, a
   parser and the link to Google's existing pause store and to ranking.
   Trade-off: touches Go now, protected by Go's existing tests.
2. **Copy Go's transport into the Google reader.** No Go change, but two copies of
   security-sensitive code that drift. Rejected by the user in favor of sharing.
3. **Read in the JS plugin** through OpenCode's integration API (opencode-quota's route).
   Rejected: rebuilds storage, merge and pause logic in a second language and splits Google
   across JS and Python.
4. **Reuse opencode-quota's cached reading.** Rejected: not every user has that plugin.

The user asked that sharing be limited to what is genuinely common: transport and backoff.
Parsing, meter storage, merge and pause decisions stay per plan.

## Design

### Shared transport and backoff (refactor, no behavior change)

- New shared module at the top of `runtime/` (name is the builder's call, for example
  `runtime/https_reader.py`). It holds:
  - the child entry: reads one secret from stdin, makes one TLS `GET` to a fixed host and
    path with given headers, enforces a body cap, rejects a cached response (`Age` not 0),
    follows no redirects, maps 401 and 403 to a "refused" exit code, prints the body;
  - the parent `request(...)`: starts the child with `-I -B`, passes the secret on stdin, keeps
    the whole exchange (DNS included) inside the deadline, kills on cancel or deadline,
    decodes JSON with duplicate-key rejection;
  - the attempt guard: one reader per store, per-account spacing after success, failure
    backoff (`processes.FAILURE_BACKOFF`), a reserved but unfinished read counts as failed,
    bounded account count with refusal-preserving eviction. Store and lock names are
    parameters.
- `runtime/plans/go/usage.py` keeps its public names (`request`, `child`, `guard`,
  `refused`, `sample`, ...) as thin wrappers so callers and tests do not change. Go's host,
  path, headers, `MAX_BODY`, file names and error reason stay the same.
- The secret length cap (Go: 256 characters, `routing.MAX_ID`) becomes a parameter; Google
  OAuth tokens are longer.
- Go's existing tests must pass unchanged before any Google code lands. They patch
  `HTTPSConnection` and `Popen`, so add one test that boots the real child entry (with a local
  stand-in for the network) and proves the shared import path works; the child discards
  stderr, so a broken import would otherwise fail silently as "no reading".

### Google reader (`runtime/plans/google/usage.py`)

- **Token.** Taken from the active `google-ai-plan` OAuth row of a bounded
  `opencode api --standalone GET /api/credential` read: the same read and row the account proof
  uses (`runtime/accounts/opencode_credentials.py:google`). The row must still prove the same
  account (`metadata.sub`, row id) as the stored binding, checked after the read. The token is
  the row's `value.access`; `value.expires` is epoch milliseconds (both as opencode-quota 6.7.0
  reads them; confirm in the live read). An expired token or a missing `access` skips the read
  and is not a failure. A new parser function in `opencode_credentials.py` returns the token
  only to the reader; existing parsers still never return a token.
- **When it reads.** Only alongside the account proof Smart Router already runs (`_record` in
  `refresh`), when that proof is stale and a pick asked for it. No separate read path, no
  background worker, no new JS wiring. The guard still applies: never inside the spacing after
  a success or the backoff after a failure. The Google read runs after the account record is
  published, outside the account write lock, with its own timeout bounded by the remaining
  refresh deadline; with under two seconds left it is skipped, and a skip is not a failure.
- **Expected reach (accepted by the user).** OpenCode refreshes the token only while it uses
  it, so while Google routes are paused the token usually expires and no reading is possible.
  The reading therefore mostly ranks and pre-empts exhaustion; it rarely ends a pause early.
- **Request.** Host `generativelanguage.googleapis.com`, path `/v1alpha:getUsagePerUserQuota`,
  headers `Authorization: Bearer`, `Accept: application/json`, `Cache-Control: no-cache,
  no-store`, and `User-Agent: opencode/<running OpenCode version>` (user's choice). Timeout
  within the existing refresh deadline.
- **Parse.** Accept only a JSON object with `remainingPercentage` a finite number in 0..100 and
  `resetTime` an RFC 3339 time with a zone, in the future, at most 31 days plus
  `storage.CLOCK_MARGIN` ahead (`limit.MAX_PAUSE`). Anything else is no reading. A reply with
  no `remainingPercentage` is no reading, never 0%: the error-driven pause still covers
  exhaustion, so a changed reply shape can never start a long pause.
- **Refusal and a dead endpoint.** 401, 403 or 404 never touch billing, routing or the account
  record (unlike Go's refusal). They start a 24-hour backoff for that account in the guard, so
  after the pilot the cost is at most one request a day. Other failures use the usual
  `processes.FAILURE_BACKOFF`.
- **Meter.** `monthly`: `used_percent = 100 - remainingPercentage` (rounded so that only an
  exact 0 remaining reads as 100), `reset_at` from `resetTime`, `duration` None,
  `discrete` True, stamped with the read's start and finish. Stored bound to the proved
  account's key and generation, like Go's `go_quota`.
- **Pause.** Through `runtime/plans/google/limit.py`, keeping its binding, tombstone and
  "never shorten" rules:
  - 0% remaining: record a `quota` pause with source `reading` until `reset_at`. Lengthen an
    active pause if the reset is later; never shorten.
  - Allowance left, from a read started strictly after the active pause's evidence: clear it
    (rule 4), but only when that pause has source `reading`. Pauses from limit events (monthly,
    daily, weekly or per-model, whose scope the store does not keep) and `ineligible` pauses
    are never released by a reading. A newer limit error after that read cancels the release.
  - A live HTTP 200 still clears any active pause, including a `reading` one: a successful
    request is newer proof. The older 0% meter then only affects ranking until the next read.
  - Precedence, newest evidence wins: a limit event starts or lengthens; a 200 clears; a
    reading starts or lengthens, and releases only its own kind.
  - The pause store gains source `reading` with the same span bounds as `google`.
- **Ranking.** `ranking_meters` returns the stored `monthly` meter for a proved, current
  Google account, filtered by the same horizon check Go applies to its monthly hint.

### Wiring

- `opencode_account.py`: a Google case in `ranking_meters` and the read after `_record`
  publishes a Google account. Each a few lines calling into `runtime/plans/google/usage.py`.
  No separate recheck path: the expired-token limit makes it rarely useful.
- `tests/runtime/test_quota_cooldown.py`: Google moves from "no reading" to a real adapter case
  for rules 1, 3 and 4.
- `docs/development.md`: update the cooldown section and "Google AI Ultra plan: what is known".

## Before building

One live read, authorized by the user, with their current `google-ai-plan` sign-in, to confirm
the response fields, types and reset format, and the credential row's `access` and `expires`
fields and unit. Record the shapes (no token, no account data) in `docs/development.md`. If
they differ from the shapes above, revise this design first. The plan is at 0% on 24 December
2026, so a read then also shows the exhausted reply, if the token has not yet expired.

### Observed 24 December 2026 (one authorized read, OpenCode 2.6.7 CLI)

- Credential row: `value` has `type` `oauth`, `methodID` `google`, `access` (264 characters,
  over Go's 256 cap), `refresh`, `expires` (integer epoch milliseconds) and `metadata`. The
  token had about six minutes left, which supports the short-life assumption.
- `GET /v1alpha:getUsagePerUserQuota` with `User-Agent: opencode/2.6.7`: HTTP 200,
  `application/json`, no `Age` header. Body: `remainingPercentage` (integer, `0` present at
  exhaustion), `resetTime` (`2027-01-01T08:00:00Z`) and `modelUsages`: a list of
  `{modelId, usedPercentage}` that omits `usedPercentage` when it is zero. The zero omission
  supports treating a missing `remainingPercentage` as no reading. `modelUsages` is not used.

## Removal

If Google retires the endpoint after the pilot, the 24-hour backoff keeps the cost to one
request a day. Removing the Google reader then means deleting `runtime/plans/google/usage.py`,
its wiring and the `reading` source; the shared transport stays for Go.

## Left to the builder

- The shared module's name and its exact parameter list.
- Where the running OpenCode version comes from without an extra process per read (for
  example a value the plugin or an existing `opencode` call already has). If only an extra
  process can supply it, raise it before building.
- Rounding of `used_percent` and the store field names for Google's reading.
- Test layout, following `tests/runtime/` conventions.
