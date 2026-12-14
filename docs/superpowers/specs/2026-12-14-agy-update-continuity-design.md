# Keep Antigravity subagents working through plugin updates

## Outcome

During a same-process OpenCode package update, an admitted Antigravity CLI
turn finishes once under its original plugin version. New calls can start
under the replacement version before the old turn ends. The same parent can
later resume the same AGY session from the replacement version.

OpenCode continues to own launch and forwarded permissions. The old turn uses
its original caller, approval request, cancellation signal and timeout. The
new version checks permissions and consent again on every resume. Never replay
a prompt, start a replacement session on a failed resume, or switch provider.

## Approach

Keep the old runner and its completion handling until its admitted calls
settle, then close only its workers. Unload returns without waiting for either
the calls or the bounded ACP close. New work from a stale tool snapshot is
refused before AGY dispatch. Keep ordinary tool output independent of Desktop
transcript import. If the update has disposed the old RPC registration, send
the existing plain completion notice. Keep the clickable transcript path when
the bridge is available. If an admitted turn hits quota during retirement, its
normal bounded quota-mark attempt still runs before its answer.

Share only bounded, in-memory ownership records among plugin versions in the
same OpenCode process. Each record binds the AGY ID to its OpenCode parent,
project/location/workspace, working directory and mode. Retain the busy flag
and pending ACP close so a replacement cannot load history before the old turn
has released it. Each plugin version still owns its own workers and permission
callbacks. The new version uses AGY's existing `session/load` to read history.
Do not put prompts, replies, credentials or grants in the shared records.
Keep the existing sanitized public task label, capped at 100 characters and
taken only from the tool's description, for follow-up notices.

Deferring installation until idle would prevent interruption but would not
preserve the next resume. Keeping an old runner for all future turns would pin
old permission and tool code. Neither is needed for the observed update path.

## Boundaries

- Keep the 120-minute AGY prompt timeout and existing bounded ACP setup and
  close deadlines. Bound the shared records to 64 idle AGY IDs per mode across
  the process. Never evict active turns or ownership awaiting `session/close`.
- No new dependency, config setting, disk store, provider path or update
  command. Keep the AGY opt-in and original caller, directory and mode checks.
- Full location reload, OpenCode process restart, and migration from a version
  that never recorded shared ownership are outside the guarantee. The first
  upgrade that ships this code still needs an idle window; old IDs may need a
  fresh delegation after that upgrade.

## Pre-plan qualification

The throwaway prototype on OpenCode 2.5.1 used the native `plugin update`
command, a private server and npm fixture, and real Antigravity CLI calls. The
old turn's pending permission prompt survived while the new version completed
a separate turn. The old turn edited the approved scratch file, returned once,
then closed. The new version resumed the same AGY ID and recalled a random
code supplied only in the first turn. Another parent, working directory or
mode was rejected before inference. The coordinating OpenCode model was
scripted locally. Desktop transcript import was not part of this qualification.
