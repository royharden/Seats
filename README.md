# Seats

Seats helps a trusted community, such as a church congregation, a Scout troop or a youth sports team, arrange volunteer rides among its own members. A rider asks for a seat to an activity, a driver offers specific seats, and a leader resolves exceptions and publishes a checked plan. Each person can see what happened to every leg of their own ride.

Membership is controlled by the community. Seats is not a public ride-hailing marketplace, and a ride request is a coordination record only: the app makes no claims about driver screening, insurance, vehicle safety or supervision.

Roy Harden designed the product, its privacy and safety boundaries and its delivery plan, and built it with AI coding agents.

## A typical Sunday

The local stack ships with a seed for an invented community, "Riverside Ward", and its first leader. From there:

1. A leader, a driver and a rider each sign up with a phone number. In local runs the one-time code goes to a mock message sink, and only the fictional numbers +1 202 555 0100 to 0199 are accepted.
2. Each new member enters the ward's join code and chooses a role, rider or driver. The leader approves them from the join-requests screen.
3. The rider picks an ordinary Sunday, which is created on demand for ward members, and requests both legs of the trip, there and back.
4. When a plan is published, notices for it are queued in the database and delivered by the worker to the message sink.

Steps 1 to 3 pass a browser check in both viewports. Step 4 passes a journey check that starts from a seeded publication. Driver offers, publishing a plan from the screens and the driver's acknowledgement are still in development and are not part of this repository yet (see [Status](#status-and-limitations)).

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

You need Node.js 24.18.0 and pnpm 11.9.0 (pinned in `package.json`), and Docker with Compose for the database. Commands run from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
```

Each local stack is described by an env file in `infra/local/environments/`. The repository includes only `lead.template.env`: copy it to `<name>.env`, where `<name>` equals its `COMPOSE_PROJECT_NAME`, and give the copy its own ports, volume and database. Its values are placeholders for a disposable local database. Then:

```sh
pnpm stack up <name>        # postgres, migrate, sink, api, worker and web on 127.0.0.1
pnpm stack down <name>      # stop; the database volume is kept
```

Seed the invented ward and its first leader once the database is migrated:

```sh
node --import tsx infra/local/src/seed-ward.ts <name> --ward-name "Riverside Ward" --leader-name Lena --leader-phone +12025550101
```

Browser checks run against a named stack in two viewports, a 360-pixel phone and a wide desktop:

```sh
SEATS_STACK=<name> pnpm test:browser
```

`infra/local/src/host-stack.ts` runs the sink, API and web as host processes against the stack's database container when an image build is not wanted.

Checks that need a database or running stacks read your own env files: set `SEATS_STACK` for `pnpm test:db`, name two running stacks in `SEATS_ISOLATION_STACKS` for `pnpm test:isolation`, and point the people and consent database tests at a separate disposable database with `SEATS_TEST_ENV_FILE` and `SEATS_TEST_TARGET`. The stack tooling's integrator mode expects an `integrator.env` naming the checkout and branch allowed to run it; that file and its test are not included.

## Status and limitations

Seats is in development and has not been deployed. This repository holds the version accepted on 21 November 2026, when these checks passed on a local development machine with a fresh PostgreSQL 17 database:

- The type check and the web build pass, and all 29 migrations apply.
- The smoke check passes in both viewports, and the stack also starts in Compose.
- The sign-up and two-leg ride-request journey passes in both viewports, and a code review of the change found no weakened test.
- Notices for a committed publication reach the local message sink through the real worker. The publication was seeded, and delivery is mocked: no live SMS provider is configured.

Not yet done:

- Saving a driver's offer, publishing a plan and acknowledging it from the screens, cancelling a request and stopping texts, and the complete Sunday and next-day special-event journeys.
- The real-PostgreSQL test suite does not pass yet: some tests still list migrations by hand or use a retired sign-in route, and the row-level security check flags two pre-sign-in tables that are awaiting a decision.
- On this tree `pnpm test:unit` passes 124 of 125 tests. The failing one expects API start-up to stop at the missing message adapter, but start-up now stops earlier, at the missing local account-entry policy.

Driver screening, insurance, vehicle safety and supervision policies need community and legal review before any real use.

## License

Copyright (c) 2026 Roy Harden. All rights reserved; see [LICENSE](LICENSE).
