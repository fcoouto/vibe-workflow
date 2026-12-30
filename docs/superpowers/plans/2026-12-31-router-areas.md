# Router Areas, Per-Job Ratings and Image Needs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ratings from unattended programs count, ratings can be kept per area of work, and a request can ask for models that read images.

**Architecture:** Ratings with an area go to a file of their own in the same format, beside the general one, so an older plugin version never reads (and replaces) a store it does not understand. The area travels from the request through the stored pick to the card. Image support is filtered from the host's own model list, before the selector runs.

**Tech Stack:** JavaScript ES modules, Python 3.11+ standard library.

**Spec:** the user approved the design in chat on 2026-12-31; it is recorded in "Design" below.

## Design

1. **Every program job counts.** A rating with no confirmed session used one shared session, `headless`, so a program
   could hold one rating per model and kind of work, and never reached the three sessions a rating needs. The session of
   such a card is now the pick itself. A pick is still rated once and is removed afterwards.
2. **`area`, optional.** Coding agents choose from `frontend`, `backend`, `data` and `infra`. A program may use any name
   that matches `^[a-z][a-z0-9-]{0,31}$`, such as `landing-page-build`.
   - A card with a coding area is recorded in the general store and in the area's store. A pick for it uses the area's
     ratings once they come from three sessions, and the general ones until then.
   - A card with a program's own area is recorded in that area only, and a pick for it never uses general ratings:
     coding skill says little about unrelated work.
   - A request with no area works as before.
3. **`needs_images: true`, optional.** Only models whose host entry lists `image` as an input are offered.

Out of scope: how a rating changes the order. A second pull request compares models with others that do the same work.

## Global Constraints

- `router-feedback.json` keeps its exact format and content rules: version 0.30.1 must still read it.
- Feedback never breaks a pick: any read problem means no adjustment.
- No project or product name of a user appears in code, tests or docs.
- Ratings stay on the machine.
- README changes go through the `impeccable` skill.

## Execution Strategy

One stream with `superpowers:executing-plans`: every task edits the same request path, so nothing useful overlaps.

- Affected tier: `python3 -B -m unittest tests.runtime.test_feedback tests.runtime.test_selector tests.runtime.test_headless -v` and `node --test --test-timeout=120000 tests/plugin/headless-rpc.test.js tests/plugin/plugin.test.js tests/plugin/rating-reminder.test.js`
- Full gate: `ci test (ubuntu-latest, Python 3.11)`, `test (ubuntu-latest, Python 3.x)`; the Node suite has a per-test timeout.

## Review Focus

- An area name with a slash, a dot or upper case: refused before any file path is built.
- An area store that is damaged: the pick falls back, and the general store is untouched.
- A coding-area card whose general vote exists already: the area still records it.
- A model whose host entry has no `capabilities.input`: left out when images are needed.
- A pick stored by 0.30.1, without an area: still rateable.

---

### Task 1: One vote per program pick

**Files:** Modify `src/headless-rpc.js`; Test `tests/plugin/headless-rpc.test.js`

- [ ] Replace the `already_rated` test: two picks of one model rated with no session both answer `recorded`, and their cards carry `hash("headless/<pick_id>")`, two different values. A second rating of one pick stays `unknown_pick`.
- [ ] Run it: it fails with `already_rated`.
- [ ] Use `hashOf(`${BUCKET}/${pickID}`)` as the card's session when none is confirmed.
- [ ] Run the affected tier, commit.

### Task 2: Area stores in the selector

**Files:** Modify `runtime/selection/routing.py`, `runtime/selection/feedback.py`, `runtime/selection/selector.py`; Test `tests/runtime/test_feedback.py`, `tests/runtime/test_selector.py`

**Interfaces — Produces:** `routing.CODING_AREAS = ('frontend', 'backend', 'data', 'infra')`; `routing.area_ok(value) -> bool`; `feedback.load(state_dir, area=None)`; a card may hold `area`; the select request may hold `area`.

- [ ] Tests: `area='frontend'` writes both files and `area='page-build'` only `router-feedback.page-build.json`; an invalid area is refused as `invalid` and writes nothing; three area sessions decide the pick, two fall back to general for `frontend` and to no adjustment for `page-build`; a request with a bad area answers `invalid_request`.
- [ ] Run them: they fail.
- [ ] Implement. The lock of an area store is its own (`.feedback.<area>.lock`).
- [ ] Run the affected tier, commit.

### Task 3: Area and image needs in the plugin

**Files:** Modify `index.js`, `src/headless-rpc.js`, `src/rating-reminder.js`, `skills/smart-router/SKILL.md`; Test `tests/plugin/plugin.test.js`, `tests/plugin/headless-rpc.test.js`, `tests/plugin/rating-reminder.test.js`

**Interfaces — Consumes:** Task 2's request and card fields. **Produces:** `area` and `needs_images` on `smart_router_select`; `models({ images })`.

- [ ] Tests: the tool's schema lists the four coding areas and the headless schema accepts `page-build` but not `Page/Build`; a rated pick's card carries its area, also after a reload from storage; `needs_images` leaves out a text-only model and one with no `capabilities.input`, and is not sent to the selector; one session may rate a model once per area.
- [ ] Run them: they fail.
- [ ] Implement, with one line of tool description per field.
- [ ] Run the affected tier, commit.

### Task 4: Documentation

**Files:** Modify `docs/development.md` (feedback cards, headless picks and ratings), `skills/smart-router/SKILL.md`

- [ ] Describe areas, their files, the fallback rule, the session of a program's card and `needs_images`. Run `python3 -B scripts/validate.py`, commit.
