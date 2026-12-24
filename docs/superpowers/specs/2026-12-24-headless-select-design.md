# Headless Smart Router select

Date: 2026-12-24, revised 2026-12-25 after the builder check and the worker's answers. Status: draft for approval.

## Intent

A background worker runs OpenCode under its own macOS account, from a LaunchDaemon, with no terminal or OpenCode window.
It edits client websites and needs two Smart Router picks per job: one for the edit and one for the review.
Today every `vibe-select` call fails. The launcher only forwards to a loopback endpoint, and that endpoint answers only
for a root CLI-provider session in its own folder. The worker falls back to a hand-edited model list.

Goal: `vibe-select` answers with no session and no window, for the account it runs under. Candidates are the models
connected in that account's OpenCode, with their quota. Adding or removing a sign-in changes the picks, with no config
edit on the caller's side.

## The worker, as it is today (from its own session, 2026-12-25)

- Account `<worker-account>`, `HOME=/Users/<worker-account>`. OpenCode 2.6.7 (Homebrew). Plugins: `@slkiser/opencode-quota`,
  `opencode-agy-client@latest`, `github:fcoouto/vibe-workflow#main`. Signed in: Google AI plan, OpenAI. Claude comes
  only from a `CLAUDE_CODE_OAUTH_TOKEN` environment variable on the service.
- The OpenCode service runs as `opencode serve --service --hostname 127.0.0.1 --port <port>`. It has a password under
  the key `password` in `~/.config/opencode/service.json`.
- Every job is a separate `opencode run --standalone --archived --format json --model <ref> …` process. No job attaches
  to the service, so the service never sees a job's quota-limit error.
- The router call passes `PATH HOME USER LOGNAME SHELL TMPDIR LANG LC_ALL OPENCODE_SESSION_ID XDG_*` and uses a 30 s
  timeout. The worker does not keep each run's session ID today, but could take it from the first JSON event.

## Decisions taken with the user

- Approach A: the plugin registers an OpenCode plugin RPC. The launcher calls it through the account's own OpenCode
  service when there is no session.
- Paid fallback tiers are allowed **only on an explicit per-account opt-in**. With the opt-in off, nothing changes:
  subscriptions only, and nothing is routed to metered access.
- Paid tiers open **only on confirmed exhaustion**. Every subscription route must be out of quota or excluded. An
  unknown, failed or unverified reading never opens them; the answer is `no_selection` with that reason.
- **A weaker subscription beats paid.** When a subscription route with quota sits below the level, today's rule
  stands: return it with `below_level: true`. Paid tiers start only when no subscription route has quota at all.
- **Worker ratings count, from real sessions only.** A rating counts under a session the account's OpenCode confirms
  exists. Missing, invented or unreadable session IDs share one bucket, which counts as one session.

## Goals

- `vibe-select '<json>'` and `vibe-select rate '<json>'` answer as one JSON line on stdout and exit 0 when
  `OPENCODE_SESSION_ID` is unset or no endpoint answers. The launcher's total budget is 25 s, under the worker's 30 s
  kill.
- Candidates are models the account's OpenCode lists as enabled, on providers signed in there. Quota comes from the
  existing on-demand readers, including the Google AI plan reader.
- The review contract:
  - honour `reviewing`;
  - never return a model in `excluded_models`, and never the author model;
  - prefer another lab, and return a same-lab model when no other-lab model has quota, rather than nothing.
- Paid tiers, when opted in, apply after confirmed exhaustion only: first a signed-in direct API provider, then a
  signed-in aggregator. Only providers connected in that account's OpenCode count.
- Works for an OS user other than the one who first installed vibe-workflow: everything is per `HOME`/`XDG_*`.

## Non-goals

- No change for interactive callers. Tool calls, the council roster and the loopback endpoint keep their behaviour,
  answers and wire reasons. That includes the candidate list (see section 7).
- No launching, admission, reservation or spend permit. A paid pick is still advice; the worker launches it.
- No new background process, poller or model call. The "Smart Router as lightweight as possible" rule holds.
- No council, onboarding or Title Sync over the headless path.
- Proving the Claude plan from `CLAUDE_CODE_OAUTH_TOKEN`. The account proof accepts only the native
  `external`/`claude-login` credential, so on this worker Claude routes stay unproved and are not offered. A
  later change can add that proof.

## Anti-goals (failure even if it works)

- A pick on a metered route for an account that never opted in, or after an unconfirmed reading.
- A route that `opencode run --model <model_ref>` cannot launch on that account.
- Any secret, token, password, account e-mail or credential ID in stdout, logs or stored records.
- A second stdout line, or prose on stdout.
- Headless calls changing interactive picks, notices, pending ratings, reminders or stored picks.
- Breaking `scripts/live_check.py --injection` or widening what it is authorized to probe.

## Constraints found in the code

- `index.js` `selectAnswer` refuses unless the project setting `smart_router` is on (`inspectRouter`). Every limit
  handler is gated the same way (`index.js` ~640–661, ~1152). The worker's folders are not onboarded.
- `models()` and the council roster filter through `routable`, built from `config/routes.json`.
  - `live_check.authorized_paths` refuses any rule not billed `included_subscription`, and any provider listed twice
    (`scripts/live_check.py:144-147`).
  - `routing_paths`, `opencode_account` (~396) and `claude/usage` assume subscription billing.
- Picks live in the plugin's `ctx.storage` under `pick/<id>`, capped by `MAX_STORED_PICKS` (2000). They are cleared by
  `clearStoredPicks` when a location reads the router as off.
- A review falls back to the author when nothing else qualifies (`runtime/selection/selector.py` ~690). Same-lab
  reviewers can also win on price (`review.split`, the 15/8 band).
- The select child has a 60 s timeout (`index.js` ~590). On a cold call, account facts (stale after 900 s) run inline
  readers: credential read 10 s, Claude 8 s, Codex 5 s, recheck 10 s, first score fetch 5 s.
- OpenCode serves `POST /api/rpc/{rpcID}/{method}` with an optional `location[directory]` query. `opencode api`
  discovers the account's background service and handles its auth. Plugins register methods with
  `ctx.rpc.register(def, handlers)`.

## Approaches considered

- **A. Plugin RPC on the account's OpenCode service (picked).** Reuses the model list, pick storage and rating logic
  inside the plugin. Costs one `opencode api` child per call and no new daemon.
- **B. Let the loopback endpoint accept calls with no session.** That endpoint exists only after something loads a
  location in that OpenCode, and the worker has no window. Rejected.
- **C. Standalone Python.** Every call reloads provider catalogs, which is risky inside 30 s. It also duplicates the JS
  filter and pick store. Rejected.

## Design

### 1. Account gate: `headless.json`

A new private file `<state>/headless.json`, where `<state>` is the Smart Router state folder
(`$XDG_STATE_HOME or ~/.local/state` + `/vibe-workflow/smart-router`). Mode 0600, owned by the user, parsed strictly:

```json
{"v": 1, "enabled": true, "paid_tiers": false}
```

- Missing, unreadable, wrong owner or mode, or malformed: headless is off. The answer is
  `{"state":"no_selection","reason":"headless_disabled"}`.
- `paid_tiers` defaults to false. Only literal `true` enables metered routes.
- Written by hand and documented in `docs/development.md`. No setup command and no onboarding question in this change.
- The plugin reads the file from the state folder of the user the service runs as. The launcher never reads secrets
  from it.

### 2. RPC registration (plugin)

A new `src/headless-rpc.js` registers RPC id `vibe-workflow` with methods `select` and `rate`. It always registers,
whether or not a CLI-provider plugin is installed.

- **Input:** the endpoint's bounded select and rate schemas, plus an optional `session_id` (the `^ses…` pattern).
- **Output:** `{ "answer": "<one JSON object as a string>" }`.
- **Deadline:** each method gets its own internal 20 s deadline through an `AbortController`, so a client killed
  early never leaves an unbounded handler. On expiry the answer is `{"state":"failed","reason":"timeout"}`. Any read
  already started finishes under its own existing bounds.

`select`:
- Reads the gate first, then calls `selectAnswer` with a `headless` option.
- It skips `inspectRouter`, because the account gate replaces it.
- It uses the headless candidate filter (section 7) and passes `paid_tiers` and `strict_lab` (section 5) to the
  runner.
- It stores the pick in the headless pick store (section 6).
- It adds no per-session notices and no `pending_ratings`.

`rate`:
- Calls `rateCard` with the headless pick store. The session must be confirmed (section 6).

`index.js` gets only the wiring. At 1193 lines it is over target, so it is flagged as a split candidate and gets no
new logic inline.

### 3. Launcher (`scripts/vibe-select.py`)

Interactive forwarding stays unchanged and runs first when `OPENCODE_SESSION_ID` is set. The headless branch runs only
when:

- `OPENCODE_SESSION_ID` is unset or empty; or
- forwarding ended in `no_endpoint` (no live endpoint file, or none answered).

When an endpoint answers `foreign_session` or `not_agy_session`, the launcher returns that refusal as today. There is
no fallback, so an AGY child session or a session from another folder never gets a pick past the project gate. The
worker should stop passing `OPENCODE_SESSION_ID` to `vibe-select`; it passes `session_id` in the request instead
(section 6).

The headless branch:

1. Finds `opencode`: `OPENCODE_BIN` when it is absolute and executable, otherwise `PATH` (the worker passes
   `/opt/homebrew/bin`).
2. Runs one child, `opencode api post /api/rpc/vibe-workflow/<method> --data <body>`, against the discovered
   background service. `opencode api` handles the service's password itself, so the launcher never reads,
   holds or prints it. The child gets a scrubbed environment (the allow-list in `opencode_account.child_env`)
   and a 25 s deadline, then is killed.
3. Bounds the child's output to 65536 bytes and checks it is one JSON object with a string `answer` that itself parses
   to one object with a string `state`. Then it prints exactly one line: that answer, or a fixed refusal. Refusals are
   `{"state":"failed","reason":"service_unavailable"|"plugin_unavailable"|"timeout"|"invalid_answer"}`. Exit 0 for
   every printed answer; exit 2 only for an invalid argument, as today.

Stderr and unvalidated child output are never echoed.

### 4. Launcher installation for every account

The plugin installs the launcher at setup, in the same private `orchestrator` folder, whether or not a CLI-provider
plugin exists. `installLauncher` and `privateFolder` move into a shared helper used by both the endpoint and the RPC.
The launcher calls the service, not the runtime, so it needs no package path, and a package update never strands it.

### 5. Review rule for headless calls (`strict_lab`)

`strict_lab` is a runner flag the plugin sets for headless calls only. It is not in the public tool schema, so
interactive callers see no change. With it:

- `excluded_models` and the author are never returned. The author fallback (`selector.py` ~690) is disabled, so when
  nothing else is left the answer is `no_selection` with reason `only_author`.
- The price band does not apply. Among routes with quota, the order is:
  1. other lab at level
  2. same lab at level
  3. other lab below level
  4. same lab below level

  A same-lab pick carries `reviewer_independent: false` and `reviewer_basis: "quota"`.
- When no subscription route has quota and paid tiers are on, metered routes follow the same order.

### 6. Picks and ratings without a window

- Headless picks go under their own storage prefix, `headless-pick/<id>`. They have their own cap of 500, oldest
  evicted first, so they never use up interactive capacity. `clearStoredPicks` keeps clearing only `pick/`, and
  headless picks are cleared only when the headless gate reads as off.
- The worker may pass `session_id` in the select and rate requests: the edit or review run's session, taken from the
  first `--format json` event. The plugin confirms it with `ctx.session.get`. A confirmed session is hashed as
  today. A missing or unconfirmed one maps to the fixed per-account `headless` key, which is one bucket and one
  session for the 3-session threshold.
- `rater` is the model of the confirmed session when readable, else null. Null is acceptable here because the worker
  rates as a program, not as a model.
- Headless picks never enter the in-memory book that feeds interactive reminders.

### 7. Candidates and paid tiers (opt-in only)

- Metered rules go in a **new file**, `config/metered-routes.json`, which only the headless path reads.
  `config/routes.json` is unchanged, so `live_check`, interactive `models()` and the council roster are untouched.
- The headless candidate filter is `routable(subscription rules) ∪ (paid_tiers ? routable(metered rules) : ∅)`.
  - Subscription models come first, and the 512-model and 65536-byte bounds are applied after that order.
  - Aggregator models are trimmed to those the score catalog ranks at or above the level-1 bar, at most 64.
  - Together this keeps subscription candidates from being cut.
- Metered rules carry `billing_class: "metered"` and `paid_tier: "api"|"aggregator"`.
  - The shipped list: one rule per direct API provider ID (for example `anthropic`, `openai`, `google`), plus
    `openrouter`.
  - OpenCode keeps one active credential per provider. For `openai`, the active credential's kind decides the path:
    `chatgpt-token-sharing` OAuth is the subscription, and an API key is metered. The account proof reports that
    kind, without the credential itself.
- Metered routes have no quota reader. They count as available unless excluded.
- The selector considers metered routes only when `paid_tiers` is true **and** every subscription candidate is
  confirmed `quota_exhausted` or excluded. Any other subscription state blocks the fall-through, and the answer
  reports it: unknown, failed read, `billing_unverified`, `reader_busy` or stale.
- Order: direct API first, then the aggregator. Within each tier, the normal level and price rules plus `strict_lab`
  apply.
- Every metered answer carries `billing: "metered"` and `paid_tier`. `spend_permit` stays false.

### 8. Launchability

A route is returned only when:

- its provider is signed in on that account: the account proof reads `/api/credential` as today and keeps digests only;
- and the model is listed as enabled by `ctx.model.list()`.

`model_ref` is `provider/model#effort`, which `opencode run --model` accepts.

Caller note: the worker's jobs run with their own `OPENCODE_CONFIG` and with project config disabled. If that config
disables a provider the service has enabled, a pick can fail to launch. The worker should keep the two configs'
providers in step.

## Error and answer states (headless)

| Situation | stdout |
|---|---|
| gate off or missing | `{"state":"no_selection","reason":"headless_disabled"}` |
| service not reachable | `{"state":"failed","reason":"service_unavailable"}` |
| RPC not registered (plugin not loaded) | `{"state":"failed","reason":"plugin_unavailable"}` |
| internal 20 s or launcher 25 s deadline | `{"state":"failed","reason":"timeout"}` |
| review with only the author left | `{"state":"no_selection","reason":"only_author"}` |
| nothing qualifies, or an unconfirmed reading blocks paid tiers | the selector's `no_selection` with its reason |
| pick | `{"state":"selected","pick_id":…,"route":{…,"model_ref":…},…}` |

## Testing

- **Python (launcher):**
  - no session → RPC path; `no_endpoint` → RPC path;
  - `foreign_session` and `not_agy_session` → unchanged refusal, no RPC call;
  - interactive 200 → unchanged;
  - child timeout → one `timeout` line; oversized or garbage output → `invalid_answer`;
  - a secret-shaped string in stderr never reaches stdout; stdout is always exactly one line.
- **Node (plugin):**
  - gate off, malformed or loose mode → `headless_disabled`;
  - no session or an unconfirmed session → stored under the `headless` key; a confirmed session → its own hash;
  - a signed-in provider in no rule is never returned;
  - exhausted labs → a same-lab model that is not in `excluded_models` and not the author; only the author left →
    `only_author`;
  - metered routes never appear with `paid_tiers` false, and never while any subscription reading is unconfirmed;
    they appear only after confirmed exhaustion, API before aggregator;
  - a below-level subscription route beats a metered route;
  - headless picks never touch `pick/` keys or interactive reminders;
  - interactive `selectAnswer`, `models()` and roster output are byte-identical on the existing fixtures;
  - the 20 s handler deadline aborts.
- **Python (selector):**
  - the `strict_lab` order and the disabled author fallback;
  - the confirmed-exhaustion gate;
  - `metered` billing through routing paths;
  - the credential-kind split for `openai`.
- **Tooling:** `live_check.authorized_paths` still accepts `config/routes.json` unchanged and never reads
  `metered-routes.json`.
- **Acceptance**, from the task, manual, as the worker account with no window:
  `sudo -u <worker-account> -H env -i HOME=/Users/<worker-account> PATH=/opt/homebrew/bin:/usr/bin:/bin <launcher> '<review request>'`.
  Expected:
  - one `selected` line on a connected route with quota;
  - with one lab left, a same-lab model other than the editor;
  - `rate` with the pick ID exits 0.

## Risks and unknowns (step 1 of the plan is a spike)

- **The service's password.** Whether `opencode api`, as `<worker-account>` under `env -i`, discovers the <port> service and
  sends its password from `service.json` by itself. If it does not, the plan needs a way to pass it to `opencode api`
  without the launcher printing it. That changes section 3.
- **Plugin load.** Whether the service loads the plugin and its RPC at the default location before any session
  exists.
- **Cold-call time.** How long a cold call takes, measured. The cold-call constraint above may exceed 20 s with
  several plans; the plan then trims inline reads for headless calls (stale facts answer from the last batch) rather
  than raising the deadline.
- **The service's environment.** The service runs with only `HOME PATH USER`. Whether `python3` and, where used,
  `codex` resolve on that PATH. `claude` is out of scope (see non-goals).
- **Sessions from standalone runs.** Whether a `--standalone --archived` run's session is visible to the service's
  `ctx.session.get`. If not, worker ratings fall into the one bucket until the worker attaches its runs.
- **Picks across restarts.** Whether `ctx.storage` at the default location persists across service restarts.
- **Authorization.** The spike runs a throwaway plugin copy in a private `--standalone` config. The spike, the
  acceptance run under `sudo` and delivering the plugin to the worker all need the user's explicit authorization per
  `AGENTS.md`. Delivery is a merge to `main`, which the worker's `github:…#main` entry installs.

## Spike findings (2026-12-25)

Observed with OpenCode 2.6.7 (`/opt/homebrew/bin/opencode`). The throwaway plugin was loaded through an isolated
`XDG_CONFIG_HOME` into a private `opencode serve` on loopback. No model call was made.

**Registration and loading**
- `ctx.rpc.register(def, handlers)` accepts a plain object `{ id, methods: { name: { input, output, errors: {} } },
  events: {} }`. No `@opencode/plugin` import is needed.
- The server loads the plugin at startup for one location, before any session exists. It also loads it lazily for
  the location a request names; with no `location`, that is the server's default location (here, its `PWD`). Each
  location runs `setup` once, so the RPC is registered once per location.

**Call shapes and exit codes**
- **Success:** `opencode api post /api/rpc/<id>/<method> --data '{"input":{…}}'` prints `{"output":{…}}` as one
  stdout line and exits 0.
- **Every RPC error:** exit 1, one stdout line `{"_tag":"RpcError","type":…,"message":…}`, and `HTTP 400 Bad
  Request` on stderr. Types seen:
  - `rpc.unavailable` for an RPC not registered at that location, including during the first call after a server
    start, while the location's plugin was still loading;
  - `rpc.method_not_found` for an unknown method;
  - `rpc.invalid_input` for a body without `input`.
- **No password:** a `--server <url>` call to a server that needs one exits 1 with empty stdout and a stderr line
  asking to set `OPENCODE_PASSWORD`.
- **Discovery:** with no `--server`, `opencode api` found this account's background service and authenticated with
  no password variable, under `env -i HOME PATH USER`. It answered `rpc.unavailable` for `vibe-workflow` in 0.06 s.
  The worker's service uses the same `service.json` `password` key.

**Timing**
- After a server restart, the first successful RPC came 0.7 s after spawn, on the second try. The first try answered
  `rpc.unavailable`.
- A real cold select (`scripts/select.py`, a review request, 36 routed models, account facts aged past 900 s so the
  readers ran inline) took 0.3 s. The warm repeat took 0.13 s. Antigravity was not exercised.

**Storage and sessions**
- `ctx.storage` values survive a server restart and are shared by every location instance of the plugin in one
  server.
- A session created by another server (the desktop service) is visible to the private server's `ctx.session.get`. An
  unknown ID throws `SessionNotFoundError`.

**Model list and credentials**
- `ctx.model.list()` at the default location listed only providers with an active credential, or one the server
  enables by default (`opencode`). Every listed model had `enabled: true`.
- `/api/credential` rows carry `integrationID`, `active` and `value.type` (`key`, `oauth`, `external`). That is enough
  to tell an API key from an OAuth login without reading the secret.

**The worker's service (from its plist, read-only)**
- Its PATH is `/opt/homebrew/bin:/Users/<worker-account>/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin`. On this machine,
  `/opt/homebrew/bin/python3` is 3.15.2 and `codex` is present there.

**Not observed**
- A run as `<worker-account>` itself: `sudo` needs the user's password. The acceptance run covers it.
- Whether a killed `opencode api` client aborts the handler. The plan's 20 s internal deadline covers it.
- Antigravity reader time.

**Consequences for the plan**
- **Launcher retry (Task 8).** On `rpc.unavailable`, retry within the 25 s budget, at 250 ms intervals for at most
  5 s. If it is still unavailable, answer `plugin_unavailable`.
- **Launcher error mapping (Task 8):**
  - exit 1 with an `RpcError` `rpc.unavailable` or `rpc.method_not_found` → `plugin_unavailable`;
  - exit 1 with empty stdout (unreachable server, or a password problem) → `service_unavailable`;
  - any other `RpcError` → `invalid_answer`.
- **Registration (Task 6).** It works once per location, so it must tolerate many locations in one server.
- **No extra task needed.** The cold select is far under the 6 s threshold.

## Left to the builder

- Exact file split between `src/headless-rpc.js`, the shared launcher helper and the headless candidate filter.
- The shipped metered provider list beyond the examples, and the strict parser for `headless.json`.
