# README Smart Router GIF Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `assets/router.gif` and rewrite the README's Smart Router section so it teaches levels, the pick, the plan balancer and self-improving feedback cards.

**Architecture:** A new HTML page in the existing diagram pipeline renders one state per URL hash; `build_gif.py` shoots each state and assembles the GIF. The README section embeds the GIF by its raw GitHub URL and adds four numbered beats plus a collapsed guardrails note.

**Tech Stack:** HTML/CSS/vanilla JS page, Python 3 build script, ImageMagick 7, the `impeccable` CLI (`shot`, `font-fetch`).

**Spec:** `docs/superpowers/specs/2026-11-30-readme-router-gif-design.md`

## Global Constraints

- No model names in the GIF or the new README text; plan names (Claude, ChatGPT, OpenCode Go) and levels only.
- House style copied from `docs/readme-diagram/workflow.html` and `partners.html`: same `:root` colors, Manrope, `zoom: 2`, 800 px CSS width, amber only for the moment that matters.
- README copy goes through the `impeccable` skill (AGENTS.md rule). Keep the section short.
- Claims must match `docs/development.md` ("Levels and reviews", "Feedback cards", "Steering", "Subscription usage balance").
- The GIF is not shipped: do not touch `package.json` `files` or `scripts/manifest.py`.
- Keep the README line the council test pins: "refresh(es) them in the background about weekly".
- No release.

## Review Focus

1. Balancer wording overstated (e.g. "cheapest", "saves money", "picks the plan with most left"): it only reorders near-equal picks that already clear the level, prefers the allowance that would reset unused unless that plan is low, and never lowers quality or spends. Task 1 Step 3 and Task 2 Step 2 check this wording against `docs/development.md:789-795`.
2. Feedback wording implying the user rates, or that one rating changes picks: the coordinator rates; nothing moves until cards from 3 sessions. Task 2 Step 2.
3. Text clipped or overflowing in a frame at 1600 px: Task 1 Step 4 inspects every frame PNG.
4. GIF alt text out of sync with the frames: Task 2 Step 2 writes the alt from the final `STATES`.
5. Raw GitHub URL 404 until merge: expected for `main` URLs; verify after merge, not before (Task 3).

---

### Task 1: The router GIF

**Files:**
- Create: `docs/readme-diagram/router.html`
- Modify: `docs/readme-diagram/build_gif.py:23-27` (`DIAGRAMS`), and its docstring line naming which GIFs crossfade
- Create: `assets/router.gif` (generated)

**Interfaces:**
- Produces: `assets/router.gif`, 1600 px wide, 5 states looping; `router.html#0`…`#4`.

- [ ] **Step 1: Fetch fonts (gitignored)**

Run: `impeccable font-fetch Manrope --out docs/readme-diagram/assets/fonts` (fall back to `~/.config/opencode/skills/impeccable/scripts/impeccable`).
Expected: `manrope-latin.woff2` and `manrope-latin-ext.woff2` exist; `git status` shows nothing new.

- [ ] **Step 2: Write `router.html`**

Layout: a chat row at top (same `.chat` as `partners.html`) holding the request "Review my staged changes for missing tests"; below it a row of four step chips (Level · Pick · Balance · Rate) where the current one is lit; below that one panel whose content changes per state. `STATES` array indexed by `location.hash`, one entry per frame, exactly:

1. Level: kind "Review", "Level 2", short reason (several files, risk is high).
2. Pick: "Strong model on your Claude plan", "Effort: high", "Reviewer from another lab".
3. Balance: two near-equal option rows (Claude plan, ChatGPT plan); the one whose allowance "resets unused soon" moves first; caption "Only reorders picks that already clear the level. Never spends."
4. Rate: "Your agent rates the work ★★★★☆", "Card saved on your machine". Amber on this frame (the self-improvement moment).
5. Next time: a second, similar request in the chat row, pick marked "Sharper for review work", caption "The more you use it, the better the picks for the work you do."

Pick a body height that fits the tallest state with no clipping; set `html, body { height }` to half the `DIAGRAMS` height.

- [ ] **Step 3: Check the frame copy against the docs**

Read `docs/development.md:336-367` and `:789-795`. Expected: every frame claim is stated there; no model names (`grep -iE "opus|sonnet|haiku|gpt|fable|terra|astra" docs/readme-diagram/router.html` prints nothing).

- [ ] **Step 4: Add the `router` entry and build**

`DIAGRAMS["router"] = (<2 × body height>, [hold per state, about 200-280 cs, longest on frames 4 and 5], 3, <2 × chat row block height, so the chat row cuts instantly>)`. Run `python3 -B docs/readme-diagram/build_gif.py router`.
Expected: exit 0; `magick identify assets/router.gif | head -1` shows `1600x<height>`; `ls -l assets/router.gif` under 500 KB. Shoot each state to the scratchpad with `impeccable shot` and read every PNG: no clipped or overlapping text, amber only on frame 4.

- [ ] **Step 5: Commit**

```bash
git add docs/readme-diagram/router.html docs/readme-diagram/build_gif.py assets/router.gif docs/superpowers/specs/2026-11-30-readme-router-gif-design.md docs/superpowers/plans/2026-11-30-readme-router-gif.md
git commit -m "docs: add the Smart Router README GIF"
```

### Task 2: The README Smart Router section

**Files:**
- Modify: `README.md:40-51` (Smart Router section), through `impeccable`

**Interfaces:**
- Consumes: `assets/router.gif` and its final `STATES` from Task 1.

- [ ] **Step 1: Load `impeccable`** and follow it for the copy edit.

- [ ] **Step 2: Rewrite the section**

Keep the heading and the bold tagline. Then: the GIF centered like `README.md:31-33` (`https://raw.githubusercontent.com/fcoouto/vibe-workflow/main/assets/router.gif`, `width="800"`, alt text describing all five frames); four numbered beats (Level, Pick, Balance, Rate) with the self-improvement message in beat 4 (your agent rates, not you); keep the example request and the two existing bullets (your named model wins; a suggestion is free, no extra AI call); then `<details><summary>Guardrails</summary>` with: a model can't rate itself; nothing changes until cards come from at least 3 sessions; one vote per session per model and kind of work; ratings stay on your machine and Smart Router never spends money.

- [ ] **Step 3: Validate and test**

Run the four commands in AGENTS.md.
Expected: `validate.py` passes; all Python and Node tests pass (the council README tests included); `package.py` succeeds and its pack list is unchanged.

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: explain how Smart Router picks and learns in the README"
```

### Task 3: Pull request

- [ ] Follow `vibe-pull-requests`: push, open a `[BLOCKED]` draft, wait for CI on the head, run the leftover sort, then mark `[READY]`. After merge, check that the raw `router.gif` URL loads. No release until the user asks.
