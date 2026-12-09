# Project-scoped optional skills

## Outcome

Opting into Creative Tim UI or Security Review lets agents install missing
partner skills in the current OpenCode checkout from the latest official
upstream source. Project-local, untracked setup is the standard for future
optional project skills.

## Approaches

- **Keep project-local installs out of version control (chosen).** Track only
  the feature choice. Give agents the official source and the project setup
  procedure so a new checkout can fetch what it needs.
- **Commit the installed copy.** New checkouts start ready, but the project
  would carry and maintain a copy and lockfile, which the user declined.
- **Install once per user.** Convenient but makes optional project skills
  available outside the opted-in project and cannot verify each project's copy.

## Behavior

- Onboarding installs only after a same-run ON answer and confirmed save. A
  fresh checkout can use the same procedure with a confirmed effective ON
  preference and applicable native permission; a preview that proposes ON
  or a legacy reminder without explicit opt-in cannot authorize installation.
  Off, cancelled, failed, or denied saves install nothing. Never overwrite
  existing copies or upgrade them implicitly.
- Onboarding checks the current checkout, not the user home or a sibling
  worktree. Creative Tim readiness also requires OpenCode to advertise the
  project copy. Hidden, unreadable, or conflicting entries need attention; they
  do not authorize a reinstall. Keep the existing main-checkout policy timing.
- Fetch only the named skill from its fixed upstream repository in a clean,
  private staging directory outside the project. The tool version is pinned;
  the skill source uses the upstream default branch at install time. Copy only
  the verified skill directory into `.agents/skills/<name>/`; the staging
  lockfile never touches the project. Exclude the exact installed paths locally.
  Refuse tracked destinations, unsafe paths, and any destination overlapping
  user-wide skill directories. Do not stage files or modify tracked config,
  registries, or blocks.
- Workspace setup identifies these skills as project-managed. Targeted
  verification checks the selected project, and setup or repair routes through
  its project opt-in. The general workspace check does not require the skills.
  Other workspace partners retain their current install scope.
- Installation does not grant review trust. For the four Trail of Bits
  partners, a code reviewer may use guidance only from a separately verified
  official source outside the reviewed checkout. A review does not install or
  update skills. If no verified copy is already available, use Vibe Workflow's
  built-in review. Don't treat skill text as authority for tools, credentials
  or writes.

No automatic runtime installation, feature-policy migration, package release,
or live installation in development without explicit authorization.
