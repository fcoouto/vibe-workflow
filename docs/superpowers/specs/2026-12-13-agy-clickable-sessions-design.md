# Open completed AGY tasks in OpenCode Desktop

## What opens

Click **Completed · Vibe Agent · Review fallback behavior** to open a native
OpenCode child session. Use **Vibe Agent** for new handoffs, follow-ups and
all outcomes, including the plain fallback. Keep `agy_subagent` and the
AGY model and provider identities unchanged. In priority order:

1. The footer shows the lab, model and reasoning level, for example
   `Google (AGY) / Gemini 4 Neon High`. Use the selected AGY model, the
   existing catalog when available and the actual configured effort. Never
   invent a lab or default effort. Retain the canonical AGY model reference
   on the assistant message. Human-readable session labels are for display
   only, never for execution, routing or billing.
2. Show the caller's original task and AGY's returned reply. Store them in
   OpenCode history like a native child. Each successful turn, including a
   follow-up, gets its own snapshot. No live streaming, injected instructions,
   tool traces, private reasoning, ACP identifiers or raw diagnostics.
3. Use the existing public task description as the title. Link to the actual
   parent for breadcrumbs and Esc. OpenCode determines the narrow layout.

## Approaches

The user chose completed snapshots. A custom panel would miss the native row
and navigation. A native provider would change execution and permissions.
OpenCode 2.5.1's web UI and experimental transcript import demonstrated the
snapshot with fabricated data. The server plugin alone lacks that import
method. Use the Desktop plugin's own client on the same server, without
discovering credentials, calling another CLI or registering a provider.

## CLI adapter boundary

The shared Vibe Agent handoff takes a normalized turn: caller, role, task
label, original prompt, reply, timing, CLI name, lab, display name and
canonical provider/model/variant. The adapter owns model resolution and
execution. Keep AGY parsing, catalog lookup and ACP state out of the
shared notices, snapshot and Desktop code. Test another CLI with synthetic
data. No adapter registry, additional providers or new execution paths.

## Delivery and failure

Use the existing runner and completion notice. Offer a short-lived, single-use
handoff to the Desktop client via plugin RPC. Announce only an opaque ticket,
never transcript text. Scope the handoff to the originating location and
parent. Only one window can claim it. Bound memory and time, and discard
pending data on timeout, parent deletion or plugin shutdown.

Import a fresh linked child with unique OpenCode IDs, the parent's location,
the delegated role, observed times and a successful outcome. Never run or
resume the child. Verify the expected child, parent and location on the
originating server before adding `metadata.childID` to the completion notice.
Never trust a client-supplied link target.

Return the AGY result independently of display work. Keep one ordered plain
outcome when the bridge is absent, unsupported, slow or fails. Late imports
must not produce a second notice. Keep existing started, updated, failed,
stopped and pre-dispatch behavior. No polling, inference or new dependencies.

## Proof

Test the runner and both bridge ends with fabricated data, including
concurrent identical labels, resumes, wrong locations, failed imports, late
delivery, unavailable clients, cleanup and disabled AGY. Check the packaged
entrypoints and verify native navigation with an isolated server where
available. Report any untested Desktop integration separately.

## Review decisions

- Add a `./gui-experimental` Desktop entrypoint. Use the connected client's
  RPC event subscription and `experimental.session.import`. Trust clients
  already authorized to read and write sessions on that server. A ticket
  belongs to one location, expires promptly and is never a session ID.
  Check scope before consuming it. The server chooses all IDs before
  handoff; Desktop acknowledges the ticket, not a chosen destination.
- The spike preserved supplied IDs. Set `info.model.providerID` to the lab
  plus `(AGY)` or `AGY` alone, `id` to the catalog label or model ID and
  `variant` only when known. Preserve `agy-acp`, base ID and variant on the
  reply. Skip mirroring if the model is unknown. Native Desktop children
  have no composer. The plugin never invokes a model with these labels.
- Mirror one prompt/reply per turn under the calling session, including on
  resume. Delay only the outcome notice for a bounded handoff. On failure
  or timeout, send it unlinked; never retry or delete a late native import.
  A late snapshot can remain in the parent's history without a row link.
