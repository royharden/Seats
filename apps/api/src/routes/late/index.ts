import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { acceptInsertion, type AcceptanceSource } from "../../../../../packages/domain/late/src/acceptance.ts";
import { changePublishedRide, type PublishedChange, type PublishedChangePolicy } from "../../../../../packages/domain/late/src/changes-postgres.ts";
import { postgresAcceptanceStore, lateTransaction, type LatePool, type LatePublicationWriter, type LateValidator } from "../../../../../packages/domain/late/src/postgres.ts";
import type { AuthContext } from "../../platform/session.ts";
import { acceptSessionLateOffer, type SessionLateAcceptanceDependencies } from "./accept.ts";
import { setTransactionContext } from "@seats/db";
import { authorizeCurrentPurpose, type LegacyMemberPurpose } from "../../../../../packages/domain/auth/src/current-purpose.ts";

export type LateRouteAuth = Pick<AuthContext,"session"|"csrfAllows"|"ward"|"currentSession">;
export interface LateRouteDependencies {
  pool: LatePool; auth: LateRouteAuth; validator: LateValidator;
  publication: LatePublicationWriter; changes: PublishedChangePolicy;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const integer = (v: unknown, minimum = 0): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= minimum;
const uuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const safe = (handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
  async (request: FastifyRequest, reply: FastifyReply) => {
    try { return await handler(request, reply); }
    catch { return reply.header("Cache-Control", "no-store").code(503).send({ family: "temporarily_unavailable" }); }
  };

export function registerSessionLateAcceptanceRoute(app: FastifyInstance, deps: SessionLateAcceptanceDependencies): void {
  registerLateAcceptance(app, deps.auth, (request, _session, target, input) => acceptSessionLateOffer(deps, request, target, input));
}

function registerLateAcceptance(app: FastifyInstance, auth: LateRouteAuth, execute: (request: FastifyRequest,
  session: NonNullable<Awaited<ReturnType<LateRouteAuth["session"]>>>,
  target: Parameters<typeof acceptSessionLateOffer>[2], input: Parameters<typeof acceptSessionLateOffer>[3]) =>
    ReturnType<typeof acceptSessionLateOffer>): void {
  app.post("/v1/late/occurrences/:occurrenceId/offers/:offerId/accept", safe(async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const params = object(structuredClone(request.params)), envelope = object(structuredClone(request.body)), payload = object(envelope?.payload);
    const ward = envelope?.tenant_context;
    const wardHeader = request.headers["x-seats-ward"];
    const session = await auth.session(request);
    if (!session || !auth.csrfAllows(request, session)) return reply.code(403).send({ family: "forbidden" });
    if (!uuid(session.sessionId) || !uuid(params?.occurrenceId) || !uuid(params?.offerId) || !uuid(ward) ||
      !uuid(envelope?.command_id) || !integer(envelope?.expected_version) ||
      (wardHeader !== undefined && (typeof wardHeader !== "string" || wardHeader.toLowerCase() !== ward.toLowerCase())) ||
      !payload || (payload.prompt_id !== undefined && !uuid(payload.prompt_id)) ||
      !integer(payload.offer_version, 1) || !integer(payload.input_version) || !integer(payload.progress_version) ||
      !integer(payload.occurrence_revision, 1)) return reply.code(422).send({ error: "invalid_request" });
    const result = await execute(request, session, { tenantId: ward, occurrenceId: params.occurrenceId }, {
      commandId: envelope.command_id, offerId: params.offerId,
      ...(typeof payload.prompt_id === "string" ? { promptId: payload.prompt_id } : {}),
      expectedOfferVersion: payload.offer_version, expectedInputVersion: payload.input_version,
      expectedProgressVersion: payload.progress_version, expectedOccurrenceRevision: payload.occurrence_revision,
      expectedTenantVersion: envelope.expected_version,
    });
    return reply.code(result.code === "forbidden" ? 403 : 200).send({ family: result.code, commandId: result.commandId,
      requestId: result.requestId, visible: result.visible });
  }));
}

/** Actual Fastify mount (no listener is started here). The integration step supplies the existing
 * platform AuthContext; this adapter consumes only actual session/CSRF methods.
 * SQL reauthorizes that session/current action in the command transaction.
 * Domain result families are explicit below; no fabricated shared committedVersion
 * or outboxId is added to the foundation marker-command response union.
 */
export function registerLateRoutes(app: FastifyInstance, deps: LateRouteDependencies): void {
  function currentSource(request:FastifyRequest, session: {userId:string;sessionId:string}, ward:string, occurrenceId:string, purpose:LegacyMemberPurpose):AcceptanceSource {
    const original=Object.freeze({...session}); const tenantId=ward.toLowerCase(), occurrence=occurrenceId.toLowerCase();
    return {kind:"session",key:original.sessionId.toLowerCase(),async current(db,scope){
      if(scope.tenantId!==tenantId||scope.occurrenceId!==occurrence)return null;
      const tx = lateTransaction(db);
      // Original FastifyRequest retains the canonical resolver's private token
      // provenance. Ward/currentSession acquires its canonical mutex FIRST.
      const currentWard=await deps.auth.ward(tx,request,tenantId);
      if(!currentWard.ok||currentWard.actor.tenantId!==tenantId)return null;
      const identity=await deps.auth.currentSession(tx,request);
      if(!identity||identity.userId!==original.userId||identity.sessionId!==original.sessionId)return null;
      await setTransactionContext(tx,currentWard.actor);
      const current=await authorizeCurrentPurpose(tx,identity,{tenantId,purpose,occurrenceId:occurrence});
      return current.ok&&current.actor.actorId===currentWard.actor.actorId ? {tenantId,actorId:current.actor.actorId,sessionId:identity.sessionId} : null;
    }};
  }
  registerLateAcceptance(app, deps.auth, (request, session, scope, input) => {
    const source = currentSource(request, session, scope.tenantId, scope.occurrenceId, "offer-own");
    return acceptInsertion(postgresAcceptanceStore(deps.pool, scope, deps.validator, deps.publication), source, input);
  });
  app.post("/v1/late/occurrences/:occurrenceId/changes", safe(async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const params = object(structuredClone(request.params)), envelope = object(structuredClone(request.body)), payload = object(envelope?.payload);
    const wardHeader = request.headers["x-seats-ward"];
    const session = await deps.auth.session(request);
    if (!session || !deps.auth.csrfAllows(request, session)) return reply.code(403).send({ family: "forbidden" });
    if (!uuid(session.sessionId) || !uuid(params?.occurrenceId) || !uuid(envelope?.tenant_context) ||
      !uuid(envelope?.command_id) || !integer(envelope?.expected_version) || !payload ||
      !integer(payload.input_version) || !integer(payload.occurrence_revision, 1) ||
      (wardHeader !== undefined && (typeof wardHeader !== "string" || wardHeader.toLowerCase() !== envelope.tenant_context.toLowerCase()))) {
      return reply.code(422).send({ error: "invalid_request" });
    }
    const base = { commandId: envelope.command_id, expectedInputVersion: payload.input_version,
      expectedOccurrenceRevision: payload.occurrence_revision, expectedTenantVersion: envelope.expected_version };
    let command: PublishedChange;
    if (payload.kind === "withdraw_offer" && uuid(payload.supply_offer_id)) {
      command = { ...base, kind: "withdraw_offer", supplyOfferId: payload.supply_offer_id };
    } else if (payload.kind === "cancel_request" && uuid(payload.request_id) &&
      (payload.direction === "outbound" || payload.direction === "return")) {
      command = { ...base, kind: "cancel_request", requestId: payload.request_id, direction: payload.direction };
    } else if (payload.kind === "revise_pickup" && uuid(payload.request_id) && uuid(payload.pickup_snapshot_id)) {
      command = { ...base, kind: "revise_pickup", requestId: payload.request_id, pickupSnapshotId: payload.pickup_snapshot_id };
    } else return reply.code(422).send({ error: "invalid_request" });
    const result = await changePublishedRide(deps.pool, { tenantId: envelope.tenant_context, occurrenceId: params.occurrenceId },
      currentSource(request,session,envelope.tenant_context,params.occurrenceId,command.kind==="withdraw_offer"?"offer-own":"household-request"), command, deps.changes);
    return reply.code(result.code === "forbidden" ? 403 : 200).send({ family: result.code, ...result });
  }));
}
