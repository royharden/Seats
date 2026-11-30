/** RD-5 local compose profile (SEATS_ENV local or test only): the one-off event counterpart of
 * local-compose-offer-facts.ts. Just before the offer route reads an event's timing source, store
 * the synthetic rows that read joins, for the signed-in driver's own vehicle and the event the route
 * already admitted (the scope carries the event's preview digest). The rows are written by the
 * database function in migration 0070, which takes the ward and driver from the transaction context,
 * takes the destination and times from the stored event, and refuses on any database without the
 * local marker role. Travel times are a labelled synthetic estimate (a flat 20 minutes each way);
 * nothing here calls a provider. Ordinary Sundays are left to local-compose-offer-facts.ts. */
import type { Tx } from "@seats/db";
import type { MatrixEntry } from "../../../../packages/geo/src/matrix.ts";
import { planningConfigRevision, recordedMatrixDigest, type RecordedMatrixSource } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import type { TimingScope } from "../../../../packages/domain/supply/src/offers.ts";
import { POLICY_V2, policyDigest } from "../../../../packages/policy/src/version.ts";

const PROFILE = "drive";
const CONFIG_REVISION = "local-compose-event-config-v1";
const ORIGIN_REVISION = 1;
const TRIP_MINUTES = 20, APPROACH_MINUTES = 0, RETURN_MINUTES = 20, BUFFER_MINUTES = 10;
const GENERATED_AT = "2026-01-01T00:00:00.000Z", EXPIRES_AT = "2099-01-01T00:00:00.000Z";

const EVENT_SQL = `/* dispatch:local-compose-event-offer-event */
  SELECT o.local_date::text AS local_date, e.destination_place_id AS venue, e.destination_revision AS venue_revision
  FROM occurrence o JOIN one_off_event e ON e.tenant_id=o.tenant_id AND e.occurrence_id=o.occurrence_id
  WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.kind='one_off' AND o.status='scheduled'
    AND e.preview_digest=$3`;

const PROVISION_SQL = `/* dispatch:local-compose-event-offer-facts */
  SELECT public.seats_local_compose_provision_event_offer_facts($1::uuid,$2::uuid,$3::text[],$4,$5::time,$6,$7,$8,
    $9,$10::jsonb,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,$19,$20,$21,$22) AS written`;

/** Both directions between one synthetic start place and the event's own destination, for every UTC
 * hour around the event date, so the matrix depends only on the event and its destination revision. */
export function eventMatrixFor(occurrenceId: string, localDate: string, venue: string, venueRevision: number):
  { source: RecordedMatrixSource; origin: string } {
  const origin = `lc-start-${occurrenceId.replaceAll("-", "")}`;
  const first = Date.parse(`${localDate}T00:00:00Z`) - 24 * 3_600_000;
  const matrixEntries: MatrixEntry[] = [];
  const ends = [[{ placeId: origin, revision: ORIGIN_REVISION }, { placeId: venue, revision: venueRevision }],
    [{ placeId: venue, revision: venueRevision }, { placeId: origin, revision: ORIGIN_REVISION }]] as const;
  for (let hour = 0; hour < 72; hour += 1) {
    const departureBucket = new Date(first + hour * 3_600_000).toISOString().slice(0, 13);
    for (const [from, to] of ends) {
      matrixEntries.push({ from: { ...from }, to: { ...to }, profile: PROFILE, departureBucket,
        result: { provider: "geoapify", product_version: "local-compose-synthetic-v1", coordinate_revision: 1, profile: PROFILE,
          departure_bucket: departureBucket, generated_at: GENERATED_AT, freshness_expires_at: EXPIRES_AT,
          storage_policy_id: "local-compose-synthetic", persistence_allowed: true,
          attribution: "Synthetic local estimate, not provider data", result: { seconds: TRIP_MINUTES * 60, measured: false } } });
    }
  }
  return { origin, source: { matrixRevision: `local-compose-event:${occurrenceId}:${venueRevision}`, venuePlaceId: venue,
    venuePlaceRevision: venueRevision, matrixProfile: PROFILE, matrixEntries, matrixProvenance: "synthetic_external_estimate" } };
}

export async function provisionLocalComposeEventOfferFacts(tx: Tx, scope: Readonly<TimingScope>,
  source: Readonly<{ fixtureRef: string; authorityRef: string; sourceRevision: number }>): Promise<void> {
  if (scope.eventPreviewDigest === undefined) return;
  const rows = await tx.query<{ local_date: string; venue: string; venue_revision: number }>(EVENT_SQL,
    [scope.tenantId, scope.occurrenceId, scope.eventPreviewDigest]);
  const event = rows[0];
  if (rows.length !== 1 || !event) return;
  const { source: matrix, origin } = eventMatrixFor(scope.occurrenceId, event.local_date, event.venue, event.venue_revision);
  // The stored jsonb is what later readers digest, so digest the JSON round trip of what is sent.
  const entriesJson = JSON.stringify(matrix.matrixEntries);
  const stored: RecordedMatrixSource = { ...matrix, matrixEntries: JSON.parse(entriesJson) as MatrixEntry[] };
  await tx.query(PROVISION_SQL, [scope.occurrenceId, scope.vehicleId, [...scope.legs], scope.startPoint, scope.earliestLeave,
    source.fixtureRef, source.authorityRef, source.sourceRevision,
    policyDigest(POLICY_V2), JSON.stringify(POLICY_V2),
    CONFIG_REVISION, planningConfigRevision(CONFIG_REVISION, stored),
    matrix.matrixRevision, recordedMatrixDigest(stored), PROFILE, entriesJson,
    origin, ORIGIN_REVISION, APPROACH_MINUTES, TRIP_MINUTES, RETURN_MINUTES, BUFFER_MINUTES]);
}
