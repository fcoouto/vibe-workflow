# Creative Tim Structural Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a project turns on Creative Tim UI, agents take structure from Creative Tim (with shadcn source read as a spec) and identity from the project, through Vibe Workflow's runtime notes only.

**Architecture:** All behavior lives in the advisory notes in `src/skill-advice.js`: the skill-parameter context note, the post-load notes keyed by skill name, and the guidance appended to Impeccable. Onboarding question 7 changes wording only. No new modules, no project files, no installs.

**Tech Stack:** JavaScript ES modules (Node `node:test`), Python 3.11 standard library (`unittest`), markdown procedures.

**Spec:** [Creative Tim as the structural foundation](../specs/2026-12-10-creative-tim-structural-foundation-design.md)

**Tests:**
- Affected tier: `node --test <changed .test.js files>` and `python3 -B -m unittest discover -s tests/tooling -p '<file>' -t .`
- Full command: `python3 -B scripts/validate.py && python3 -B -m unittest discover -s tests -t . && node --test "tests/**/*.test.js"`
- Full gate runs: `ci test` (the four `test (<os>, Python <version>)` jobs in `.github/workflows/check.yml`), on the draft pull request.
- Expected full-run duration: unknown. No per-test timeout stops a hung test in either runner.

## Global Constraints

- No Creative Tim content, block names or free/PRO lists in this repository or in any project.
- Agents never run `shadcn init` or `shadcn add` for Creative Tim, never configure a registry, never call Creative Tim's registry and never handle an API key.
- Every note constant stays a concatenation of double-quoted string literals: `scripts/live_check.py` `note_texts` parses `CREATIVE_TIM_CONTEXT` that way.
- `CREATIVE_TIM_FOUNDATION` and `CREATIVE_TIM_REVIEW` start with `vibe-workflow:`. `CREATIVE_TIM_CONTEXT` starts with `Vibe Workflow:` and is used both in the skill parameter and, unchanged, as the `brainstorming` and `writing-plans` post-load note (as today).
- General, non-Creative-Tim registry guidance in the Impeccable guidance stays (it applies to every project); only the sentence that names Creative Tim goes. This is how the spec's "stops mentioning Creative Tim imports and registries" is read.
- Projects with Creative Tim off get no Creative Tim text anywhere.
- `README.md` changes only through the `impeccable` skill (AGENTS.md).
- Changing an injected note requires `python3 -B scripts/live_check.py --injection` afterwards (AGENTS.md pre-authorizes it).

## Review Focus

1. Creative Tim off, or its setting unreadable or throwing: loading `creative-tim-ui` or `impeccable` adds no Creative Tim note and never throws. Test in Task 1.
2. A prefixed skill name (`superpowers:impeccable`, `skills/creative-tim-ui`) gets the same note as the bare name. Test in Task 1.
3. The longer context note must still be quoted verbatim by every recorded model; a note too long to quote fails the live check. Task 1 keeps `CREATIVE_TIM_CONTEXT` at or under 600 characters (test) and Task 4 runs the live check.
4. No Creative Tim note may read as permission to install: each one names the forbidden commands. Test in Task 1.
5. Onboarding question 7 must not mention shadcn and must still offer the skill install. Test in Task 2.

---

### Task 1: Runtime notes

**Files:**
- Modify: `src/skill-advice.js:9-41` (Impeccable guidance, `CREATIVE_TIM_CONTEXT`), `src/skill-advice.js:165-176` (`CREATIVE_TIM_REVIEW`, `CREATIVE_TIM_NOTES`)
- Test: `tests/plugin/skill-advice.test.js`, `tests/plugin/plugin.test.js:79-150`, `tests/plugin/pr-hook.test.js`, `tests/tooling/test_live_check.py:406`

**Interfaces:**
- Consumes: `createSkillAdvisor({ creativeTimOn })` and `noteFrontendSkills(event, creativeTimOn)`, unchanged signatures.
- Produces: new constant `CREATIVE_TIM_FOUNDATION` (string, not exported); `CREATIVE_TIM_NOTES` gains keys `"creative-tim-ui"` and `"impeccable"`.

- [ ] **Step 1: Write the failing tests** in `tests/plugin/skill-advice.test.js`, replacing the test "Creative Tim opt-in reaches the UI implementer's brief and readiness review":

```js
test("Creative Tim opt-in sets the structural foundation and its readiness review", async () => {
  const { skillNote } = advisor(on, { creativeTimOn: async () => true })
  for (const skill of ["brainstorming", "writing-plans"]) {
    const note = await skillNote(skill)
    assert.match(note, /Vibe Workflow: This project uses Creative Tim as its UI foundation\. Load creative-tim-ui before/)
    assert.match(note, /Install nothing and configure no registry for it\./)
  }
  assert.match(await skillNote("subagent-driven-development"), /each UI implementer.*creative-tim-ui.*structural element/is)
  for (const skill of ["creative-tim-ui", "impeccable", "superpowers:impeccable", "skills/creative-tim-ui"]) {
    const note = await skillNote(skill)
    assert.match(note, /^vibe-workflow: /)
    assert.match(note, /Identity comes from the project.*DESIGN\.md.*named rules/s)
    assert.match(note, /Structure comes from Creative Tim.*spacing.*motion/s)
    assert.match(note, /npx shadcn view @shadcn\/<item>.*npx shadcn docs <item>/s)
    assert.match(note, /never run shadcn init or add.*registry.*API key/s)
    assert.match(note, /orange accent, never applies/)
    assert.match(note, /or its \.md docs page/)
    assert.match(note, /Compose Creative Tim blocks from those parts, map its semantic roles/)
    assert.match(note, /record it in DESIGN\.md through Impeccable's flow, asking first, without naming Creative Tim\.$/)
  }
  for (const skill of ["requesting-code-review", "finishing-a-development-branch", "vibe-pull-requests"]) {
    assert.match(await skillNote(skill), /creative-tim-ui.*implementing session.*identity.*structure.*unverified/is)
  }
})

test("Creative Tim off, unreadable or failing adds no Creative Tim note to any skill", async () => {
  for (const creativeTimOn of [async () => false, async () => { throw new Error("boom") }, async () => null]) {
    const { skillNote } = advisor(on, { creativeTimOn })
    assert.equal(await skillNote("creative-tim-ui"), null)
    assert.equal(await skillNote("impeccable"), null)
    for (const skill of ["brainstorming", "finishing-a-development-branch"]) {
      assert.doesNotMatch((await skillNote(skill)) ?? "", /Creative Tim|creative-tim-ui|shadcn/)
    }
  }
})
```

In `tests/plugin/plugin.test.js`, in the test at line 79, replace `assert.match(design.content, /components\.json/)` with `assert.doesNotMatch(design.content, /Creative Tim/)` and `assert.match(design.content, /Reuse local components first/)`. In the test at line 130, after `await save(true)` and the two context calls, add:

```js
const context = id.description.split("\n\n").find((part) => part.startsWith("Vibe Workflow: This project uses Creative Tim"))
assert.ok(context, "Creative Tim context paragraph")
assert.ok(context.length <= 600, `${context.length} characters`)
assert.match(context, /DESIGN\.md.*identity.*Creative Tim leads structure/s)
assert.match(context, /Install nothing and configure no registry for it\.$/)
```

In `tests/plugin/pr-hook.test.js`, add a test "a Creative Tim or Impeccable load gets the foundation note only when main turns Creative Tim on". Use `fixture(t, { settings: '{"version":1,"features":[{"creative_tim_ui":{"enabled":true}}]}' })` (a string is written as the whole settings file), call `execute.after` with `{ tool: "skill", status: "completed", sessionID: "ses_1", input: { id }, result: { content: [{ type: "text", text: "skill" }] } }` for `id` in `"creative-tim-ui"` and `"impeccable"`, and assert `result.content[1].text` matches `/^\n\nvibe-workflow: This project uses Creative Tim as its UI foundation\./`. With settings `'{"version":1,"features":[{"creative_tim_ui":{"enabled":false}}]}'`, assert `result.content` has length 1.

In `tests/tooling/test_live_check.py`, next to line 406, add a test asserting `live_check.note_texts(index, frontend)[3]` starts with `"Vibe Workflow: This project uses Creative Tim as its UI foundation."` and ends with `"Install nothing and configure no registry for it."` (guards a constant whose concatenation `note_texts` would truncate).

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test tests/plugin/skill-advice.test.js tests/plugin/plugin.test.js tests/plugin/pr-hook.test.js && python3 -B -m unittest discover -s tests/tooling -p 'test_live_check.py' -t .`
Expected: FAIL on the foundation note, the review wording, the Impeccable guidance, the context paragraph, the hook test and the note-boundary test.

- [ ] **Step 3: Implement the notes in `src/skill-advice.js`**

Impeccable guidance content (line 15-17): drop "In the target app, use components.json only to identify approved registries, not to infer the project's Creative Tim policy." and change "Inspect any selected free item" to "Inspect any selected registry item". Keep the rest.

`CREATIVE_TIM_CONTEXT` (exact copy, double-quoted literals):

```text
Vibe Workflow: This project uses Creative Tim as its UI foundation. Load creative-tim-ui before designing or editing any UI/UX; an attachment resolved in this session also counts. The project's DESIGN.md and tokens lead identity (colors, fonts, themes) and its named rules; Creative Tim leads structure (spacing, type sizes, radius, anatomy, density, motion). If it is not attached and cannot be loaded with this agent's permissions and advertised skills, pause UI work and ask for local setup or an explicit exception. Install nothing and configure no registry for it.
```

New `CREATIVE_TIM_FOUNDATION` (exact copy):

```text
vibe-workflow: This project uses Creative Tim as its UI foundation. Identity comes from the project: its DESIGN.md and tokens set colors, fonts and themes, and its named rules (such as "The ... Rule.") and approved exceptions win; Creative Tim's own brand, such as its orange accent, never applies. Structure comes from Creative Tim: spacing scale, type sizes, radius scale, component anatomy, density, states and motion; plain recorded structural values in DESIGN.md or the code describe the current state and yield to it. For exact anatomy, states and motion, read shadcn source as a spec with `npx shadcn view @shadcn/<item>` or `npx shadcn docs <item>`, or its .md docs page; never run shadcn init or add for Creative Tim, configure a registry, call Creative Tim's registry or handle an API key. Compose Creative Tim blocks from those parts, map its semantic roles (primary, muted, border, destructive) onto the project's tokens, and write the result in the project's own stack. When the work settles a lasting structural token, record it in DESIGN.md through Impeccable's flow, asking first, without naming Creative Tim.
```

`CREATIVE_TIM_REVIEW` second sentence becomes: "Confirm the change keeps the project's identity and named rules and takes its structure from Creative Tim; name one structural element it applied and any approved exception." The other sentences stay.

`CREATIVE_TIM_NOTES`: add `"creative-tim-ui": CREATIVE_TIM_FOUNDATION` and `impeccable: CREATIVE_TIM_FOUNDATION`; in the `subagent-driven-development` entry replace "one applied pattern" with "one structural element it applied".

- [ ] **Step 4: Run the affected tests to verify they pass**

Run: `node --test tests/plugin/skill-advice.test.js tests/plugin/plugin.test.js tests/plugin/pr-hook.test.js tests/plugin/onboarding.test.js && python3 -B -m unittest discover -s tests/tooling -p 'test_live_check.py' -t .`
Expected: PASS (`pr-hook.test.js` covers the `advice.js` skill hook; `onboarding.test.js:265-291` covers `noteFrontendSkills` in linked worktrees; the new context note is 569 characters).

- [ ] **Step 5: Commit**

```bash
git add src/skill-advice.js tests/plugin/skill-advice.test.js tests/plugin/plugin.test.js tests/plugin/pr-hook.test.js tests/tooling/test_live_check.py
git commit -m "feat: make Creative Tim the structural foundation in runtime notes"
```

### Task 2: Onboarding question 7

**Files:**
- Modify: `skills/vibe-onboard-project/references/procedure.md:96-107`
- Test: `tests/plugin/onboarding.test.js:410-432`

**Interfaces:**
- Consumes: nothing from Task 1.
- Produces: nothing later tasks use.

- [ ] **Step 1: Write the failing test.** In "every onboarding question has the same control-shaped form", inside the `if (field("Header") === "Creative Tim UI")` branch, add:

```js
assert.equal(field("Question"), "Use Creative Tim's design guidelines as the foundation for UI work in this project?")
assert.match(field("Context"), /theme and tokens stay yours/)
assert.doesNotMatch(block, /shadcn/i)
assert.match(block, /^- When the project already has UI.*Existing screens change only when touched.*foundation pass/m)
assert.match(block, /^- When saved off, label the first choice Leave it out \(Current, Default\)\.$/m)
assert.doesNotMatch(block, /require Creative Tim patterns|requiring Creative Tim patterns|project requirement/i)
```

- [ ] **Step 2: Run it to verify it fails**

Run: `node --test tests/plugin/onboarding.test.js`
Expected: FAIL on the Question field.

- [ ] **Step 3: Rewrite question 7 in `procedure.md`.** Question: the exact string above. Context: "Agents build UI on Creative Tim's structure (spacing, type sizes, radius, component anatomy, motion) and keep this project's DESIGN.md for identity: your theme and tokens stay yours. Setup installs only the skill." Choices keep their labels and the "install … if missing" wording; the descriptions become exactly:
  - Leave it out (Default) — Do not use Creative Tim's foundation.
  - Turn it on — Build UI on Creative Tim's foundation and install the skill in this checkout if missing.
  - (saved on) Keep it on (Current) — Keep building UI on Creative Tim's foundation and install the skill in this checkout if missing.
  - (saved on) Leave it out (Default) — Stop using Creative Tim's foundation.

Keep the existing "- When saved off, …" line. Insert, after it, a new line: "- When the project already has UI (HTML, template, CSS or frontend source files outside dependency folders), add to Context: Existing screens change only when touched; ask for a one-time foundation pass (Impeccable's layout and typeset across the UI, then a DESIGN.md refresh) as project work." Leave the step 11 report lines unchanged.

- [ ] **Step 4: Run the affected tests to verify they pass**

Run: `node --test tests/plugin/onboarding.test.js tests/skills/workspace-skill.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add skills/vibe-onboard-project/references/procedure.md tests/plugin/onboarding.test.js
git commit -m "feat: ask about Creative Tim as a design foundation"
```

### Task 3: Documentation

**Files:**
- Modify: `docs/development.md:1009-1028`, `README.md:207-209`
- Test: none beyond validation

**Interfaces:**
- Consumes: the behavior from Tasks 1 and 2.

- [ ] **Step 1: Add one paragraph to `docs/development.md`** after line 1028: Creative Tim on means runtime notes only (context note, post-load notes for `creative-tim-ui`, `impeccable`, planning, SDD and readiness review); project identity and named rules lead, Creative Tim leads structure; shadcn source is read with `shadcn view`/`docs` as a spec; no installs, registries, Creative Tim registry calls or keys; the Cloudflare finding of 2026-12-10 is why Creative Tim's registry is never called.

- [ ] **Step 2: Update the README line through the `impeccable` skill.** Load `impeccable`, then change the Creative Tim sentence to say that opting in uses Creative Tim's design guidelines as the foundation for the project's UI while its theme and tokens stay its own. Keep the default and the link.

- [ ] **Step 3: Validate**

Run: `python3 -B scripts/validate.py`
Expected: exit 0.

- [ ] **Step 4: Commit**

```bash
git add docs/development.md README.md
git commit -m "docs: describe Creative Tim as a runtime structural foundation"
```

### Task 4: Live injection check

**Files:** none changed unless the check replaces a retired model in `tests/tooling/opencode-verified.json`.

- [ ] **Step 1: Run the live injection check**

Run: `python3 -B scripts/live_check.py --injection`
Expected: every recorded model passes with all four notes quoted. If it fails, stop and tell the user (AGENTS.md); do not edit notes to force a pass.

- [ ] **Step 2: Commit any record change it made**

Run: `git status --short tests/tooling/opencode-verified.json`; if changed, `git add` it and commit "test: refresh verified injection models".

- [ ] **Step 3: Run the affected tier**

Run: `python3 -B -m unittest discover -s tests/tooling -p 'test_live_check.py' -t . && python3 -B -m unittest discover -s tests/tooling -p 'test_opencode_version.py' -t .`
Expected: PASS
