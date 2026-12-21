# The project layout procedure

Use this when you create, move or rename a file or folder, and when the user asks you to
organize or restructure a project. A project that has its own layout is respected: learn
it, keep new files consistent with it, and never push it toward the examples.
Move, rename or delete nothing on your own.
A single move or rename the user asks for directly needs no further approval when the
user names the file and its destination: use `git mv`, fix its references, run the tests.
Its references include any list that names it.
Outside a git repository, or for an untracked file, use plain `mv`.
Every other move needs the approved map in Restructure on request.

## Placement order

Put a new file where the first of these answers:

1. A path a framework, tool or package manifest requires (Next.js `app/`, a package's
   `main`, a skill's `skills/<id>/SKILL.md`).
2. The project's recorded layout: the placement rules in its agent instructions file
   (see Recording the layout).
3. The nearest comparable existing file or folder: put the file beside what it most
   resembles, with the same naming.
4. The [example layouts](layouts.md), only when 1 to 3 are silent: there, group by module
   or domain, with layers only inside a domain.

Tests and docs follow the project's own convention, whether mirrored, colocated or flat.
Never force one on a project that uses another. Test discovery outranks mirroring.

Then register it. Search the project for the file name of the nearest comparable file.
Every manifest, package file list, export list or index that names that file must
also name the new one. Report the lists you changed, or "no list names it".

## File health, size caps, and reuse

- **One job per file.** Give each file one clear responsibility that a beginner or agent
  can read in one pass.
- **Check if it already exists first.** Before creating a UI component (button, dropdown,
  dialog, badge, header, card or input) or shared helper, inspect `components/`, `ui/`,
  `hooks/`, `data/`, `lib/`, `shared/` or the project's equivalent. Reuse or extend an
  existing piece instead of making a competing copy.
- **Advisory targets.** Use 300 lines for UI, 600 lines for backend or general code, and
  1,000 lines for tests. A project's recorded layout overrides these defaults. Ignore
  lockfiles, generated or minified files, snapshots, migrations, and data or JSON files.
- **Gradual convergence.** Never rewrite or move existing code unasked. Even when a request names a large file,
  if it already exceeds its target or the edit would cross it, do not add new functions,
  components or UI sections inline. Check for reusable pieces and existing domain or role folders first
  (such as `engine/<domain>/`, `components/`, `data/` or `lib/`) before creating a flat
  sibling. Put new logic in a small focused file and keep only minimal wiring (import,
  re-export or render call) in the large file. Smallest change never means growing an already-oversized file inline.
  At the end of the reply, note its line count and offer a separate follow-up split for
  user approval.
- **During planning.** Inspect touched file line counts and search for reusable components/helpers
  before finalizing the file list. Place new code in small focused files. Fold small safe extractions
  into the plan as explicit tasks, or propose a separate follow-up when structural debt is heavy.

## Hints, not rules

Some signs suggest a folder may help: several files that share a domain, or one folder
that mixes domains and keeps growing. Treat them as a prompt, not a trigger. Raise one
proposal at the end of the task and let the user decide. Do not move files on your own.
A folder with one file is fine when the ecosystem requires it.
In particular, a folder with around 15–20 or more files mixing distinct jobs, such as
screens, feature panels, shared UI primitives and data helpers, warrants one grouping
proposal at the end of the task. Do not move files silently.

## Project layout and Agent Harness audit (on request)

When the user asks to evaluate, audit or make the project compliant, or invokes
`/vibe-project-layout`, begin with read-only inspection. Inspect the tree, recorded layout
and test baseline. Rank oversized files against language targets or recorded caps, files
mixing multiple jobs, duplicated or competing components/helpers, and crowded mixed folders
or unclear boundaries.

Present a prioritized plan separating quick incremental wins, including safe extractions
and reuse consolidations, from larger moves. For moves, use the source-to-destination map
in Restructure on request and include any proposed `## Project layout` update. Wait for
user approval before editing or moving files.

## Restructure on request

Run this only when the user asks for it, or approves your proposal.

1. **Analyze.** Read the tree.
   Run the project's tests before any move and note what already fails.
   For every file you may move, measure what refers to it: imports, package manifests and
   file lists, test fixtures, build and export lists, docs and scripts.
2. **Write the source-to-destination map.** One line per move, with the references that
   break and how each is fixed. Mark anything unusual. End the map with the change to the
   recorded layout, or "recorded layout: no change".
3. **Get it approved.** Show the map to the user. Nothing moves before they approve it.
4. **Move.** Carry out the approved moves.
   Load and follow the `safe-refactor` skill when it is installed;
   otherwise make them yourself, one map line at a time. Installed means the skill is
   in your available skills list. In both cases move with `git mv`
   (plain `mv` outside a git repository, or for an untracked file) and fix every
   reference the map listed.
5. **Check.** Run the project's tests and any build or export check. Fix what the move
   broke, and nothing else.
6. **Summarize.** Report what moved, what changed in references, and the test result. The
   approved map is the move log.

Stop and ask when you meet a surprise: a file the map did not expect, a reference you
cannot fix mechanically, a failing test the baseline did not show and the move does
not explain. Report suspected dead files as findings; never delete them.

## Recording the layout

With the user's approval, write the project's placement rules into its existing agent
instructions file (`AGENTS.md`, or the file the project already uses), under a
`## Project layout` heading; reuse a layout section the file already has. If the project
has no agent instructions file, ask before creating one. Keep it to about ten lines that
say where new code, tests, scripts and docs go, which lists a new file must be added to,
and each path a tool pins. Record rules, never a file listing, because a listing ages.
The section may also record project-specific file-size caps when they differ from defaults.
When a restructure changes the layout, update those lines
in the same change (commit or pull request). When the project has no recorded layout
yet, offer once, at the end of the task, to record the layout you followed. If the
user declines, do not offer again in this session. The condition "no recorded layout"
means no `## Project layout` or other layout section in the agent instructions file.
