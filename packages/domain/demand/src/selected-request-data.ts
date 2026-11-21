import {databaseTimestampMicros as micros,databaseTimestampISO} from "../../../shared/src/database-clock.ts";
/** DATA ONLY, internal/private. Caller owns actual published-plan selection,
 * current purpose, qualified source, same-Tx SQL/RPC and final clock checks.
 * These decoders grant no authority, read no storage and never change leg state.
 * Raw booked text must not be serialized to a broader audience or diagnostics. */
import { canonicalDigest } from "../../../shared/src/digest.ts";
import { assertIsoDate } from "../../people/src/dates.ts";
import { confirmPlace, createPlaceDraft, isWellFormedCandidate, placeRouting,
  type GeocodeCandidate } from "../../../geo/src/place.ts";
import { classifyGeocodeResult } from "../../../geo/src/geocode.ts";
import type { ProviderResult } from "../../../geo/src/types.ts";

export interface SelectedRequestDataScope {
  tenantId: string; occurrenceId: string; occurrenceRevision: number;
  requestId: string; requestVersion: number; direction: "outbound" | "return";
  pickupSnapshotId: string; riderIds: readonly string[];
}
export interface BookedPickupData {
  tenantId: string; snapshotId: string; personId: string; addressLine: string;
  source: "profile" | "entered"; sourceRevision: number | null;
}
export interface SelectedBookedRequestData {
  requestId: string; requestVersion: number; direction: "outbound" | "return";
  state: "assigned" | "unmet"; riderIds: readonly string[];
  booked: BookedPickupData; snapshotDigest: string;
}
export interface OperationSourceBinding {
  sourceRef: string; revision: string; qualification: "synthetic-fixture" | "accepted-configuration";
}
export interface CurrentRequestOperationData {
  requestId: string; requestVersion: number; revision: string; sourceRef: string;
  qualification: OperationSourceBinding["qualification"]; speakerFlag: boolean;
  bounds: { effectiveFrom: string; effectiveTo: string; observedAt: string };
  standingReviewValidUntil: string | null;
}
/** NEW provisional wire, not an assertion that a source/writer is installed. */
export interface BookedPickupPlaceEnvelope {
  schema: "seats.booked-pickup-place.v1";
  geocode: ProviderResult<readonly GeocodeCandidate[]>;
  selectedCandidateId: string;
}
export interface PickupPlaceSourceBinding extends OperationSourceBinding {
  productVersion: string; storagePolicyId: string; coordinateRevision: number;
}
export interface QualifiedPickupPlaceData {
  place: { placeId: string; revision: number }; point: { lat: number; lon: number };
  precision: "exact_address" | "approximate_road"; selectedCandidateId: string; confirmedAt: string;
  snapshotDigest: string; revision: string; sourceRef: string; qualification: OperationSourceBinding["qualification"];
  bounds: { effectiveFrom: string; effectiveTo: string; observedAt: string };
  provider: { name: "geoapify"; productVersion: string; storagePolicyId: string; coordinateRevision: number;
    attribution: string; generatedAt: string; freshnessExpiresAt: string };
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const revision = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d*$/.test(v);
const natural = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(uuid) && new Set(v).size === v.length;
const sameIds = (left: readonly string[], right: readonly string[]) => left.length === right.length && [...left].sort().every((id, i) => id === [...right].sort()[i]);
function scopeValid(scope: SelectedRequestDataScope): boolean {
  return !!scope && [scope.tenantId, scope.occurrenceId, scope.requestId, scope.pickupSnapshotId].every(uuid)
    && positive(scope.occurrenceRevision) && positive(scope.requestVersion) && ["outbound", "return"].includes(scope.direction) && ids(scope.riderIds);
}
/** PostgreSQL timestamptz text/Date or explicit-zone ISO input. Never host-local
 * zoneless interpretation. Output normalizes only time metadata, not pickup text. */
function instant(value:unknown):string|null {
  if(value instanceof Date)return Number.isFinite(value.getTime())?databaseTimestampISO(value.toISOString()):null;
  return databaseTimestampISO(value);
}
/** Shared byte contract for matching_pickup_place_fact.snapshot_digest writers
 * and readers. Request version/state and current profile are deliberately absent
 * from this immutable snapshot identity. This hash grants no route permission. */
export function bookedPickupDigest(booked: BookedPickupData): string {
  return canonicalDigest({ tenantId: booked.tenantId, snapshotId: booked.snapshotId, personId: booked.personId,
    addressLine: booked.addressLine, source: booked.source, sourceRevision: booked.sourceRevision });
}
function bookedValid(booked: BookedPickupData): boolean {
  return !!booked && [booked.tenantId, booked.snapshotId, booked.personId].every(uuid) && text(booked.addressLine)
    && (booked.source === "entered" ? booked.sourceRevision === null : booked.source === "profile" && positive(booked.sourceRevision));
}
/** Exactly one row from the caller's current published request/leg + immutable
 * pickup projection, or the equivalent exact scoped worker RPC. The same
 * original assigned/unmet state is returned, never made confirmed for matching. */
export function parseSelectedBookedRequestData(rows: readonly unknown[], scope: SelectedRequestDataScope): SelectedBookedRequestData | null {
  if (!scopeValid(scope) || !Array.isArray(rows) || rows.length !== 1 || !object(rows[0])) return null;
  const row = rows[0];
  if (row.tenant_id !== scope.tenantId || row.occurrence_id !== scope.occurrenceId || row.occurrence_revision !== scope.occurrenceRevision
    || row.request_id !== scope.requestId || row.request_version !== scope.requestVersion || row.direction !== scope.direction
    || row.intent !== "required" || (row.state !== "assigned" && row.state !== "unmet") || !ids(row.rider_ids) || !sameIds(row.rider_ids, scope.riderIds)
    || row.pickup_snapshot_id !== scope.pickupSnapshotId || row.snapshot_tenant_id !== scope.tenantId || row.snapshot_id !== scope.pickupSnapshotId
    || !uuid(row.requested_by) || row.person_id !== row.requested_by || !text(row.address_line)
    || (row.source !== "entered" && row.source !== "profile")
    || (row.source === "entered" ? row.source_revision !== null : !positive(row.source_revision))) return null;
  const booked: BookedPickupData = { tenantId: scope.tenantId, snapshotId: scope.pickupSnapshotId, personId: row.requested_by,
    addressLine: row.address_line, source: row.source as "profile" | "entered", sourceRevision: row.source_revision as number | null };
  return { requestId: scope.requestId, requestVersion: scope.requestVersion, direction: scope.direction,
    state: row.state, riderIds: [...row.rider_ids], booked, snapshotDigest: bookedPickupDigest(booked) };
}
/** Exact matching_request_operation_fact DATA. A matching label is not source
 * permission. Caller must independently establish/recheck qualification and
 * current canonical purpose around its SQL/RPC and final actual observation. */
export function parseCurrentRequestOperationData(rows: readonly unknown[], scope: SelectedRequestDataScope,
  expected: OperationSourceBinding): CurrentRequestOperationData | null {
  if (!scopeValid(scope) || !expected || !text(expected.sourceRef) || !revision(expected.revision)
    || !["synthetic-fixture", "accepted-configuration"].includes(expected.qualification)
    || !Array.isArray(rows) || rows.length !== 1 || !object(rows[0])) return null;
  const row = rows[0];
  if (row.tenant_id !== scope.tenantId || row.request_id !== scope.requestId || row.request_version !== scope.requestVersion
    || row.revision !== expected.revision || row.source_ref !== expected.sourceRef || row.qualification !== expected.qualification
    || row.revoked_at !== null || typeof row.speaker_flag !== "boolean") return null;
  const from = instant(row.effective_from), to = instant(row.effective_to), observed = instant(row.database_now);
  const standing = row.standing_review_valid_until === null ? null : instant(row.standing_review_valid_until);
  if (!from || !to || !observed || !(micros(from)! <= micros(observed)! && micros(observed)! < micros(to)!)
    || (row.standing_review_valid_until !== null && standing === null)) return null;
  return { requestId: scope.requestId, requestVersion: scope.requestVersion, revision: expected.revision,
    sourceRef: expected.sourceRef, qualification: expected.qualification, speakerFlag: row.speaker_flag,
    bounds: { effectiveFrom: from, effectiveTo: to, observedAt: observed }, standingReviewValidUntil: standing };
}

/** Qualified fact DATA plus strict Geoapify provenance/explicit selection. The
 * expected catalog tuple and matching labels are NOT permission: caller still
 * owns genuine qualification/current purpose and re-observes every source.
 * Fact and provider bounds stay separate; caller must cover the full route
 * promise/grace and final clock. No bound is silently extended or clamped. */
export function parseQualifiedPickupPlaceData(rows: readonly unknown[], booked: BookedPickupData,
  expected: PickupPlaceSourceBinding): QualifiedPickupPlaceData | null {
  if (!bookedValid(booked) || !expected || !text(expected.sourceRef) || !revision(expected.revision)
    || !["synthetic-fixture", "accepted-configuration"].includes(expected.qualification) || !text(expected.productVersion)
    || !text(expected.storagePolicyId) || !natural(expected.coordinateRevision) || !Array.isArray(rows) || rows.length !== 1 || !object(rows[0])) return null;
  const row = rows[0], digest = bookedPickupDigest(booked);
  if (row.tenant_id !== booked.tenantId || row.pickup_snapshot_id !== booked.snapshotId || row.snapshot_digest !== digest
    || row.revision !== expected.revision || row.source_ref !== expected.sourceRef || row.qualification !== expected.qualification
    || row.revoked_at !== null || !text(row.place_id) || !natural(row.place_revision) || (row.precision !== "exact" && row.precision !== "approximate")) return null;
  const from = instant(row.effective_from), to = instant(row.effective_to), observed = instant(row.database_now), confirmed = instant(row.confirmed_at);
  if (!from || !to || !observed || !confirmed || !(micros(from)! <= micros(observed)! && micros(observed)! < micros(to)!)) return null;
  const envelope = row.provider_result;
  if (!object(envelope) || Object.keys(envelope).length !== 3 || envelope.schema !== "seats.booked-pickup-place.v1"
    || !text(envelope.selectedCandidateId) || !object(envelope.geocode)) return null;
  const geo = envelope.geocode;
  if (Object.keys(geo).length !== 11 || geo.provider !== "geoapify" || geo.product_version !== expected.productVersion
    || geo.storage_policy_id !== expected.storagePolicyId || geo.coordinate_revision !== expected.coordinateRevision
    || geo.profile !== "geocode" || geo.departure_bucket !== null || geo.persistence_allowed !== true || !text(geo.attribution)
    || typeof geo.generated_at !== "string" || typeof geo.freshness_expires_at !== "string" || !Array.isArray(geo.result)) return null;
  try {
    assertIsoDate(geo.generated_at.slice(0, 10)); assertIsoDate(geo.freshness_expires_at.slice(0, 10));
    const generated = micros(geo.generated_at), expires = micros(geo.freshness_expires_at);
    if (generated===null || expires===null || !(generated <= micros(confirmed)! && micros(confirmed)! <= micros(observed)! && micros(observed)! < expires)) return null;
    const selected = geo.result.filter(candidate => object(candidate) && candidate.candidateId === envelope.selectedCandidateId);
    if (selected.length !== 1 || !isWellFormedCandidate(selected[0] as GeocodeCandidate)) return null;
    const classification = classifyGeocodeResult(geo as unknown as ProviderResult<readonly GeocodeCandidate[]>);
    if (classification.kind !== "needs_confirm" && classification.kind !== "needs_pick") return null;
    // Reuse canonical normalization/confirmation/routing with actual confirmed_at
    // evidence. This temporary evaluation record is not a copied persisted place
    // edition: returned place revision comes ONLY from the qualified source row.
    const record = confirmPlace(createPlaceDraft({ placeId: row.place_id, typedText: booked.addressLine, classification }), envelope.selectedCandidateId);
    const routing = placeRouting(record);
    if (!routing.routable || routing.precision !== (row.precision === "exact" ? "exact_address" : "approximate_road")) return null;
    return { place: { placeId: row.place_id, revision: row.place_revision }, point: { ...routing.point }, precision: routing.precision,
      selectedCandidateId: envelope.selectedCandidateId, confirmedAt: confirmed, snapshotDigest: digest,
      revision: expected.revision, sourceRef: expected.sourceRef, qualification: expected.qualification,
      bounds: { effectiveFrom: from, effectiveTo: to, observedAt: observed },
      provider: { name: "geoapify", productVersion: expected.productVersion, storagePolicyId: expected.storagePolicyId,
        coordinateRevision: expected.coordinateRevision, attribution: geo.attribution,
        generatedAt: databaseTimestampISO(geo.generated_at)!, freshnessExpiresAt: databaseTimestampISO(geo.freshness_expires_at)! } };
  } catch { return null; }
}

/** Capture only declared source identity; later changes to a caller's mutable
 * config cannot repin an existing decoder to a different operational record. */
export function createSelectedRequestDataParser(config: { operation: OperationSourceBinding; place: PickupPlaceSourceBinding }) {
  const expected = Object.freeze({ sourceRef: config.operation.sourceRef, revision: config.operation.revision,
    qualification: config.operation.qualification });
  const place = Object.freeze({ sourceRef: config.place.sourceRef, revision: config.place.revision, qualification: config.place.qualification,
    productVersion: config.place.productVersion, storagePolicyId: config.place.storagePolicyId, coordinateRevision: config.place.coordinateRevision });
  return { booked: parseSelectedBookedRequestData, digest: bookedPickupDigest,
    operation: (rows: readonly unknown[], scope: SelectedRequestDataScope) => parseCurrentRequestOperationData(rows, scope, expected),
    place: (rows: readonly unknown[], booked: BookedPickupData) => parseQualifiedPickupPlaceData(rows, booked, place) };
}
