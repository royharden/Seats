/** Actual requester command/read mounts. Foundation owns registration in root.
 * Every protected transaction starts with the canonical current-session ward fence.
 * No listener, SDK credential parser, fake authority or publication policy lives here. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { setTransactionContext, withTransaction, type Tx } from "@seats/db";
import { commandEnvelopeSchema, type AuthorizedContext } from "@seats/shared";
import { readCurrentMemberFacts, shareHousehold, wardToday } from "@seats/people";
import type { RouteDeps } from "../../platform/session.ts";
import { submitRideRequest, parsePayload } from "../../../../../packages/domain/demand/src/submit.ts";
import { peopleRiderAgeFacts } from "../../../../../packages/domain/demand/src/people-adapter.ts";
import { answerSeats, cancelRideRequest } from "../../../../../packages/domain/demand/src/answers.ts";
import { DemandPayloadError } from "../../../../../packages/domain/demand/src/results.ts";
import { homeAddressStore } from "../../../../../packages/domain/demand/src/home-address.ts";
import { createRequesterEntryDependencies } from "../../../../../packages/domain/demand/src/requester-entry-dependencies.ts";
import { readOwnStoredRequestStatus } from "../../../../../packages/domain/demand/src/stored-request-status.ts";
import { readOwnRequestIndex } from "../../../../../packages/domain/demand/src/own-request-index.ts";
import type { StoredRequestDependencies } from "../../../../../packages/domain/demand/src/stored-request-status.ts";
import { familyStatus } from "./http.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const denied = { family: "forbidden" } as const;

export function registerRequesterRoutes(app: FastifyInstance, deps: RouteDeps): void {
  async function authorize(tx: Tx, request: FastifyRequest, ward?: string): Promise<AuthorizedContext | null> {
    const current = await deps.auth.ward(tx, request, ward);
    if (!current.ok || !current.actor.capabilities.includes("member")) return null;
    await setTransactionContext(tx, current.actor);
    return current.actor;
  }
  const privateRoute = { onRequest: async (_request: FastifyRequest, reply: import("fastify").FastifyReply) => { reply.header("cache-control", "no-store"); }, preHandler: deps.auth.requireSession };
  function statusDependencies(actor: AuthorizedContext, today: string): StoredRequestDependencies {
    return {
      currentPrincipal: async () => ({ tenantId: actor.tenantId, actorId: actor.actorId, revision: "canonical-current-transaction" }),
      currentRiderFacts: async (db, tenantId, ids, on) => {
        if (tenantId !== actor.tenantId) return new Map();
        const facts = await readCurrentMemberFacts(db, actor, ids, on, today);
        return new Map(facts.ok ? facts.value.people.filter(p => p.age !== null)
          .map(p => [p.personId, { isChild: p.age! < 18, authorized: true }]) : []);
      },
      async withLeaders(db, tenantId, requestId, leg) {
        const rows = await db.query<{owner: string}>(`SELECT item->>'owner' AS owner
          FROM ride_request r JOIN occurrence o USING (tenant_id,occurrence_id)
          JOIN dispatch_plan p ON p.tenant_id=o.tenant_id AND p.occurrence_id=o.occurrence_id AND p.plan_revision=o.publication_revision
          JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
          CROSS JOIN LATERAL jsonb_array_elements(q.result->'unmet') item
          WHERE r.tenant_id=$1 AND r.request_id=$2 AND r.requested_by=$3 AND item->>'legId'=r.request_id::text || ':' || $4::text`,
          [tenantId, requestId, actor.actorId, leg]);
        if (rows.length !== 1) return null;
        return rows[0]?.owner === "with_leaders" ? true : rows[0]?.owner === "automatic" ? false : null;
      },
    };
  }
  app.get<{ Querystring: { occurrenceId?: string } }>("/v1/demand/own-requests", privateRoute, async (request, reply) => {
    if (typeof request.query.occurrenceId !== "string" || !UUID.test(request.query.occurrenceId)) return reply.code(404).send(denied);
    const result = await withTransaction(deps.pool, async tx => {
      const actor = await authorize(tx, request);
      if (!actor) return { kind: "neutral" } as const;
      const today = await wardToday(tx, actor.tenantId, deps.clock.now());
      const indexed = await readOwnRequestIndex(tx, request.query.occurrenceId!, statusDependencies(actor, today));
      const after = await authorize(tx, request);
      return after && after.tenantId === actor.tenantId && after.actorId === actor.actorId ? indexed : { kind: "neutral" } as const;
    });
    return result.kind === "ready" ? reply.send({ value: { requestIds: result.requestIds, openRequestIds: result.openRequestIds } })
      : reply.code(result.kind === "neutral" ? 404 : 503).send({ family: result.kind === "neutral" ? "forbidden" : "temporarily_unavailable" });
  });
  app.post("/v1/demand/requests", privateRoute, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const receivedAt = new Date(deps.clock.now().getTime());
    const envelope = commandEnvelopeSchema.safeParse(request.body);
    if (!envelope.success) return reply.code(422).send({ family: "invalid_request" });
    try { parsePayload(envelope.data.payload); }
    catch (error) {
      if (error instanceof DemandPayloadError) return reply.code(422).send({ family: "invalid_request" });
      throw error;
    }
    const result = await withTransaction(deps.pool, async tx => {
      const actor = await authorize(tx, request, envelope.data.tenant_context);
      if (!actor) return denied;
      const today = await wardToday(tx, actor.tenantId, deps.clock.now());
      const dependencies = createRequesterEntryDependencies({ homeAddress: homeAddressStore,
        sameHousehold: (db, _tenant, left, right) => shareHousehold(db, left, right),
        authority: { async current(db, tenantId, requesterId, riderId, on) {
          if (tenantId !== actor.tenantId || requesterId !== actor.actorId) return null;
          const facts = await readCurrentMemberFacts(db, actor, [riderId], on, today);
          const person = facts.ok ? facts.value.people[0] : undefined;
          return person ? { tenantId, principalId: actor.actorId, subjectId: person.personId, allowed: true,
            revision: person.revision.authority } : null;
        } },
      });
      return submitRideRequest(tx, actor, envelope.data, deps.clock, receivedAt, dependencies);
    });
    return reply.code(familyStatus(result.family)).send(result);
  });
  // The requester cancels their own request before a plan assigns it. The id in the path and the
  // envelope must agree; the ward comes from the envelope like every command.
  for (const action of ["cancel", "confirm"] as const) app.post<{ Params: { requestId: string } }>(`/v1/demand/requests/:requestId/${action}`, privateRoute, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const receivedAt = deps.clock.now();
    const envelope = commandEnvelopeSchema.safeParse(request.body);
    const payload = envelope.success ? envelope.data.payload as { request_id?: unknown } | null : null;
    if (!envelope.success || !UUID.test(request.params.requestId) || !payload || typeof payload !== "object"
      || Object.keys(payload).length !== 1 || payload.request_id !== request.params.requestId) return reply.code(422).send({ family: "invalid_request" });
    const result = await withTransaction(deps.pool, async tx => {
      const actor = await authorize(tx, request, envelope.data.tenant_context);
      if (!actor) return denied;
      if (action === "confirm") {
        return answerSeats(tx, actor, { ...envelope.data, payload: { request_id: request.params.requestId,
          answers: [{ person_id: actor.actorId, value: "yes" }], source: "web" } }, deps.clock, receivedAt, { facts: peopleRiderAgeFacts, confirmOwnRequest: true });
      }
      return cancelRideRequest(tx, actor, envelope.data, deps.clock);
    });
    return reply.code(familyStatus(result.family)).send(result);
  });
  app.get<{ Params: { requestId: string } }>("/v1/demand/requests/:requestId", privateRoute, async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!UUID.test(request.params.requestId)) return reply.code(404).send(denied);
    const result = await withTransaction(deps.pool, async tx => {
      const actor = await authorize(tx, request);
      if (!actor) return { kind: "neutral" } as const;
      const today = await wardToday(tx, actor.tenantId, deps.clock.now());
      return readOwnStoredRequestStatus(tx, request.params.requestId, statusDependencies(actor, today));
    });
    return result.kind === "ready" ? reply.send(result)
      : reply.code(result.kind === "neutral" ? 404 : 503).send({ family: result.kind === "neutral" ? "forbidden" : "temporarily_unavailable" });
  });
}
