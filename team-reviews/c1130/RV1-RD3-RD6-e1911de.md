# Seats-RV1 review — RD-3/RD-6 Sunday and common publication

**PASS for RD-3/RD-6 Sunday and common paths at the frozen sequence 4 candidate.** Candidate e1911deadb10d1993ecb20e81d3f272627488cfe. Accepted base eca17df316d4bc1af4512819327ebda8cbf3b2d4.

Verified base ancestry, clean detached review checkout and exact SHA before and after the runs. Candidate has 47 changed paths. The five immutable Pair 3 event prerequisites are present so the shared code builds, but are not approved by this note: event-tomorrow.spec.ts, local-compose-event-offer-facts.ts and its test, one-off-matching-edition.ts, and 0070. Their event behavior and any combined tree with different worker bytes need separate verification.

## Independent runtime

Node 24.18.0, pnpm 11.9.0, full named seats-c1130-rv1 Compose on the local Docker Desktop Linux endpoint, distinct volume and loopback ports. PostgreSQL 17.11, 41 applied migrations through 0073 (including 0041), pg-boss 45, local mock admission true. API ready, web and mock sink HTTP 200, worker up. Critical app, SQL 0073 and publication domain files in the built container hash-matched the checked source. First startup attempt failed at Docker BuildKit worker discovery (h2c HTTP 500) with the process-local API v1.53 setting. Retry with the engine default API succeeded without a shared restart or changes to the candidate.

| Command/check | Result |
| --- | --- |
| pnpm typecheck; pnpm build | Both exit 0 |
| Node test local-compose-event-offer-facts.test.ts | Parser-only prerequisite smoke: 4/4, no skips, exit 0 |
| Node test sunday-publication.test.ts, stored-matching-facts-writer.test.ts and first-sunday-coverage-resolver.test.ts | 75/75 focused unit, no skips, exit 0 |
| node --import tsx --test packages/domain/auth/test/own-join.test.ts | 4/4 real PostgreSQL, no skips, exit 0 |
| node --import tsx --test apps/api/src/dispatch/local-compose-policy.pg.test.ts | 2/2 real PostgreSQL, no skips, exit 0, run after own-join because the files share a scratch database name |
| pnpm exec playwright test -c infra/local/browser/playwright.config.ts signup-request cancel-stop join-return | First run 5/6, exit 1: desktop cancel-stop failed at journey-helpers.ts:108 page.goto 30s navigation timeout before a cancellation assertion. Full rerun on a fresh reset of only the disposable reviewer DB, same SHA, 6/6, no failures, skips or flakes, exit 0 (134.1s). Original receipt retained. |
| pnpm exec playwright test -c infra/local/browser/playwright.config.ts offer-publish-ack sunday-journey | 6/6, no failures, skips or flakes, exit 0 (360.7s). Three tests at 360 px and three at desktop. |

## Sunday effects

Both joined viewports used only a ward and leader seed. Separate current actors joined and confirmed via the app. The same-date second rider remained cancelled. Missing contact-policy authority blocked preparation without creating a plan. Explicit leader acceptance persisted both policy editions. The authorized leader published exactly revision 1, with one active outbound assignment, no return assignment and a visible unmet return. The same publish command replay returned already_applied. Driver acknowledged that exact revision. Leader, rider and driver views agreed after reload, cancelled rider still had no ride and other-ward reads did not return participant details. Both standalone cancellation cases also passed.

Independent readback for each of the two joined wards: 2 recorded leader policy decisions, 2 cancelled legs, 1 outbound and 0 return assignments, 1 acknowledgment at revision 1, 2 handed-off publication outboxes. Exactly one accepted intent and attempt each for driver and requester, each correlated to exactly one mock sink record by provider ID and client reference. Browser assertions found no extra mock notices for leader, cancelled rider or outsider, including after replay. Fresh PG catalogue confirmed the 0073 timing trigger enabled and invoker-scoped, forced RLS intact, app UPDATE for the timing column but no table-wide UPDATE. DL1 reported separate same-pin PostgreSQL denials for cross-ward/member/post-commit timing writes. I reviewed the guard and independently verified the catalogue and positive joined path, not those direct SQL write probes.

No event browser, due/cancelled timer, new worker failure/suppression suite or entire project inventory was run for this verdict. Base sequence 5 landed during the frozen run and changes worker delivery bytes. INT is to rerun the joined path with the accepted worker, and must not integrate unreviewed event prerequisites as part of this PASS. Local mock/Sunday evidence does not claim local readiness. Reviewer stack stopped, volume kept, ports verified free. Raw Playwright receipts stayed in the local reviewer lane.
