import type { MatrixEntry } from "../../../../packages/geo/src/matrix.ts";

const PROFILE = "drive";
const GENERATED_AT = "2026-01-01T00:00:00.000Z", EXPIRES_AT = "2099-01-01T00:00:00.000Z";

export function localPickupId(occurrenceId: string): string {
  return `lc-pickup-${occurrenceId.replaceAll("-", "")}`;
}

/** Labelled estimates for the direct route and the route via the local rider pickup in both directions. */
export function localRouteEntries(occurrenceId: string, localDate: string, origin: string, venue: string, venueRevision: number): MatrixEntry[] {
  const first = Date.parse(`${localDate}T00:00:00Z`) - 24 * 3_600_000;
  const matrixEntries: MatrixEntry[] = [];
  const start = { placeId: origin, revision: 1 };
  const stop = { placeId: localPickupId(occurrenceId), revision: 1 };
  const destination = { placeId: venue, revision: venueRevision };
  const ends = [[start, destination, 20], [destination, start, 20], [start, stop, 5], [stop, start, 5],
    [stop, destination, 15], [destination, stop, 15]] as const;
  for (let hour = 0; hour < 72; hour += 1) {
    const departureBucket = new Date(first + hour * 3_600_000).toISOString().slice(0, 13);
    for (const [from, to, minutes] of ends) {
      matrixEntries.push({ from: { ...from }, to: { ...to }, profile: PROFILE, departureBucket,
        result: { provider: "geoapify", product_version: "local-compose-synthetic-v1", coordinate_revision: 1, profile: PROFILE,
          departure_bucket: departureBucket, generated_at: GENERATED_AT, freshness_expires_at: EXPIRES_AT,
          storage_policy_id: "local-compose-synthetic", persistence_allowed: true,
          attribution: "Synthetic local estimate, not provider data", result: { seconds: minutes * 60, measured: false } } });
    }
  }
  return matrixEntries;
}
