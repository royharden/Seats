import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { setTransactionContext, withTransaction } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose } from "@seats/auth";
import type { RouteDeps } from "../../platform/session.ts";
import { currentAuthorizedOccurrences } from "../people/readiness.ts";
import { ordinaryDateRange, readOrdinaryOccurrences } from "../../../../../packages/domain/calendar/src/ordinary-picker.ts";
import { ensureOrdinarySundays } from "../../../../../packages/domain/calendar/src/ordinary-materialize.ts";

/** Foundation mounts once with canonical AuthContext. No one-off metadata,
 * public discovery, new audience grant, calendar mutation or listener. */
export function registerOrdinaryOccurrenceRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get<{ Querystring: { from?: unknown; to?: unknown } }>("/v1/demand/occurrences", {
    onRequest: async (_request: FastifyRequest, reply: FastifyReply) => { reply.header("cache-control", "no-store"); },
    preHandler: deps.auth.requireSession,
  }, async (request, reply) => {
    const { from, to } = request.query;
    if (!ordinaryDateRange(from, to) || typeof to !== "string") return reply.code(422).send({ family: "invalid_request" });
    const session = await deps.auth.session(request);
    if (!session) return reply.code(401).send({ family: "forbidden" });
    try {
      const result = await withTransaction(deps.pool, async tx => {
        const ward = await deps.auth.ward(tx, request);
        if (!ward.ok) return null;
        await setTransactionContext(tx, ward.actor);
        const scope = { tenantId: ward.actor.tenantId, purpose: "calendar-read" as const };
        const current = await authorizeCurrentPurpose(tx, session, scope);
        if (!current.ok) return null;
        // No scheduler makes Sundays yet (WP-06); the picker makes the upcoming ones exist.
        await ensureOrdinarySundays(tx, current.actor.tenantId, from, to);
        const ids = await currentAuthorizedOccurrences(tx, current.actor, from, to);
        if (ids === null) return null;
        const occurrences = await readOrdinaryOccurrences(tx, current.actor, from, to, ids);
        // READ COMMITTED sees authority/version changes that occurred during the
        // metadata read. A changed grant discards all private rows before reply.
        return await recheckCurrentPurpose(tx, current.grant, scope) ? occurrences : null;
      });
      return result === null ? reply.code(403).send({ family: "forbidden" }) : reply.send({ value: result });
    } catch { return reply.code(503).send({ family: "temporarily_unavailable" }); }
  });
}
