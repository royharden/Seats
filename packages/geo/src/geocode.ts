/**
 * Geocode handling through a typed lookup port (BL-008 A1, A2, G1; BL-030 A2).
 *
 * - The port receives exactly one capped address string ({ text }), built by buildGeocodeRequest.
 * - Hostile text (instructions, links, markup, SQL) is passed and stored as plain characters.
 *   Nothing here parses, renders, follows or executes it.
 * - Several plausible matches: the member must pick and confirm. One plausible match: the member
 *   must still confirm. No clear match, a refused input or a failed lookup: a draft reading
 *   "Location needs checking", excluded from matching. No outcome implies an assignment.
 *
 * STUB / named placeholder: the live Geoapify, Google and OpenCage geocoder clients are not in
 * this package. The only implementation here is createRecordedGeocoder, which replays recorded
 * fixtures (fictional, not live provider responses). No network call is made.
 */

import type { ProviderName } from "./cache.ts";
import { isWellFormedCandidate, LABEL_NEEDS_CHECKING, storeCandidate } from "./place.ts";
import type { GeocodeCandidate, GeocodeClassification, PlaceProvenance } from "./place.ts";
import { buildGeocodeRequest } from "./requests.ts";
import type { GeocodeRequestPayload } from "./requests.ts";
import { parseInstant } from "./types.ts";
import type { ProviderResult } from "./types.ts";

export interface GeocoderPort {
  readonly provider: ProviderName;
  geocode(request: GeocodeRequestPayload): Promise<ProviderResult<readonly GeocodeCandidate[]>>;
}

/** Candidates at or above this confidence are plausible. Engineering starting value. */
export const DEFAULT_PLAUSIBLE_CONFIDENCE = 0.6;

export const RECORDED_FIXTURE_LABEL = "recorded fixture, fictional, not a live provider response" as const;

export interface RecordedGeocodeFixture {
  _label: typeof RECORDED_FIXTURE_LABEL;
  provider: ProviderName;
  product_version: string;
  coordinate_revision: number;
  storage_policy_id: string;
  persistence_allowed: boolean;
  attribution: string;
  generated_at: string;
  freshness_expires_at: string;
  /** Keyed by the exact normalized query text the port receives. */
  responses: Record<string, GeocodeCandidate[]>;
}

export interface RecordedGeocoder extends GeocoderPort {
  /** Every request payload the port received, in order (for tests). */
  readonly received: readonly GeocodeRequestPayload[];
}

/** Replays a recorded fixture. Unknown queries return no candidates. Refuses unlabeled data. */
export function createRecordedGeocoder(fixture: RecordedGeocodeFixture, options: { failWith?: string } = {}): RecordedGeocoder {
  if (fixture._label !== RECORDED_FIXTURE_LABEL) {
    throw new Error(`a recorded geocode fixture must carry the label "${RECORDED_FIXTURE_LABEL}"`);
  }
  parseInstant(fixture.generated_at, "fixture.generated_at");
  parseInstant(fixture.freshness_expires_at, "fixture.freshness_expires_at");
  const received: GeocodeRequestPayload[] = [];
  return {
    provider: fixture.provider,
    received,
    async geocode(request: GeocodeRequestPayload): Promise<ProviderResult<readonly GeocodeCandidate[]>> {
      received.push({ ...request });
      if (options.failWith !== undefined) throw new Error(options.failWith);
      const candidates = Object.hasOwn(fixture.responses, request.text) ? (fixture.responses[request.text] ?? []) : [];
      return {
        provider: fixture.provider,
        product_version: fixture.product_version,
        coordinate_revision: fixture.coordinate_revision,
        profile: "geocode",
        departure_bucket: null,
        generated_at: fixture.generated_at,
        freshness_expires_at: fixture.freshness_expires_at,
        storage_policy_id: fixture.storage_policy_id,
        persistence_allowed: fixture.persistence_allowed,
        attribution: fixture.attribution,
        result: candidates.map((candidate) => ({ ...candidate })),
      };
    },
  };
}

function provenanceOf(result: ProviderResult<unknown>): PlaceProvenance {
  return {
    provider: result.provider,
    product_version: result.product_version,
    storage_policy_id: result.storage_policy_id,
    persistence_allowed: result.persistence_allowed,
    attribution: result.attribution,
    generated_at: result.generated_at,
  };
}

/** Classifies a provider geocode result. The demand side calls this (or lookupAddress). */
export function classifyGeocodeResult(
  result: ProviderResult<readonly GeocodeCandidate[]>,
  options: { plausibleConfidence?: number } = {},
): GeocodeClassification {
  const threshold = options.plausibleConfidence ?? DEFAULT_PLAUSIBLE_CONFIDENCE;
  if (!(threshold > 0 && threshold <= 1)) throw new Error("plausibleConfidence must be in (0, 1]");
  const provenance = provenanceOf(result);
  const list = Array.isArray(result.result) ? result.result : [];
  const plausible = list
    .filter((candidate) => isWellFormedCandidate(candidate) && candidate.confidence >= threshold)
    .sort((a, b) => b.confidence - a.confidence)
    .map(storeCandidate);
  if (plausible.length === 0) {
    return {
      kind: "needs_checking",
      reason: "no_clear_match",
      label: LABEL_NEEDS_CHECKING,
      candidates: [],
      matchable: false,
      assignmentImplied: false,
      provenance,
    };
  }
  return {
    kind: plausible.length === 1 ? "needs_confirm" : "needs_pick",
    candidates: plausible,
    matchable: false,
    assignmentImplied: false,
    provenance,
  };
}

/** Builds the one-string request, asks the port, classifies. A failure becomes "needs checking". */
export async function lookupAddress(
  port: GeocoderPort,
  typedText: string,
  options: { plausibleConfidence?: number } = {},
): Promise<GeocodeClassification> {
  const request = buildGeocodeRequest(typedText);
  if (request.refused) {
    return {
      kind: "needs_checking",
      reason: "input_refused",
      label: LABEL_NEEDS_CHECKING,
      candidates: [],
      matchable: false,
      assignmentImplied: false,
      provenance: null,
    };
  }
  let result: ProviderResult<readonly GeocodeCandidate[]>;
  try {
    result = await port.geocode(request.payload);
  } catch {
    return {
      kind: "needs_checking",
      reason: "lookup_failed",
      label: LABEL_NEEDS_CHECKING,
      candidates: [],
      matchable: false,
      assignmentImplied: false,
      provenance: null,
    };
  }
  if (result.provider !== port.provider) throw new Error("a geocoder port returned another provider's result");
  return classifyGeocodeResult(result, options);
}
