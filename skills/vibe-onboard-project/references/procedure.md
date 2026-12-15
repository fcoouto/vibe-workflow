# Vibe Workflow project onboarding

## Question style

Every question uses the client's native question control, in the same form, so
the user never has to learn a new layout. Use each Header, Question and choice label
exactly as written, apart from the markers and the saved choice's place.

- **Header** of at most 30 characters.
- **Question** that ends with a question mark and names one decision. In OpenCode, the control's question text is the Context followed by the Question; the control has no other field for it.
- **Context** shown before the choices. It defines every term the choices use,
  once, and adds the status sentence its question names, when that applies. The
  project path and where settings are saved belong to the opening line only.
- **Two or three choices**, each with a label of one to five words and a
  one-line description of what happens.
- **Choice list:** with nothing saved, use the plain Choices list. When the saved
  value is on and the question has a "Choices when it is saved on" list, use that
  list. Otherwise use the plain list with the saved choice moved first.
- **Markers:** the recommended choice is labeled "(Recommended)" and comes first
  when nothing is saved. A saved choice is labeled "(Current)" and is kept unless
  the user chooses otherwise. When the saved choice is also the recommended one,
  label it "(Current, Recommended)"; otherwise "(Recommended)" stays on its own
  choice. Question 7 uses "(Default)" for the off choice instead.
- **Plain text:** no backticks or emoji in anything the user sees.
- **Consent:** no answer is not consent. Stop on cancel.

## Questions

### 1. Smart Router

- Header: Smart Router
- Question: Use Smart Router for this project?
- Context: Smart Router suggests a provider, model and effort before work is delegated. Your client still runs every task. It downloads public model scores from openrouter.ai about weekly and sends no credentials. When it is saved on and the step 1 preview's readiness.state is setup_needed, add: It is on, but not ready yet. When readiness.reason is selector_unavailable, also add: Check that Python and the plugin package are available.
- Choices:
  - Turn it on (Recommended) — Get a suggestion before each delegated task.
  - Leave it off — Keep choosing models yourself.
- Choices when it is saved on:
  - Keep it on (Current, Recommended) — Suggestions start once it is ready.
  - Turn it off — You choose models yourself. Run onboarding again to undo.

### 2. Pull request merging

- Header: Pull request merging
- Question: Who merges ready pull requests in this project?
- Context: Agents open each pull request as a [BLOCKED] draft and mark it [READY] only when its checks and review are current for the latest commit. These are reminders to the agent, not hard rules. When the git workflow status preview in step 3 reports readiness.reason guard_unavailable, add: Reminders are not available in this OpenCode, so this is guidance only.
- Choices:
  - I merge them (Recommended) — Agents mark the PR [READY] and wait for you.
  - Agents merge their own — Agents merge once the PR is [READY], without asking.
  - Turn off git guidance — No PR reminders, and no cleanup. Run onboarding again to change it.

### 3. Worktree cleanup

- Header: Worktree cleanup
- Question: Clean up after a pull request is merged in this project?
- Context: Agents work on each task in a separate folder, called a worktree. After a confirmed merge, cleanup removes that folder, its local branch and older merged worktrees, and deletes tool caches such as `node_modules` without asking. Before the pull request is marked ready, it asks about any other files in the task's folder. Older worktrees with such files are skipped and reported, never asked about. It never removes unmerged work.
- Choices:
  - Clean up (Recommended) — Remove the folder and branch after each merge.
  - Keep them — You remove worktrees and branches yourself.
- Choices when it is saved on:
  - Keep cleaning up (Current, Recommended) — Remove the folder and branch after each merge.
  - Stop cleaning up — You remove worktrees and branches yourself.

### 4. GitHub branch cleanup

- Header: GitHub branch cleanup
- Question: Delete merged branches on GitHub automatically?
- Context: GitHub can delete a pull request's branch when it merges. This repository setting is off for <owner/repo> and applies to every merge there, not only agents'.
- Choices:
  - Turn it on (Recommended) — GitHub deletes each merged PR's branch. You can turn it off in GitHub settings.
  - Leave it off — Merged branches stay on GitHub.

### 5. Session titles

- Header: Session titles
- Question: Show task progress in the session title?
- Context: Adds a five-step progress bar to the session title, the chat's name in the session list, and WAITING when the chat needs you. The rest of the title is left alone. Delete the bar and that chat stops updating. When the session titles status preview in step 6 reports readiness.reason events_unavailable, add: This OpenCode does not send session events, so titles will not update yet.
- Choices:
  - Show progress (Recommended) — Updates at the end of each turn.
  - Leave titles alone — Chat names stay as they are.
- Choices when it is saved on:
  - Keep showing it (Current, Recommended) — Updates at the end of each turn.
  - Stop showing it — Titles are left alone from now on.

### 6. Security review

- Header: Security review
- Question: Check security before work ships in this project?
- Context: Before a pull request is ready, agents run a security check sized to the change, from a quick look for small edits to an independent review for risky ones. On also installs four Trail of Bits security skills in this checkout (differential-review, sharp-edges, agentic-actions-auditor, supply-chain-risk-auditor). They stay local and out of Git. When it is saved on and the preview's readiness is `setup_needed`, add: It is on, but some skills are missing or unavailable in this checkout.
- Choices:
  - Turn it on (Recommended) — Check every change before it ships, and install the skills.
  - Leave it off — No security reminders and no install.
- Choices when it is saved on:
  - Keep it on (Current, Recommended) — Checks continue; missing skills are installed.
  - Turn it off — No security reminders. The skills stay installed.

### 7. Creative Tim UI

- Header: Creative Tim UI
- Question: Use Creative Tim's design guidelines as the foundation for UI work in this project?
- Context: Agents build UI on Creative Tim's structure (spacing, type sizes, radius, component anatomy, motion) and keep this project's DESIGN.md for identity: your theme and tokens stay yours. Setup installs only the skill.
- Choices:
  - Leave it out (Default) — Do not use Creative Tim's foundation.
  - Turn it on — Build UI on Creative Tim's foundation and install the skill in this checkout if missing.
- Choices when it is saved on:
  - Keep it on (Current) — Keep building UI on Creative Tim's foundation and install the skill in this checkout if missing.
  - Leave it out (Default) — Stop using Creative Tim's foundation.
- When saved off, label the first choice Leave it out (Current, Default).
- When the project already has UI (HTML, template, CSS or frontend source files outside dependency folders), add to Context: Existing screens change only when touched; ask for a one-time foundation pass (Impeccable's layout and typeset across the UI, then a DESIGN.md refresh) as project work.

### 8. Antigravity CLI

- Header: Antigravity CLI
- Question: Use Antigravity CLI on this machine?
- Context: Vibe Workflow found agy, the Antigravity command-line tool. Enabling it lets Vibe Workflow list models, check sign-in and quota, and delegate tasks through it across all projects on this machine. This question does not check sign-in or enable it.
- Choices:
  - Leave it off (Recommended) — Keep Antigravity CLI off in Vibe Workflow.
  - Show enable command — See the command to run after onboarding.

## Steps

Before step 1, check where the session runs: `git rev-parse --path-format=absolute --absolute-git-dir --git-common-dir`.
When both paths are the same in a git repository, the session is in the primary checkout.
Say in one line that you are creating a worktree and moving this chat there. Call
`worktree_create` with the name `onboard-vibe-workflow` (another name when it exists), move the
session to the returned directory with `session.move`, and confirm the working directory in a
later step, because the move applies at the next step boundary. If any part fails, stop and
say why; never save in the main checkout instead. A linked worktree, or a directory that is
not a git repository, needs no move.

1. Call `vibe_workflow_onboard` with `{"v":1,"op":"preview"}`. If blocked, explain
   the fixed reason and stop. Otherwise, before question 1, write the opening line
   with the preview's `project` and `client`:
    **Project: <project>. Client: <client>. Up to eight short questions.** Add that the
   choices are saved in this checkout's settings file, the preview's `path`.
   Say that onboarding sets up Impeccable and Vercel React Best Practices together
   in this checkout, with native permission, and leaves their files out of Git.
   If you moved, stop before asking or saving unless the preview's `root` is the
   confirmed destination worktree.
   Their answers are the consent to save.
2. Ask question 1. The preview's `previous_enabled` is the saved value; `null`
   means nothing is saved. For `false`, that gives Leave it off (Current) first and
   Turn it on (Recommended) second.
3. Call `vibe_workflow_onboard` with `{"v":1,"op":"preview","feature":"git_workflow"}`.
   If that preview is blocked, explain the fixed reason, skip questions 2, 3 and 4 and
   leave git workflow guidance off.
   Otherwise ask question 2. The preview's `previous_enabled` and
   `previous_agent_merge` hold the saved choice: `previous_enabled` `false` is Turn
   off git guidance; otherwise `previous_agent_merge` `true` is Agents merge their own and `false` is I merge them;
   `null` means nothing is saved. The status preview is this preview, except when
   `previous_enabled` is `false`: then preview again with
   `{"v":1,"op":"preview","feature":"git_workflow","enabled":true,"agent_merge":false,"worktree_cleanup":false}`
   and use only its readiness. Choosing **Turn off git guidance** skips questions 3 and 4.
4. Ask question 3, unless question 2 was skipped or turned git guidance off. The
   preview's `previous_worktree_cleanup` is the saved value; `null` means it was
   never asked. For `false`, that gives Keep them (Current) first and Clean up (Recommended) second.
5. Unless question 2 was skipped or turned git guidance off, run `gh repo view --json nameWithOwner,deleteBranchOnMerge,viewerPermission`
   before question 4. Ask question 4 only when the call succeeds, `deleteBranchOnMerge` is `false` and `viewerPermission` is `ADMIN`.
   Otherwise skip it and report one line:
   - `GitHub auto-delete: already on.` when `deleteBranchOnMerge` is `true`.
   - `GitHub auto-delete: not changed (admin access is needed).` when it is `false` and the user is not an admin.
   - `GitHub auto-delete: not available (gh is missing or not logged in).` when the call fails because `gh` is missing or not logged in.
   - `GitHub auto-delete: not available (this remote is not on GitHub).` when there is no GitHub remote.
   - `GitHub auto-delete: not available (could not be read).` for any other failure.
6. Call `vibe_workflow_onboard` with `{"v":1,"op":"preview","feature":"session_titles"}`.
   Ask question 5, also when git guidance was turned off or skipped. The preview's
   `previous_enabled` is the saved value; `null` means it was never asked. For `false`, that gives Leave titles alone (Current) first and Show progress (Recommended) second. The status
   preview is this preview, except when `previous_enabled` is `false`: then preview
   again with `{"v":1,"op":"preview","feature":"session_titles","enabled":true}` and use
   only its readiness. If the first session titles preview is
   blocked, skip question 5, leave session titles off and report
   **Session titles: not saved.** followed by the fixed reason.
   Then preview `{"v":1,"op":"preview","feature":"security_review"}` and ask question 6,
   also when git guidance is off or skipped. Its `previous_enabled` is the saved value;
   `null` means it was never asked. For `false`, put Leave it off (Current) first.
   If blocked, skip question 6, leave it unsaved and report
    **Security review: not saved.** followed by the fixed reason.
    Then preview `{"v":1,"op":"preview","feature":"creative_tim_ui"}` and ask
     question 7. A missing choice defaults off. If the preview is blocked, skip
     question 7, preserve any saved value, and report the fixed reason. If skipped,
     do not include it in the saves.

    Then call `vibe_workflow_onboard` with `{"v":1,"op":"preview","feature":"agy_cli"}`.
    Ask question 8 only when `enabled` is `false` and `installed` is `true`.
    When disabled and not installed, skip it and say: Antigravity CLI was not found on PATH.
    On a blocked preview, say the check was unavailable and continue.
    When enabled, skip question 8. Check sign-in once only when `onboarded` is exactly `false` and `installed` is `true`.
    If `onboarded` is `false` and the executable is missing, say: Antigravity CLI is enabled for all projects on this machine, but agy was not found on PATH.
    If `onboarded` is `true` or `null`, skip the sign-in check and say: Antigravity CLI will stay enabled for all projects on this machine.

    Keep the answer separate from project settings. On **Show enable command**, tell
    the user to run `/vibe-agy-cli on` once onboarding finishes, both after Nothing to change and after settings are saved.
    Skip this handoff if onboarding was cancelled or native file-edit permission was denied.
    Never run the command on the user's behalf. **Leave it off** needs no action.

7. Keep the `previous_*` values from the previews used to ask the questions.
   If an answer changes a proposal, preview that feature again with the selected
   booleans (`enabled`, `agent_merge` and `worktree_cleanup` for git workflow;
    Turn off git guidance is all three `false`; `enabled` for session titles, security review, and Creative Tim UI).
   Before accepting a fresh snapshot, compare its `previous_*` values to those used
   for the questions, including Smart Router's `previous_enabled` from question 1.
   If a value changed (including to or from `null`), stop before saving, explain
   that settings changed, and ask the user to run onboarding again.
   If every preview says `change: "none"` and no GitHub change is pending, say
   **Nothing to change.** and keep the saved choices. If Git workflow readiness
   has reason `project_root_unavailable`, report its saved-local status from
    step 11. Report the saved Creative Tim choice and its workspace readiness from the preview used for question 7.
     Then run step 10 for the frontend pair and any eligible opt-in skills, and report fresh readiness before stopping.
   A yes to question 4 counts as a change, so it is never swallowed by that stop.
   Otherwise say what will be saved, in one plain line per change and not as a
   question, for example **Saving: Security review On, Smart Router On, Git workflow I merge them, cleanup on, Session titles On —
   .vibe-workflow/settings.json (created). GitHub: turn on auto-delete of merged branches for <owner/repo>.**
   Name the preview's full `path`, and add that committing and merging that file is the user's step.
   Say it in order: the Saving line comes before anything is applied, and a cancel at any question or a denied native file-edit permission means no GitHub change.
8. Apply security review first, unless question 6 was skipped: preview
   `security_review` again with the answered `enabled` and compare `previous_enabled`
   with the value used for question 6, including `null`. If it changed, ask question 6
   again and say why. Otherwise apply with the answered boolean and the fresh snapshot,
   never a fixed value. For Turn it on or Keep it on:
   `{"v":1,"op":"apply","feature":"security_review","enabled":true,"expected_snapshot":"<snapshot>"}`.
   For Leave it off or Turn it off:
   `{"v":1,"op":"apply","feature":"security_review","enabled":false,"expected_snapshot":"<snapshot>"}`.
   The choice is saved only when the result's `state` is `saved` or `unchanged` and its
   `enabled` equals the answer. If an OFF answer was not saved that way, for any reason,
   preview `security_review` again, with no `enabled`, before any other feature is applied.
   Continue only when that fresh preview's `previous_enabled` is `false`: OFF is still the
   saved choice. Otherwise apply no other feature in this run: another feature saved
   without this choice turns the security reminders on once merged. Report
   **Security review: not saved. Nothing after it was saved. Run onboarding again to finish.**
   Never undo what is already saved.
   Next preview Smart Router again with the answered `enabled` and compare its
   `previous_enabled` with the value used for question 1, including `null`. If it changed,
   ask question 1 again and say why. Otherwise call `vibe_workflow_onboard` with `v: 1`,
   `op: "apply"`, the preview's `enabled`, and `expected_snapshot` set to its
   `snapshot`. The features share one file, so then
   preview `git_workflow` again with the answered values. Compare its
   `previous_enabled`, `previous_agent_merge`, and `previous_worktree_cleanup`
   with the values used for the questions, including `null`. Do not compare
   `change`: the first save can turn `create` into `update` without changing
   any git workflow choice. If the previous values still match, apply with all
   three answered booleans and the fresh `snapshot`, for example
   `{"v":1,"op":"apply","feature":"git_workflow","enabled":true,"agent_merge":false,"worktree_cleanup":true,"expected_snapshot":"<snapshot>"}`;
   if a previous value changed, ask the affected question again and say why.
   The user's answers are the
   consent; native file-edit permission is the only other prompt, and it stays the
   client's. If edit is denied, permission is unavailable or apply fails for any
    reason, do not write another way: never import or run the plugin's files outside the tool, and never write the settings file yourself.
    Unless question 7 was skipped, preview `creative_tim_ui` again with the
    answered `enabled`. Compare its `previous_enabled` with the value used for
    question 7, including `null`. If it changed, ask question 7 again and say why.
    Otherwise apply with the confirmed boolean and fresh snapshot:
    `{"v":1,"op":"apply","feature":"creative_tim_ui","enabled":true,"expected_snapshot":"<snapshot>"}`.
    Use `false` for Leave it out. Count the choice as saved only if the result
    is `saved` or `unchanged` with `enabled` equal to the answer.
   Unless question 5 was skipped, apply session titles last, the same way: preview
   `session_titles` again with the answered `enabled`. Ask again if `previous_enabled`
   changed from the value used for question 5. Apply with the confirmed answer
   and fresh `snapshot`, for example
   `{"v":1,"op":"apply","feature":"session_titles","enabled":true,"expected_snapshot":"<snapshot>"}`.
   Report each feature that was not saved as **<Feature>: not saved.** followed by how
   to recover, for example **Git workflow: not saved. Run onboarding again.** If settings changed or the result is lost, inspect with a fresh preview
   instead of repeating apply, and ask the affected question again if the proposal
   changed. If apply reports `project_settings_lossy`, say that existing numbers cannot
   be preserved by the writer. Do not rewrite the file; ask the user to review it.
9. On a yes to question 4, run `gh repo edit <owner/repo> --delete-branch-on-merge`. It
   runs after the settings apply and is independent of a technical failure there (busy,
   changed or lossy settings), but not of a cancel or a denied permission. Read the setting
   back with the same `gh repo view` call and report one line: `GitHub auto-delete: turned on.`,
   or `GitHub auto-delete: not changed.` with the reported reason, or that it could not be
   verified. Never claim the change without the read-back.
10. Install: check each feature independently. Project skills are
     installed only in the current checkout and never added to Git. Skip all
     installs if the user cancelled or native file-edit permission was denied.

     **Frontend skills.** Set up Impeccable and Vercel React Best Practices as
     part of completed onboarding, including Nothing to change. Require a
     confirmed `saved` or `unchanged` settings result, or the Nothing to change
     path in step 7. If any attempted settings save failed, skip frontend setup.
     Call `vibe_workflow_onboard` with
     `{"v":1,"op":"preview","feature":"frontend_skills"}`. This does not save a
     setting. Require `state: "preview"`, `checkout_onboarded: true`, and the
     same `root` and `project` confirmed in step 1. Install only the members whose
     `readiness` entry has `state: "setup_needed"` and `reason: "skill_missing"`.
     For a separate request to set up the pair, use the same preview from the
     requested checkout, including the current checkout when none was named.
     Require `state: "preview"`, `project_onboarded: true`, and a `root` that
     matches that checkout. Do not use step 1, require a checkout-local save,
     or apply a setting for this path. A choice saved only in a worktree
     does not authorize standalone setup. Report both members' readiness even if
     nothing is missing.

    **Security review.** Install only when all of these hold in this run:
   - The user answered question 6 with Turn it on or Keep it on. No answer, a skipped
     question or an OFF answer is never ON.
   - That answer is saved: step 8's `security_review` apply returned `saved` or `unchanged`
     with `enabled` `true`, or step 7 found Nothing to change.
   - In a fresh `security_review` preview, with no `enabled`, `previous_enabled` is `true`
     and readiness is `setup_needed`. A proposed `enabled` is not a saved choice.

    **Creative Tim UI.** Install only when all of these hold in this run:
    - The user answered question 7 with Turn it on or Keep it on. An OFF or skipped
      answer never authorizes setup.
    - Step 8's `creative_tim_ui` apply returned `saved` or `unchanged` with `enabled` `true`, or step 7 found Nothing to change.
      An apply that failed does not authorize setup.
    - In a fresh `creative_tim_ui` preview, with no `enabled`, `previous_enabled` is `true` and
      `readiness.state` is `setup_needed` and its `reason` is `skill_missing`. Skip if
      the skill is ready or hidden, the catalog could not be checked, or main could
      not be resolved or read.

    **Setup in a new checkout.** When asked to set up an already enabled
    feature, use `vibe_workflow_onboard` with `op: "inspect"` and the exact
    feature. It must report `state: "on"` and `enabled: true` from the main
    checkout. Then use a fresh preview to get the current checkout's `root`
    and readiness. Continue only if `previous_enabled` is also `true` in
    that checkout. Do not apply a setting. A proposed ON or the legacy
    `ship_check` fallback is not consent. If the feature is not opted in,
    use the onboarding questions instead.

     **Project setup procedure.** Use the exact physical `root` from the
     preview. For all Git checks in this procedure, clear inherited `GIT_*`
     variables. In Git, verify `root` is the current checkout's top level; never
    substitute the primary checkout for a worktree. For both onboarding and
    checkout setup, require a fresh `setup_needed` readiness with
    `partner_skills_missing` for Security Review or `skill_missing` for
     Creative Tim and each frontend skill. Security Review uses only its four
     named skills when present in the preview's `missing` list. Before setup,
     require native permission for the destination and any local Git exclusion write. Stop on denial or
    unavailable permission. Confirm the user's
    absolute, resolved home and config roots and refuse any overlap with
    user-wide skill directories. Refuse if home or config resolves inside this
    or any listed project worktree. Refuse symlinked destination parents.
    Check `.agents/skills/<name>`, `.opencode/skills/<name>`, and
    `.claude/skills/<name>` in this checkout:
    do not replace an existing entry, even an empty directory or dangling
     link. If an entry is present but readiness is not confirmed, report it.

     For each missing skill, create a new, empty private staging directory outside the project.
    Set the command's working directory to that staging directory and confirm
    with `pwd -P` before invoking the installer in the same shell call.
     Use a known user/system installer with Node 22.20 or newer. Prefix the
     install command below with `env -i` and pass only a verified tool `PATH`
     and these staging settings. Use staging paths for `HOME`, `TMPDIR`,
     `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`,
     `npm_config_cache`, and `npm_config_logs_dir`. Set `npm_config_userconfig`
     and `npm_config_globalconfig` to distinct empty files in staging. Set
     `npm_config_ignore_scripts=true` and
     `npm_config_registry=https://registry.npmjs.org`. Suppress system and user
     Git configuration with `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null`.
     Do not use the target checkout's npm configuration, registry, executables,
     or scripts. Fetch the latest version of the exact skill from the official
     upstream repository:

    - Security Review, once per name in the fresh preview's `missing` list:
      `DISABLE_TELEMETRY=1 npx --yes skills@1.9.1 add https://github.com/trailofbits/skills --skill <name> --copy -a opencode -y`.
     - Creative Tim UI:
       `DISABLE_TELEMETRY=1 npx --yes skills@1.9.1 add https://github.com/creativetimofficial/ui --skill creative-tim-ui --copy -a opencode -y`.
     - Impeccable:
       `DISABLE_TELEMETRY=1 npx --yes skills@1.9.1 add https://github.com/pbakaus/impeccable --skill impeccable --copy -a opencode -y`.
     - Vercel React Best Practices:
       `DISABLE_TELEMETRY=1 npx --yes skills@1.9.1 add https://github.com/vercel-labs/agent-skills --skill vercel-react-best-practices --copy -a opencode -y`.

    Before writing to the project, verify the staged skill is the named
    directory under `.agents/skills/`, with a regular `SKILL.md` declaring
    that name and no links, Git metadata, or special files in the tree. Never copy or run
    unrelated files. The staging lockfile stays in staging. In Git, refuse
    tracked or staged destinations; exclude the exact skill path locally before
     copying, using the repository's `info/exclude` if it is not already ignored.
     Verify the physical Git common directory belongs to this checkout: for a
     linked worktree, check its registration and the backlink from its Git
     directory. Require Git's resolved exclude path to be `info/exclude`
     inside that common directory. Refuse symlinked path components and
     existing exclude files that are nonregular, hardlinked, or owned by
     another user. Preserve existing exclusions and verify the new one. Git
     shares this local exclusion file among linked worktrees; the skill files
     are copied only into `root`. Do not edit tracked ignore files.
    Recheck the root and destination, create the absent target directory
    exclusively, and copy only the verified skill tree. Copy `SKILL.md` last,
    so a partial copy does not count as installed. Never stage or commit the
    result. If the required approval, scope, source or file checks fail, report
    the failure and do not retry another way.

    After the attempt, preview again for that feature and report current
     readiness in step 11. Preserve the saved choice on failure. If files exist
     but OpenCode does not advertise Creative Tim or a frontend skill, report
     that difference; do not reinstall it. Delete only the temporary staging folders you created.
11. Report actual readiness, one line per feature, in the form
   **<Feature>: <state> — <detail>.** Use these lines, exactly:
   - Smart Router, `off`: Smart Router: Off — existing model selection.
   - Smart Router, `ready`: Smart Router: On · Scores loaded — route eligibility is checked when work is delegated.
   - Smart Router, `setup_needed`: Smart Router: On · Setup needed — followed by the reported reason.
   - Git workflow, `off`: Git workflow: Off — no git workflow guidance.
   - Git workflow, `ready`: Git workflow: On · I merge — reminders registered; not yet observed in this OpenCode. Advisory, not enforced.
   - Git workflow, `ready`, agents merge: Git workflow: On · Agents merge — reminders registered; not yet observed in this OpenCode. Advisory, not enforced.
   - Git workflow, `ready`, cleanup on: Git workflow: On · I merge, cleanup on — reminders registered; not yet observed in this OpenCode. Advisory, not enforced. (Agents merge: Git workflow: On · Agents merge, cleanup on — …)
   - Git workflow, `setup_needed` with `guard_unavailable`: Git workflow: On · I merge — guidance only; reminders are not available in this OpenCode. (Agents merge: Git workflow: On · Agents merge — guidance only; reminders are not available in this OpenCode.) Add ", cleanup on" after the merge choice when cleanup is on.
   - Git workflow saved or unchanged, `setup_needed` with `project_root_unavailable`: Git workflow: Saved locally — the main checkout could not be resolved; agent merge and cleanup are unavailable.
   - Git workflow, any other `setup_needed` reason: give the reported reason.
   - Session titles, `off`: Session titles: Off — titles are left alone.
   - Session titles, `ready`: Session titles: On — updated at the end of each turn.
   - Session titles, `setup_needed` with `events_unavailable`: Session titles: On · Setup needed — this OpenCode does not deliver session events.
   - Security review, `off`: Security review: Off — no security reminders.
   - Security review, `ready`: Security review: On · Ready — four Trail of Bits skills installed in this checkout.
    - Security review, `setup_needed`: Security review: On · Setup needed — missing or unavailable in this checkout: <names>.
    - For each frontend skill, use its name (Impeccable or Vercel React Best Practices).
      `ready`: **<Name>: Ready — OpenCode advertises the skill from this checkout.**
      Otherwise: **<Name>: Setup needed — <reason>.** If onboarding ran in a
      worktree, say that these untracked files do not carry to `main`.

    - Creative Tim UI, `off`: Creative Tim UI: Off — no Creative Tim requirement.
    - Creative Tim UI, `ready`: Creative Tim UI: On — OpenCode advertises the skill from this checkout; agent permissions still apply.
    - Creative Tim UI, `setup_needed` with `project_root_unavailable`: Creative Tim UI: Saved locally — the main checkout could not be resolved, so the policy is inactive.
    - Creative Tim UI, `setup_needed` with `project_settings_invalid`: Creative Tim UI: On · Setup needed — the main checkout's settings could not be read, so the policy is inactive.
    - Creative Tim UI, other `setup_needed`: Creative Tim UI: On · Setup needed — give the install error or explain whether files already exist, the skill is missing or hidden, or discovery could not be checked.
    - Creative Tim UI, confirmed install in step 10: add **Creative Tim UI is installed in this checkout.**
    - Creative Tim UI, not saved: Creative Tim UI: not saved — run onboarding again to finish.
    - Creative Tim UI, saved when `root` differs from `project` and main was resolved: add that the policy follows main and takes effect after merge.

    Add the GitHub line from step 5 or step 9 when question 4 ran or was skipped for a reason.
   An enabled preference is not proof of account availability or entitlement.
   When `root` differs from `project` and Git workflow readiness does not have reason
   `project_root_unavailable`, add before the last line:
   **Git workflow and cleanup take effect only after this branch is merged into main.**
   Smart Router and session titles apply in this worktree now and in the project after the merge.
   The security review choice counts as saved only when step 8's `security_review` apply
   returned `saved` or `unchanged` with `enabled` equal to the answer, or step 7 found
   Nothing to change. When it is saved and `root` differs from `project`, add after the Security review line:
   **Security review: saved in this branch. Reminders follow main, so this choice takes effect once the branch is merged into main; until then main's choice applies, also to this branch's pull request.**
   When it is not saved, the only Security review line is **Security review: not saved.**
   followed by how to recover, for example **Security review: not saved. Run onboarding again.**;
   add no readiness line and no timing line for it.
    When step 10 installed Security Review skills and a fresh Security Review
    preview reports `ready`, add: **The security skills are installed in this checkout.**
    If setup installed either partner, report the local paths. Only the project
    settings belong in the PR. A fresh checkout can install missing skills
    from their official sources through step 10.
    Offer to open the pull request with `vibe-pull-requests`; do not merge unasked.
    Finish with one line: **Run onboarding again to change them.**

Install only what step 10 authorizes. Do not modify unrelated settings or ask about unshipped
capabilities. When an enabled selector returns a fallback `notice`, show it,
then continue without a recommendation, within the client's permissions.

## Antigravity CLI sign-in

For the first-onboarding check in step 6 or an explicit standalone sign-in
check, call `vibe_workflow_onboard` with `{"v":1,"op":"inspect","feature":"agy_cli"}`.
A standalone check skips the project onboarding steps and does not ask an opt-in
question. Report the returned state in one line:

- `off`: Antigravity CLI is off in Vibe Workflow. Sign-in was not checked.
- `not_found`: Antigravity CLI is enabled, but agy was not found on PATH.
- `signed_in`: Antigravity CLI is enabled and signed in.
- `signed_out`: Antigravity CLI is enabled. Sign in to Antigravity CLI to use it.
- `unknown` or blocked: Antigravity CLI sign-in could not be verified.
