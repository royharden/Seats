/**
 * Route freshness (02-policy-matching "Geography contract", default freshness experiment).
 *
 * Refresh is due at least weekly, and immediately on changed coordinates or profile, a reported
 * closure or an invalidation event. Freshness is separate from storage permission: a persisted
 * record can be stale, and a fresh record may be non-persistable.
 */

import { parseInstant } from "./types.ts";
import type { ProviderResult } from "./types.ts";

/** Upper bound on the refresh interval. A configuration may shorten it, never lengthen it. */
export const MAX_REFRESH_AGE_DAYS = 7;

export type InvalidationKind = "reported_closure" | "invalidation";

export interface RefreshInput {
  lastRefreshedAt: string;
  now: string;
  storedCoordinateRevision: number;
  currentCoordinateRevision: number;
  storedProfile: string;
  currentProfile: string;
  invalidations?: readonly { kind: InvalidationKind; at: string }[];
  /** Defaults to 7; must be > 0 and <= 7. */
  maxAgeDays?: number;
}

export type RefreshReason = "coordinates_changed" | "profile_changed" | InvalidationKind | "weekly_refresh" | "not_due";

export interface RefreshDecision {
  due: boolean;
  reason: RefreshReason;
  /** When the weekly refresh falls due (ISO instant, UTC). */
  weeklyDueAt: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function refreshDue(input: RefreshInput): RefreshDecision {
  const maxAgeDays = input.maxAgeDays ?? MAX_REFRESH_AGE_DAYS;
  if (!(maxAgeDays > 0 && maxAgeDays <= MAX_REFRESH_AGE_DAYS)) {
    throw new Error(`maxAgeDays must be greater than 0 and at most ${MAX_REFRESH_AGE_DAYS} (refresh at least weekly)`);
  }
  const lastMs = parseInstant(input.lastRefreshedAt, "lastRefreshedAt");
  const nowMs = parseInstant(input.now, "now");
  const weeklyDueMs = lastMs + maxAgeDays * DAY_MS;
  const weeklyDueAt = new Date(weeklyDueMs).toISOString();

  if (input.storedCoordinateRevision !== input.currentCoordinateRevision) {
    return { due: true, reason: "coordinates_changed", weeklyDueAt };
  }
  if (input.storedProfile !== input.currentProfile) return { due: true, reason: "profile_changed", weeklyDueAt };
  for (const event of input.invalidations ?? []) {
    if (parseInstant(event.at, "invalidation.at") > lastMs) return { due: true, reason: event.kind, weeklyDueAt };
  }
  if (nowMs >= weeklyDueMs) return { due: true, reason: "weekly_refresh", weeklyDueAt };
  return { due: false, reason: "not_due", weeklyDueAt };
}

/** Freshness only. Says nothing about whether the result may be stored. */
export function routeFreshness(result: ProviderResult<unknown>, now: string): "fresh" | "stale" {
  return parseInstant(now, "now") < parseInstant(result.freshness_expires_at, "freshness_expires_at") ? "fresh" : "stale";
}
