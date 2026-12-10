# Creative Tim as the structural foundation

## Intent

When a project explicitly turns on Creative Tim UI, agents should build every UI on
Creative Tim's structural foundation: spacing rhythm, type sizes, radius, component
anatomy, density, flow, motion and restraint. The project keeps its identity: colors,
fonts and themes stay its own, and a theme change may recolor everything. This works
for any stack that renders UI: React, server-rendered HTML and CSS from Python, or
anything else.

Creative Tim reaches projects only through Vibe Workflow at runtime. No project file
gains Creative Tim content, and Vibe Workflow stores no copy of Creative Tim's rules,
components or block lists, so nothing goes stale and nothing needs upkeep.

## Findings that shape it (2026-12-10)

- Creative Tim's site and registry sit behind a Cloudflare bot challenge. Every
  command-line client and OpenCode's in-app browser get an HTML 403, which both CLIs
  report as an authorization failure. Only a real browser passes. Agents cannot rely
  on Creative Tim's docs, registry or blocks.
- Creative Tim's base components are stock shadcn/ui, and its blocks compose them.
  shadcn's source and docs are reachable without a project or a key:
  `npx shadcn view @shadcn/<item>` and `npx shadcn docs <item>` work in an empty
  folder, and `ui.shadcn.com/docs/components/<base>/<item>.md` serves markdown.
  Their class strings spell out padding, gaps, radius, focus rings and enter/exit
  motion, so they read as a structural spec for any stack.
- `shadcn init` rewrites a project's theme, adds seven dependencies and, with an
  incomplete alias setup, wrote a file into a literal `@/` folder while reporting
  success. Installing is out of scope.
- Impeccable loads `DESIGN.md` at the start of every UI session. In Opus it records
  identity, named rules ("The Flat Selection Rule") and component behavior; its
  structural values are "typical observed values, not CSS custom properties", while
  its CSS uses 18 spacing values, 10–12px text and 9 radius values. Letting the
  whole file win would protect exactly what Creative Tim should replace.

## Approaches

- **Runtime layering with a split precedence (chosen).** Vibe Workflow's existing
  notes tell agents to take identity and named rules from `DESIGN.md` and structure
  from Creative Tim's skill plus shadcn source read as a spec, written in the
  project's own stack. No installs, no project files.
- **A Creative Tim section in each project's `DESIGN.md`.** Works (Same Voice did it
  by hand), but it is per-project upkeep the user does not want.
- **shadcn or Creative Tim installs.** React-only, rewrites the theme, and Creative
  Tim's registry is blocked.
- **Fetching Creative Tim's docs or using the user's browser.** Blocked, or too slow
  and fragile to depend on.

## Design

1. **Sources, all read live.**
   - The `creative-tim-ui` skill, installed in the checkout by onboarding as today:
     philosophy, scales and patterns.
   - shadcn source and docs as a read-only spec for anatomy, states and motion:
     the `.md` docs page first; `npx shadcn view @shadcn/<item>` or
     `npx shadcn docs <item>` only where running npm packages is allowed, since
     they download and run the latest shadcn package. Agents never run `shadcn init` or `shadcn add` for Creative
     Tim, never configure a registry, never call Creative Tim's registry and never
     handle an API key.
   - Creative Tim's blocks and extra components (chip, rating, stepper, timeline and
     others) are composed from those parts, never fetched.
2. **Precedence, by kind.**
   - Identity, led by the project: palette, font families, light and dark themes,
     brand marks. Creative Tim's own brand (its orange accent) never applies.
   - Named rules, led by the project: a deliberate rule or approved exception the
     project wrote down, such as Impeccable's "**The … Rule.**", wins over Creative
     Tim.
   - Structure, led by Creative Tim: spacing scale, type sizes, radius scale,
     component anatomy, density, states and motion. Plain recorded structural values
     in `DESIGN.md` or the code describe the current state and yield to it.
   - Agents map Creative Tim's semantic roles (primary, muted, border, destructive and
     so on) onto the project's tokens during the task and write the result in the
     project's stack.
3. **Lasting changes go through Impeccable.** When the work settles a lasting
   structural token, such as a spacing scale, Impeccable's normal flow records it in
   `DESIGN.md`, asking before it writes. The file never names Creative Tim.
4. **Delivery.** The existing Creative Tim context note, the post-load notes, and a
   new post-load note for `impeccable` carry points 1–3 when the project's choice is
   on. The Impeccable guidance Vibe Workflow appends today stops mentioning Creative
   Tim imports and registries.
5. **Review.** Before UI work is marked ready, the reviewer checks the implementer's
   Creative Tim load as today, and that the change keeps the project's identity and
   named rules and takes its structure from Creative Tim, naming one structural
   element it applied. Missing evidence stays unverified, as today.
6. **Onboarding.** Every project is asked, default off: "Use Creative Tim's design
   guidelines as the foundation for UI work? Your theme and tokens stay yours." The
   question does not mention shadcn. When the project already has UI, one line adds
   that existing screens change only when touched, and that a one-time foundation
   pass (Impeccable's layout and typeset across the UI, then a `DESIGN.md` refresh)
   can be requested as project work. Backend-only work never sees the guidance,
   because it fires only on UI work.

## Non-goals

- No Creative Tim content, block names or free/PRO lists in this repository or in
  any project.
- No package installs, `shadcn init`, registry configuration, PRO setup or
  Cloudflare workarounds.
- No automatic foundation pass or `DESIGN.md` edit by Vibe Workflow.
- No change for projects that leave Creative Tim off.

## Left to the builder

- Exact wording of each note and the onboarding lines, within the injected-note tests
  and the live injection check (`scripts/live_check.py --injection`).
- How onboarding decides the project "already has UI" for the one-line hint.
- Whether the post-load `impeccable` note reuses the context note text or a shorter
  form.
