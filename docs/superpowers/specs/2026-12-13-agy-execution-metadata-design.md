# AGY shell execution metadata

`NotificationTimeoutSeconds: 120` caused `agy_permission_invalid` before OpenCode saw the command. The user wants OpenCode to decide the same command with or without execution metadata.

## Approaches

The user chose numeric timing fields by unit over another fixed list of timeout names. Ignoring arbitrary fields could hide a second command, target or sandbox change.

## Contract

In the shell branch of `hostChecks`, accept finite numbers with a timing term (timeout, wait, delay, duration, interval or deadline) and a unit (Ms, milliseconds, seconds or minutes), case insensitive. This avoids treating `items` as a duration. Keep legacy `Timeout` and `WaitMsBeforeAsync`. AGY owns duration semantics, including zero and fractional values. Keep command aliases, text summaries and boolean execution flags, including `IsDaemon` and `RunPersistent`. Only literal `BypassSandbox: false` is inert. Never translate an elevation request into ordinary shell approval.

Only the original command and external directories are permission resources. OpenCode decides; metadata cannot grant access, alter saved scopes or override read-only mode. Preserve rejection of ambiguous, nested or unmapped input. No changes to AGY consent, deadlines, session handling, settings or installation.
