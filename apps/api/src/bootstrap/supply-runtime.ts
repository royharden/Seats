import { authorizeCurrentPurpose, recheckCurrentPurpose } from "@seats/auth";
import type { SupplyRouteDeps } from "../routes/supply/index.ts";
import { createStoredFixtureSupplyPorts, type StoredFixtureSupplyOptions } from "../../../../packages/domain/supply/src/stored-fixture-ports.ts";
import { readSupplyPublicationCustody } from "../../../../packages/domain/dispatch/src/supply-custody.ts";

/** Server-only synthetic source selection. The composition owner must supply the
 * actual canonical matrix exports; no guessed timing or serialized permission. */
export type RequestBoundSupplyOptions = Omit<StoredFixtureSupplyOptions, "publicationCustody">;

/** Construct after canonical request admission. All SQL uses the caller's exact
 * Tx and existing private purpose realm; this module never opens a pool/Tx. */
export function createRequestBoundSupplyFactory(options: RequestBoundSupplyOptions): SupplyRouteDeps["supplyForRequest"] {
  if (!options.fixtureRef?.trim() || !options.authorityRef?.trim()
    || !Number.isSafeInteger(options.sourceRevision) || options.sourceRevision < 1
    || typeof options.matrixIdentity?.recordedMatrixDigest !== "function"
    || typeof options.matrixIdentity?.planningConfigRevision !== "function") {
    throw new Error("Explicit stored synthetic source and canonical matrix identity required.");
  }
  const source = createStoredFixtureSupplyPorts({ ...options,
    matrixIdentity: { ...options.matrixIdentity }, publicationCustody: readSupplyPublicationCustody });
  return async context => {
    const tx = context.tx, purpose = context.purpose;
    const session = Object.freeze({ userId: context.session.userId, sessionId: context.session.sessionId });
    const tenantId = context.actor.tenantId, actorId = context.actor.actorId;
    const occurrenceId = purpose.occurrenceId;
    if (purpose.purpose !== "offer-own" || purpose.tenantId !== tenantId
      || purpose.principalId !== actorId || !occurrenceId) throw new Error("Supply request authority unavailable.");
    const scope = Object.freeze({ tenantId, purpose: "offer-own" as const, occurrenceId });
    const current = async () => {
      // WeakMap-backed recheck refuses cloned/serialized/cross-Tx grants. The
      // second actual canonical admission ties this exact original identity to
      // the same grant (revision includes session/user), not just the actor DTO.
      if (!(await recheckCurrentPurpose(tx, purpose, scope))) return false;
      const actual = await authorizeCurrentPurpose(tx, session, scope);
      return actual.ok && actual.actor.actorId === actorId
        && actual.grant.authorityRevision === purpose.authorityRevision;
    };
    if (!(await current())) throw new Error("Supply request authority unavailable.");
    return {
      async timing(receivedTx, input) {
        if (receivedTx !== tx || input.tenantId !== tenantId || input.occurrenceId !== occurrenceId
          || input.driverId !== actorId || !(await current())) return null;
        const value = await source.timing(tx, input);
        return await current() ? value : null;
      },
      async publicationCustody(receivedTx, input) {
        if (receivedTx !== tx || input.tenantId !== tenantId || input.occurrenceId !== occurrenceId
          || !(await current())) return "unavailable";
        // An own-offer grant cannot be used to observe another driver's promise.
        // Caller already holds authority/occurrence/input/sorted resources;
        // this read adds no new lock order or source authority.
        const rows = await tx.query<{ offer_id: string }>(`/* supply-runtime:own-custody */
          SELECT offer_id::text FROM supply_offer WHERE tenant_id=$1::uuid
          AND occurrence_id=$2::uuid AND offer_id=$3::uuid AND driver_person_id=$4::uuid`,
          [tenantId, occurrenceId, input.offerId, actorId]);
        if (rows.length !== 1 || rows[0]?.offer_id !== input.offerId) return "unavailable";
        const value = await source.publicationCustody(tx, input);
        return await current() ? value : "unavailable";
      },
    };
  };
}
