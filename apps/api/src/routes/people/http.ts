/**
 * Shared HTTP plumbing for the WP-02 routes (people, account, consent). The foundation's bootstrap mounts the
 * three plugins with `{ pool, clock, auth }` (apps/api/src/bootstrap/routes.ts, card addition 008).
 * The app owns no-store, the neutral not-found and the error policy (apps/api/src/platform/http.ts);
 * each plugin adds only its own id check, scoped to its own routes.
 *
 * Sessions are the foundation's (Better Auth) HTTP-only cookies, never a bearer header (ruling
 * decisions.T2-008). Every member request names its ward in `x-seats-ward` and is authorized against
 * the session on each call through seats_authorize (design decision T2-009 item 4), so a removed seat or ended
 * authority takes effect on the next request. Bodies of refusals carry only the domain's neutral message.
 */
import { setTransactionContext, withTransaction, type Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { SessionUnavailable } from "../../platform/canonical-session.ts";
import type { AuthContext } from "../../platform/session.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { SessionIdentity } from "@seats/auth";
import { refuse, type Refusal, type Result } from "@seats/people";
import type { SeatsAuth } from "../../bootstrap/auth.ts";

/** Legacy exported label retained for compatibility; canonicalContext is mandatory below. */
export const PLACEHOLDER_COOKIE_AUTH = "ruling-008 cookie auth";
/** The single seam the foundation's CSRF verifier replaces (design decision 008, card addition 013). */
export const PLACEHOLDER_CSRF = "ruling-008 csrf";
export const CSRF_HEADER = "x-seats-csrf";
export const WARD_HEADER = "x-seats-ward";

export interface RouteDeps {
  pool: Pool;
  clock: Clock;
  auth: SeatsAuth;
}

export const SIGN_IN_REQUIRED = { error: "sign-in-required", message: "Sign in to continue." } as const;
/** One body for an unknown ward, a ward that is not the caller's, and a refused cross-site request. */
export const NOT_ALLOWED = { family: "forbidden", message: "That is not available." } as const;
export const INVALID_ID = { family: "invalid", message: "That id is not valid." } as const;

const STATUS: Record<Refusal["family"], number> = {
  forbidden: 403,
  not_found: 404,
  invalid: 422,
  missing_fact: 422,
  known_policy_denial: 422,
  version_conflict: 409,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Review F22, card addition 012, review RV0135 N3/N4 on the wiring. Installed by each WP-02 plugin on
 * its own encapsulated scope, so it applies to that plugin's routes only: a route parameter named
 * "...Id" must be a UUID (typed 422, before any database work).
 */
export function installIdGuard(scope: FastifyInstance): void {
  scope.addHook("preValidation", async (request, reply) => {
    const params = (request.params ?? {}) as Record<string, unknown>;
    for (const [name, value] of Object.entries(params)) {
      if (name.endsWith("Id") && (typeof value !== "string" || !UUID.test(value))) {
        return reply.code(422).send(INVALID_ID);
      }
    }
  });
}

/** Mounts a WP-02 route group in its own encapsulated scope, with the id check on that scope only. */
export function scoped(app: FastifyInstance, routes: (scope: FastifyInstance) => void): void {
  void app.register(async (scope) => {
    installIdGuard(scope);
    routes(scope);
  });
}

/**
 * Canonical cookie admission only, never a direct SDK or bearer fallback.
 * Protected work additionally uses currentSession/ward in the caller transaction.
 */
function canonicalContext(request: FastifyRequest): AuthContext {
  const auth = request.server.seatsAuth;
  if (!auth || typeof auth.session !== "function" || typeof auth.currentSession !== "function"
    || typeof auth.ward !== "function" || typeof auth.csrfAllows !== "function") throw new SessionUnavailable();
  return auth;
}
export async function sessionIdentity(_deps: RouteDeps, request: FastifyRequest): Promise<SessionIdentity | null> {
  const identity = await canonicalContext(request).session(request);
  return identity ? { authUserId: identity.userId } : null;
}

/**
 * Legacy exported helper. Transaction wrappers below require canonical csrfAllows
 * (configured Origin, actual Host, per-session token); this helper grants no bypass.
 */
export function sameOrigin(request: FastifyRequest): boolean {
  if (!STATE_CHANGING.has(request.method)) return true;
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (typeof origin !== "string" || typeof host !== "string") return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** Card addition 012: a malformed id in a body or query is a typed 422 before any database work. */
export function invalidId(): Result<never> {
  return refuse("invalid", "id", INVALID_ID.message);
}

/** The ward the request names in `x-seats-ward`, when it is a UUID; never a query string or body field. */
export function namedWard(request: FastifyRequest): string | null {
  const value = request.headers[WARD_HEADER];
  return typeof value === "string" && UUID.test(value) ? value : null;
}

/** Sends a domain result: 200 with the value, or the refusal's status with its neutral message only. */
export function send<T>(reply: FastifyReply, result: Result<T>): FastifyReply {
  if (result.ok) return reply.code(200).send({ value: result.value });
  return reply.code(STATUS[result.family]).send({ family: result.family, message: result.message });
}

async function guarded<T>(reply: FastifyReply, run: () => Promise<Result<T> | null>): Promise<FastifyReply> {
  let outcome: Result<T> | null;
  try {
    outcome = await run();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("not a calendar date")) {
      return reply.code(422).send({ family: "invalid", message: "Use a date like 2026-10-11." });
    }
    throw error;
  }
  if (outcome === null) return reply.code(403).send(NOT_ALLOWED);
  return send(reply, outcome);
}

/**
 * Runs fn as the signed-in member of the ward the request names, in one transaction with the
 * foundation's context set. No session: 401. A cross-site state change, a missing or malformed ward,
 * an unknown ward or one where the session has no membership: the same 403.
 */
export async function asMember<T>(
  deps: RouteDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  fn: (tx: Tx, actor: AuthorizedContext, identity: SessionIdentity) => Promise<Result<T>>,
): Promise<FastifyReply> {
  const auth = canonicalContext(request);
  const identity = await auth.session(request);
  if (!identity) return reply.code(401).send(SIGN_IN_REQUIRED);
  const ward = namedWard(request);
  if (!auth.csrfAllows(request, identity) || !ward) return reply.code(403).send(NOT_ALLOWED);
  return guarded(reply, () =>
    withTransaction(deps.pool, async (tx) => {
      const current = await auth.ward(tx, request, ward);
      if (!current.ok) return null;
      await setTransactionContext(tx, current.actor);
      return fn(tx, current.actor, { authUserId: identity.userId });
    }),
  );
}

/**
 * Runs fn for a signed-in identity that may not yet act in any ward (claiming a record, activating,
 * joining). No session: 401. A cross-site state change: 403. The domain function decides everything else.
 */
export async function asSignedIn<T>(
  deps: RouteDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  fn: (tx: Tx, identity: SessionIdentity) => Promise<Result<T>>,
): Promise<FastifyReply> {
  const auth = canonicalContext(request);
  const identity = await auth.session(request);
  if (!identity) return reply.code(401).send(SIGN_IN_REQUIRED);
  if (!auth.csrfAllows(request, identity)) return reply.code(403).send(NOT_ALLOWED);
  return guarded(reply, () => withTransaction(deps.pool, async tx => {
    const current = await auth.currentSession(tx, request);
    return current ? fn(tx, { authUserId: current.userId }) : null;
  }));
}

/**
 * Runs fn with no session, for the public join-code and no-phone requests. A cross-site state change is
 * refused like any other (403); the domain function decides everything else.
 */
export async function asPublic<T>(deps: RouteDeps, request: FastifyRequest, reply: FastifyReply, fn: (tx: Tx) => Promise<Result<T>>): Promise<FastifyReply> {
  const auth = canonicalContext(request);
  const identity = await auth.session(request);
  if (!auth.csrfAllows(request, identity)) return reply.code(403).send(NOT_ALLOWED);
  return guarded(reply, () => withTransaction(deps.pool, fn));
}

/**
 * Review N8 / contract 04: the origin a public request is rate-limited by is the address the server
 * observed, `request.ip`. Fastify derives it from the socket unless the app was built with an explicit
 * `trustProxy` setting (the foundation's bootstrap; none locally), so a client-sent X-Forwarded-For never chooses it.
 */
export function observedOrigin(request: FastifyRequest): string {
  return request.ip;
}

export function body(request: FastifyRequest): Record<string, unknown> {
  const value = request.body;
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
