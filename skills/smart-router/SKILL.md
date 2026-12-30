---
name: smart-router
description: Use in CLI-provider sessions (such as Antigravity sessions whose vibe-workflow notes say Smart Router is on), before each delegation to an OpenCode subagent and when rating its finished work.
---

# Smart Router

Smart Router picks the model for a delegated task. Run the command your notes name:
`<command from your notes> '<json>'`. It takes one JSON object and prints one JSON answer.
The answer is advice. It launches nothing, reserves no quota and grants no spending authority.

## When to ask

- Ask before each fresh delegation outside Council, and wait for the answer, even for a model the user named.
- Resuming a child keeps its model. Do not ask again for it.
- A re-review resumes the earlier reviewer or makes its own request, rated by its own facts.
- Pass only models named by the user or required by the active skill (user wins) in `constraints.included_models`, as given, even if a native route is known. Add `provider/` or `#effort` only when specified. Never narrow a name to the native catalog. Exclusions win.

## Request

Request fields: `v` (2), `work_kind`, `task.files`, `task.spec`, `task.risk`, `constraints.included_models`, `constraints.excluded_models`, `reviewing`, `area`, `needs_images`.

- `work_kind`: implementation, review, investigation, planning, testing or writing.
- `task.files`: `1-2`, `3+` or `cross-system`. Count the files changed. Cross-system means a change in more than one repository or deployed service that must stay compatible.
- `task.spec`: `exact`, `prose` or `open`. Exact means one task of a written plan that names its files, its expected behavior and the checks that tell success from failure, and leaves the builder nothing to decide. Several plan tasks in one request, or any open choice, is `prose`. Unsure: `prose`. `open` means the approach is undecided.
- `task.risk`: `reversible`, `shared` or `critical`. Rate by what a mistake would cost, not by size. `critical`: a mistake could lose real money, expose credentials, break production or users' data, or cannot be undone by a revert, including config, flags, helpers or fixtures that feed such a path. `shared`: it changes code, data or interfaces that other work depends on. `reversible`: local, and a revert undoes it. Unsure whether critical: say `critical` (`shared` for a diff review).
- `task.estimate_agentic_effort_hours` (optional): hours the delegated agent will work, not a person's hours.
- Implementing or testing an exact plan stays at level 1 unless cross-system; its reviews carry the risk. To review a design or plan, use `work_kind` `planning`. To review a diff, give the risk and files of the work reviewed; `spec` is `exact` only if it was built from an exact plan.
- `area` (optional): `frontend`, `backend`, `data` or `infra`, the part of the code the work is mostly in. Leave it out when the work is mixed or fits none.
- `needs_images` (optional): `true` when the agent must look at an image, such as a screenshot or a design.
- `reviewing`: for a review, the author's `model_ref`. Smart Router excludes that model and prefers a reviewer from another lab. Do not exclude models only because they share the author's lab.

Example request:
`<command from your notes> '{"v":2,"work_kind":"implementation","task":{"files":"1-2","spec":"exact","risk":"reversible"}}'`

## Launch

- Pass `route.model_ref` to OpenCode's `subagent` tool unchanged. Do not rebuild it from the route text, and do not substitute another model.
- If the answer has no `route.model_ref`, show its `notice` to the user, do not retry, and ask which model to use if the choice is ambiguous.
- If quota exhaustion or expired provider access blocks the launch before any work starts, repeat the same request, keeping the included models and adding the failed `model_ref` to `constraints.excluded_models`. A failed launch is not a review.
- Never substitute metered access or override a native denial.

## Rate

Keep each `select` call's `pick_id` and rate it as soon as that subagent finishes, even if you will not call `select` again. Each select answer also lists `pending_ratings`: `[{pick_id, model_refs, work_kind}]`, any earlier picks still awaiting a rating for catch-up. Rate an entry only after its child has finished. Rate with the one `model_ref` you launched, taken from that entry's `model_refs`.

Run `<command from your notes> rate '<json>'`. Example:
`<command from your notes> rate '{"pick_id":"<pick_id>","model_ref":"<model_ref you launched>","rating":3,"comment":"checks passed after one fix"}'`

- `rating` is 0 to 5: 0 failed, 3 met the stated checks, 5 met them with no rework needed.
- Skip the rating when the brief was at fault or the provider failed.
- Send one rating per pick. `comment` is optional, at most 280 characters.
- Ratings adjust later picks on this machine. Smart Router sends nothing.

## Never

Never use AGY's or your CLI's built-in subagent. Launch every child through OpenCode's `subagent` tool, on the pick.
