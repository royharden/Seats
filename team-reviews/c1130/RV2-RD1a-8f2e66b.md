# Seats-RV2 · RD-1a · FAIL

Candidate `8f2e66bb5a019feafb59b16d6a13a19779268f7d`, base `c618ee1a09a9a10df5ba22ec4d11ba3387b55fab`. Confirmed clean tracked bytes on c1130/dl2 before and after execution. The earlier 33f1e81 and cdbb460 pins were withdrawn and do not contribute acceptance evidence.

## Blocking finding

`packages/db/test/foundation.test.ts:216` still expects only the four `identity_auth_service` policies. The selected test reaches the new six-name assertion successfully, then fails at `assertIdentityProtection`. Upstream `packages/db/migrations/0040_member_session_factor.sql:10-13` intentionally adds the `identity_session_authorizer_lookup` policy for SELECT by `seats_authorizer`. Expected a successful exact identity-policy inventory assertion. Observed an assertion failure due to the additional expected-by-migration policy. Incorporate that one exact policy and constrain the authorizer grant to SELECT on identity_session, keeping the existing forced RLS and no-PUBLIC/no-worker checks. Rerun the filtered test on the replacement SHA.

## Independent execution

Node 24.18.0, pnpm 11.9.0, PostgreSQL 17.11, SEATS_STACK=seats-c1130-a, SEATS_ENV=local. DB-only reviewer slot. The private fixture was loaded by the project launcher or Node and not printed.

| Check | Result |
| --- | --- |
| `corepack pnpm stack reset seats-c1130-a --confirm seats-c1130-a` | Exit 0, named database reset. |
| `node --env-file=infra/local/environments/seats-c1130-a.env --import tsx packages/db/src/migrate.ts` | Exit 0, 36 versions through 0063, pg-boss schema 45 with 2 queues, local mock delivery admitted. |
| `node --import tsx --test --experimental-test-module-mocks packages/domain/people/test/tenancy.test.ts` | Exit 0, 4 collected / 4 passed / 0 failed / 0 skipped. |
| `node --import tsx --test --experimental-test-module-mocks --test-name-pattern='every table the app role can write' packages/db/test/foundation.test.ts` | Exit 1, 1 selected / 0 passed / 1 failed / 0 skipped. The name filter intentionally excludes the other foundation cases. |
| `node --import tsx --test packages/db/src/rls-audit.test.ts` | Exit 0, 3 collected / 3 passed / 0 failed / 0 skipped, including the inherited-name regression. |
| Direct Node PostgreSQL catalog assertions using `assertWritableTablesForceRls`, `pg_database`, `pg_class`, `pg_policy` and privilege functions | Exit 0. Exact six-name inventory, zero audit findings. Both pre-sign-in tables had enabled and forced RLS, app INSERT, no worker read/write and no non-app policies. Base database had zero tenants and no harness scratch database remained. |

All three test invocations reported zero cancelled cases. On normal close the new harness removes its scratch database without changing the journey database. Failed setup cleanup remains a follow-up because allocation happens before setup completes. The next invocation resets the same generated scratch name.

Full typecheck, unit and serial DB suites, retained-data upgrade, historical failure triage, notice/timer journeys and browser correlation were not run for this prerequisite increment. No worker or browser processes launched. PostgreSQL was left up and the slot released to INT.
