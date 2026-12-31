<p align="center">
  <img src="https://raw.githubusercontent.com/fcoouto/vibe-workflow/main/assets/logo.png" width="88" alt="Vibe Workflow logo" />
</p>

<h1 align="center">Vibe Workflow</h1>

<p align="center">
  <strong>The right model at every step, from plan to merge.</strong><br />
  Model picks, second opinions, security checks, and live task progress for your coding agent.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@fcoouto/vibe-workflow"><img src="https://img.shields.io/npm/v/@fcoouto/vibe-workflow?style=flat-square&amp;color=b9efcb&amp;labelColor=27352d" alt="npm version" /></a>
  <a href="https://github.com/fcoouto/vibe-workflow/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/fcoouto/vibe-workflow/check.yml?branch=main&amp;style=flat-square&amp;label=checks&amp;labelColor=27352d" alt="Checks status" /></a>
  <a href="#getting-started"><img src="https://img.shields.io/badge/OpenCode-V2-b9efcb?style=flat-square&amp;labelColor=27352d" alt="Requires OpenCode V2" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-b9efcb?style=flat-square&amp;labelColor=27352d" alt="MIT license" /></a>
  <a href="#support-development"><img src="https://img.shields.io/badge/Tip%20jar-b9efcb?style=flat-square&amp;logo=githubsponsors&amp;logoColor=27352d" alt="Tip jar" /></a>
</p>

<p align="center">
  <a href="#getting-started">Get started</a> &middot;
  <a href="#smart-router">Smart Router</a> &middot;
  <a href="#ask-the-council">Council</a> &middot;
  <a href="#title-sync">Title Sync</a> &middot;
  <a href="#independent-review">Independent Review</a> &middot;
  <a href="#security-review">Security Review</a> &middot;
  <a href="#cleanup">Cleanup</a> &middot;
  <a href="#works-with">Works with</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/fcoouto/vibe-workflow/main/assets/workflow.gif" width="800" alt="A chat titled “CSV export” moves through four stages. Plan: your agent drafts the plan, an independent reviewer checks it, the Council can give a second opinion, and the title shows WAITING until you approve. Build: Smart Router and Project Layout guide the work as the progress bar fills. Review: an independent reviewer and Security Review check the work, a pull request opens, and the title shows WAITING until you merge, unless you let agents merge it. Done: Cleanup tidies up and the bar is full." />
</p>

<p align="center">
  One task, from plan to delivery. The <strong>amber</strong> moments need you.<br />
  You always approve the plan. Merging can be left to your agents.
</p>

## Smart Router

**The right model for each task.**

A typo fix and a database migration don’t need the same model. When your agent
hands off a task, Smart Router suggests a model and effort level from the
Claude, ChatGPT, Google AI, Antigravity, or OpenCode Go plan you already have.

> Ask a subagent to review my staged changes for missing tests.

<p align="center">
  <img src="https://raw.githubusercontent.com/fcoouto/vibe-workflow/main/assets/router.gif" width="800" alt="Example level 2 review: Google AI Plan is paused at its quota limit. Antigravity has 75% left and resets in 1 hour, ChatGPT 60% in 4 hours, OpenCode Go 35% in 2 hours and Claude 8% in 3 hours. Antigravity edges out ChatGPT because its quota resets sooner. The agent saves a four-star rating locally. Ratings from three sessions help rank models for similar reviews." />
</p>

1. **Level.** Smart Router sizes the task. Reviews start at level 2; more
   files, a vaguer ask or a riskier change can raise it.
2. **Pick.** It suggests a model strong enough for that level, or the strongest
   you have when none is. A reviewer comes from a different lab than the code’s
   author when one qualifies at a similar price, and never the author model.
3. **Balance.** When models meet the level and are close in price, Smart Router
   can favor a plan whose quota would reset unused. In this example, Antigravity
   moves ahead of ChatGPT because its quota resets three hours sooner.
4. **Rate.** When the subagent finishes, your agent rates its work, so you don’t have to.
   Once ratings come from 3 sessions, they tune later picks for similar work.
   The more you use vibe-workflow, the more its picks fit the work you do.

- Name a model yourself, and your choice wins.
- Getting a suggestion is free. It makes no extra AI call.
- **Unattended use.** A background worker can ask for picks with no chat open.
  It stays off until a private file in that account turns it on. Picks from pay-per-use
  providers are a separate opt-in, and a paid pick is still only a suggestion.
  [How to turn it on](https://github.com/fcoouto/vibe-workflow/blob/main/docs/development.md#headless-select-what-is-known)

**Antigravity (AGY) models run through `opencode-agy-client`.** Install
`opencode-agy-client` and sign in with Google through `/connect`. Smart Router
can then suggest AGY models, and an AGY session can also lead work and ask
Smart Router for subagent picks. Only Google subscription sign-ins are used.

<details>
<summary><strong>Guardrails</strong></summary>

- A model never rates its own work.
- Nothing changes until ratings come from at least 3 sessions.
- Each session gets one vote per model, kind of work and area.
- Smart Router keeps ratings on your machine and sends them nowhere.
- Smart Router never spends money. It only suggests.

</details>

## Ask the Council

**A second opinion before you commit.**

> /vibe-council review the rollback plan for this migration

Three AI models read your plan on their own, from different companies when
possible. You see where they agree and where they don’t. In
[one real review](https://github.com/fcoouto/vibe-workflow/blob/main/docs/vibe-workflow/council-sessions/2026-11-23_cost-quality-balance/result.md#votes),
the three votes were *defer*, *change*, and *keep*.

- The final call is always yours.
- Ask for one to five reviewers, or pick them yourself.
- Each review is saved with your project, in
  `docs/vibe-workflow/council-sessions/<date>_<title>/`.

## Title Sync

**See which chat needs you, right from your chat list.**

Say you ask for a CSV export. Once the agent starts planning, the chat’s title
follows the work:

| In your chat list | What it means |
| --- | --- |
| `⚫︎⚪︎⚪︎⚪︎⚪︎ CSV export` | The agent is planning. |
| `⚫︎⚪︎⚪︎⚪︎⚪︎ WAITING · CSV export` | The plan is ready for your OK. |
| `⚫︎⚫︎⚫︎⚪︎⚪︎ CSV export` | About half the planned files have changed. |
| `⚫︎⚫︎⚫︎⚫︎⚪︎ WAITING · CSV export` | The pull request is ready for you to merge. |
| `⚫︎⚫︎⚫︎⚫︎⚫︎ CSV export` | Delivered and cleaned up. |

- `WAITING` appears whenever the agent stops and waits for you.
- The circles keep filling in during long tasks.
- Delete the circles from a title to stop updates for that chat.

## Independent Review

**A fresh pair of eyes on the steps that matter.**

When a design, a plan, or a risky change is ready, your agent asks a fresh
reviewer to check it. With Smart Router on, that reviewer comes from a different
AI company when one is available at a similar price. It is never the author
model, so the work isn’t just checked by its own author.

- The effort matches the stakes. Money, passwords, or live users get the
  strongest reviewer. Small, easy-to-undo changes get a light check, or none.
- It happens on its own once your project is set up.
- You only hear about what needs your decision.

## Security Review

**A security check sized to each change.**

Turn it on during setup, and your agent checks every change for security
problems before it ships. A text change gets a quick note. A change to sign-in,
passwords, or dependencies gets its own reviewer. The result appears in the pull
request.

Turning it on installs four [Trail of Bits](https://github.com/trailofbits/skills)
skills in the project checkout. Leave it off, and there are no security reminders.

Want a full check of your whole project? Ask anytime, even with it off:

> /vibe-security-review

- It finds problems and never changes your code.
- Reports are saved privately and never committed.
- A clean report helps, but it isn’t a guarantee.

## Cleanup

**Finished work tidies up after itself.**

Turn it on during setup. Each task gets its own working folder. Once its pull
request is merged, that folder and its branch are removed for you. So are older
finished folders you forgot about, unless they still hold files you might need.

- Throwaway files, like downloaded packages and caches, are deleted.
- Before the merge, your agent asks about anything else it finds: add it to the
  pull request, archive it, delete it, or keep the folder.
- Work that isn’t merged is never removed.

## Project Layout

**New files land where they belong.**

Your agent follows how your project is already organized, and places each new
file next to the ones most like it. Want a cleaner structure? Ask:

> Use `vibe-project-layout` to reorganize the tests folder.

- Your agent proposes the moves and waits for your OK.
- Nothing moves without your approval.
- It can write your layout down, so every future chat follows it.

---

## Works With

**Your favorite tools, set up in one request.**

Vibe Workflow doesn’t replace the plugins and skills you already use. It works
alongside them, and one request checks that each is ready.

<p align="center">
  <img src="https://raw.githubusercontent.com/fcoouto/vibe-workflow/main/assets/partners.gif" width="800" alt="The request “Use vibe-prepare-my-workspace.” checks eleven tools, including Impeccable and Vercel React Best Practices. Most show Ready. Ponytail needs an update and RTK is missing, so the check asks “Install them?” and waits for your choice. Both then show Installed, and a note confirms your settings were backed up first." />
</p>

<p align="center">
  Nothing is installed until you choose.
</p>

- **[Superpowers](https://github.com/obra/superpowers)** plans, builds, and reviews changes.
- **[Ponytail](https://github.com/DietrichGebert/ponytail)** keeps changes small.
- **[Graphify](https://docs.graphify.com)** maps your codebase.
- **[Context7](https://github.com/upstash/context7)** fetches current library docs.
- **[Impeccable](https://github.com/pbakaus/impeccable)** designs and reviews interfaces.
- **[Vercel React Best Practices](https://skills.sh/vercel-labs/agent-skills/vercel-react-best-practices)**
  guides React and Next.js implementation and performance.
- **[Caveman](https://github.com/JuliusBrussee/caveman)** keeps replies short.
- **[RTK](https://github.com/rtk-ai/rtk)** trims noisy command output.
- **[Trail of Bits skills](https://github.com/trailofbits/skills)** deepen
  security reviews. They install when you turn on [Security Review](#security-review).

Agents get reminders to use Impeccable for UI work and Vercel React Best
Practices for substantive React and Next.js changes. In onboarded projects, a
branch that changes the UI also gets an Impeccable polish pass before its pull
request, and the pull request lists what it fixed. Ask in plain language; no
slash commands needed.

Opt into [Creative Tim UI](https://skills.sh/creativetimofficial/ui/creative-tim-ui)
during onboarding to build the project's UI on its design guidelines: spacing,
type sizes, component structure and motion. Your theme and tokens stay yours.
The default is **Leave it out**.

Optional project skills stay out of version control. Agents set up missing
copies in the current checkout from their official sources.

## Getting Started

You’ll need Git and Python 3.11 or later, on macOS or Linux. Optional skill
setup also needs Node.js 22.20 or later.

### 1. Install it in your client

Open the steps for the coding client you use.

<details open>
<summary><strong>OpenCode</strong> (V2)</summary>

<br />

```sh
opencode plugin add @fcoouto/vibe-workflow
```

- **Update:** `opencode plugin update @fcoouto/vibe-workflow`
- **Uninstall:** `opencode plugin remove @fcoouto/vibe-workflow`
- **Local copy:** add its folder to `plugins` in `opencode.jsonc`, for example
  `"/absolute/path/to/vibe-workflow"`.

[OpenCode documentation](https://opencode.ai/docs/)

</details>

Support for more coding clients is on the way. Each one gets its own steps here.

### 2. Prepare your workspace

In a chat, ask:

> Use `vibe-prepare-my-workspace`.

It checks the [partner tools](#works-with), plus Git, the GitHub CLI, and
Python. You choose what to install, and your settings are backed up first.

### 3. Set up your project

Open your project and ask:

> Use `vibe-onboard-project`.

Answer up to seven short questions. Choose project settings for Smart Router,
Security Review, merges, cleanup, Title Sync and Creative Tim UI. Review these
in the settings file before merging. Run onboarding again anytime to change your
project choices.

In onboarded projects, agents run affected tests per task and the full suite once
per branch. Local full runs wait in a queue.

---

## Settings and Privacy

- Smart Router and the Council compare models using public benchmark scores.
  They download them when needed and refresh them in the background about weekly.
- Your sign-ins stay where they are. Nothing is sent to the score service.
- Your project’s choices live in `.vibe-workflow/settings.json`.

## Support Development

Vibe Workflow is free and always will be. If it’s saved you some time, you can
[leave a one-time tip](https://buy.stripe.com/aFa6oJ4KwdFX6D0892fYY01) to help
me maintain it.

## License

[MIT](LICENSE)

---

[Get started](#getting-started) &middot;
[Report a bug](https://github.com/fcoouto/vibe-workflow/issues) &middot;
[Development guide](https://github.com/fcoouto/vibe-workflow/blob/main/docs/development.md)
