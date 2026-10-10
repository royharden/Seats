/**
 * Shared HTTP plumbing for the WP-02 routes (people, auth, consent).
 * PLACEHOLDER seats-d02-api-wiring: the API package does not yet depend on @seats/people,
 * @seats/auth or @seats/consent (apps/api/package.json is D13's), so the route modules import them by
 * relative path, and register on an app the caller builds. D13's bootstrap mounts them at integration.
 *
 * Every request authenticates on each call from the bearer session and the membership's current
 * capabilities, so a removed seat or ended authority takes effect on the next request. Bodies of
 * refusals carry only the domain's neutral message.
 */
import { authenticateSession, setTransactionContext, withTransaction, type Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Refusal, Result } from "../../../../../packages/domain/people/src/index.ts";

export const PLACEHOLDER_API_WIRING = "seats-d02-api-wiring";

export interface RouteDeps {
  pool: Pool;
  clock: Clock;
}

export const SIGN_IN_REQUIRED = { error: "sign-in-required", message: "Sign in to continue." } as const;

const STATUS: Record<Refusal["family"], number> = {
  forbidden: 403,
  not_found: 404,
  invalid: 422,
  missing_fact: 422,
  known_policy_denial: 422,
  version_conflict: 409,
};

const GUARDED = Symbol.for("seats.d02.http-guards");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const INTERNAL_ERROR = { error: "internal", message: "Something went wrong. Try again." } as const;
export const INVALID_ID = { family: "invalid", message: "That id is not valid." } as const;

/**
 * Review F22. Installed once per app by every WP-02 route plugin: every response is no-store; a route
 * parameter named "...Id" must be a UUID (typed 422, before any database work); an unhandled error is
 * a neutral 500 that carries no internal text.
 */
export function installHttpGuards(app: FastifyInstance): void {
  const marked = app as FastifyInstance & { [GUARDED]?: boolean };
  if (marked[GUARDED]) return;
  marked[GUARDED] = true;
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("cache-control", "no-store");
    return payload;
  });
  app.addHook("preValidation", async (request, reply) => {
    const params = (request.params ?? {}) as Record<string, unknown>;
    for (const [name, value] of Object.entries(params)) {
      if (name.endsWith("Id") && (typeof value !== "string" || !UUID.test(value))) {
        return reply.code(422).send(INVALID_ID);
      }
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    const status = typeof (error as { statusCode?: number }).statusCode === "number" ? (error as { statusCode: number }).statusCode : 500;
    if (status >= 400 && status < 500) return reply.code(status).send({ family: "invalid", message: "That request is not valid." });
    return reply.code(500).send(INTERNAL_ERROR);
  });
}

export function bearer(request: FastifyRequest): string {
  const header = request.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
}

/** Sends a domain result: 200 with the value, or the refusal's status with its neutral message only. */
export function send<T>(reply: FastifyReply, result: Result<T>): FastifyReply {
  if (result.ok) return reply.code(200).header("cache-control", "no-store").send({ value: result.value });
  return reply.code(STATUS[result.family]).header("cache-control", "no-store").send({ family: result.family, message: result.message });
}

/**
 * Runs fn as the signed-in member in one transaction with the foundation's context set. A missing,
 * unknown or expired session gets the same 401 body.
 */
export async function asMember<T>(
  deps: RouteDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  fn: (tx: Tx, actor: AuthorizedContext) => Promise<Result<T>>,
): Promise<FastifyReply> {
  const token = bearer(request);
  if (!token) return reply.code(401).header("cache-control", "no-store").send(SIGN_IN_REQUIRED);
  let outcome: Result<T> | null;
  try {
    outcome = await withTransaction(deps.pool, async (tx) => {
      const actor = await authenticateSession(tx, token, deps.clock);
      if (!actor) return null;
      await setTransactionContext(tx, actor);
      return fn(tx, actor);
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("not a calendar date")) {
      return reply.code(422).header("cache-control", "no-store").send({ family: "invalid", message: "Use a date like 2026-10-11." });
    }
    throw error;
  }
  if (outcome === null) return reply.code(401).header("cache-control", "no-store").send(SIGN_IN_REQUIRED);
  return send(reply, outcome);
}

/** Runs fn with no session (sign-in, links). */
export async function asAnonymous<T>(deps: RouteDeps, reply: FastifyReply, fn: (tx: Tx) => Promise<Result<T>>): Promise<FastifyReply> {
  return send(reply, await withTransaction(deps.pool, fn));
}

export function body(request: FastifyRequest): Record<string, unknown> {
  const value = request.body;
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}
