# Seats-RV2 · RD-1a · PASS

Candidate `0b2e69d2fd4213b7b3e8c743606fbb9095e80207`, base `c618ee1a09a9a10df5ba22ec4d11ba3387b55fab`. Confirmed clean tracked bytes on c1130/dl2 before and after execution. The previous FAIL note is in the ancestry. The replacement changes one product test file relative to that note and this evidence comes only from the replacement SHA.

The current-edition fixture now expects precisely the migration-0040 identity-session SELECT policy. The populated 0004 upgrade calls the same check with the separate 0005 inventory and retains the original four-policy expectation. Forced RLS, no worker access and no PUBLIC grants remain checked. The own-property guard prevents inherited names from being counted as global exceptions. The named people harness used its disposable database and cleaned it up without writing to the journey database.

## Independent execution

Node 24.18.0, pnpm 11.9.0, PostgreSQL 17.11, SEATS_STACK=seats-c1130-a and SEATS_ENV=local. INT-booked DB-only reviewer slot. The private fixture was loaded by the tooling and not printed.

| Check | Result |
| --- | --- |
| `corepack pnpm stack reset seats-c1130-a --confirm seats-c1130-a` | Exit 0, named database reset. |
| `node --env-file=infra/local/environments/seats-c1130-a.env --import tsx packages/db/src/migrate.ts` | Exit 0, 36 versions through 0063, pg-boss schema 45 with 2 queues, local mock delivery admitted. |
| `node --import tsx --test --experimental-test-module-mocks packages/domain/people/test/tenancy.test.ts` | Exit 0, 4 collected / 4 passed / 0 failed / 0 skipped. |
| `node --import tsx --test --experimental-test-module-mocks --test-name-pattern='every table the app role can write|populated 0004 identity' packages/db/test/foundation.test.ts` | Exit 0, 2 selected / 2 passed / 0 failed / 0 skipped. The populated-0004 test proved exact retained identity rows after 0005 and after an idempotent rerun. Other foundation cases intentionally not selected. |
| `node --import tsx --test packages/db/src/rls-audit.test.ts` | Exit 0, 3 collected / 3 passed / 0 failed / 0 skipped, including the inherited-name regression. |
| Direct Node PostgreSQL assertions using `assertWritableTablesForceRls`, `pg_database`, `pg_class`, `pg_policy`, privilege functions and ACL expansion | Exit 0. Exact six-name allow-list, zero findings. Both pre-sign-in tables enabled and forced, app INSERT, no worker read/write or non-app policy. The only direct authorizer grant across the four identity tables was SELECT on identity_session. Base DB had zero tenants and zero matching scratch databases remained. |

All selected test invocations reported zero cancelled cases. Failed-setup scratch cleanup remains a nonblocking follow-up. Full typecheck, unit and serial DB suites, the broader retained-data fixture and historical failure triage, notice/timer journeys, and browser correlation are still outstanding. No worker or browser processes launched. PostgreSQL was left up and the slot released to INT.
