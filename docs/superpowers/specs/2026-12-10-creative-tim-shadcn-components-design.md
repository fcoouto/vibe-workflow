# Creative Tim with live shadcn components

## Intent

When a project explicitly turns on Creative Tim UI, agents should design with
Creative Tim's rules and build with current, accurate components, docs and
examples. Vibe Workflow must not copy Creative Tim content or keep a list of its
blocks, so nothing goes stale and nothing needs upkeep.

## Findings that shape it (2026-12-10)

- Creative Tim's site and registry (`/ui/r/*.json`) sit behind a Cloudflare bot
  challenge. Every command-line client gets an HTML 403: curl, the shadcn CLI,
  Creative Tim's own CLI, shadcn's registry index (`@creative-tim` listed as
  unavailable) and OpenCode's in-app browser. Both CLIs report it as an
  authorization failure, so it looks like a PRO block. Only a real browser
  passes; there, free items return 200 JSON and PRO items return a JSON 401.
- Creative Tim's free base components are stock shadcn/ui: its registry says so,
  and its `badge` matches shadcn's. Its blocks and a few extra components
  (chip, rating, stepper, timeline and others) are compositions of them.
- shadcn's official registry and docs are reachable without a key:
  `shadcn search @shadcn`, `shadcn view @shadcn/<item>`, `shadcn docs <item>`,
  and `ui.shadcn.com/docs/components/<base>/<item>.md`.

## Approaches

- **Three layers (chosen).** Creative Tim's skill for rules, shadcn's official
  CLI for components, docs and examples, and agents compose Creative Tim blocks
  from those components. Live, free, nothing to maintain.
- **Creative Tim registry through shadcn tooling.** Blocked by Cloudflare for
  every CLI, and failures read as PRO.
- **Live Creative Tim docs or the user's Chrome.** Blocked, or too slow and
  fragile to depend on.
- **A copy or dated list inside Vibe Workflow.** Ruled out: it goes stale.

## Design

1. **Rules: unchanged.** Onboarding keeps installing `creative-tim-ui` into the
   checkout from Creative Tim's repository, and agents keep loading it before UI
   work. Review keeps requiring the implementer's load and a named pattern.
2. **Components: shadcn's official registry.** The injected Creative Tim note
   adds:
   - Use `shadcn search @shadcn`, `shadcn view @shadcn/<item>` and
     `shadcn docs <item>` (and the `.md` docs page it links) for component APIs,
     examples and source. These only read and need no approval.
   - The project's opt-in allows `shadcn add @shadcn/<item>`, one item at a
     time, in a checkout that already has `components.json`. Agents report the
     files and dependencies it changed.
   - `shadcn init`, registry configuration, bulk imports and any API key stay
     outside the opt-in: never for keys and registries; `init` only with the
     user's explicit approval.
3. **Creative Tim blocks and extra components: composed, never fetched.**
   Agents build them from shadcn components under the skill's rules. Agents do
   not call Creative Tim's registry. If the user supplies a Creative Tim block,
   agents adapt it like any other code.
4. **Precedence.** Project tokens and existing components, then the skill's
   rules, then example code. Examples give structure only: replace raw colors,
   arbitrary values and inline styles with the project's tokens and the rules.
5. **Onboarding gate.** Question 7 is offered only when the project has a React
   and Tailwind frontend: a `components.json`, or `react` and `tailwindcss` in a
   `package.json` at the root or in a frontend folder below it (outside
   `node_modules`). Otherwise onboarding says in one line why it skipped the
   question. A project already saved on keeps its choice and is told the
   frontend was not detected (my call: an explicit choice is not silently
   removed).

## Non-goals

- No Creative Tim content, block names or free/PRO lists in this repository.
- No Creative Tim registry calls, PRO setup or Cloudflare workarounds.
- No shadcn MCP server: agents already have a shell, and the CLI covers it.
- No change for projects that leave Creative Tim off.

## Left to the builder

- Where frontend detection runs (the `creative_tim_ui` preview result is the
  likely home, so it is tested) and how deep it searches.
- Which shadcn version agents call: the project's installed `shadcn` when
  present, otherwise `shadcn@latest` (my call; a pin would need upkeep).
- Exact wording of the note, the onboarding question context and the skipped
  line, within the injected-note tests and live injection check.
