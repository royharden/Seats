import type { FastifyInstance } from "fastify";
import { setTransactionContext, withTransaction } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose } from "@seats/auth";
import type { RouteDeps } from "../../platform/session.ts";
import { candidateCursor, readCandidatePage } from "./audience-candidate-page.ts";

export function registerEventAudienceCandidates(app: FastifyInstance, deps: RouteDeps): void {
  app.get("/v1/calendar/events/audience-candidates", {
    onRequest: async (_request, reply) => { reply.header("cache-control", "no-store"); },
    preHandler: deps.auth.requireSession,
  }, async (request, reply) => {
    const after = candidateCursor(request.query);
    if (after === undefined) return reply.code(422).send({ family: "invalid_request" });
    try {
      const session = await deps.auth.session(request);
      if (!session) return reply.code(401).send({ family: "forbidden" });
      const page = await withTransaction(deps.pool, async tx => {
        const ward = await deps.auth.ward(tx, request);
        if (!ward.ok) return null;
        await setTransactionContext(tx, ward.actor);
        const scope = { tenantId: ward.actor.tenantId, purpose: "create-event" as const };
        const current = await authorizeCurrentPurpose(tx, session, scope);
        if (!current.ok || current.actor.actorId !== ward.actor.actorId || current.actor.tenantId !== scope.tenantId) return null;
        const result = await readCandidatePage(tx, scope.tenantId, after);
        return await recheckCurrentPurpose(tx, current.grant, scope) ? result : null;
      });
      return page === null ? reply.code(403).send({ family: "forbidden" }) : reply.send({ value: page });
    } catch {
      return reply.code(503).send({ family: "temporarily_unavailable" });
    }
  });
}
