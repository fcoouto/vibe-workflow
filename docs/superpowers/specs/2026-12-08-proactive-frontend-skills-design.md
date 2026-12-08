# Proactive frontend skills

## Outcome

An ordinary frontend request should be enough for the agent to choose a design,
implementation, and review approach. The user should not have to name a skill
or run a slash command.

## Approaches

- **Reuse the existing reminder hooks and add one default-off onboarding choice
  (chosen after Astra review).** Advertise the frontend partners and remind
  agents before UI work. Save the Creative Tim requirement separately from
  installation and registry configuration.
- **Rely on skill discovery and registry configuration alone.** This misses
  quick edits and treats permission to use a component source as a choice to
  follow its design system.
- **Classify prompts and attach skills from the plugin.** This could force an
  early load, but introduces heuristics, unnecessary context, and exceptions
  for user preferences. The client already advertises installed skills and
  lets the agent choose what to load.

## Behavior

- Impeccable leads relevant UI design and the rendered review. The agent
  chooses a playbook from the request and sizes its checks to the surface.
- Vercel React Best Practices supports substantive React/Next.js
  implementation and review, including data fetching, rendering, and bundle
  decisions. It does not redefine the UI design or run for copy and styling
  alone. Only `vercel-react-best-practices` joins the default workspace partner
  list. Workspace setup still asks before installing missing skills.
- Onboarding question 7 uses **Leave it out (Default)**. Save an explicit choice
  in `creative_tim_ui.enabled` through the existing permission and snapshot flow.
  Missing means off. Runtime uses the canonical project choice; worktree
  changes take effect after merge. No automatic skill or registry installation.
- When on, require `creative-tim-ui` in each implementing session before any UI
  design or edit, even if no block is imported. Apply its patterns with project
  tokens and approved exceptions. If hidden, missing, or denied, pause UI work
  for local setup or an explicit exception. Review checks the implementer's
  native load or resolved attachment and a named pattern in the change.
  Missing evidence is unverified and keeps UI work from ready status unless
  explicitly exempted.
- Reuse local components. Consult the target app's configured registries only
  when a reusable item would help. Registry membership does not set project
  policy. No bulk imports or PRO credentials.

Vibe Workflow enriches installed skill descriptions and uses the existing
context and post-skill hooks to reinforce the frontend workflow. The reminders
do not force a load, interpret prompt keywords, block tools, or inspect a
design automatically. Extend the existing live injection check to cover the
skill parameter without adding model calls.
