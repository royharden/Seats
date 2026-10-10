/**
 * WP-02 sign-in and joining routes. Every unauthenticated reply is neutral. Codes are delivered to the
 * VerifyPort only after the transaction commits; the code never appears in a response.
 * PLACEHOLDER seats-d02-api-wiring (see ../people/http.ts); the VerifyPort is the
 * PLACEHOLDER seats-d02-verify-adapter until Better Auth / Twilio Verify replace it.
 */
import { withTransaction } from "@seats/db";
import type { FastifyInstance } from "fastify";
import {
  completeActivation,
  completeInvitedJoin,
  requestSignInCode,
  startActivation,
  startInvitedJoin,
  verifySignIn,
  type Issued,
  type VerifyPort,
} from "../../../../../packages/domain/auth/src/index.ts";
import { ok, type Result, type Roles } from "../../../../../packages/domain/people/src/index.ts";
import { asMember, body, installHttpGuards, send, text, type RouteDeps } from "../people/http.ts";

export interface AuthRouteDeps extends RouteDeps {
  verify: VerifyPort;
}

/** Commits first, then delivers; the response carries only the opaque handle and the neutral message. */
async function issue(deps: AuthRouteDeps, run: (tx: Parameters<Parameters<typeof withTransaction>[1]>[0]) => Promise<Result<Issued>>): Promise<Result<{ challengeId: string; message: string }>> {
  const result = await withTransaction(deps.pool, run);
  if (!result.ok) return result;
  if (result.value.delivery) await deps.verify.deliver(result.value.delivery);
  return ok({ challengeId: result.value.challengeId, message: result.value.message });
}

function roles(value: unknown): Roles {
  const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return { rider: input.rider === true, driver: input.driver === true };
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  installHttpGuards(app);
  app.post("/v1/auth/code", async (request, reply) => {
    const input = body(request);
    const kind = input.kind === "email" ? "email" : "phone";
    return send(reply, await issue(deps, async (tx) => ok(await requestSignInCode(tx, deps.clock, { kind, value: text(input.value) }))));
  });

  // BL-004 G2: signing out ends this session; anything later sent with its token is unauthenticated,
  // so a late response or action meant for the previous adult on a shared device is discarded.
  // Review F20: the route authenticates the presented token first (setting its own ward and person),
  // and the function hashes that raw token and ends it only within that context.
  app.post("/v1/auth/sign-out", (request, reply) =>
    asMember(deps, request, reply, async (tx) => {
      const token = (request.headers.authorization ?? "").slice("Bearer ".length);
      const rows = await tx.query<{ ended: boolean }>(`SELECT seats_auth_end_session($1) AS ended`, [token]);
      return ok({ signedOut: rows[0]?.ended === true });
    }),
  );

  app.post("/v1/auth/verify", async (request, reply) => {
    const input = body(request);
    return send(reply, await withTransaction(deps.pool, (tx) => verifySignIn(tx, deps.clock, { challengeId: text(input.challengeId), code: text(input.code) })));
  });

  app.post("/v1/activation/start", async (request, reply) => {
    const input = body(request);
    return send(reply, await issue(deps, (tx) => startActivation(tx, deps.clock, { token: text(input.token), phone: text(input.phone) })));
  });

  app.post("/v1/activation/complete", async (request, reply) => {
    const input = body(request);
    return send(
      reply,
      await withTransaction(deps.pool, (tx) =>
        completeActivation(tx, deps.clock, { token: text(input.token), challengeId: text(input.challengeId), code: text(input.code) }),
      ),
    );
  });

  app.post("/v1/join/start", async (request, reply) => {
    const input = body(request);
    return send(
      reply,
      await issue(deps, (tx) =>
        startInvitedJoin(tx, deps.clock, {
          token: text(input.token),
          phone: text(input.phone),
          givenName: text(input.givenName) || undefined,
          birthDate: text(input.birthDate) || undefined,
          expectedTenantId: text(input.expectedTenantId) || undefined,
        }),
      ),
    );
  });

  app.post("/v1/join/complete", async (request, reply) => {
    const input = body(request);
    return send(
      reply,
      await withTransaction(deps.pool, (tx) =>
        completeInvitedJoin(tx, deps.clock, {
          token: text(input.token),
          challengeId: text(input.challengeId),
          code: text(input.code),
          roles: roles(input.roles),
          messageLanguage: typeof input.messageLanguage === "string" ? input.messageLanguage : undefined,
        }),
      ),
    );
  });
}
