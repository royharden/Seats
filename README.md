# Seats

Seats helps a trusted community, such as a church congregation, a Scout troop or a youth sports team, arrange volunteer rides among its own members. A rider asks for a seat to an activity, a driver offers specific seats, and a leader resolves exceptions and publishes a checked plan. Each person can see what happened to every leg of their own ride.

Membership is controlled by the community. Seats is not a public ride-hailing marketplace, and a ride request is a coordination record only: the app makes no claims about driver screening, insurance, vehicle safety or supervision.

Roy Harden designed the product, its privacy and safety boundaries and its delivery plan, and built it with AI coding agents.

## A typical Sunday

The local stack ships with a seed for an invented community, "Riverside Ward", and its first leader. From there:

1. A leader, a driver and a rider each sign up with a phone number. In local runs the one-time code goes to a mock message sink, and only the fictional numbers +1 202 555 0100 to 0199 are accepted.
2. Each new member enters the ward's join code and chooses a role, rider or driver. The leader approves them from the join-requests screen.
3. The rider picks an ordinary Sunday, which is created on demand for ward members, and requests both legs of the trip, there and back.
4. Until a plan is published, the rider can cancel the request. Any member can stop texts, which changes no ride or plan.
5. A driver declares a vehicle and offers seats for the Sunday; the offer is saved with its timing facts.
6. When a plan is published, notices for it are queued in the database and delivered by the worker to the message sink, in the language pinned on each notice (English, Spanish or Brazilian Portuguese). A notice that falls due in the ward's quiet hours, 21:00 to 07:30 local time, is held and released at the stored time, and a STOP during the hold cancels it.

Steps 1 to 4 pass browser checks in both viewports. Step 5 has saved an offer from the screens in a local browser run. Step 6 passes journey checks that start from a seeded publication. Publishing a plan from the screens and the driver's acknowledgement are still in development (see [Status](#status-and-limitations)).

## What is in the repository

| Path | Contents |
|---|---|
| `apps/api` | Fastify 5 API under `/v1`: phone one-time-code sign-in through a dedicated account-entry flow on Better Auth sessions, and the people, consent, demand, supply and dispatch routes |
| `apps/worker` | pg-boss worker: outbox relay, calendar timers and publication notices |
| `apps/web` | React 19 web app built with Vite 8 and served from the same origin as the API |
| `packages/db` | Ordered SQL migrations for PostgreSQL 17, Drizzle table definitions, the migration runner and a row-level security auditor |
| `packages/domain/*` | Rules for people and households (including guardians and teens), sign-in, consent, ride requests, driver offers, dispatch and publication, messaging, calendars, late arrivals, travel facts, history, privacy and governance |
| `packages/matching`, `packages/policy`, `packages/geo` | Seat matching, versioned eligibility and route policy, geocoding and travel-time lookups with recorded fixtures |
| `packages/sms`, `packages/i18n`, `packages/shared` | Message delivery adapters (a local sink and a Twilio provider), translations and shared configuration |
| `infra/local` | Docker Compose stack, a host-process launcher, the ward seed command and Playwright browser and journey checks |
| `infra/recovery` | Choice-journal and restore tooling (construction stage) |
| `evals` | Matching and policy oracle tests |

Every ward is a tenant. Tenant tables use forced row-level security keyed on the ward, the API and worker connect as separate database roles without `BYPASSRLS`, and identity is resolved to a person and capabilities in one ward through a single security-definer function.

## Run it locally

You need Node.js 24.18.0 and pnpm 11.9.0 (pinned in `package.json`), and Docker with Compose. Commands run from the repository root. On Windows, confirm that Node and the pnpm executable are both on PATH. If Corepack is installed but pnpm is missing, run `corepack enable pnpm` or use `corepack enable --install-directory <writable-directory-on-PATH> pnpm`.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm exec playwright install chromium
```

Each local stack is described by an env file in `infra/local/environments/`. The repository includes only `lead.template.env`: copy it to `<name>.env`, where `<name>` equals its `COMPOSE_PROJECT_NAME`, and give the copy its own ports, volume and database. Its values are placeholders for a disposable local database. The examples below use `seats-demo`; substitute your own stack name throughout. Set `SEATS_ENV=local` and `LOCAL_PUBLICATION_PROFILE=local-compose` in the copy to enable synthetic map and travel inputs for the local publication flow. Never use real accounts or a live messaging provider in this stack. Then:

```sh
pnpm stack check seats-demo     # verify the local reservation
pnpm stack up seats-demo        # postgres, migrate, sink, api, worker and web on 127.0.0.1
```

For a manual walkthrough, seed the invented ward and its first leader once the database is migrated:

```sh
node --import tsx infra/local/src/seed-ward.ts seats-demo --ward-name "Riverside Ward" --leader-name Lena --leader-phone +12025550101
```

The browser checks create their own fictional wards. Do not seed the test stack manually. Use a fresh database for a suite run, with the database, API, worker and mock sink all running. Browser checks run in two viewports, a 360-pixel phone and a wide desktop:

```sh
export SEATS_STACK=seats-demo
pnpm test:unit
pnpm test:db
pnpm test:browser
```

In PowerShell, set `$env:SEATS_STACK = "seats-demo"` before the same three test commands. After testing, run `pnpm stack down seats-demo` to stop the services and keep the database volume.

`infra/local/src/host-stack.ts` runs the sink, API and web as host processes against the stack's database container when an image build is not wanted.

For `pnpm test:isolation`, name two running stacks in `SEATS_ISOLATION_STACKS`. The people, consent and auth checks normally use a scratch database on the named local PostgreSQL server. To use a separate disposable database instead, set both `SEATS_TEST_ENV_FILE` and `SEATS_TEST_TARGET`. The stack tooling's integrator mode expects an `integrator.env` naming the checkout and branch allowed to run it; that file and its test are not included.

## Status and limitations

Seats is in development and has not been deployed. The version accepted on 21 November 2026 passed these checks on a local development machine with a fresh PostgreSQL 17 database:

- The type check and the web build pass, and all 29 migrations apply.
- The smoke check passes in both viewports, and the stack also starts in Compose.
- The sign-up and two-leg ride-request journey passes in both viewports, and a code review of the change found no weakened test.
- Notices for a committed publication reach the local message sink through the real worker. The publication was seeded, and delivery is mocked: no live SMS provider is configured.

Later local checks cover an approved applicant signing back in to join, plus cancellation replay, refusal of a second cancellation, and asking again. Those checks passed on the full named Compose stack in both viewports at `fa27948`. The worker ran during that check, but no plan was published.

The 28 November update also added:

- Cancelling a request before publication and stopping texts. Their browser check passed in both viewports in a review run on a local stack.
- A local publication profile and the first-Sunday coverage and offer-fact migrations (0050 to 0055). With them, a driver's offer saved from the screens in a local browser run; the rest of that journey did not run.
- Quiet hours (migration 0063): a notice that falls due in the ward's quiet hours is held and released at the stored time, and a languages journey shows notices reaching the sink in the language pinned on each one (choosing a member's language in the app is not built yet). These journeys passed in the developer's runs on a local stack. They have not been independently reviewed or run in Compose.
- A per-origin limit on join requests that local and test runs can raise, so a scripted journey can sign up several members.

On this tree the type check and the web build pass, and the 46 unit and static tests in the files changed by that merge pass.

Not yet done:

- Publishing a plan and acknowledging it from the screens, and the complete Sunday and next-day special-event journeys. The publish path still reads stored travel facts that nothing writes yet.
- The real-PostgreSQL test suite does not pass yet: about 8 of its 37 tests failed in the last run, and the row-level security check flags two pre-sign-in tables that are awaiting a decision.
- `pnpm test:unit` passes 124 of 125 tests. The failing one expects API start-up to stop at the missing message adapter, but start-up now stops earlier, at the missing local account-entry policy.
- One static test locks the SHA-256 of five migration files. On Windows, clone with `core.autocrlf=false`, because converting line endings on checkout changes those hashes.

Driver screening, insurance, vehicle safety and supervision policies need community and legal review before any real use.

## License

Copyright (c) 2026 Roy Harden. All rights reserved; see [LICENSE](LICENSE).
