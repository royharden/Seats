// The real meetinghouse from infra/local/ward.local.json, for pnpm local:start.
//
//   "meetinghouseAddress": "<street address>"        optional
//   "lat": <number>, "lon": <number>                  optional, together, and only with the address
//
// Order: a manual lat/lon is used as given; otherwise, with GEO_PROVIDER=geoapify and a key, the
// address is geocoded once through the P5 Geoapify client; otherwise the fictional sample location
// stays. Nothing here prints or throws the address, the key or a provider URL: messages say "set"
// or "not set" only.
import {
  DEFAULT_PLAUSIBLE_CONFIDENCE,
  createGeoapifyGeocoder,
  lookupAddress,
  selectGeoProvider,
  type GeoapifyFetch,
} from "../../../packages/geo/src/index.ts";
import { checkMeetinghouse, type Meetinghouse } from "./seed-ward.ts";

export const MEETINGHOUSE_KEYS = ["meetinghouseAddress", "lat", "lon"] as const;

/** What the ward file asks for: an address, with or without a manual point. */
export type MeetinghouseSpec = { address: string; lat?: undefined; lon?: undefined } | Meetinghouse;

export const NOT_GEOCODED = "meetinghouse not geocoded: set GEOAPIFY_API_KEY or lat/lon";

/** Reads the meetinghouse fields of a parsed ward.local.json. Null when it has none. */
export function meetinghouseSpecFrom(parsed: Readonly<Record<string, unknown>>): MeetinghouseSpec | null {
  const address = parsed.meetinghouseAddress, lat = parsed.lat, lon = parsed.lon;
  if (address === undefined && lat === undefined && lon === undefined) return null;
  if (typeof address !== "string" || !address.trim()) throw new Error("ward.local.json field meetinghouseAddress must be non-empty text when lat or lon is given");
  if (lat === undefined && lon === undefined) return { address: address.trim() };
  if (lat === undefined || lon === undefined) throw new Error("ward.local.json needs both lat and lon, or neither");
  return checkMeetinghouse({ address, lat, lon }, "ward.local.json");
}

export interface ResolvedMeetinghouse {
  /** Null: keep what the ward has (the sample location for a new ward). */
  meetinghouse: Meetinghouse | null;
  /** One line for the start output; never holds the address or the key. */
  note: string;
}

/** Turns the ward file's meetinghouse into a point, geocoding only when Geoapify is selected and keyed. */
export async function resolveMeetinghouse(
  spec: MeetinghouseSpec | null,
  env: Readonly<Record<string, string | undefined>>,
  deps: { fetch?: GeoapifyFetch } = {},
): Promise<ResolvedMeetinghouse> {
  if (spec === null) return { meetinghouse: null, note: "Meetinghouse: not set in ward.local.json; the sample location stays." };
  if (spec.lat !== undefined) return { meetinghouse: spec, note: "Meetinghouse: address and lat/lon set from ward.local.json." };
  const apiKey = env.GEOAPIFY_API_KEY?.trim();
  if (selectGeoProvider(env) !== "geoapify" || !apiKey) return { meetinghouse: null, note: `Meetinghouse: ${NOT_GEOCODED}; the sample location stays.` };
  // lookupAddress turns a refused input or a failed request into "needs checking": no message escapes.
  const classification = await lookupAddress(createGeoapifyGeocoder({ apiKey, fetch: deps.fetch }), spec.address);
  // The owner typed this address, so the best plausible match is taken without a pick step.
  // Area-only matches have no point and a low-confidence match is never stored.
  const best = classification.candidates.find((candidate) => candidate.point !== null);
  if (best?.point == null) {
    return { meetinghouse: null, note: `Meetinghouse: ${NOT_GEOCODED} (no confident Geoapify match at ${DEFAULT_PLAUSIBLE_CONFIDENCE} or above); the sample location stays.` };
  }
  return { meetinghouse: { address: spec.address, lat: best.point.lat, lon: best.point.lon }, note: "Meetinghouse: address set and geocoded by Geoapify." };
}
