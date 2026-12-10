# Project-local frontend skills

## Outcome

Onboarding sets up Impeccable and Vercel React Best Practices as a pair for the current checkout. Workspace preparation can verify them or route a targeted setup request to the same project-local procedure. Existing onboarded projects can use that procedure without changing settings.

## Approaches

Reuse project-local partner setup, as approved. It leaves installed files and installer lockfiles out of Git and allows setup in another checkout when requested there. Copying to the primary checkout during worktree onboarding would cross the selected checkout boundary. User-level installation would make the skills available outside the project.

## Behavior

- Add no onboarding question or saved feature. Tell the user about the pair up front. Run setup after a confirmed settings save or an unchanged onboarding, with the existing install permission and cancellation rules. For a separate setup request, require a valid saved onboarding choice in the primary checkout.
- Check the exact selected checkout. A user-level copy does not satisfy project readiness. Install only absent members of the pair; preserve existing, hidden, and conflicting copies. Recheck both and report anything still missing or unavailable.
- Fetch exact names from `https://github.com/pbakaus/impeccable` and `https://github.com/vercel-labs/agent-skills`. Reuse the pinned staging installer, file checks, and local Git exclusions. Copy verified files into `.agents/skills/`; execute no downloaded skill content during setup.
- Mark both partners project-managed in workspace preparation. Keep their existing task-specific usage guidance and the existing Creative Tim and security choices. No live install, release, or change to user-level files is part of development.
