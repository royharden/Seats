/**
 * Straight-line distance for ranking only (02-policy-matching: "Haversine may rank candidates but
 * can never certify an ETA, arrival constraint or detour").
 *
 * The result is a tagged object, not a number: it has no minutes or seconds, it converts to NaN
 * under Number(), and no function in this package accepts it as a travel time.
 */

import type { LatLon } from "./types.ts";

export interface HaversineRank {
  readonly kind: "haversine_rank";
  /** Straight-line metres. A ranking key, not a road distance and not a time. */
  readonly straightLineMeters: number;
  readonly certifiesTime: false;
}

const EARTH_RADIUS_METERS = 6_371_008.8;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function assertLatLon(point: LatLon, what: string): void {
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon) || Math.abs(point.lat) > 90 || Math.abs(point.lon) > 180) {
    throw new Error(`${what} must be a valid coordinate`);
  }
}

export function haversineRank(from: LatLon, to: LatLon): HaversineRank {
  assertLatLon(from, "from");
  assertLatLon(to, "to");
  const dLat = toRadians(to.lat - from.lat);
  const dLon = toRadians(to.lon - from.lon);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(from.lat)) * Math.cos(toRadians(to.lat)) * Math.sin(dLon / 2) ** 2;
  const meters = 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(a)));
  return Object.freeze({ kind: "haversine_rank", straightLineMeters: meters, certifiesTime: false });
}

/** Orders candidates by straight-line distance. Ranking only; ties keep input order. */
export function rankByHaversine<T extends { point: LatLon }>(origin: LatLon, candidates: readonly T[]): { candidate: T; rank: HaversineRank }[] {
  return candidates
    .map((candidate, index) => ({ candidate, rank: haversineRank(origin, candidate.point), index }))
    .sort((a, b) => a.rank.straightLineMeters - b.rank.straightLineMeters || a.index - b.index)
    .map(({ candidate, rank }) => ({ candidate, rank }));
}
