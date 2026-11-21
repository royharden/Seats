// Shared browser-session helper for every route plugin (rulings T2-008 and T2-009, additions 010
// and 011). A plugin receives `{ pool, clock, auth }` and uses `auth` for three things only:
//   1. who is signed in: the HTTP-only session cookie, read against the database on every request
//      (no cookie cache), so a signed-out or deleted session is refused at once. Bearer
//      `Authorization` headers are stripped before the session library sees the request.
//   2. CSRF on POST, PUT, PATCH and DELETE: the Origin must equal the one public origin, and a
//      signed-in request must carry the per-session token from GET /v1/auth/csrf (a no-store JSON
//      body, never a cookie the page can read) in `x-seats-csrf` (addition 013).
//   3. which ward: a command names it in the envelope's tenant_context, every other member route in
//      `x-seats-ward`; either way it is authorized through seats_authorize on this request. "No such
//      ward" and "not your ward" are the same neutral 403, and a header that disagrees with the
//      envelope is refused. The ward never comes from a query string or a free body field.
import { createHmac, timingSafeEqual } from "node:crypto";
import { authorizeActor, type Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { SeatsAuth } from "../bootstrap/auth.ts";
import { SessionUnavailable, type CanonicalSessionResolver } from "./canonical-session.ts";

export const CSRF_HEADER = "x-seats-csrf";
export const WARD_HEADER = "x-seats-ward";
const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The only refusal bodies a plugin sends for session, CSRF and ward problems. 401 and 403 bodies are
// identical on purpose: they say nothing about which check failed.
export const REFUSED = { family: "forbidden" } as const;
export const INVALID = { error: "invalid_request" } as const;

export interface SessionIdentity {
  userId: string;
  sessionId: string;
}

export type Refusal = { status: 401 | 403 | 422; body: typeof REFUSED | typeof INVALID };
export type WardResult = { ok: true; actor: AuthorizedContext } | ({ ok: false } & Refusal);

export interface AuthContext {
  // Canonical cookie preflight for this request, or null. Never bearer auth.
  // Cached admission is not a grant: protected Tx work must use currentSession/ward.
  session(request: FastifyRequest): Promise<SessionIdentity | null>;
  // The CSRF token a signed-in browser sends back in x-seats-csrf.
  // Call FIRST in an explicit READ COMMITTED Tx, before protected reads/row locks.
  currentSession(tx: Tx, request: FastifyRequest): Promise<SessionIdentity | null>;
  csrfToken(session: SessionIdentity): string;
  // Origin check (all state-changing requests) plus token check (when signed in).
  csrfAllows(request: FastifyRequest, session: SessionIdentity | null): boolean;
  // Fastify preHandler: a session is required, and a state-changing request must pass CSRF.
  requireSession(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  // The ward for this request, authorized for the signed-in person inside `tx`.
  ward(tx: Tx, request: FastifyRequest, envelopeWard?: string): Promise<WardResult>;
  refuse(reply: FastifyReply, refusal: Refusal): FastifyReply;
}

export interface RouteDeps {
  pool: Pool;
  clock: Clock;
  auth: AuthContext;
}

export interface AuthContextOptions {
  auth: SeatsAuth;
  resolver: CanonicalSessionResolver;
  publicOrigin: string;
  secret: string;
}



export function sessionHeaders(request: FastifyRequest): Headers {
  const headers = fromNodeHeaders(request.headers);
  headers.delete("authorization");
  return headers;
}

function sameToken(given: string, expected: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createAuthContext(options: AuthContextOptions): AuthContext {
  if (typeof options.resolver?.resolve !== "function" || typeof options.resolver?.current !== "function"
    || typeof options.secret !== "string" || !options.secret) throw new SessionUnavailable();
  const resolved = new WeakMap<FastifyRequest, Promise<SessionIdentity | null>>();
  const publicUrl = new URL(options.publicOrigin);
  const origin = publicUrl.origin;
  const context: AuthContext = {
    session(request) {
      let pending = resolved.get(request);
      if (!pending) {
        pending = options.resolver.resolve(sessionHeaders(request));
        resolved.set(request, pending);
      }
      return pending;
    },
    async currentSession(tx, request) {
      const identity = await context.session(request);
      return identity ? options.resolver.current(tx, identity) : null;
    },
    csrfToken(session) {
      return createHmac("sha256", options.secret).update(`seats-csrf:${session.sessionId}`).digest("base64url");
    },
    csrfAllows(request, session) {
      if (!STATE_CHANGING.has(request.method)) {
        return true;
      }
      if (request.headers.origin !== origin) {
        return false;
      }
      // Check the actual Host as well as Origin. Forwarded host headers do not confer trust.
      const host = request.headers.host;
      if (typeof host !== "string" || host.toLowerCase() !== publicUrl.host.toLowerCase()) {
        return false;
      }
      if (!session) {
        return true;
      }
      const given = request.headers[CSRF_HEADER];
      return typeof given === "string" && sameToken(given, context.csrfToken(session));
    },
    async requireSession(request, reply) {
      const session = await context.session(request);
      if (!session) {
        await reply.code(401).send(REFUSED);
        return;
      }
      if (!context.csrfAllows(request, session)) {
        await reply.code(403).send(REFUSED);
      }
    },
    async ward(tx, request, envelopeWard) {
      const session = await context.currentSession(tx, request);
      if (!session) {
        return { ok: false, status: 401, body: REFUSED };
      }
      const header = request.headers[WARD_HEADER];
      if (header !== undefined && (typeof header !== "string" || !UUID.test(header))) {
        return { ok: false, status: 422, body: INVALID };
      }
      if (envelopeWard !== undefined && (typeof envelopeWard !== "string" || !UUID.test(envelopeWard))) {
        return { ok: false, status: 422, body: INVALID };
      }
      if (envelopeWard !== undefined && header !== undefined && header.toLowerCase() !== envelopeWard.toLowerCase()) {
        return { ok: false, status: 403, body: REFUSED };
      }
      const ward = envelopeWard ?? header;
      if (ward === undefined) {
        return { ok: false, status: 422, body: INVALID };
      }
      const actor = await authorizeActor(tx, session.userId, ward);
      return actor ? { ok: true, actor } : { ok: false, status: 403, body: REFUSED };
    },
    refuse(reply, refusal) {
      return reply.code(refusal.status).send(refusal.body);
    },
  };
  return context;
}
