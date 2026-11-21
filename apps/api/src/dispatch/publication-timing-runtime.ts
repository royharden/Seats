/** Per-original-transaction composition of the reviewed stored policy reader and
 * assignment normalizer. Selection names existing qualified data; it supplies no
 * timing values, permission, pool, transaction or replacement query adapter. */
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { ReadAssignmentTiming } from "../../../../packages/domain/dispatch/src/assignment-timing.ts";
import { createSqlStoredAssignmentTiming } from "./assignment-timing.ts";
import { currentDatabaseQuery } from "./current-database-clock.ts";
import { createSqlPublicationTimingPolicy, type QualifiedPublicationTimingPolicySelection } from "./publication-timing-policy.ts";
import { createCanonicalStoredSourceOptions, type QualifiedFixtureSource } from "./stored-source-config.ts";

export interface TransactionAssignmentTimingOptions {
  readonly source: Readonly<QualifiedFixtureSource>;
  readonly policy: Readonly<QualifiedPublicationTimingPolicySelection>;
}

/** Build once for the server-selected request scope. Both readers are minted
 * together, synchronously before their first await, once per original Tx. Their
 * captured query and monotonic-clock history survive every final recheck. */
export function createTransactionAssignmentTiming(options: TransactionAssignmentTimingOptions): ReadAssignmentTiming {
  const source = createCanonicalStoredSourceOptions(options.source);
  const selection = Object.freeze({ ...options.policy });
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (!uuid.test(selection.tenantId) || !uuid.test(selection.occurrenceId)
    || selection.qualification !== "synthetic-fixture"
    || ![selection.policyRevision, selection.sourceRef, selection.authorityRef, selection.configSourceRevision,
      selection.configAuthorityRef, selection.matrixRevision, selection.matrixAuthorityRef]
      .every(value => typeof value === "string" && !!value.trim())) {
    throw new Error("Explicit qualified stored publication policy selection required.");
  }
  const readers = new WeakMap<PublicationTx, ReadAssignmentTiming>();
  return async (tx, plan, planId, assignments) => {
    if (!tx || typeof tx !== "object"
      || plan.tenantId !== selection.tenantId || plan.occurrenceId !== selection.occurrenceId) return null;
    // Inspect custody without executing getters/Proxy traps, including on cached
    // entry. No expected-method comparison: ordinary replacement keeps capture.
    try { currentDatabaseQuery(tx); } catch { return null; }
    let read = readers.get(tx);
    if (!read) {
      const readPolicy = createSqlPublicationTimingPolicy(tx, selection);
      read = createSqlStoredAssignmentTiming({ fixtureRef: source.fixtureRef, authorityRef: source.authorityRef,
        sourceRevision: source.sourceRevision, readPolicy });
      readers.set(tx, read);
    }
    return read(tx, plan, planId, assignments);
  };
}
