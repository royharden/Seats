/** RD-3 local compose profile (SEATS_ENV local or test only): just before the offer route reads its
 * timing source, store the synthetic rows that read joins, for the signed-in driver's own vehicle
 * and the occurrence the route already admitted. The rows are written by the database function in
 * migration 0055, which takes the ward and driver from the transaction context and refuses on any
 * database without the local marker role. Travel times are a labelled synthetic estimate (a flat
 * 20 minutes each way); nothing here calls a provider. Ordinary Sundays only. */
import type { Tx } from "@seats/db";
import type { MatrixEntry } from "../../../../packages/geo/src/matrix.ts";
import { planningConfigRevision, recordedMatrixDigest, type RecordedMatrixSource } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import type { TimingScope } from "../../../../packages/domain/supply/src/offers.ts";
import { POLICY_V2, policyDigest } from "../../../../packages/policy/src/version.ts";

const PROFILE = "drive";
const CONFIG_REVISION = "local-compose-config-v1";
const PLACE_REVISION = 1;
const TRIP_MINUTES = 20, APPROACH_MINUTES = 0, RETURN_MINUTES = 20, BUFFER_MINUTES = 10;
const GENERATED_AT = "2026-01-01T00:00:00.000Z", EXPIRES_AT = "2099-01-01T00:00:00.000Z";

const DEPARTURES_SQL = `/* dispatch:local-compose-offer-departures */
  SELECT o.local_date::text AS local_date,
    to_char(((o.local_date + $3::time) AT TIME ZONE t.timezone) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS outbound_departure,
    to_char(((o.local_date + GREATEST($3::time, time '13:00')) AT TIME ZONE t.timezone) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS return_departure
  FROM occurrence o JOIN tenant t ON t.tenant_id=o.tenant_id
  WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.kind='sunday' AND o.status='scheduled'`;

const PROVISION_SQL = `/* dispatch:local-compose-offer-facts */
  SELECT public.seats_local_compose_provision_offer_facts($1::uuid,$2::uuid,$3::text[],$4,$5::time,$6,$7,$8,
    $9,$10::jsonb,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,$19,$20::timestamptz,$21::timestamptz,$22,$23,$24,$25) AS written`;

/** Both directions for every UTC hour around the occurrence date, so the stored matrix depends only
 * on the occurrence and stays the same for every driver and every later edit of an offer. */
function matrixFor(occurrenceId: string, localDate: string): { source: RecordedMatrixSource; origin: string; venue: string } {
  // Place ids follow the canonical pseudonymous form (4-64 of [A-Za-z0-9_-]); a colon is refused by the place code.
  const compact = occurrenceId.replaceAll("-", "");
  const origin = `lc-start-${compact}`, venue = `lc-venue-${compact}`;
  const first = Date.parse(`${localDate}T00:00:00Z`) - 24 * 3_600_000;
  const matrixEntries: MatrixEntry[] = [];
  for (let hour = 0; hour < 72; hour += 1) {
    const departureBucket = new Date(first + hour * 3_600_000).toISOString().slice(0, 13);
    for (const [from, to] of [[origin, venue], [venue, origin]] as const) {
      matrixEntries.push({ from: { placeId: from, revision: PLACE_REVISION }, to: { placeId: to, revision: PLACE_REVISION },
        profile: PROFILE, departureBucket,
        result: { provider: "geoapify", product_version: "local-compose-synthetic-v1", coordinate_revision: 1, profile: PROFILE,
          departure_bucket: departureBucket, generated_at: GENERATED_AT, freshness_expires_at: EXPIRES_AT,
          storage_policy_id: "local-compose-synthetic", persistence_allowed: true,
          attribution: "Synthetic local estimate, not provider data", result: { seconds: TRIP_MINUTES * 60, measured: false } } });
    }
  }
  return { origin, venue, source: { matrixRevision: `local-compose:${occurrenceId}`, venuePlaceId: venue, venuePlaceRevision: PLACE_REVISION,
    matrixProfile: PROFILE, matrixEntries, matrixProvenance: "synthetic_external_estimate" } };
}

export async function provisionLocalComposeOfferFacts(tx: Tx, scope: Readonly<TimingScope>,
  source: Readonly<{ fixtureRef: string; authorityRef: string; sourceRevision: number }>): Promise<void> {
  if (scope.eventPreviewDigest !== undefined) return;
  const rows = await tx.query<{ local_date: string; outbound_departure: string; return_departure: string }>(DEPARTURES_SQL,
    [scope.tenantId, scope.occurrenceId, scope.earliestLeave]);
  const occurrence = rows[0];
  if (rows.length !== 1 || !occurrence) return;
  const { source: matrix, origin, venue } = matrixFor(scope.occurrenceId, occurrence.local_date);
  // The stored jsonb is what later readers digest, so digest the JSON round trip of what is sent.
  const entriesJson = JSON.stringify(matrix.matrixEntries);
  const stored: RecordedMatrixSource = { ...matrix, matrixEntries: JSON.parse(entriesJson) as MatrixEntry[] };
  await tx.query(PROVISION_SQL, [scope.occurrenceId, scope.vehicleId, [...scope.legs], scope.startPoint, scope.earliestLeave,
    source.fixtureRef, source.authorityRef, source.sourceRevision,
    policyDigest(POLICY_V2), JSON.stringify(POLICY_V2),
    CONFIG_REVISION, planningConfigRevision(CONFIG_REVISION, stored),
    matrix.matrixRevision, recordedMatrixDigest(stored), PROFILE, entriesJson,
    origin, venue, PLACE_REVISION, occurrence.outbound_departure, occurrence.return_departure,
    APPROACH_MINUTES, TRIP_MINUTES, RETURN_MINUTES, BUFFER_MINUTES]);
}
