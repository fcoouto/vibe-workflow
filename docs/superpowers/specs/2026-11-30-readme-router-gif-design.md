# README Smart Router section and GIF

Short design, approved in chat on 2026-11-30.

## Intent

The README's Smart Router section is three lines today and doesn't say how a pick is made or that picks get
better with use. Visitors should see, in one short animation and a few lines, the levels, the pick, the plan
usage balancer and the feedback cards. The key message: the coordinator, not the user, rates each pick, so the
more you use vibe-workflow, the sharper the picks get for the kinds of work you do. Ships in the same release
as the rating reminder (#427).

## Goals

- `assets/router.gif`, built by the existing pipeline: a new `docs/readme-diagram/router.html` page with a
  `STATES` list, and a `router` entry in `DIAGRAMS` in `docs/readme-diagram/build_gif.py`. Same house style
  as `workflow.gif` (Manrope, dark panel, amber accent, 800 px wide, rounded corners).
- Five frames:
  1. "Review my staged changes for missing tests" → Level 2 · review
  2. Pick: strong model on your plan · effort high · reviewer from another lab
  3. Balance: two equal options → the plan whose allowance resets unused goes first
  4. Done: the coordinator rates the work ★★★★☆ → card saved locally
  5. Next review → sharper pick for this kind of work
- README Smart Router section: the GIF with full alt text, then four numbered beats (level, pick, balance,
  rate), keeping the existing "name a model yourself, and your choice wins" and "a suggestion is free" lines.
- A collapsed "Guardrails" `<details>`: a model can't rate itself; nothing changes until cards come from at
  least 3 sessions; one vote per session per model and kind of work; ratings stay on your machine and Smart
  Router never spends money.
- README copy goes through the `impeccable` skill.

## Non-goals

- Model names in the GIF (they go stale); plan names and levels only.
- Changing Smart Router behavior, docs/development.md or the npm package contents.
- Cutting a release.

## Constraints

- npm doesn't render Mermaid, so the diagram is a GIF referenced by its raw GitHub URL, like `workflow.gif`.
- Every claim must match the code: the balancer only reorders near-equal candidates after the level bar and
  reviewer independence, prefers the allowance that would reset unused unless that plan is low, and never
  lowers quality or spends (`runtime/selector.py`); feedback facts as in `docs/development.md`.

## Approaches

1. GIF from the existing HTML pipeline (picked): matches the other README visuals and renders on GitHub and npm.
2. Mermaid diagram: npm doesn't render it.
3. Static PNG: can't show the before-and-after of a pick getting sharper.

## Left to the builder

Exact frame layout, hold times, whether frames crossfade, exact README wording within impeccable's review.
