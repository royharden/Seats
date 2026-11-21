/**
 * Route classification (BL-030 G1, G5; BL-008 G2).
 * An unknown leg is never zero minutes; a haversine distance is never an ETA; only an exact
 * address with an exact-hour, fresh measurement certifies an ETA.
 */

import type { MatrixLookup, MatrixQuality } from "./matrix.ts";
import type { PlacePrecision } from "./types.ts";

export interface RouteObservation {
  precision: PlacePrecision;
  travelSeconds: number | null;
  /** Straight-line distance. Ranking only; never turned into a duration. */
  haversineMeters?: number | null;
  approximateConfirmed?: boolean;
  zeroIsMeasured?: boolean;
}

export type RouteReason =
  | "ok"
  | "area_only"
  | "time_unavailable"
  | "approximate_unconfirmed"
  | "placeholder_zero"
  | "haversine_not_eta"
  | "different_hour"
  | "stale";

export interface RouteClassification {
  usableForAutomaticTiming: boolean;
  durationSeconds: number | null;
  certifyEta: boolean;
  owner: "automatic" | "with_leaders";
  reason: RouteReason;
}

export function classifyRoute(input: RouteObservation): RouteClassification {
  // Anything that is not a finite, non-negative number of seconds is an unknown time, never a duration.
  const seconds = input.travelSeconds;
  const observation: RouteObservation = {
    ...input,
    travelSeconds: typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
  };
  if (observation.precision !== "exact_address" && observation.precision !== "approximate_road") {
    return { usableForAutomaticTiming: false, durationSeconds: null, certifyEta: false, owner: "with_leaders", reason: "area_only" };
  }
  if (observation.travelSeconds === null) {
    return {
      usableForAutomaticTiming: false,
      durationSeconds: null,
      certifyEta: false,
      owner: "with_leaders",
      reason: observation.haversineMeters == null ? "time_unavailable" : "haversine_not_eta",
    };
  }
  if (observation.travelSeconds === 0 && !observation.zeroIsMeasured) {
    return { usableForAutomaticTiming: false, durationSeconds: null, certifyEta: false, owner: "with_leaders", reason: "placeholder_zero" };
  }
  if (observation.precision === "approximate_road" && !observation.approximateConfirmed) {
    return {
      usableForAutomaticTiming: false,
      durationSeconds: observation.travelSeconds,
      certifyEta: false,
      owner: "with_leaders",
      reason: "approximate_unconfirmed",
    };
  }
  return {
    usableForAutomaticTiming: true,
    durationSeconds: observation.travelSeconds,
    certifyEta: observation.precision === "exact_address",
    owner: "automatic",
    reason: "ok",
  };
}

const QUALITIES = new Set<MatrixQuality>(["exact", "different_hour", "stale", "unknown"]);

export type TimingLabel = "exact" | "estimate from a different hour" | "unverified" | "unknown";

export function timingLabel(quality: MatrixQuality): TimingLabel {
  switch (quality) {
    case "exact":
      return "exact";
    case "different_hour":
      return "estimate from a different hour";
    case "stale":
      return "unverified";
    case "unknown":
      return "unknown";
  }
}

/**
 * Classifies a matrix lookup for one leg. A different-hour or stale estimate stays labeled and
 * never certifies an ETA; an unknown leg has no duration.
 */
export function classifyMatrixLookup(
  lookup: MatrixLookup,
  place: { precision: PlacePrecision; approximateConfirmed: boolean },
): RouteClassification & { quality: MatrixQuality; timingLabel: TimingLabel } {
  const known = QUALITIES.has(lookup.quality) && lookup.quality !== "unknown" && typeof lookup.minutes === "number";
  const quality: MatrixQuality = known ? lookup.quality : "unknown";
  const base = classifyRoute({
    precision: place.precision,
    travelSeconds: known && lookup.minutes !== null ? lookup.minutes * 60 : null,
    approximateConfirmed: place.approximateConfirmed,
    // The matrix only admits a zero the provider measured.
    zeroIsMeasured: known && lookup.minutes === 0,
  });
  const label = timingLabel(quality);
  if (quality === "exact" || !base.usableForAutomaticTiming) {
    return { ...base, quality, timingLabel: label };
  }
  return {
    ...base,
    certifyEta: false,
    reason: quality === "different_hour" ? "different_hour" : "stale",
    quality,
    timingLabel: label,
  };
}
