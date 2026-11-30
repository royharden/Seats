import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { SyntheticSourceScope } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import { readFirstSundayCoverage, type FirstSundayCoverage } from "./first-sunday-coverage.ts";

/** RD-3 local compose profile: the coverage (request, offer, rider, driver) is not
 * pre-bound at API start. It is selected per request, inside the caller's
 * transaction, as the ONE current stored coverage record of the ward's
 * occurrence for the stack's source identity, and then passed through the same
 * validator the pre-bound path uses (readFirstSundayCoverage). That validator
 * keeps the first-Sunday restriction: exactly one request and one confirmed
 * outbound-only offer on the occurrence. Zero or several current records, a
 * malformed record or a validator refusal all yield null. This selects data; it
 * grants no authority and is not general matching.
 *
 * NOT YET WIRED INTO A MOUNT and not run against PostgreSQL. */
export const CURRENT_FIRST_SUNDAY_COVERAGE_SQL = `/* dispatch:current-first-sunday-coverage */
  SELECT c.coverage_id::text,c.input_version::text,c.request_id::text,c.offer_id::text,c.rider_id::text,c.driver_id::text,o.kind,o.revision,e.preview_digest
  FROM dispatch_first_sunday_coverage c JOIN occurrence o USING (tenant_id,occurrence_id)
  LEFT JOIN one_off_event e USING (tenant_id,occurrence_id)
  WHERE c.tenant_id=$1::uuid AND c.occurrence_id=$2::uuid AND c.fixture_ref=$3 AND c.authority_ref=$4 AND c.source_revision=$5
    AND c.input_version=o.input_version AND c.revoked_at IS NULL
    AND c.effective_from<=clock_timestamp() AND clock_timestamp()<c.effective_until
  ORDER BY c.coverage_id LIMIT 2`;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Selection only: the one current stored coverage record, or null. Callers must still validate it. */
export async function selectCurrentFirstSundayCoverage(tx: PublicationTx, key: Readonly<{ tenantId: string; occurrenceId: string }>,
  source: Readonly<SyntheticSourceScope>): Promise<Readonly<FirstSundayCoverage> | null> {
  const scope = Object.freeze({ tenantId: key.tenantId, occurrenceId: key.occurrenceId });
  const selected = Object.freeze({ ...source });
  if (selected.tenantId !== scope.tenantId || !uuid.test(scope.tenantId) || !uuid.test(scope.occurrenceId)) return null;
  const rows = await tx.query<{ coverage_id: string; input_version: string; request_id: string; offer_id: string;
    rider_id: string; driver_id: string; kind: string; revision: number; preview_digest: string }>(CURRENT_FIRST_SUNDAY_COVERAGE_SQL,
    [scope.tenantId, scope.occurrenceId, selected.fixtureRef, selected.authorityRef, selected.sourceRevision]);
  const row = rows[0];
  if (rows.length !== 1 || !row) return null;
  if (row.kind === "one_off" && (!Number.isSafeInteger(row.revision) || !/^[0-9a-f]{64}$/.test(row.preview_digest))) return null;
  const coverage: Readonly<FirstSundayCoverage> = Object.freeze({ ...(row.kind === "one_off" ? {event: {revision: row.revision, digest: row.preview_digest}} : {}), coverageId: row.coverage_id, inputVersion: row.input_version,
    requestId: row.request_id, offerId: row.offer_id, riderId: row.rider_id, driverId: row.driver_id });
  if (![coverage.coverageId, coverage.requestId, coverage.offerId, coverage.riderId, coverage.driverId]
      .every(value => typeof value === "string" && uuid.test(value))
    || typeof coverage.inputVersion !== "string" || !/^[1-9]\d*$/.test(coverage.inputVersion)
    || Number(coverage.inputVersion) > 2_147_483_647 || coverage.riderId === coverage.driverId) return null;
  return coverage;
}

export async function resolveFirstSundayCoverage(tx: PublicationTx, key: Readonly<{ tenantId: string; occurrenceId: string }>,
  actorId: string, source: Readonly<SyntheticSourceScope>, revision: 0 | 1) {
  const coverage = await selectCurrentFirstSundayCoverage(tx, key, source);
  if (!coverage) return null;
  const checked = await readFirstSundayCoverage(tx, { tenantId: key.tenantId, occurrenceId: key.occurrenceId, inputVersion: coverage.inputVersion },
    actorId, coverage, Object.freeze({ ...source }), revision);
  return checked ? Object.freeze({ coverage, ...checked }) : null;
}
