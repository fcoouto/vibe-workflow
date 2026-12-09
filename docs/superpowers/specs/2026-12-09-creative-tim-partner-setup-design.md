# Creative Tim partner setup

## Outcome

When a user turns on Creative Tim UI in project onboarding, Vibe Workflow checks
for the skill and installs the official OpenCode skill if it is missing. A user
can also ask the workspace preparation skill to check or repair the install.

## Approaches

- **Install on opt-in (chosen).** Reuse the approval and user-scope installation
  pattern from Security Review. Add Creative Tim to the workspace partner list
  as optional, with its own approval when requested outside onboarding.
- **Workspace setup only.** Reuses the partner list but still makes an opted-in
  user switch to another setup flow.
- **Bundle the skill.** Avoids a download during onboarding but makes Vibe
  Workflow responsible for redistributing and updating upstream content.

## Behavior

- Question 7 keeps **Leave it out (Default)**. **Turn it on** and **Keep it on
  (Current)** explicitly say they include a user-scope install if needed.
- Install only after a same-run ON answer is confirmed saved and a fresh
  `creative_tim_ui` preview reports `previous_enabled: true` and
  `readiness.reason: "skill_missing"`. This includes the no-changes path for a
  saved ON preference. Skip on cancellation, a failed or denied save, an
  unresolved main checkout, an unavailable catalog, or a skill already present
  or hidden. Leave an existing installation in place when the setting is off.
- Run one official single-skill install using the existing pinned installer and
  home-folder checks. Recheck native discovery afterwards. If setup fails or
  discovery cannot confirm the skill, report the reason without undoing the
  saved project choice. User-scope availability and activation of project policy
  after merge are separate status lines.
- Workspace setup shows Creative Tim as optional, so its absence does not make
  the rest of the workspace unready. It offers an install only when the user
  requests Creative Tim setup and explicitly approves it. Check native discovery
  before installing to avoid duplicate or hidden installs.

No automatic runtime installation, registry configuration, block import,
credentials, settings migration, or change to the implementing-session skill
requirement.
