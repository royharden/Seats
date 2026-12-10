/** P15B: the drive-time matrix for one occurrence, measured by Geoapify between member-confirmed
 * places only. It is built at publication "prepare" and recorded as `provider_record`.
 *
 * All or nothing. Every stop must be a confirmed place (P15A's ConfirmedPlace) and every leg
 * between them must come back measured for every requested departure hour. Anything less throws
 * ProviderMatrixUnavailable and the caller keeps the synthetic path unchanged: no partial matrix
 * is ever returned, so no provider row is stored that planning would only half read.
 *
 * Only coordinates and the travel mode leave the process (packages/geo fetchGeoapifyMatrix).
 * The transport is always injected; this module never falls back to the global fetch. */
import { buildMatrixRequest, departureBucket, fetchGeoapifyMatrix, GEOAPIFY_ATTRIBUTION,
  type GeoapifyFetch, type MatrixEntry, type PlaceRef } from "../../../../packages/geo/src/index.ts";
import { recordedMatrixDigest, type RecordedMatrixSource } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";

/** The part of P15A's ConfirmedPlace (packages/geo/src/confirmed-place.ts) this producer reads.
 * A ConfirmedPlace is assignable to it. */
export interface ProviderMatrixPlace {
  readonly placeId: string;
  readonly revision: number;
  readonly ownerKind: "pickup" | "driver_start" | "venue";
  readonly refId: string;
  readonly point: { readonly lat: number; readonly lon: number };
}

export interface ProviderMatrixOptions {
  readonly apiKey: string;
  /** The revision the matrix is stored under (dispatch_recorded_matrix.matrix_revision). */
  readonly matrixRevision: string;
  readonly now?: () => Date;
}

export interface ProviderMatrixRecord {
  readonly source: RecordedMatrixSource & { readonly matrixProvenance: "provider_record" };
  readonly digest: string;
  readonly venue: PlaceRef;
  readonly attribution: string;
}

export class ProviderMatrixUnavailable extends Error {
  constructor(why: string) { super(`Provider matrix unavailable: ${why}.`); this.name = "ProviderMatrixUnavailable"; }
}

export const PROVIDER_MATRIX_PROFILE = "drive";

const unavailable = (why: string): never => { throw new ProviderMatrixUnavailable(why); };
const legKey = (from: PlaceRef, to: PlaceRef, bucket: string) => JSON.stringify([from.placeId, from.revision, to.placeId, to.revision, bucket]);

export async function buildProviderMatrix(confirmed: readonly ProviderMatrixPlace[], departureIso: string | readonly string[],
  fetch: GeoapifyFetch, options: Readonly<ProviderMatrixOptions>): Promise<ProviderMatrixRecord> {
  if (typeof fetch !== "function") return unavailable("no transport was injected");
  if (typeof options?.apiKey !== "string" || !options.apiKey.trim() || typeof options.matrixRevision !== "string" || !options.matrixRevision.trim()) {
    return unavailable("options");
  }
  const places = [...confirmed];
  const venues = places.filter(place => place.ownerKind === "venue");
  if (venues.length !== 1 || !places.some(place => place.ownerKind === "driver_start") || !places.some(place => place.ownerKind === "pickup")) {
    return unavailable("a confirmed driver start, pickup and venue are all required");
  }
  const instants = typeof departureIso === "string" ? [departureIso] : [...departureIso];
  let buckets: string[];
  try { buckets = [...new Set(instants.map(instant => departureBucket(instant)))].sort(); } catch { return unavailable("departure instant"); }
  if (buckets.length === 0) return unavailable("departure instant");

  const revisions = new Map<string, number>();
  for (const place of places) {
    if (!Number.isSafeInteger(place.revision) || place.revision < 0 || revisions.has(place.placeId)) return unavailable("place identity");
    revisions.set(place.placeId, place.revision);
  }
  const refs: PlaceRef[] = places.map(place => ({ placeId: place.placeId, revision: place.revision }));
  const matrixEntries: MatrixEntry[] = [];
  for (const bucket of buckets) {
    const request = buildMatrixRequest({ provider: "geoapify", profile: PROVIDER_MATRIX_PROFILE, departureBucket: bucket,
      places: places.map(place => ({ placeId: place.placeId, lat: place.point?.lat, lon: place.point?.lon })) });
    if (request.refused) return unavailable(`request refused (${request.reason})`);
    let entries: MatrixEntry[];
    try {
      entries = await fetchGeoapifyMatrix({ apiKey: options.apiKey, fetch, ...(options.now ? { now: options.now } : {}) }, request.payload, revisions);
    } catch { return unavailable("the provider request failed"); }
    // Every directed leg between two different places must be measured exactly once.
    const seen = new Set(entries.map(entry => legKey(entry.from, entry.to, entry.departureBucket)));
    if (seen.size !== entries.length || entries.length !== refs.length * (refs.length - 1)
      || refs.some(from => refs.some(to => from !== to && !seen.has(legKey(from, to, bucket))))
      || entries.some(entry => entry.result.result.measured !== true)) return unavailable("a leg is missing");
    matrixEntries.push(...entries);
  }
  const venue = { placeId: venues[0]!.placeId, revision: venues[0]!.revision };
  const source = { matrixRevision: options.matrixRevision, venuePlaceId: venue.placeId, venuePlaceRevision: venue.revision,
    matrixProfile: PROVIDER_MATRIX_PROFILE, matrixEntries, matrixProvenance: "provider_record" as const };
  let digest: string;
  try { digest = recordedMatrixDigest(source); } catch { return unavailable("the provider answer is not recordable"); }
  return Object.freeze({ source: Object.freeze(source), digest, venue: Object.freeze(venue), attribution: GEOAPIFY_ATTRIBUTION });
}
