/**
 * Travel matrix with exact keys (02-policy-matching "Geography contract"; BL-030 G1, G5).
 *
 * - Keys are `from@revision -> to@revision`: direction matters and a revision mismatch is a miss.
 *   There is no cell, geohash or nearest-place merging.
 * - Departure buckets are one UTC hour ("2026-10-11T16"). This is the engineering starting value
 *   from the contract, not an accepted retention rule.
 * - An unknown leg is `minutes: null`, never 0. A 0 is only legal when the provider measured it.
 * - A matrix holds one provider and one profile. A Google backup is a whole separate matrix.
 * - OpenCage is never a matrix source.
 */

import { isRoutingProvider } from "./cache.ts";
import type { ProviderName } from "./cache.ts";
import { parseInstant } from "./types.ts";
import type { PlaceRef, ProviderResult } from "./types.ts";

export type MatrixQuality = "exact" | "different_hour" | "stale" | "unknown";

export interface MatrixLookup {
  /** Whole minutes, rounded up. Null when nothing is known; never 0 for an unknown leg. */
  minutes: number | null;
  quality: MatrixQuality;
  provider: ProviderName | null;
  /** The bucket actually used. It differs from the requested bucket for "different_hour". */
  departureBucket: string | null;
}

export interface MatrixEntry {
  from: PlaceRef;
  to: PlaceRef;
  profile: string;
  departureBucket: string;
  result: ProviderResult<{ seconds: number; measured: boolean }>;
}

export interface TravelMatrix {
  lookup(from: PlaceRef, to: PlaceRef, departureBucket: string): MatrixLookup;
  provider: ProviderName;
  profile: string;
  /** True only for an explicitly transient, in-memory matrix. */
  transient: boolean;
}

export interface TravelMatrixOptions {
  now: string;
  provider: ProviderName;
  profile: string;
  /**
   * Set true only for an in-memory matrix that is never persisted. Required before a Google
   * entry that claims persistence_allowed is accepted (Google stays transient).
   */
  transient?: boolean;
}

const BUCKET = /^\d{4}-\d{2}-\d{2}T\d{2}$/;

/** One-hour UTC departure bucket, e.g. "2026-10-11T16". The instant must carry a zone. */
export function departureBucket(isoInstant: string): string {
  const ms = parseInstant(isoInstant, "departure instant");
  return new Date(ms).toISOString().slice(0, 13);
}

function assertBucket(value: string, what: string): void {
  if (typeof value !== "string" || !BUCKET.test(value) || !Number.isFinite(Date.parse(`${value}:00:00Z`))) {
    throw new Error(`${what} must be a one-hour UTC bucket like 2026-10-11T16`);
  }
}

function bucketMs(bucket: string): number {
  return Date.parse(`${bucket}:00:00Z`);
}

function assertPlaceRef(ref: PlaceRef, what: string): void {
  if (typeof ref?.placeId !== "string" || ref.placeId === "") throw new Error(`${what}.placeId is required`);
  if (!Number.isInteger(ref.revision) || ref.revision < 0) throw new Error(`${what}.revision must be a non-negative integer`);
}

function legKey(from: PlaceRef, to: PlaceRef): string {
  return JSON.stringify([from.placeId, from.revision, to.placeId, to.revision]);
}

/** seconds / 60 rounded up to whole minutes. */
export function secondsToMinutes(seconds: number): number {
  return Math.ceil(seconds / 60);
}

interface StoredCell {
  bucket: string;
  minutes: number;
  expiresMs: number;
}

export function createTravelMatrix(entries: readonly MatrixEntry[], options: TravelMatrixOptions): TravelMatrix {
  const nowMs = parseInstant(options.now, "now");
  const transient = options.transient === true;
  if (!isRoutingProvider(options.provider)) {
    throw new Error(`${options.provider} is a geocoding fallback only, never a matrix source`);
  }
  if (typeof options.profile !== "string" || options.profile === "") throw new Error("profile is required");

  const cells = new Map<string, Map<string, StoredCell>>();
  for (const [index, entry] of entries.entries()) {
    const at = `entry ${index}`;
    const result = entry.result;
    if (result.provider !== options.provider || !isRoutingProvider(result.provider)) {
      throw new Error(`${at}: provider ${result.provider} does not match matrix provider ${options.provider}; cells are never mixed`);
    }
    if (entry.profile !== options.profile || result.profile !== options.profile) {
      throw new Error(`${at}: profile does not match matrix profile ${options.profile}; cells are never mixed`);
    }
    if (result.provider === "google" && result.persistence_allowed && !transient) {
      throw new Error(`${at}: Google output stays transient; a persistable Google entry needs an explicitly transient matrix`);
    }
    assertPlaceRef(entry.from, `${at}.from`);
    assertPlaceRef(entry.to, `${at}.to`);
    assertBucket(entry.departureBucket, `${at}.departureBucket`);
    if (result.departure_bucket !== entry.departureBucket) {
      throw new Error(`${at}: result.departure_bucket does not match the entry bucket`);
    }
    const expiresMs = parseInstant(result.freshness_expires_at, `${at}.freshness_expires_at`);
    parseInstant(result.generated_at, `${at}.generated_at`);
    const { seconds, measured } = result.result;
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
      throw new Error(`${at}: seconds must be a finite non-negative number`);
    }
    if (typeof measured !== "boolean") throw new Error(`${at}: measured must be boolean`);
    if (seconds === 0 && !measured) {
      throw new Error(`${at}: a zero duration is a placeholder unless the provider measured it`);
    }
    const key = legKey(entry.from, entry.to);
    let byBucket = cells.get(key);
    if (byBucket === undefined) {
      byBucket = new Map<string, StoredCell>();
      cells.set(key, byBucket);
    }
    if (byBucket.has(entry.departureBucket)) throw new Error(`${at}: duplicate leg and departure bucket`);
    byBucket.set(entry.departureBucket, { bucket: entry.departureBucket, minutes: secondsToMinutes(seconds), expiresMs });
  }

  const provider = options.provider;
  const unknown: MatrixLookup = { minutes: null, quality: "unknown", provider: null, departureBucket: null };

  function lookup(from: PlaceRef, to: PlaceRef, bucket: string): MatrixLookup {
    assertPlaceRef(from, "from");
    assertPlaceRef(to, "to");
    assertBucket(bucket, "departureBucket");
    const byBucket = cells.get(legKey(from, to));
    if (byBucket === undefined || byBucket.size === 0) return { ...unknown };

    const exact = byBucket.get(bucket);
    if (exact !== undefined) {
      const stale = nowMs >= exact.expiresMs;
      return { minutes: exact.minutes, quality: stale ? "stale" : "exact", provider, departureBucket: exact.bucket };
    }

    // Another hour only: prefer fresh cells, then the nearest hour, then the earlier hour.
    const wanted = bucketMs(bucket);
    const others = [...byBucket.values()].sort((a, b) => {
      const freshA = nowMs < a.expiresMs ? 0 : 1;
      const freshB = nowMs < b.expiresMs ? 0 : 1;
      if (freshA !== freshB) return freshA - freshB;
      const distance = Math.abs(bucketMs(a.bucket) - wanted) - Math.abs(bucketMs(b.bucket) - wanted);
      if (distance !== 0) return distance;
      return bucketMs(a.bucket) - bucketMs(b.bucket);
    });
    const chosen = others[0];
    if (chosen === undefined) return { ...unknown };
    const stale = nowMs >= chosen.expiresMs;
    return { minutes: chosen.minutes, quality: stale ? "stale" : "different_hour", provider, departureBucket: chosen.bucket };
  }

  return { lookup, provider, profile: options.profile, transient };
}

export const RECORDED_MATRIX_FIXTURE_LABEL = "recorded fixture, fictional, not a live provider response" as const;

/** Recorded matrix fixture: shared provider metadata plus compact cells. */
export interface RecordedMatrixFixture {
  _label: typeof RECORDED_MATRIX_FIXTURE_LABEL;
  provider: ProviderName;
  product_version: string;
  coordinate_revision: number;
  profile: string;
  generated_at: string;
  freshness_expires_at: string;
  storage_policy_id: string;
  persistence_allowed: boolean;
  attribution: string;
  cells: {
    from: PlaceRef;
    to: PlaceRef;
    departureBucket: string;
    seconds: number;
    measured: boolean;
    /** Optional per-cell override (e.g. a recorded stale cell). */
    freshness_expires_at?: string;
  }[];
}

/**
 * Expands a recorded matrix fixture into typed MatrixEntry values. This is the only matrix source
 * in the package. STUB / named placeholder: no live matrix client exists here.
 */
export function recordedMatrixEntries(fixture: RecordedMatrixFixture): MatrixEntry[] {
  if (fixture._label !== RECORDED_MATRIX_FIXTURE_LABEL) {
    throw new Error(`a recorded matrix fixture must carry the label "${RECORDED_MATRIX_FIXTURE_LABEL}"`);
  }
  return fixture.cells.map((cell) => ({
    from: { ...cell.from },
    to: { ...cell.to },
    profile: fixture.profile,
    departureBucket: cell.departureBucket,
    result: {
      provider: fixture.provider,
      product_version: fixture.product_version,
      coordinate_revision: fixture.coordinate_revision,
      profile: fixture.profile,
      departure_bucket: cell.departureBucket,
      generated_at: fixture.generated_at,
      freshness_expires_at: cell.freshness_expires_at ?? fixture.freshness_expires_at,
      storage_policy_id: fixture.storage_policy_id,
      persistence_allowed: fixture.persistence_allowed,
      attribution: fixture.attribution,
      result: { seconds: cell.seconds, measured: cell.measured },
    },
  }));
}
