import type { ProviderName } from "./cache.ts";

export type { ProviderName } from "./cache.ts";

/** Exact address point, approximate road segment, or area only (postal-code centre, locality). */
export type PlacePrecision = "exact_address" | "approximate_road" | "area_only";

/** A place at an exact revision. Matrix keys use the revision; a revision mismatch is a miss. */
export interface PlaceRef {
  placeId: string;
  revision: number;
}

export interface LatLon {
  lat: number;
  lon: number;
}

/** Typed provider result (02-policy-matching, "Geography contract"). */
export interface ProviderResult<T> {
  provider: ProviderName;
  product_version: string;
  coordinate_revision: number;
  profile: string;
  departure_bucket: string | null;
  generated_at: string;
  freshness_expires_at: string;
  storage_policy_id: string;
  /** Storage permission. Separate from freshness. */
  persistence_allowed: boolean;
  attribution: string;
  result: T;
}

const INSTANT_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses an ISO-8601 instant that carries an explicit zone (Z or +hh:mm).
 * A zoneless string would silently use the host's local zone, so it is refused.
 */
export function parseInstant(value: string, what: string): number {
  if (typeof value !== "string" || !INSTANT_WITH_ZONE.test(value)) {
    throw new Error(`${what} must be an ISO-8601 instant with an explicit zone`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`${what} is not a valid instant`);
  return ms;
}
