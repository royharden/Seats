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

The leader reviews the proposed plan before publishing. An offered outbound seat can be assigned while the return stays visibly unmet. A request cancelled before publication stays cancelled. After publishing, the driver acknowledges the assigned leg, and the leader, driver and rider can reload to see the same plan without exposing it to other wards.

## A next-day event

An authorized leader sets the destination and deadlines and previews the event before creating it. A ward member without that permission cannot create it. Riders request a seat and drivers offer seats through the same member screens. The leader can review and publish a checked plan within the event's deadlines. Published plans show acknowledgments and updated outcomes on reload.

Event request reminders are scheduled from the committed event. A future, still-eligible reminder sends once through the local worker. The worker honors quiet hours and suppresses reminders for cancelled events, withdrawn requests, lost membership or STOP. Creating an event after a reminder window has already passed does not backdate a message.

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

On Windows, clone without converting line endings. Five migration checks compare exact file hashes and will fail if Git converts their line endings.

```sh
git clone -c core.autocrlf=false https://github.com/royharden/Seats.git
cd Seats
```

You need Node.js 24.18.0 and pnpm 11.9.0 (pinned in `package.json`), and Docker with Compose. Commands run from the repository root. On Windows, confirm that Node and the pnpm executable are both on PATH. If Corepack is installed but pnpm is missing, run `corepack enable pnpm` or use `corepack enable --install-directory <writable-directory-on-PATH> pnpm`.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm exec playwright install chromium
```

Copy `infra/local/environments/lead.template.env` to `infra/local/environments/<name>.env`. Pick a unique name beginning with `seats-`. Set both `COMPOSE_PROJECT_NAME` and `COMPOSE_NETWORK_NAME` to that name and set `COMPOSE_VOLUME_NAME` to `<name>-pg`. Give the fixture its own `POSTGRES_DB` and four distinct reserved host ports for web, API, sink and PostgreSQL.

In `DATABASE_URL`, `APP_DATABASE_URL` and `WORKER_DATABASE_URL`, replace the template host endpoint with `127.0.0.1:<POSTGRES_PORT>/<POSTGRES_DB>`, substituting the actual port and database in all three URLs and keeping each role's own credentials. Set `SEATS_ENV=local` and `LOCAL_PUBLICATION_PROFILE=local-compose` for synthetic maps, travel and publication. Use fictional identities and the mock sink only. The commands below use `seats-demo` as the stack name.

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

Seats is in development and has not been deployed. The reproduction above uses PostgreSQL 17 and the full Docker Compose stack. It uses fictional identities, deterministic local address and travel inputs and a mock message sink. The sink records delivery attempts. It does not send real texts. Scheduling and authorization use the actual API, database and worker, not substitute application flows.

The browser suite runs the ordinary Sunday and next-day event workflows at both 360-pixel and desktop widths. The local journey checks also correlate database records with mock sink delivery. For focused worker checks, make a separate fresh fixture named `seats-worker-demo` with its own ports, database and volume. Start only PostgreSQL and run the migrations there. The journeys bring up their own local worker and sink, including an offline-sink test, so do not start those services in Compose for this fixture.

```sh
pnpm stack up seats-worker-demo --services 'postgres,migrate'
export SEATS_STACK=seats-worker-demo
node --import tsx --test infra/local/journeys/event-reminders.journey.ts
```

In PowerShell, use `$env:SEATS_STACK = "seats-worker-demo"` instead of `export`. Keep the quotes around `'postgres,migrate'` so the two service names reach the launcher as one argument.

The reminder journey creates events through the calendar API and uses synthetic consent and request fixtures to cover timed delivery and suppression cases. An uncertain provider outcome is held for reconciliation, not automatically sent again. The app does not yet offer a language picker, and deployment, live messaging and real community operations are outside this reproduction. Use a newly migrated fixture for a separate run of `infra/local/journeys/rd4-notices.journey.ts`. Driver screening, insurance, vehicle safety and supervision policies need community and legal review before real use.

## License

Copyright (c) 2026 Roy Harden. All rights reserved; see [LICENSE](LICENSE).
