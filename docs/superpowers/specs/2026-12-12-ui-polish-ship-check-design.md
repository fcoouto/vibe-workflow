# UI polish ship check

## Intent

Impeccable's `polish` and `harden` playbooks find and fix the flaws that make an
interface feel unfinished: broken or misleading state, missing loading, empty,
error, success and disabled states, layout and design-system drift, contrast and
focus gaps, inconsistent motion and copy. Vibe Workflow never makes agents run
them.

The trigger was a real defect: an "Upload anyway" button that greyed out on click
with no spinner, label change or result, so the app looked stuck. The building
agent had loaded Impeccable, whose craft floor (`reference/craft-floor.md:14`)
already demands loading and disabled states, and still shipped the flaw. More
reminders at the start of the work would not have helped. A fresh agent checking
the finished work would have.

The goal: in onboarded projects, every branch that changes a user-facing
interface gets an Impeccable `polish` pass before delivery, so UI quality rises
and stays at a satisfactory level without the user asking.

## Goals

- One fresh-agent `polish` pass per branch that changes a user-facing interface,
  over the surfaces it changed, with `harden` first when the branch adds input,
  data display or network calls.
- The pass fixes what it finds.
- The pull request shows what was checked, what was fixed, and what stayed open
  or unverified and why, so a skipped pass is visible.

## Non-goals

- Re-implementing Impeccable's checklists. Impeccable owns the content and
  triages its own findings (`reference/polish.md:39-45`).
- Installing Impeccable. Onboarding and workspace setup still ask.
- Detecting UI work in the plugin. The agent judges whether a change is
  user-facing.
- Improving screens the branch did not touch.
- Blocking `[READY]` on polish findings. The user chose report only.
- Quick edits outside a plan. Left out by the user's choice.
- Changing the Impeccable text appended in every project (`FRONTEND_GUIDANCE`).

## Anti-goals

- A pass that redesigns. `polish` is refinement and keeps the visual world, copy
  and behavior.
- A pass on half-built work, or one that repeats per task.

## Constraints

- Ships with the package; no setting. Applies to onboarded projects
  (`index.js:690-691`).
- One onboarded-gated note in `src/skill-advice.js`. No forced skill load, no tool
  blocking, no new model calls in the plugin.
- Changing injected notes requires `python3 -B scripts/live_check.py --injection`
  (AGENTS.md).

## Approaches

- **One note on `finishing-a-development-branch` (chosen).** Both plan executors
  end by loading it (`subagent-driven-development/SKILL.md:97`,
  `executing-plans/SKILL.md:104`), and every branch passes through it before the
  pull request. One constant, one map entry, a few tests.
- **Notes before the final review** (on `subagent-driven-development` and
  `executing-plans`, plus a plan task from `writing-plans`). The review would see
  the polish fixes, but it takes three or more notes. `requesting-code-review` is
  not loaded by the final review (`final-review.md:13`), so it cannot carry it.
- **Build-time prevention** (implementers load Impeccable). The incident shows a
  loaded Impeccable does not stop the flaw on its own.

The first was picked as the smallest change that hits a step every branch takes.

## Behavior

When `finishing-a-development-branch` loads in an onboarded project, the plugin
appends this note (wording may be tightened):

> vibe-workflow: before Step 1, if this branch changes anything a person sees or
> interacts with, dispatch one fresh agent that loads impeccable and any UI
> foundation skill this project requires, and runs `polish` on the changed
> surfaces only, with `harden` first when the branch adds input, data display or
> network calls. It may start the project's documented dev command with the
> existing local env and stops it after. It never adds secrets, never prints,
> logs, screenshots or copies environment values, and skips the server when
> starting it would need credentials. It commits its
> fixes and runs their affected tests. Add a `UI polish` section to the PR body:
> surfaces checked, what was fixed, what stayed open or unverified and why.
> Findings do not block [READY]. An explicit request from your human partner in
> this session overrides this.

- **User-facing** means anything a person sees or interacts with: components,
  pages, screens, styles, templates, client-side interaction, emails, copy shown
  to users. Backend-only, tooling, test-only and internal docs changes skip it.
- **Order:** the pass runs before Step 1, so the full test gate covers its fixes.
- **Creative Tim:** loading `creative-tim-ui` in the polish agent keeps the
  existing review check (`src/skill-advice.js:186-189`) satisfied and stops drift
  fixes from undoing its structure.
- **Cannot render:** the agent falls back to Impeccable's own options (committed
  goldens or fixtures, code-level checks) and says what stayed unverified.

## Known trade-offs

- Polish fixes land after the final code review. They are refinements, and the
  full gate still runs after them.
- Quick edits outside a plan are not covered.
- Notes guide, they do not force. The `UI polish` section is what makes a skip
  visible.

## Touch points

- `src/skill-advice.js`: a new onboarded-gated note for
  `finishing-a-development-branch`, joined with the existing notes for that key.
- `tests/plugin/skill-advice.test.js`: the note appears when onboarded, is absent
  otherwise, and the exact-string tests for the finishing key are updated.
- The live injection check, run once the note changes.

## Left to the builder

- Final note wording, kept consistent with the existing notes.
- Where the new note sits in the joined output for the finishing key.
- Whether `README.md` gets one line, through the `impeccable` skill.
