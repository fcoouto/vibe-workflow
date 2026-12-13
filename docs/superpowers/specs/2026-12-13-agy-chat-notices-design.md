# AGY handoffs in the calling chat

Show when a task goes to AGY and when it returns, even if the caller never
narrates the delegation. Keep the existing execution and result delivery.

## Approaches

The user chose B, plugin-generated notices. A, asking the calling model to
print status lines, is smaller but depends on compliance and produces ordinary
assistant text. B gets its timing and outcome from the runner.

## What appears

```text
Started    AGY Agent   Review authentication changes
Completed  AGY Agent   Review authentication changes
Updated    AGY Agent   Review authentication changes
Completed  AGY Agent   Review authentication changes
```

- Show **Started** when a new, configured session receives its first task.
  Show **Updated** instead when the caller sends a follow-up to that session.
  Do not report internal tools, thoughts, or streamed answer fragments.
- When the turn ends and the runner requests session closure, report exactly
  one outcome: **Completed** for a valid reply, **Stopped** for cancellation
  or timeout, **Failed** for other failures. Completion describes the turn,
  not deletion of its resumable history. Never announce a rejected launch
  as started. Keep pre-dispatch errors in the existing tool response.
- Add an optional short, public `description` to `agy_subagent`. Reuse the
  task label on follow-ups unless replaced. Without one, use a generic
  task label. Never derive it from a prompt, reply, path, or diagnostic.

## Delivery and checks

Use the existing tool and ACP runner. Send ordered, best-effort
`ctx.session.synthetic` notices only to the caller, with `resume: false` to
avoid waking an idle session. Notices enter session history and may be seen by
the model. Keep their text fixed and put the bounded, single-line task label
in the display description. Do not copy AGY session IDs into OpenCode links.

OpenCode 2.3.2 renders subagent outcome metadata as native completion, failure,
or stop rows. Use ordinary notices for Started and Updated: the native styles
for those events require a native subagent call. Timeline settings may group
or hide ordinary notices. Do not add a renderer, polling, or a model call.

Exercise new and resumed tasks, isolation, redaction, cancellation, failure,
and missing or failing notice delivery with the existing fake ACP harness.
Check that notices cannot block or change task results. Distinguish payload
tests from live visual verification.
