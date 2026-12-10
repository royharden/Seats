/**
 * Place records (BL-008 A1-A3, G1, G2; BL-030 A2, G4).
 *
 * - typedText is the member's text, stored verbatim (apartment/unit labels in any language or
 *   script, and hostile text, all kept as inert characters). It is never parsed or rewritten.
 * - Provider output is kept apart as a labeled map position. Provider unit fields and formatted
 *   lines are discarded: provider formatting never supplies or rewrites a unit.
 * - Precision: exact_address, approximate_road, area_only. Area-only (including a postal-code
 *   centre) is never routed and reads "Needs placement by a leader". An approximate road segment
 *   is routable only once confirmed and reads "Approximate; your driver will call".
 * - A draft with no clear match reads "Location needs checking" and is excluded from matching.
 * - Every confirmation or correction bumps the revision; a plan built on an older revision is
 *   not current (BL-008 A3).
 *
 * There is no boundary or outline logic anywhere in this package (BL-030 G6).
 */

import type { ProviderName } from "./cache.ts";
import { parseInstant } from "./types.ts";
import type { LatLon, PlacePrecision, PlaceRef } from "./types.ts";

export type MatchKind = "address_point" | "road_segment" | "postal_code_centre" | "locality";

/** A candidate returned by a geocoder port. */
export interface GeocodeCandidate {
  candidateId: string;
  matchKind: MatchKind;
  houseNumber: string | null;
  street: string | null;
  locality: string | null;
  postcode: string | null;
  /** Provider-supplied unit. Always discarded: provider formatting never supplies a unit. */
  unit?: string | null;
  /** Provider-formatted line. Never shown as the address and never used for a unit. */
  formatted?: string | null;
  lat: number;
  lon: number;
  /** 0..1 */
  confidence: number;
}

/** A candidate as stored on a place record: no provider unit, no provider-formatted line. */
export interface StoredCandidate {
  candidateId: string;
  matchKind: MatchKind;
  precision: PlacePrecision;
  /** Built from street-level components only; labeled apart from the typed text. */
  mapPositionLabel: string;
  /** Null for area-only matches: they get no routing point. */
  point: LatLon | null;
}

export interface PlaceProvenance {
  provider: ProviderName;
  product_version: string;
  storage_policy_id: string;
  persistence_allowed: boolean;
  attribution: string;
  generated_at: string;
}

export type PlaceStatus = "needs_checking" | "candidates" | "confirmed";

export interface PlaceRecord {
  placeId: string;
  revision: number;
  /** Verbatim member text. */
  typedText: string;
  status: PlaceStatus;
  candidates: readonly StoredCandidate[];
  chosen: StoredCandidate | null;
  provenance: PlaceProvenance | null;
  /**
   * The member's own confirmation (P15A consent). Absent or null until the member confirms; a
   * correction clears it. Only a place carrying it may have its point sent to a provider.
   */
  confirmation?: PlaceConfirmation | null;
}

/** Who confirmed which shown candidate, and when. */
export interface PlaceConfirmation {
  candidateId: string;
  /** The confirming member's person id: the member whose place this is. */
  memberId: string;
  /** ISO-8601 instant with an explicit zone. */
  confirmedAt: string;
}

export const LABEL_NEEDS_CHECKING = "Location needs checking" as const;
export const LABEL_NEEDS_PLACEMENT = "Needs placement by a leader" as const;
export const LABEL_APPROXIMATE = "Approximate; your driver will call" as const;
export const LABEL_MAP_POSITION = "Map position" as const;

export function precisionForMatch(kind: MatchKind): PlacePrecision {
  switch (kind) {
    case "address_point":
      return "exact_address";
    case "road_segment":
      return "approximate_road";
    case "postal_code_centre":
    case "locality":
      return "area_only";
  }
}

function validCoordinate(lat: unknown, lon: unknown): boolean {
  return typeof lat === "number" && typeof lon === "number" && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}

const MATCH_KINDS = new Set<MatchKind>(["address_point", "road_segment", "postal_code_centre", "locality"]);

/** True when a port candidate is well formed. Malformed candidates are dropped, never repaired. */
export function isWellFormedCandidate(candidate: GeocodeCandidate): boolean {
  return (
    typeof candidate.candidateId === "string" &&
    candidate.candidateId !== "" &&
    MATCH_KINDS.has(candidate.matchKind) &&
    validCoordinate(candidate.lat, candidate.lon) &&
    typeof candidate.confidence === "number" &&
    candidate.confidence >= 0 &&
    candidate.confidence <= 1
  );
}

function mapPositionLabel(candidate: GeocodeCandidate): string {
  const precision = precisionForMatch(candidate.matchKind);
  const parts: string[] = [];
  if (precision === "exact_address") {
    const line = [candidate.houseNumber, candidate.street].filter((part): part is string => typeof part === "string" && part !== "").join(" ");
    if (line !== "") parts.push(line);
  } else if (precision === "approximate_road" && typeof candidate.street === "string" && candidate.street !== "") {
    parts.push(candidate.street);
  }
  if (typeof candidate.locality === "string" && candidate.locality !== "") parts.push(candidate.locality);
  if (precision === "area_only" && typeof candidate.postcode === "string" && candidate.postcode !== "") parts.push(candidate.postcode);
  return parts.join(", ");
}

/** Strips provider unit and formatted text; area-only gets no routing point. */
export function storeCandidate(candidate: GeocodeCandidate): StoredCandidate {
  const precision = precisionForMatch(candidate.matchKind);
  return {
    candidateId: candidate.candidateId,
    matchKind: candidate.matchKind,
    precision,
    mapPositionLabel: mapPositionLabel(candidate),
    point: precision === "area_only" ? null : { lat: candidate.lat, lon: candidate.lon },
  };
}

/** Outcome of a lookup, as the demand side sees it. Nothing here implies an assignment. */
export type GeocodeClassification =
  | {
      kind: "needs_pick";
      candidates: readonly StoredCandidate[];
      matchable: false;
      assignmentImplied: false;
      provenance: PlaceProvenance;
    }
  | {
      kind: "needs_confirm";
      candidates: readonly StoredCandidate[];
      matchable: false;
      assignmentImplied: false;
      provenance: PlaceProvenance;
    }
  | {
      kind: "needs_checking";
      reason: "no_clear_match" | "lookup_failed" | "input_refused";
      label: typeof LABEL_NEEDS_CHECKING;
      candidates: readonly StoredCandidate[];
      matchable: false;
      assignmentImplied: false;
      provenance: PlaceProvenance | null;
    };

function statusFor(classification: GeocodeClassification): PlaceStatus {
  return classification.kind === "needs_checking" ? "needs_checking" : "candidates";
}

function assertPlaceId(placeId: string): void {
  if (typeof placeId !== "string" || !/^[A-Za-z0-9_-]{4,64}$/.test(placeId)) {
    throw new Error("placeId must be a pseudonymous id of 4-64 letters, digits, '_' or '-'");
  }
}

/** A new place: verbatim text plus the lookup outcome. Never confirmed and never routable yet. */
export function createPlaceDraft(input: { placeId: string; typedText: string; classification: GeocodeClassification }): PlaceRecord {
  assertPlaceId(input.placeId);
  if (typeof input.typedText !== "string") throw new Error("typedText must be a string");
  return {
    placeId: input.placeId,
    revision: 1,
    typedText: input.typedText,
    status: statusFor(input.classification),
    candidates: [...input.classification.candidates],
    chosen: null,
    provenance: input.classification.provenance,
  };
}

/** The member picks and confirms one candidate. The typed text is unchanged. */
export function confirmPlace(record: PlaceRecord, candidateId: string): PlaceRecord {
  if (record.status !== "candidates") throw new Error("only a place with candidates can be confirmed");
  const chosen = record.candidates.find((candidate) => candidate.candidateId === candidateId);
  if (chosen === undefined) throw new Error("the confirmed candidate must be one the member was shown");
  return { ...record, revision: record.revision + 1, status: "confirmed", chosen };
}

/**
 * The member's own explicit confirm (P15A): confirmPlace plus the consent facts. The caller is
 * responsible for checking that memberId is the member whose place this is.
 */
export function memberConfirmPlace(record: PlaceRecord, input: { candidateId: string; memberId: string; confirmedAt: string }): PlaceRecord {
  if (typeof input.memberId !== "string" || input.memberId.trim() === "") throw new Error("a member confirm needs the confirming member");
  parseInstant(input.confirmedAt, "confirmedAt");
  const confirmed = confirmPlace(record, input.candidateId);
  return { ...confirmed, confirmation: { candidateId: input.candidateId, memberId: input.memberId, confirmedAt: input.confirmedAt } };
}

/**
 * Whether this place's point may be sent to a drive-time provider: the member confirmed it
 * themselves and it is routable. Unconfirmed, "Location needs checking" and area-only places are
 * never eligible, and neither is a place confirmed without a member consent.
 */
export function isProviderEligible(record: PlaceRecord): boolean {
  const confirmation = record.confirmation;
  if (confirmation === null || confirmation === undefined) return false;
  if (record.status !== "confirmed" || record.chosen === null || record.chosen.candidateId !== confirmation.candidateId) return false;
  return placeRouting(record).routable;
}

/** A correction: new verbatim text, a new lookup outcome, and a new revision. */
export function correctPlace(record: PlaceRecord, input: { typedText: string; classification: GeocodeClassification }): PlaceRecord {
  if (typeof input.typedText !== "string") throw new Error("typedText must be a string");
  return {
    placeId: record.placeId,
    revision: record.revision + 1,
    typedText: input.typedText,
    status: statusFor(input.classification),
    candidates: [...input.classification.candidates],
    chosen: null,
    provenance: input.classification.provenance,
  };
}

export type PlaceRouting =
  | {
      routable: true;
      ref: PlaceRef;
      point: LatLon;
      precision: "exact_address" | "approximate_road";
      label: typeof LABEL_APPROXIMATE | null;
    }
  | {
      routable: false;
      reason: "needs_checking" | "awaiting_member_choice" | "area_only";
      label: typeof LABEL_NEEDS_CHECKING | typeof LABEL_NEEDS_PLACEMENT | null;
      point: null;
      minutes: null;
    };

/** Whether matching may use this place. Area-only is never routed; no stand-in point or zero. */
export function placeRouting(record: PlaceRecord): PlaceRouting {
  if (record.status === "needs_checking") {
    return { routable: false, reason: "needs_checking", label: LABEL_NEEDS_CHECKING, point: null, minutes: null };
  }
  if (record.status === "candidates" || record.chosen === null) {
    return { routable: false, reason: "awaiting_member_choice", label: null, point: null, minutes: null };
  }
  const chosen = record.chosen;
  if (chosen.precision === "area_only" || chosen.point === null) {
    return { routable: false, reason: "area_only", label: LABEL_NEEDS_PLACEMENT, point: null, minutes: null };
  }
  return {
    routable: true,
    ref: { placeId: record.placeId, revision: record.revision },
    point: { lat: chosen.point.lat, lon: chosen.point.lon },
    precision: chosen.precision,
    label: chosen.precision === "approximate_road" ? LABEL_APPROXIMATE : null,
  };
}

/** The member-facing or leader-facing state label for a place. */
export function placeStatusLabel(record: PlaceRecord): string | null {
  return placeRouting(record).label;
}

/**
 * Driver-card address parts (BL-030 G4): the typed text verbatim, and the map position labeled
 * apart. No provider text supplies a unit.
 */
export function driverCardAddress(record: PlaceRecord): {
  typedText: string;
  mapPosition: { heading: typeof LABEL_MAP_POSITION; label: string } | null;
  precisionLabel: typeof LABEL_APPROXIMATE | null;
} {
  const routing = placeRouting(record);
  if (!routing.routable || record.chosen === null) return { typedText: record.typedText, mapPosition: null, precisionLabel: null };
  return {
    typedText: record.typedText,
    mapPosition: { heading: LABEL_MAP_POSITION, label: record.chosen.mapPositionLabel },
    precisionLabel: routing.label,
  };
}

/** A plan built from `builtFrom` is current only when the place has not changed since (BL-008 A3). */
export function planLocationIsCurrent(builtFrom: PlaceRef, record: PlaceRecord): boolean {
  return builtFrom.placeId === record.placeId && builtFrom.revision === record.revision && placeRouting(record).routable;
}
