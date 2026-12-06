// Integration wiring (card addition 008): each reviewed package's route plugin, mounted on the
// foundation server with `{ pool, clock, auth }`. Only D13 edits this file, in one commit per
// integrated package on the integration branch.
//   WP-02 (f143569, review RV0137): people, consent, auth (claims, activation, join, number change).
// The plugins still import their domain packages by relative path (PLACEHOLDER
// seats-d02-api-wiring); the API now depends on those packages, so WP-02 can switch to package
// imports after merging the integration branch.
import type { Clock, TwilioWebhookConfig } from "@seats/shared";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { registerOrdinaryOccurrenceRoutes } from "../routes/demand/ordinary-occurrences.ts";
import { registerRequesterRoutes } from "../routes/demand/requester.ts";
import { registerSignOutRoute } from "../routes/auth/sign-out.ts";
import { createOriginalRequestProgressActions } from "./progress-runtime.ts";
import { registerProgressRoutes } from "../routes/late/progress.ts";
import { registerDriverAckRoutes } from "../routes/dispatch/driver-ack.ts";
import { createOriginalRequestDriverAckActions } from "./driver-ack-runtime.ts";
import { registerDriverPlanRoutes } from "../routes/dispatch/driver-plan.ts";
import { registerDispatchReadRoutes, registerDispatchRoutes } from "../routes/dispatch/index.ts";
import { registerSupplyRoutes } from "../routes/supply/index.ts";
import { oneOffEventRoutes, type OneOffEventRouteOptions } from "../routes/calendar/events.ts";
import { eventRouteBindings } from "../routes/calendar/event-bindings.ts";
import { registerEventAudienceCandidates } from "../routes/calendar/audience-candidates.ts";
import type { EventStoragePorts } from "../../../../packages/domain/calendar/src/one-off-event-store.ts";
import { bindLocalPublicationRuntime, bindLocalPublicationWrites, type LocalPublicationMount } from "./publication-runtime.ts";
import type { LocalEntryMount } from "./local-entry-runtime.ts";
import { registerAccountReadinessRoutes } from "../routes/people/readiness.ts";
import { applyErrorPolicy } from "../platform/http.ts";
import { registerAuthRoutes } from "../routes/auth/index.ts";
import { registerConsentRoutes } from "../routes/consent/index.ts";
import { registerPeopleRoutes } from "../routes/people/index.ts";
import { registerTwilioWebhookRoutes } from "../routes/sms/twilio-webhooks.ts";
import { registerWardMapRoute } from "../routes/ward/map.ts";
import type { SeatsAuth } from "./auth.ts";
import { buildServer, type ServerOptions } from "./server.ts";

export interface RouteDeps {
  pool: Pool;
  clock: Clock;
  auth: SeatsAuth;
}

export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  registerPeopleRoutes(app, deps);
  registerConsentRoutes(app, deps);
  registerAuthRoutes(app, deps);
  registerWardMapRoute(app, deps);
}

// The production app: the foundation server plus every integrated package's routes. WP-02's
// installHttpGuards sets its own error handler on the root app (4xx passed through as given), which
// would replace addition 012's app-level one for every route; it is re-asserted after mounting, so a
// body the server cannot parse is the typed 422 everywhere. WP-02's extra no-store hook is harmless.
export async function buildApp(options: ServerOptions & { entry?: LocalEntryMount; publication?: LocalPublicationMount; calendar?: { invalidate: EventStoragePorts["invalidate"] }; twilioWebhook?: TwilioWebhookConfig | null }): Promise<FastifyInstance> {
  const pool=options.pool, clock=options.clock, auth=options.auth;
  const service=options.entry?.service, bindRateGate=options.entry?.bindRateGate;
  if (options.entry && (!service || typeof bindRateGate!=="function")) throw new Error("Account entry mount unavailable.");
  // Check provenance/pool before creating the server. Optional omission leaves
  // source-backed supply unavailable; a malformed supplied mount is an error.
  const supplyForRequest = options.publication === undefined ? undefined : bindLocalPublicationRuntime(options.publication, pool);
  const app = await buildServer(options);
  if(service && bindRateGate) await registerAccountReadinessRoutes(app,{pool,clock,auth:app.seatsAuth,entry:service,rateGate:bindRateGate(app.seatsAuth)});
  registerSignOutRoute(app,{pool,auth:app.seatsAuth});
  registerRequesterRoutes(app,{pool,clock,auth:app.seatsAuth});
  registerOrdinaryOccurrenceRoutes(app,{pool,clock,auth:app.seatsAuth});
  registerRoutes(app, { pool, clock, auth });
  // P4: always mounted; without configuration both routes refuse every request (403).
  registerTwilioWebhookRoutes(app, { pool, config: options.twilioWebhook ?? null });
  registerProgressRoutes(app, createOriginalRequestProgressActions({ pool, auth: app.seatsAuth }));
  registerDriverPlanRoutes(app, { pool, clock, auth: app.seatsAuth });
  registerDriverAckRoutes(app, createOriginalRequestDriverAckActions({ pool, auth: app.seatsAuth }));
  const dispatch = { pool, clock, auth: app.seatsAuth };
  const publicationForRequest = options.publication === undefined
    ? undefined : await bindLocalPublicationWrites(options.publication, pool, dispatch.auth);
  if (publicationForRequest) registerDispatchRoutes(app, { ...dispatch, publicationForRequest });
  else registerDispatchReadRoutes(app, dispatch);
  if (supplyForRequest) {
    // supply installs its own error policy. Fastify encapsulation prevents it
    // from replacing unrelated root/requester/progress/metadata errors.
    app.register(async supply => {
      await registerSupplyRoutes(supply, { pool, clock, auth: app.seatsAuth, supplyForRequest });
    });
  }
  if (options.calendar) {
    const { invalidate } = options.calendar;
    if (typeof invalidate !== "function") throw new Error("Event revision invalidation unavailable.");
    const session = app.seatsAuth;
    const calendarOptions: OneOffEventRouteOptions = {
      pool,
      clock,
      publicOrigin: new URL(options.publicOrigin).origin,
      auth: {
        hasCredentials(request) {
          return typeof request.headers.cookie === "string" && request.headers.cookie.length > 0;
        },
        async authenticate(request, tx, _clock, ward) {
          const authorized = await session.ward(tx, request, ward);
          return authorized.ok ? authorized.actor : null;
        },
        async csrfValid(request) {
          const identity = await session.session(request);
          return identity !== null && session.csrfAllows(request, identity);
        },
      },
      ...eventRouteBindings((request, tx) => session.currentSession(tx, request), invalidate),
    };
    app.register(async calendar => {
      registerEventAudienceCandidates(calendar, { pool, clock, auth: session });
      await oneOffEventRoutes(calendar, calendarOptions);
    });
  }
  applyErrorPolicy(app);
  return app;
}
