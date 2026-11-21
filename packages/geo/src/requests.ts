/**
 * Scoped provider request builders (BL-030 G2; BL-008 G1).
 *
 * - A geocode request carries exactly one address string, capped at MAX_ADDRESS_LENGTH.
 * - A matrix request carries only pseudonymous place ids, coordinates, a profile and a departure
 *   bucket. Names, phones, emails, notes and address text are refused, as is a request with more
 *   than the configured number of places (full-roster refusal).
 * - Each builder returns {payload, fieldNames, digest}. Callers log fieldNames and digest, never
 *   the raw payload. The digest is sha256 over canonical JSON (keys sorted).
 *
 * These builders only shape data. STUB / named placeholder: no live HTTP client sends them.
 */

import { createHash } from "node:crypto";
import { isRoutingProvider } from "./cache.ts";
import type { ProviderName } from "./cache.ts";

/**
 * Fixed maximum length of a typed address, in Unicode code points (not UTF-16 units), so a
 * unit label in any script counts each character once. 200 is generous for a street address
 * plus an apartment or building label and small enough to keep a lookup to one address.
 */
export const MAX_ADDRESS_LENGTH = 200;

/** Default maximum number of places in one matrix request. More is a full-roster request. */
export const DEFAULT_MAX_MATRIX_PLACES = 60;

export type RequestRefusalReason =
  | "not_a_string"
  | "empty"
  | "too_long"
  | "no_places"
  | "full_roster_refused"
  | "personal_field_refused"
  | "field_not_allowed"
  | "place_id_not_pseudonymous"
  | "duplicate_place"
  | "invalid_coordinate"
  | "invalid_profile"
  | "invalid_departure_bucket"
  | "provider_not_routing";

export interface ScopedRequest<P> {
  refused: false;
  payload: P;
  fieldNames: readonly string[];
  digest: string;
}

export interface RefusedRequest {
  refused: true;
  reason: RequestRefusalReason;
  /** Names the field or limit involved; never echoes a raw value. */
  detail: string;
}

export interface GeocodeRequestPayload {
  text: string;
}

export interface MatrixRequestPlace {
  placeId: string;
  lat: number;
  lon: number;
}

export interface MatrixRequestInput {
  provider: ProviderName;
  profile: string;
  departureBucket: string;
  places: readonly MatrixRequestPlace[];
}

export interface MatrixRequestPayload {
  profile: string;
  departure_bucket: string;
  places: { id: string; lat: number; lon: number }[];
}

/** Canonical JSON: object keys sorted recursively; non-finite numbers and undefined are refused. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonical JSON refuses non-finite numbers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new Error(`canonical JSON refuses ${typeof value}`);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** What a caller may log about a request: field names and digest only. */
export function requestLogRecord<P>(request: ScopedRequest<P>): { fieldNames: readonly string[]; digest: string } {
  return { fieldNames: [...request.fieldNames], digest: request.digest };
}

/** Unicode code point length. */
export function codePointLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** The lookup query: the typed text with whitespace runs collapsed. Content is never interpreted. */
export function normalizeAddressQuery(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function refuse(reason: RequestRefusalReason, detail: string): RefusedRequest {
  return { refused: true, reason, detail };
}

function scoped<P>(payload: P, fieldNames: readonly string[]): ScopedRequest<P> {
  return { refused: false, payload, fieldNames: Object.freeze([...fieldNames]), digest: sha256Hex(canonicalJson(payload)) };
}

/** Validates typed address text without changing it. Used at entry and by the geocode builder. */
export function validateTypedAddress(text: unknown): RefusedRequest | null {
  if (typeof text !== "string") return refuse("not_a_string", "address must be one string");
  if (normalizeAddressQuery(text) === "") return refuse("empty", "address is empty");
  if (codePointLength(text) > MAX_ADDRESS_LENGTH) {
    return refuse("too_long", `address exceeds ${MAX_ADDRESS_LENGTH} code points`);
  }
  return null;
}

/** One capped address string, nothing else. */
export function buildGeocodeRequest(text: string): ScopedRequest<GeocodeRequestPayload> | RefusedRequest {
  const problem = validateTypedAddress(text);
  if (problem !== null) return problem;
  return scoped({ text: normalizeAddressQuery(text) }, ["text"]);
}

const PERSONAL_FIELD = /name|phone|mobile|email|mail|note|address|street|unit|apartment|text|label|contact|child|age|birth/i;
const TOP_LEVEL_KEYS = new Set(["provider", "profile", "departureBucket", "places"]);
const PLACE_KEYS = new Set(["placeId", "lat", "lon"]);
const PSEUDONYMOUS_ID = /^[A-Za-z0-9_-]{4,64}$/;
const BUCKET = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const PROFILE = /^[a-z][a-z_-]{0,31}$/;

function checkKeys(record: object, allowed: Set<string>, where: string): RefusedRequest | null {
  for (const key of Object.keys(record)) {
    if (allowed.has(key)) continue;
    if (PERSONAL_FIELD.test(key)) return refuse("personal_field_refused", `${where}.${key} is not a scoped field`);
    return refuse("field_not_allowed", `${where}.${key} is not a scoped field`);
  }
  return null;
}

/**
 * Matrix request: pseudonymous place ids + coordinates + profile + departure bucket only.
 * Refuses more than `maxPlaces` places (default 60) as a full-roster request.
 */
export function buildMatrixRequest(
  input: MatrixRequestInput,
  options: { maxPlaces?: number } = {},
): ScopedRequest<MatrixRequestPayload> | RefusedRequest {
  const maxPlaces = options.maxPlaces ?? DEFAULT_MAX_MATRIX_PLACES;
  if (!Number.isInteger(maxPlaces) || maxPlaces < 2) throw new Error("maxPlaces must be an integer of at least 2");

  const topLevel = checkKeys(input, TOP_LEVEL_KEYS, "request");
  if (topLevel !== null) return topLevel;
  if (!isRoutingProvider(input.provider)) {
    return refuse("provider_not_routing", "the provider is a geocoding fallback only, never a matrix source");
  }
  if (typeof input.profile !== "string" || !PROFILE.test(input.profile)) return refuse("invalid_profile", "profile");
  if (typeof input.departureBucket !== "string" || !BUCKET.test(input.departureBucket)) {
    return refuse("invalid_departure_bucket", "departureBucket");
  }
  if (!Array.isArray(input.places) || input.places.length === 0) return refuse("no_places", "places");
  if (input.places.length > maxPlaces) {
    return refuse("full_roster_refused", `places exceeds the maximum of ${maxPlaces}`);
  }

  const seen = new Set<string>();
  const places: MatrixRequestPayload["places"] = [];
  for (const [index, place] of input.places.entries()) {
    const where = `places[${index}]`;
    if (typeof place !== "object" || place === null) return refuse("field_not_allowed", where);
    const placeKeys = checkKeys(place, PLACE_KEYS, where);
    if (placeKeys !== null) return placeKeys;
    if (typeof place.placeId !== "string" || !PSEUDONYMOUS_ID.test(place.placeId) || /\d{7,}/.test(place.placeId)) {
      return refuse("place_id_not_pseudonymous", `${where}.placeId`);
    }
    if (seen.has(place.placeId)) return refuse("duplicate_place", `${where}.placeId`);
    seen.add(place.placeId);
    const { lat, lon } = place;
    if (typeof lat !== "number" || typeof lon !== "number" || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return refuse("invalid_coordinate", where);
    }
    places.push({ id: place.placeId, lat, lon });
  }

  return scoped(
    { profile: input.profile, departure_bucket: input.departureBucket, places },
    ["departure_bucket", "places[].id", "places[].lat", "places[].lon", "profile"],
  );
}
