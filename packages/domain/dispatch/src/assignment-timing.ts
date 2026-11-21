/** Shared normalized promise contract. Foundation owns numbered schema, D48
 * assignment writer, D51 one current display/disclosure/policy reader. */
import { canonicalDigest } from "../../../shared/src/digest.ts";
import type { PlanWrite } from "./sunday-publication.ts";
import type { PublicationTx, PersistedAssignment } from "./publication-sql.ts";
export interface PublicationTimingPolicy {
  revision: string;
  sourceRef: string;
  qualification: "synthetic-fixture" | "accepted-configuration";
  readyWindowBeforeMs: number;
  readyWindowAfterMs: number;
  graceAfterFinalPromisedLegMs: number;
  effectiveFrom: string;
  effectiveTo: string;
}
/** Same-Tx actual SQL policy reader, no production/synthetic default. */
export type ReadPublicationTimingPolicy = (tx: PublicationTx, plan: PlanWrite) => Promise<PublicationTimingPolicy | null>;
export interface NormalizedAssignmentTiming {
  assignmentId: string;
  stopPosition: number;
  departureAt: string;
  pickupOffsetMinutes: number;
  dropoffOffsetMinutes: number;
  readyFromAt: string;
  readyUntilAt: string;
  promisedLegEndAt: string;
  timeZone: string;
  factId: string;
  sourceRevision: number;
  matrixRevision: string;
  matrixDigest: string;
  effectiveConfigRevision: string;
  policyRevision: string;
  policySourceRef: string;
  qualification: PublicationTimingPolicy["qualification"];
  projectionRevision: string;
}
export type ReadAssignmentTiming = (tx: PublicationTx, plan: PlanWrite, planId: string,
  assignments: readonly PersistedAssignment[]) => Promise<readonly NormalizedAssignmentTiming[] | null>;

/** Checked at producer boundary too: a malformed timing port cannot persist an
 * invalid window even when a later display recipient is opted out. */
export function validNormalizedTiming(value: NormalizedAssignmentTiming): boolean {
  const times = [value.departureAt, value.readyFromAt, value.readyUntilAt, value.promisedLegEndAt].map(Date.parse);
  return !!value.assignmentId && Number.isSafeInteger(value.stopPosition) && value.stopPosition >= 0
    && [value.pickupOffsetMinutes, value.dropoffOffsetMinutes].every(n => Number.isFinite(n) && n >= 0)
    && value.dropoffOffsetMinutes >= value.pickupOffsetMinutes && times.every(Number.isFinite)
    && times[1]! <= times[2]! && times[2]! <= times[3]!
    && !!value.timeZone && !!value.factId && Number.isSafeInteger(value.sourceRevision) && value.sourceRevision >= 1
    && !!value.matrixRevision && /^[0-9a-f]{64}$/.test(value.matrixDigest)
    && /^[0-9a-f]{64}$/.test(value.effectiveConfigRevision) && !!value.policyRevision && !!value.policySourceRef
    && ["synthetic-fixture", "accepted-configuration"].includes(value.qualification)
    && /^[0-9a-f]{64}$/.test(value.projectionRevision);
}

export function assignmentTimingDigest(scope: {tenantId:string;occurrenceId:string;planId:string;personIds:readonly string[];driverId:string},
  value: NormalizedAssignmentTiming): string {
  const {projectionRevision:_self,...timing}=value;
  return canonicalDigest({schema:"seats.assignment-timing.v1",tenantId:scope.tenantId,occurrenceId:scope.occurrenceId,planId:scope.planId,
    personIds:[...scope.personIds].sort(),driverId:scope.driverId,timing});
}
