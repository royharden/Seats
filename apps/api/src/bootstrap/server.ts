import { applyFoundationCommand, parseFoundationCommandPayload } from "@seats/commands";
import { setTransactionContext, withTransaction } from "@seats/db";
import { commandEnvelopeSchema, type Clock } from "@seats/shared";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import type { Pool } from "pg";
import { applyResponsePolicies, RESPONSE_ROUTER_OPTIONS } from "../platform/http.ts";
import { INVALID, REFUSED, createAuthContext, type AuthContext } from "../platform/session.ts";
import type { SeatsAuth } from "./auth.ts";
import type { CanonicalSessionResolver } from "../platform/canonical-session.ts";

export interface ServerOptions {
  pool: Pool;
  clock: Clock;
  auth: SeatsAuth;
  sessionResolver: CanonicalSessionResolver;
  publicOrigin: string;
  // Migration versions this build needs before it reports ready.
  requiredMigrations: readonly string[];
  // Fastify logger settings; tests pass a stream to inspect what is logged. Off when omitted.
  logger?: FastifyServerOptions["logger"];
}

// The API's request log (integration-runner finding 4: the logger was off). Each line carries the
// request id, method, path without its query string, and status: never headers, cookies or bodies,
// so session tokens, OTP codes and phone numbers stay out of logs.
export function apiLogger(level: string, stream?: { write(line: string): void }): FastifyServerOptions["logger"] {
  return {
    level,
    ...(stream ? { stream } : {}),
    serializers: {
      req: (request: { id: string; method: string; url: string }) => ({ id: request.id, method: request.method, path: request.url.split("?")[0] }),
      res: (reply: { statusCode: number }) => ({ statusCode: reply.statusCode }),
    },
  };
}

// Design decision T2-008 item 1: page script never sees the session token. The session library returns it in
// JSON bodies (verify, get-session); every key named "token" is removed before the body leaves.
export function withoutSessionTokens(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutSessionTokens);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "token")
        .map(([key, inner]) => [key, withoutSessionTokens(inner)]),
    );
  }
  return value;
}

export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const { pool, clock, auth, publicOrigin, requiredMigrations } = options;
  const app = Fastify({ logger: options.logger ?? false, routerOptions: RESPONSE_ROUTER_OPTIONS });
  applyResponsePolicies(app);
  const session: AuthContext = createAuthContext({ auth, resolver: options.sessionResolver, publicOrigin, secret: auth.options.secret });
  app.decorate("seatsAuth", session);
  // Integrated plugins may still carry a labelled Origin-only seam. Apply session CSRF at the
  // root before their handlers, so no authenticated mutation can bypass the shared verifier.
  // Each route still owns its sign-in requirement; missing sessions are not authenticated here.
  app.addHook("preHandler", async (request, reply) => {
    if (request.is404) return;
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return;
    const identity = await session.session(request);
    if (identity && !session.csrfAllows(request, identity)) {
      return reply.code(403).send(REFUSED);
    }
  });

  // Contract 04: /health is process liveness without the database; /ready checks the database and
  // migration compatibility.
  app.get("/v1/health", async () => ({ ok: true, service: "api" }));
  app.get("/v1/ready", async (_request, reply) => {
    try {
      const rows = await pool.query<{ version: string }>("SELECT version FROM schema_migrations");
      const applied = new Set(rows.rows.map((row) => row.version));
      const missing = requiredMigrations.filter((version) => !applied.has(version));
      if (missing.length > 0) {
        return reply.code(503).send({ ready: false, service: "api", database: "ok", missing_migrations: missing });
      }
      return { ready: true, service: "api", database: "ok" };
    } catch {
      return reply.code(503).send({ ready: false, service: "api", database: "unavailable" });
    }
  });

  // Addition 013: the per-session CSRF token, in a no-store JSON body and never in a readable cookie.
  app.get("/v1/auth/csrf", async (request, reply) => {
    const identity = await session.session(request);
    if (!identity) {
      return reply.code(401).send(REFUSED);
    }
    return { csrfToken: session.csrfToken(identity) };
  });

  // Preserve ROOT003 all-deny. Dedicated reviewed account-entry/sign-out mounts are
  // separate work; this proposal supplies INTERNAL canonical reads only.
  app.route({
    method: ["GET", "POST"],
    url: "/v1/auth/*",
    // ROOT003 policy remains all-deny: internal resolver is never raw HTTP forwarding.
    handler: async (_request, reply) => reply.code(403).send(REFUSED),
  });

  app.post("/v1/commands", { onRequest: session.requireSession }, async (request, reply) => {
    const parsed = commandEnvelopeSchema.safeParse(request.body);
    if (!parsed.success || !parseFoundationCommandPayload(parsed.data.payload)) {
      return reply.code(422).send(INVALID);
    }
    const envelope = parsed.data;
    const outcome = await withTransaction(pool, async (tx) => {
      const ward = await session.ward(tx, request, envelope.tenant_context);
      if (!ward.ok) {
        return ward;
      }
      await setTransactionContext(tx, ward.actor);
      return { ok: true as const, result: await applyFoundationCommand(tx, ward.actor, envelope, clock) };
    });
    if (!outcome.ok) {
      return session.refuse(reply, outcome);
    }
    return outcome.result;
  });

  return app;
}

declare module "fastify" {
  interface FastifyInstance {
    // The shared session helper route plugins receive as `auth` when they are registered.
    seatsAuth: AuthContext;
  }
}
