import { applyFoundationCommand } from "@seats/commands";
import { authorizeActor, setTransactionContext, withTransaction } from "@seats/db";
import { commandEnvelopeSchema, type Clock } from "@seats/shared";
import { fromNodeHeaders } from "better-auth/node";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { applyResponsePolicies } from "../platform/http.ts";
import type { SeatsAuth } from "./auth.ts";

export interface ServerOptions {
  pool: Pool;
  clock: Clock;
  auth: SeatsAuth;
  publicOrigin: string;
  // Migration versions this build needs before it reports ready.
  requiredMigrations: readonly string[];
}

function webRequest(request: FastifyRequest, origin: string): Request {
  const url = new URL(request.url, origin);
  const headers = fromNodeHeaders(request.headers);
  const hasBody = request.method !== "GET" && request.method !== "HEAD" && request.body !== undefined;
  return new Request(url, {
    method: request.method,
    headers,
    body: hasBody ? JSON.stringify(request.body) : undefined,
  });
}

export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const { pool, clock, auth, publicOrigin, requiredMigrations } = options;
  const app = Fastify({ logger: false });
  // Addition 012: no-store on every response and neutral 404/422/500, for the foundation's routes
  // and every plugin registered on this app.
  applyResponsePolicies(app);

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

  // Better Auth owns /v1/auth/*: phone OTP send/verify, session read and sign-out.
  app.route({
    method: ["GET", "POST"],
    url: "/v1/auth/*",
    handler: async (request, reply) => {
      const response = await auth.handler(webRequest(request, publicOrigin));
      reply.status(response.status);
      for (const [key, value] of response.headers) {
        if (key.toLowerCase() !== "set-cookie") {
          reply.header(key, value);
        }
      }
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) {
        reply.header("set-cookie", cookies);
      }
      return reply.send(response.body ? await response.text() : null);
    },
  });

  app.post("/v1/commands", async (request, reply) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
    if (!session) {
      return reply.code(401).send({ family: "forbidden" });
    }
    const parsed = commandEnvelopeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_envelope" });
    }
    const envelope = parsed.data;
    return withTransaction(pool, async (tx) => {
      const authorized = await authorizeActor(tx, session.user.id, envelope.tenant_context);
      if (!authorized) {
        return { family: "forbidden" };
      }
      await setTransactionContext(tx, authorized);
      return applyFoundationCommand(tx, authorized, envelope, clock);
    });
  });

  return app;
}
