// Integration wiring (card addition 008): each reviewed package's route plugin, mounted on the
// foundation server with `{ pool, clock, auth }`. Only D13 edits this file, in one commit per
// integrated package on the integration branch.
//   WP-02 (f143569, review RV0137): people, consent, auth (claims, activation, join, number change).
// The plugins still import their domain packages by relative path (PLACEHOLDER
// seats-d02-api-wiring); the API now depends on those packages, so WP-02 can switch to package
// imports after merging the integration branch.
import type { Clock } from "@seats/shared";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { applyErrorPolicy } from "../platform/http.ts";
import { registerAuthRoutes } from "../routes/auth/index.ts";
import { registerConsentRoutes } from "../routes/consent/index.ts";
import { registerPeopleRoutes } from "../routes/people/index.ts";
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
}

// The production app: the foundation server plus every integrated package's routes. WP-02's
// installHttpGuards sets its own error handler on the root app (4xx passed through as given), which
// would replace addition 012's app-level one for every route; it is re-asserted after mounting, so a
// body the server cannot parse is the typed 422 everywhere. WP-02's extra no-store hook is harmless.
export async function buildApp(options: ServerOptions): Promise<FastifyInstance> {
  const app = await buildServer(options);
  registerRoutes(app, { pool: options.pool, clock: options.clock, auth: options.auth });
  applyErrorPolicy(app);
  return app;
}
