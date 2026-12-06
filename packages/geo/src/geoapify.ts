/**
 * Live Geoapify clients behind the existing geography interfaces, selected by configuration.
 *
 *   GEO_PROVIDER      fixture (default) | geoapify
 *   GEOAPIFY_API_KEY  required only when GEO_PROVIDER=geoapify
 *
 * With nothing set, the recorded-fixture geocoder is used and no network call is made. The key is
 * sent to Geoapify as the `apiKey` query parameter and appears in no error, log or result here.
 *
 * - createGeoapifyGeocoder is a GeocoderPort: one capped address string in, typed candidates out.
 * - fetchGeoapifyMatrix sends a scoped matrix request (pseudonymous ids and coordinates only) and
 *   returns MatrixEntry values for createTravelMatrix. An unreachable leg is left out (unknown),
 *   never recorded as 0.
 * - Results carry provider "geoapify", so the storage gate (cache.ts) admits them to
 *   geoapify_cache, and they carry Geoapify's attribution line.
 */

import type { GeocoderPort, RecordedGeocodeFixture } from "./geocode.ts";
import { createRecordedGeocoder } from "./geocode.ts";
import { MAX_REFRESH_AGE_DAYS } from "./freshness.ts";
import type { MatrixEntry } from "./matrix.ts";
import type { GeocodeCandidate, MatchKind } from "./place.ts";
import type { GeocodeRequestPayload, MatrixRequestPayload } from "./requests.ts";
import type { ProviderResult } from "./types.ts";

export type GeoProviderSelection = "fixture" | "geoapify";

export const GEOAPIFY_GEOCODE_URL = "https://api.geoapify.com/v1/geocode/search";
export const GEOAPIFY_MATRIX_URL = "https://api.geoapify.com/v1/routematrix";
export const GEOAPIFY_ATTRIBUTION = "Powered by Geoapify. Data © OpenStreetMap contributors.";
export const GEOAPIFY_GEOCODE_PRODUCT = "geoapify/geocode-search-v1";
export const GEOAPIFY_MATRIX_PRODUCT = "geoapify/routematrix-v1";
export const GEOAPIFY_GEOCODE_STORAGE_POLICY = "geoapify-geocode";
export const GEOAPIFY_MATRIX_STORAGE_POLICY = "geoapify-matrix";

const MAX_CANDIDATES = 5;
const COORDINATE_REVISION = 1;

/** The part of fetch these clients use, so a test can pass a stub. */
export type GeoapifyFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface GeoapifyClientOptions {
  apiKey: string;
  /** Defaults to the global fetch. */
  fetch?: GeoapifyFetch;
  /** Defaults to the system clock. */
  now?: () => Date;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Reads GEO_PROVIDER. Unset or empty means the fixture provider. */
export function selectGeoProvider(env: Env): GeoProviderSelection {
  const value = env.GEO_PROVIDER;
  if (value === undefined || value.trim() === "") return "fixture";
  if (value === "fixture" || value === "geoapify") return value;
  throw new Error("GEO_PROVIDER must be fixture or geoapify");
}

/** The Geoapify key from the environment. Fails closed, naming the variable and never its value. */
export function geoapifyApiKey(env: Env): string {
  const value = env.GEOAPIFY_API_KEY;
  if (value === undefined || value.trim() === "") {
    throw new Error("GEOAPIFY_API_KEY is required when GEO_PROVIDER=geoapify");
  }
  return value.trim();
}

/** The configured geocoder: the recorded fixture by default, Geoapify only when selected. */
export function createConfiguredGeocoder(
  env: Env,
  deps: { fixture: RecordedGeocodeFixture; fetch?: GeoapifyFetch; now?: () => Date },
): GeocoderPort {
  if (selectGeoProvider(env) === "fixture") return createRecordedGeocoder(deps.fixture);
  return createGeoapifyGeocoder({ apiKey: geoapifyApiKey(env), fetch: deps.fetch, now: deps.now });
}

function clientParts(options: GeoapifyClientOptions): { apiKey: string; send: GeoapifyFetch; stamp: () => { generated_at: string; freshness_expires_at: string } } {
  if (typeof options.apiKey !== "string" || options.apiKey.trim() === "") throw new Error("a Geoapify client needs an API key");
  const send = options.fetch ?? (globalThis.fetch as unknown as GeoapifyFetch);
  const now = options.now ?? (() => new Date());
  return {
    apiKey: options.apiKey,
    send,
    stamp: () => {
      const at = now();
      return {
        generated_at: at.toISOString(),
        freshness_expires_at: new Date(at.getTime() + MAX_REFRESH_AGE_DAYS * 86_400_000).toISOString(),
      };
    },
  };
}

async function readJson(response: { ok: boolean; status: number; json(): Promise<unknown> }, what: string): Promise<Record<string, unknown>> {
  // The status code only: the request URL holds the key and is never put in a message.
  if (!response.ok) throw new Error(`Geoapify ${what} request failed with HTTP ${response.status}`);
  const body = await response.json();
  if (typeof body !== "object" || body === null) throw new Error(`Geoapify ${what} response is not an object`);
  return body as Record<string, unknown>;
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function matchKindOf(resultType: unknown): MatchKind {
  if (resultType === "building" || resultType === "amenity") return "address_point";
  if (resultType === "street") return "road_segment";
  if (resultType === "postcode") return "postal_code_centre";
  return "locality";
}

function candidateOf(raw: unknown, index: number): GeocodeCandidate | null {
  if (typeof raw !== "object" || raw === null) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.lat !== "number" || typeof item.lon !== "number") return null;
  const rank = typeof item.rank === "object" && item.rank !== null ? (item.rank as Record<string, unknown>) : {};
  const confidence = typeof rank.confidence === "number" ? Math.min(1, Math.max(0, rank.confidence)) : 0;
  return {
    candidateId: text(item.place_id) ?? `geoapify-${index}`,
    matchKind: matchKindOf(item.result_type),
    houseNumber: text(item.housenumber),
    street: text(item.street),
    locality: text(item.city),
    postcode: text(item.postcode),
    unit: null,
    formatted: text(item.formatted),
    lat: item.lat,
    lon: item.lon,
    confidence,
  };
}

export function createGeoapifyGeocoder(options: GeoapifyClientOptions): GeocoderPort {
  const { apiKey, send, stamp } = clientParts(options);
  return {
    provider: "geoapify",
    async geocode(request: GeocodeRequestPayload): Promise<ProviderResult<readonly GeocodeCandidate[]>> {
      const query = new URLSearchParams({ text: request.text, format: "json", limit: String(MAX_CANDIDATES), apiKey });
      const body = await readJson(await send(`${GEOAPIFY_GEOCODE_URL}?${query.toString()}`), "geocode");
      const results = Array.isArray(body.results) ? body.results : [];
      return {
        provider: "geoapify",
        product_version: GEOAPIFY_GEOCODE_PRODUCT,
        coordinate_revision: COORDINATE_REVISION,
        profile: "geocode",
        departure_bucket: null,
        ...stamp(),
        storage_policy_id: GEOAPIFY_GEOCODE_STORAGE_POLICY,
        persistence_allowed: true,
        attribution: GEOAPIFY_ATTRIBUTION,
        result: results.map(candidateOf).filter((candidate): candidate is GeocodeCandidate => candidate !== null),
      };
    },
  };
}

/**
 * Asks Geoapify for the drive times between every pair of places in one scoped matrix request
 * (the payload of buildMatrixRequest). `revisions` gives each place id its place revision, which
 * the matrix keys need. Legs Geoapify cannot route are left out, so they look up as unknown.
 */
export async function fetchGeoapifyMatrix(
  options: GeoapifyClientOptions,
  request: MatrixRequestPayload,
  revisions: ReadonlyMap<string, number>,
): Promise<MatrixEntry[]> {
  const { apiKey, send, stamp } = clientParts(options);
  for (const place of request.places) {
    if (!revisions.has(place.id)) throw new Error("every matrix place needs a place revision");
  }
  // Geoapify takes [lon, lat]. Only coordinates and the travel mode are sent; ids stay here.
  // The Seats profile is sent as the Geoapify mode ("drive" is both); an unknown mode gets HTTP 400.
  const points = request.places.map((place) => ({ location: [place.lon, place.lat] }));
  const response = await send(`${GEOAPIFY_MATRIX_URL}?${new URLSearchParams({ apiKey }).toString()}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: request.profile, sources: points, targets: points }),
  });
  const body = await readJson(response, "route matrix");
  const rows = Array.isArray(body.sources_to_targets) ? body.sources_to_targets : [];
  const stamped = stamp();
  const entries: MatrixEntry[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const cell of row as Record<string, unknown>[]) {
      const from = request.places[cell?.source_index as number];
      const to = request.places[cell?.target_index as number];
      const seconds = cell?.time;
      if (from === undefined || to === undefined || from.id === to.id) continue;
      if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) continue;
      entries.push({
        from: { placeId: from.id, revision: revisions.get(from.id)! },
        to: { placeId: to.id, revision: revisions.get(to.id)! },
        profile: request.profile,
        departureBucket: request.departure_bucket,
        result: {
          provider: "geoapify",
          product_version: GEOAPIFY_MATRIX_PRODUCT,
          coordinate_revision: COORDINATE_REVISION,
          profile: request.profile,
          departure_bucket: request.departure_bucket,
          ...stamped,
          storage_policy_id: GEOAPIFY_MATRIX_STORAGE_POLICY,
          persistence_allowed: true,
          attribution: GEOAPIFY_ATTRIBUTION,
          result: { seconds, measured: true },
        },
      });
    }
  }
  return entries;
}
