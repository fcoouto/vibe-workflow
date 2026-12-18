# Council result: reviewer independence and review level in Smart Router

- Date: 2026-12-18
- Brief SHA-256: 55869ff454a25754927e1b085219131c3ea37707c9d5d07bced640662718841a

## Members

| Seat | Model ID | Name | Variant | Paid overflow | Lab | Score |
| --- | --- | --- | --- | --- | --- | --- |
| Fable | claude-agent/fable | Claude Fable 5.2 | high | unknown | — | — |
| Neon | agy-acp/gemini-4-neon | Gemini 4 Neon | high | unknown | — | — |
| Opus | claude-agent/opus | Claude Opus 5.5 | high | unknown | — | — |

Seat history. The first picked roster was Fable, Astra (`openai/gpt-6.3-astra`) and
Neon. Astra failed at launch with a ChatGPT usage-limit error. The re-checked roster
offered Carbon (`agy-acp/gemini-4-carbon`), and Carbon answered. The user then
replaced Carbon with Opus for lab diversity, so the final roster is the named seats
above, checked with `vibe_council_roster`. Carbon's answer stays in
`answers/carbon.md` and is not tallied. Every seat read the same brief.

## Votes

| Item | Decision | Fable | Neon | Opus |
| --- | --- | --- | --- | --- |
| I1 | unanimous: DROP (end unbounded lab independence) | DROP | DROP | DROP |
| I2 | majority: KEEP, price-bounded independence at 2× (minority: same bound on the router's effective price) | KEEP | KEEP | CHANGE: effective price, keep 2× |
| I3 | majority: KEEP (minority: "same model" means the catalog identity, not a broad family) | KEEP | KEEP | CHANGE: use `routing._identity` |
| I4 | unanimous: DROP | DROP | DROP | DROP |
| I5 | unanimous: DROP | DROP | DROP | DROP |
| I6 | unanimous: KEEP (critical diff reviews stay level 3) | KEEP | KEEP | KEEP |
| I7 | unanimous: KEEP (design and plan reviews stay level 3) | KEEP | KEEP | KEEP |
| I8 | unanimous: DROP | DROP | DROP | DROP |
| I9 | majority: DROP (minority: DEFER until cache-read weighting is measured) | DEFER | DROP | DROP |
| I10 | unanimous: KEEP (reviews stay delegated) | KEEP | KEEP | KEEP |
| I11 | unanimous: KEEP (diff-review tie-break says shared) | KEEP | KEEP | KEEP |

## Tally

Three members after two seat changes (above). I3: Opus's variant is compatible with
the majority. Fable pointed to the existing self-rating check, which compares the
catalog key and lab (`selector._is_self`), and catalog families are per model line,
so the coordinator reads "author model or family" as that identity. This is the
coordinator's own call. I2: Opus's variant is put to the user. The router already
has an effective price (`usage_balance.weigh`: list price divided by a quota
multiplier; plans that only run subagents rank 1.5× cheaper, a reading over 90%
used ranks 1.25× dearer) and an existing band constant, `BAND = 15/8`. The replaced
Carbon seat had proposed that band, noting that 16 = 2 × 8 makes an inclusive 2×
bound keep a price-16 reviewer over a price-8 one. I9: Fable's DEFER is the
minority. The coordinator wrote the items and did not vote.

## Compounding insight

Bound the independence (I2) and exclude the author (I3), then narrow what counts as
critical (I11): borderline reviews fall to level 2 at prices 2–4, and level-3
reviews of level-1 and level-2 builds drop from 16 to 6. The case that stays at 16
is reviewing a lab's only level-3 model. Every seat warned that router rules only
cut the cost per pick: 15 picks became about 219 runs because callers reused one
pick and chose models themselves. Opus added the concrete fix: enforce "one
request per delegated task" and rate each fix re-review by its own facts (usually
level 2).

## Keep

I2, I3 (catalog identity), I6, I7, I10, I11. Dropped: I1, I4, I5, I8, I9.

## Defer

None voted. Measuring cache-read quota weighting would reopen I9.

## Questions

1. I2 bound: 2× list price (majority) or the existing 15/8 band on the effective price?
2. Add the caller rules (one request per dispatch; re-reviews rated by their own facts) to the same change?

## User decision

18 December 2026. The user accepted the majority on every item, with these choices:

- I2: bound the preference for another lab with the existing `BAND` (15/8) on the
  router's effective, quota-weighted price, not 2× on list price.
- I3: "author model" means the catalog identity used by the self-rating check.
- Caller rule, added to the same change: a fresh child session asks the router
  first; resuming the same child keeps its model; a re-review resumes the earlier
  reviewer or gets its own pick, rated by its own facts. Measured before deciding
  (last 9 days, 218 dispatches of the most expensive model): about 71% were fresh
  sessions with no router pick since the previous dispatch, 20% resumed the same
  child, and 8% followed a pick of that model.

Separately pending: the user's proposal to set the level-3 anchor to the fifth-best
model regardless of lab (not put to this council).
