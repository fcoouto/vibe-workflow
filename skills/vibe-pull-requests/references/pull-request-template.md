# Pull request template

The body of a pull request an agent opens or updates. Omit lines that do not
apply; never invent values.

## Why

[the request or problem, with links]

## What changes

- [each change and where it is]
- [what is deliberately unchanged or out of scope]

## Checks

- [command: result, on which commit]
- [checks not yet run, and why]

## Review

[reviewer, scope and rounds; findings and their disposition, or a link to the review report]

## Security

[Applies when the security review is on for this project; omit the section otherwise.]

[head commit; tier and reason; what was checked; findings with severity and status, or "None substantiated"; limits. Follow the vibe-security-review skill.]

## Readiness

Fill this in when the title becomes `[READY]`. Refer to the evidence above.

- Candidate and base: [head commit, and the base it was checked against]
- Evidence: [which checks and review cover that head; reruns, and reused evidence with the reason]
- Limits: [what was not run or not observed]
