import type { FastifyRequest } from "fastify";
import type { AuthContext } from "../../platform/session.ts";
import type { Tx } from "../../../../../packages/db/src/tx.ts";
import { setTransactionContext } from "../../../../../packages/db/src/context.ts";
import { authorizeCurrentPurpose } from "../../../../../packages/domain/auth/src/current-purpose.ts";
import { createCurrentLateValidator, type QualifiedLateOwnOfferReader } from "../../../../../packages/domain/late/src/current-validator.ts";
import { lateTransaction, postgresAcceptanceStore, type LatePool, type LatePublicationWriter, type LateScope } from "../../../../../packages/domain/late/src/postgres.ts";
import { acceptInsertion, type AcceptInsertionInput, type AcceptanceSource,
  type AcceptanceStore } from "../../../../../packages/domain/late/src/acceptance.ts";

/** PROVISIONAL foundation mount contract. The installed server must implement
 * this port using current cookie session/CSRF/ward authorization or persisted
 * signature-verified ingress, and repeat current authorization inside store Tx.
 * Browser body fields, a leader's generic phone note and raw SMS are not sources.
 */
export interface InsertionIngress<Request> {
  resolve(request: Request): Promise<AcceptanceSource | null>;
}

export async function postInsertionYes<Request>(request: Request, body: unknown,
  ingress: InsertionIngress<Request>, store: AcceptanceStore) {
  const headers = { "Cache-Control": "no-store" };
  const source = await ingress.resolve(request);
  if (!source) return { status: 403, headers, body: { family: "forbidden" } };
  if (!body || typeof body !== "object") {
    return { status: 422, headers, body: { error: "invalid_request" } };
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.commandId !== "string" || !raw.commandId ||
    typeof raw.offerId !== "string" || !raw.offerId ||
    (raw.promptId !== undefined && (typeof raw.promptId !== "string" || !raw.promptId)) ||
    ![raw.expectedOfferVersion, raw.expectedInputVersion, raw.expectedProgressVersion]
      .every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
    return { status: 422, headers, body: { error: "invalid_request" } };
  }
  // Explicit whitelist: actor/tenant/clock/payloadDigest never reach the domain.
  const input: AcceptInsertionInput = {
    commandId: raw.commandId, offerId: raw.offerId,
    expectedOfferVersion: raw.expectedOfferVersion as number,
    expectedInputVersion: raw.expectedInputVersion as number,
    expectedProgressVersion: raw.expectedProgressVersion as number,
  };
  if (typeof raw.promptId === "string") input.promptId = raw.promptId;
  const result = await acceptInsertion(store, source, input);
  return { status: result.code === "forbidden" ? 403 : 200, headers, body: result };
}


export interface SessionLateAcceptanceDependencies {
  pool: LatePool;
  auth: Pick<AuthContext, "session" | "csrfAllows" | "ward" | "currentSession">;
  source: QualifiedLateOwnOfferReader;
  publication: LatePublicationWriter;
}

/** Called by the v1 handler after validating the envelope, ward header and URL IDs.
 * Keep the original request for every transaction-time credential and purpose check.
 */
export async function acceptSessionLateOffer(deps: SessionLateAcceptanceDependencies,
  request: FastifyRequest, scope: LateScope,
  submitted: AcceptInsertionInput & { expectedOccurrenceRevision: number; expectedTenantVersion: number }) {
  const target = Object.freeze({ tenantId: scope.tenantId.toLowerCase(), occurrenceId: scope.occurrenceId.toLowerCase() });
  const input = Object.freeze({ ...submitted });
  const session = await deps.auth.session(request);
  if (!session || !deps.auth.csrfAllows(request, session)) {
    return { commandId: input.commandId, code: "forbidden" as const, requestId: null, visible: { driverText: "offer changed" } };
  }
  const original = Object.freeze({ ...session });
  async function currentGrant(tx: Tx) {
    const ward = await deps.auth.ward(tx, request, target.tenantId);
    if (!ward.ok || ward.actor.tenantId !== target.tenantId) return null;
    const identity = await deps.auth.currentSession(tx, request);
    if (!identity || identity.userId !== original.userId || identity.sessionId !== original.sessionId) return null;
    await setTransactionContext(tx, ward.actor);
    const purpose = await authorizeCurrentPurpose(tx, identity, { ...target, purpose: "offer-own" });
    return purpose.ok && purpose.actor.actorId === ward.actor.actorId ? purpose.grant : null;
  }
  const source: AcceptanceSource = { kind: "session", key: original.sessionId, async current(db, selected) {
    if (selected.tenantId !== target.tenantId || selected.occurrenceId !== target.occurrenceId) return null;
    const grant = await currentGrant(lateTransaction(db));
    return grant && { tenantId: target.tenantId, actorId: grant.principalId, sessionId: original.sessionId };
  } };
  const validator = createCurrentLateValidator({ currentPurpose: currentGrant, source: deps.source });
  return acceptInsertion(postgresAcceptanceStore(deps.pool, target, validator, deps.publication), source, input);
}
