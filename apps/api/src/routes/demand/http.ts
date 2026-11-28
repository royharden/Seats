/**
 * Shared HTTP rules for the WP-04 route plugins (routes/demand and routes/calendar).
 *
 * Card addition 012: one no-store hook; malformed input is a typed 422 before any session or database
 * work; an unexpected error is a neutral 500 with no internal text. Design decision 008 / additions 010, 011
 * and 013: credentials only through the AuthSeam; commands name the ward in tenant_context, other
 * routes in x-seats-ward; state changes need Origin == publicOrigin and the session's x-seats-csrf.
 */
import { authorizeActor, setTransactionContext, withTransaction, type Tx } from "@seats/db";
import { commandEnvelopeSchema, type AuthorizedContext, type Clock, type CommandEnvelope } from "@seats/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { DemandPayloadError } from "../../../../../packages/domain/demand/src/index.ts"; // PLACEHOLDER import path (RV0139 F6): becomes @seats/demand once D13 adds it to apps/api

export interface AuthSeam {
  hasCredentials(request: FastifyRequest): boolean;
  /** The session's authority for exactly `ward`, or null (unknown and not-yours wards look the same). */
  authenticate(request: FastifyRequest, tx: Tx, clock: Clock, ward: string): Promise<AuthorizedContext | null>;
  /** PLACEHOLDER(ruling-008 csrf): the request's x-seats-csrf equals this session's token. */
  csrfValid(request: FastifyRequest): Promise<boolean>;
}

/**
 * PLACEHOLDER(ruling-008 cookie auth) and PLACEHOLDER(ruling-008 csrf). The only place WP-04 routes
 * read credentials. Design decision T2-008 / additions 010 and 013: HTTP-only Secure SameSite session
 * cookies checked against current membership on every request, and x-seats-csrf verified by the foundation's
 * server verifier. When the foundation's helpers land on seats-r01/integration this seam is swapped for them in
 * one change. Until then the server injects a resolver (Better Auth getSession and the session's CSRF
 * token) and the seam authorizes through the foundation's authorizeActor for exactly the named ward.
 * No web or API check is claimed contract-04-complete.
 */
export interface SessionUserResolver {
  /** True when the request carries any session credential at all (absent -> 401, present but bad -> 403). */
  hasCredentials(request: FastifyRequest): boolean;
  /** The authenticated identity user id, or null for a missing, expired or revoked session. */
  userId(request: FastifyRequest): Promise<string | null>;
  /** This session's CSRF token, or null. */
  csrfToken(request: FastifyRequest): Promise<string | null>;
}

export function sessionAuthSeam(resolver: SessionUserResolver): AuthSeam {
  return {
    hasCredentials: (request) => resolver.hasCredentials(request),
    async authenticate(request, tx, _clock, ward) {
      const userId = await resolver.userId(request);
      return userId ? authorizeActor(tx, userId, ward) : null;
    },
    async csrfValid(request) {
      const sent = request.headers["x-seats-csrf"];
      const expected = await resolver.csrfToken(request);
      return typeof sent === "string" && sent.length > 0 && expected !== null && sent === expected;
    },
  };
}

export interface RouteOptions {
  pool: Pool;
  clock: Clock;
  /** Card addition 011: plugins take { pool, clock, auth }. Required: there is no default that admits anyone. */
  auth: AuthSeam;
  /** The single public origin web and API share (addition 010); state changes must come from it. */
  publicOrigin: string;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const FORBIDDEN = { family: "forbidden" } as const;
/** A missing record and someone else's produce these exact bytes. */
export const NOT_FOUND = { family: "not_found" } as const;
export const UNAVAILABLE = { family: "temporarily_unavailable" } as const;

export function invalid(issues: readonly string[] = []) {
  return { family: "invalid_request", issues };
}

/** Card addition 011: the ward a non-command route acts in comes only from this header. */
export function wardHeader(request: FastifyRequest): string | null {
  const value = request.headers["x-seats-ward"];
  return typeof value === "string" && UUID.test(value) ? value : null;
}

/** Addition 012 items 2-3 for every route of the plugin `app`. */
export function installResponseRules(app: FastifyInstance): void {
  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("cache-control", "no-store");
    return payload;
  });
  app.setErrorHandler(async (error, _request, reply) => {
    if (error instanceof DemandPayloadError) {
      return reply.code(422).send(invalid(error.issues));
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      return reply.code(422).send(invalid());
    }
    return reply.code(500).send(UNAVAILABLE);
  });
}

export type Command<R extends { family: string }> = (
  tx: Tx,
  authorized: AuthorizedContext,
  envelope: CommandEnvelope,
  receivedAt: Date,
) => Promise<R>;

/**
 * Runs one state-changing command: credentials (401), a typed 422 before any database work, the ward
 * header agreeing with the envelope, same origin and CSRF, then the session in the envelope's ward and
 * transaction-local RLS context. `status` maps the result family to an HTTP status.
 */
export function commandRunner(options: RouteOptions) {
  const { pool, clock, auth, publicOrigin } = options;
  return async function run<R extends { family: string }>(
    request: FastifyRequest,
    reply: FastifyReply,
    command: Command<R>,
    status: (family: string) => number,
    validate: (payload: unknown) => void,
    check?: (payload: unknown) => boolean,
  ) {
    // Trusted ingress time precedes all awaited credential, token and database work.
    const receivedAt = new Date(clock.now().getTime());
    if (!auth.hasCredentials(request)) {
      return reply.code(401).send(FORBIDDEN);
    }
    const parsed = commandEnvelopeSchema.safeParse(request.body);
    if (!parsed.success || (check && !check(parsed.data.payload))) {
      return reply.code(422).send(invalid());
    }
    try {
      validate(parsed.data.payload);
    } catch (error) {
      if (error instanceof DemandPayloadError) {
        return reply.code(422).send(invalid(error.issues));
      }
      throw error;
    }
    const header = request.headers["x-seats-ward"];
    if (header !== undefined && header !== parsed.data.tenant_context) {
      return reply.code(403).send(FORBIDDEN);
    }
    if (request.headers.origin !== publicOrigin || !(await auth.csrfValid(request))) {
      return reply.code(403).send(FORBIDDEN);
    }
    const result = await withTransaction(pool, async (tx) => {
      const authorized = await auth.authenticate(request, tx, clock, parsed.data.tenant_context);
      if (!authorized) {
        return FORBIDDEN as unknown as R;
      }
      await setTransactionContext(tx, authorized);
      return command(tx, authorized, parsed.data, receivedAt);
    });
    return reply.code(status(result.family)).send(result);
  };
}

/** Runs one read in the x-seats-ward ward; `null` from `read` is the neutral not-found. */
export function readRunner(options: RouteOptions) {
  const { pool, clock, auth } = options;
  return async function read<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    body: (tx: Tx, authorized: AuthorizedContext) => Promise<T | null>,
    validate?: () => string[] | null,
  ) {
    if (!auth.hasCredentials(request)) {
      return reply.code(401).send(FORBIDDEN);
    }
    const issues = validate ? validate() : null;
    if (issues) {
      return reply.code(422).send(invalid(issues));
    }
    const ward = wardHeader(request);
    if (!ward) {
      return reply.code(403).send(FORBIDDEN);
    }
    const value = await withTransaction(pool, async (tx) => {
      const authorized = await auth.authenticate(request, tx, clock, ward);
      if (!authorized) {
        return { kind: "forbidden" as const };
      }
      await setTransactionContext(tx, authorized);
      return { kind: "ok" as const, value: await body(tx, authorized) };
    });
    if (value.kind === "forbidden") {
      return reply.code(403).send(FORBIDDEN);
    }
    if (value.value === null) {
      return reply.code(404).send(NOT_FOUND);
    }
    return reply.code(200).send(value.value);
  };
}

/** Status for the contract's typed result families. */
export function familyStatus(family: string): number {
  switch (family) {
    case "committed":
      return 201;
    case "already_applied":
      return 200;
    case "forbidden":
      return 403;
    case "missing_fact":
      return 422;
    default:
      return 409;
  }
}
