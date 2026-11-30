# Seats-RV1 review — RD-2c/2d

**PASS for RD-2c/2d only.** Candidate 13f00dea61575c426b1dc60df5491628a0ea5d09. Accepted base 86537addf252934073cde50183ab420214fa83f9.

I verified the full SHA, branch c1130/dl1, accepted-base ancestry, 26 changed paths and a clean index/worktree before execution. Source remained clean at the same SHA after the browser suite. The earlier ae93bcf candidate was withdrawn before execution and is not part of this verdict.

## Independent checks

| Command | Result |
| --- | --- |
| pnpm typecheck | Exit 0 |
| pnpm build | Exit 0 |
| node --import tsx --test packages/domain/auth/test/own-join.test.ts | Exit 0. 4 collected, 4 passed, 0 failed, 0 skipped or cancelled. |
| pnpm exec playwright test -c infra/local/browser/playwright.config.ts signup-request cancel-stop join-return | Exit 0. 6 collected, 6 passed, 0 failed, 0 skipped or flaky. Three each at 360 px and desktop. 47.6 seconds. |

Node 24.18.0, pnpm 11.9.0. Named seats-c1130-b, PostgreSQL 17.11 in Docker. Reset only the disposable B database via the named stack tool. Own-join used the accepted harness's isolated scratch DB. The fresh browser DB applied 37 migrations including 0041, pg-boss schema 45, and local mock delivery was admitted. Host Web/API/mock sink were healthy on loopback. No worker or live service used. Raw browser artifacts stayed in the ignored local receipt.

Own-join checked verified identity and refusal to expose another person's request, token-free acceptance, earlier approved versus later pending in another ward, and function execute scope plus fixed search path. Both browser viewports checked the returning applicant from independent sign-in sessions, approved ward membership with chosen rider role and a later request that remained pending in its own ward. Both checked ordinary Sunday signup and two-leg request, prepublication withdrawal, same-command replay, fresh-command refusal, STOP and asking for another ride on the same date. Expected assertions matched the application and stored state.

Publication, acknowledgment, special-event matrix/journey, worker deliveries and failure modes, and broad suite inventories were not run and are not covered by this verdict. Host and named Compose processes stopped after verification; the B volume was retained and all four reserved ports rechecked free.
