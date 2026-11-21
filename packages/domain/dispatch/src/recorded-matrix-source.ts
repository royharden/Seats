/** Stable recorded-source identity. Aggregate demand/supply input is deliberately
 * absent: it invalidates a plan, not unchanged geometry/provider evidence. */
import { canonicalDigest } from "../../../shared/src/digest.ts";
import { createTravelMatrix, type MatrixEntry } from "../../../geo/src/index.ts";

export interface RecordedMatrixSource {
  matrixRevision: string;
  venuePlaceId: string;
  venuePlaceRevision: number;
  matrixProfile: string;
  matrixEntries: readonly MatrixEntry[];
  matrixProvenance: "synthetic_external_estimate" | "provider_record";
}
/** Full directional cells include exact place revisions, departure bucket,
 * provider/product, generated/freshness, storage-policy and persistence evidence.
 * Order is part of this recorded edition; changing it requires a new edition.
 * This digest contains no aggregate occurrence input or planning permission. */
export function recordedMatrixDigest(source: RecordedMatrixSource): string {
  if (!source.matrixRevision?.trim() || !source.venuePlaceId?.trim()
    || !Number.isSafeInteger(source.venuePlaceRevision) || source.venuePlaceRevision < 0
    || !source.matrixProfile?.trim() || !Array.isArray(source.matrixEntries)
    || !["synthetic_external_estimate", "provider_record"].includes(source.matrixProvenance)) throw new Error("unavailable recorded matrix");
  for (const cell of source.matrixEntries) if (!cell?.result || cell.result.provider !== "geoapify"
    || cell.result.persistence_allowed !== true || !cell.result.storage_policy_id?.trim()
    || !cell.result.product_version?.trim() || !cell.result.attribution?.trim()
    || Date.parse(cell.result.generated_at) >= Date.parse(cell.result.freshness_expires_at)) throw new Error("unavailable recorded matrix");
  // Validate every exact key, profile and non-placeholder duration with the
  // canonical algorithm. This call does not certify current freshness.
  createTravelMatrix(source.matrixEntries, { now: "1970-01-01T00:00:00Z", provider: "geoapify", profile: source.matrixProfile });
  return canonicalDigest({ schema: "seats.recorded-matrix.v1", matrixRevision: source.matrixRevision,
    venuePlaceId: source.venuePlaceId, venuePlaceRevision: source.venuePlaceRevision,
    matrixProfile: source.matrixProfile, matrixEntries: source.matrixEntries, matrixProvenance: source.matrixProvenance });
}
export function planningConfigRevision(configRevision: string, source: RecordedMatrixSource): string {
  if (!configRevision.trim()) throw new Error("unavailable planning config");
  return canonicalDigest({ schema: "seats.planning-config.v1", configRevision,
    matrixRevision: source.matrixRevision, matrixDigest: recordedMatrixDigest(source) });
}
