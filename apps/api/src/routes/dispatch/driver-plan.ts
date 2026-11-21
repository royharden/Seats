/** Own-driver publication metadata only. No contact or current driving-eligibility grant. */
import { withTransaction } from "@seats/db";
import { authorizeCurrentPurpose, liveServerSession } from "@seats/auth";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Clock } from "@seats/shared";
import type { Pool } from "pg";
import type { AuthContext } from "../../platform/session.ts";
import { readCurrentPublication } from "../../../../../packages/domain/dispatch/src/current-publication.ts";

const paramsSchema = z.object({ occurrenceId: z.string().uuid().toLowerCase() }).strict();
const querySchema = z.object({}).strict();
const wardSchema = z.string().uuid().toLowerCase();
const path = "/v1/dispatch/occurrences/:occurrenceId/driver-plan";
export interface DriverPlanRouteDeps { pool: Pool; clock: Clock; auth: AuthContext }
const boundary = {
  async onRequest(_request: FastifyRequest, reply: FastifyReply) { reply.header("Cache-Control", "no-store"); },
  errorHandler(error: Error & { statusCode?: number }, _request: FastifyRequest, reply: FastifyReply) {
    const clientError = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500;
    return reply.header("Cache-Control", "no-store").code(clientError ? 422 : 503)
      .send({ family: clientError ? "invalid_request" : "temporarily_unavailable" });
  },
};

/** D65 mounts once with the existing canonical pool/AuthContext. No new listener. */
export function registerDriverPlanRoutes(app: FastifyInstance, deps: DriverPlanRouteDeps): void {
  app.get(path, boundary, async (request, reply) => {
    const params = paramsSchema.safeParse(structuredClone(request.params));
    const query = querySchema.safeParse(structuredClone(request.query));
    const tenant = wardSchema.safeParse(request.headers["x-seats-ward"]);
    if (!params.success || !query.success || !tenant.success) return reply.code(422).send({ family: "invalid_request" });
    const key = Object.freeze({ tenantId: tenant.data, occurrenceId: params.data.occurrenceId });
    try {
      const admitted = await deps.auth.session(request);
      if (!admitted) return reply.code(401).send({ family: "forbidden" });
      const identity = Object.freeze({ userId: admitted.userId, sessionId: admitted.sessionId });
      const value = await withTransaction(deps.pool, async tx => {
        await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
        let ownPerson: string | null = null;
        let authorityDenied = false;
        const denied = () => { authorityDenied = true; return null; };
        const publication = await readCurrentPublication(tx, key, async (sameTx, sameKey) => {
          const ward = await deps.auth.ward(sameTx, request, sameKey.tenantId);
          if (!ward.ok || ward.actor.tenantId !== key.tenantId) return denied();
          const currentIdentity = await deps.auth.currentSession(sameTx, request);
          if (!currentIdentity || currentIdentity.userId !== identity.userId || currentIdentity.sessionId !== identity.sessionId) return denied();
          // Existing member-purpose admission supplies identity/ward context only.
          // Actual assignment scope comes from the server-owned driver-person filter.
          const current = await authorizeCurrentPurpose(sameTx, identity, { ...sameKey, purpose: "offer-own" });
          if (!current.ok || current.actor.actorId !== ward.actor.actorId || (ownPerson !== null && ownPerson !== current.actor.actorId)) return denied();
          ownPerson = current.actor.actorId;
          return { ...sameKey, actorId: ownPerson, audience: "driver", personIds: [ownPerson], authorityRevision: current.grant.authorityRevision };
        });
        // A missing/corrupt plan tuple or concurrent revision is not evidence of
        // membership loss. The browser clears its session on403, so reserve that
        // status for an observed authority denial, not an unreadable publication.
        if (!await liveServerSession(tx, identity)) return null;
        if (!publication) {
          if (authorityDenied) return null;
          throw new Error("Current publication unavailable");
        }
        if (!ownPerson) throw new Error("Driver identity unavailable");
        if (publication.kind === "no_plan") return { occurrenceId: key.occurrenceId, plan: publication };
        if (publication.legs.some(leg => leg.driverPersonId !== ownPerson)) throw new Error("Driver scope unavailable");
        return { occurrenceId: key.occurrenceId, plan: {
          kind: "published" as const, planId: publication.planId, planRevision: publication.planRevision, inputVersion: publication.inputVersion,
          legs: publication.legs.map(leg => ({ assignmentId: leg.assignmentId, direction: leg.direction, planRevision: leg.planRevision, ackStatus: leg.ackStatus })),
        } };
      });
      return value ? reply.send(value) : reply.code(403).send({ family: "forbidden" });
    } catch { return reply.code(503).send({ family: "temporarily_unavailable" }); }
  });
}
