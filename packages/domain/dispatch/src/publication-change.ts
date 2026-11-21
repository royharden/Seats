/** Factual comparison of actual persisted promises. This class is not notice
 * permission, proof of prior submission, or current route/contact eligibility.
 * The producer adapter must establish those separately on its original Tx. */
import { canonicalDigest } from "../../../shared/src/digest.ts";
import { assignmentTimingDigest, validNormalizedTiming, type NormalizedAssignmentTiming } from "./assignment-timing.ts";
import type { PublicationNotice } from "./sunday-publication.ts";

export interface PersistedPublicationPromise {
  tenantId: string; occurrenceId: string; planId: string; planRevision: string;
  assignmentId: string; requestId: string; direction: "outbound" | "return";
  driverId: string; vehicleId: string; personIds: readonly string[];
  timing: Readonly<NormalizedAssignmentTiming>;
  stops: readonly { position: number; placeId: string; revision: number; offsetMinutes: number }[];
  occupants: readonly { segment: number; personId: string; role: "rider" | "ride_along" }[];
}
export type PublicationPromiseChange = NonNullable<PublicationNotice["changeClass"]> | "unchanged";
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(uuid) && new Set(v).size === v.length;
const natural = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const epoch = (v: string) => Date.parse(v);
// Same millisecond precision as the producer's new Date(...).toISOString().
const pickup = (t: NormalizedAssignmentTiming) => Math.trunc(epoch(t.departureAt) + t.pickupOffsetMinutes * 60000);

function valid(p: PersistedPublicationPromise): boolean {
  if (!p || ![p.tenantId, p.occurrenceId, p.planId, p.assignmentId, p.requestId, p.driverId, p.vehicleId].every(uuid)
    || typeof p.planRevision !== "string" || !/^[1-9]\d*$/.test(p.planRevision) || !Number.isSafeInteger(Number(p.planRevision))
    || !["outbound", "return"].includes(p.direction) || !ids(p.personIds) || !p.timing || !validNormalizedTiming(p.timing)
    || p.timing.assignmentId !== p.assignmentId || !Array.isArray(p.stops) || p.stops.length === 0 || !Array.isArray(p.occupants)
    || p.occupants.length === 0) return false;
  const t = p.timing, at = pickup(t);
  if (![t.assignmentId,t.departureAt,t.readyFromAt,t.readyUntilAt,t.promisedLegEndAt,t.timeZone,t.factId,
    t.matrixRevision,t.matrixDigest,t.effectiveConfigRevision,t.policyRevision,t.policySourceRef,t.projectionRevision].every(v => typeof v === "string" && !!v.trim())
    || !uuid(t.factId) || epoch(t.readyFromAt) > at || at > epoch(t.readyUntilAt)
    || Math.abs(epoch(t.promisedLegEndAt) - (epoch(t.departureAt) + t.dropoffOffsetMinutes * 60000)) >= 1
    || assignmentTimingDigest({ tenantId: p.tenantId, occurrenceId: p.occurrenceId, planId: p.planId,
      personIds: p.personIds, driverId: p.driverId }, t) !== t.projectionRevision) return false;
  if (t.stopPosition >= p.stops.length) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: t.timeZone }); } catch { return false; }
  if (p.stops.some((s, i) => !s || s.position !== i || typeof s.placeId !== "string" || !s.placeId.trim()
    || !natural(s.revision) || typeof s.offsetMinutes !== "number" || !Number.isFinite(s.offsetMinutes) || s.offsetMinutes < 0
    || (i > 0 && s.offsetMinutes < p.stops[i - 1]!.offsetMinutes))) return false;
  const selected=p.stops[t.stopPosition]!;
  if(p.direction==="outbound"?(t.pickupOffsetMinutes!==selected.offsetMinutes||t.dropoffOffsetMinutes!==p.stops.at(-1)!.offsetMinutes)
    :(t.pickupOffsetMinutes!==0||t.dropoffOffsetMinutes!==selected.offsetMinutes))return false;
  const occupants = new Set<string>();
  for (const o of p.occupants) {
    if (!o || !natural(o.segment) || o.segment >= p.stops.length || !uuid(o.personId) || !["rider", "ride_along"].includes(o.role)) return false;
    const key = `${o.segment}/${o.personId}`; if (occupants.has(key)) return false; occupants.add(key);
  }
  if (p.personIds.some(person => !p.occupants.some(o => o.personId === person && o.role === "rider")
    || p.occupants.some(o => o.personId === person && o.role !== "rider"))) return false;
  return true;
}
function semantic(p: PersistedPublicationPromise): string {
  return canonicalDigest({ driver: p.driverId, vehicle: p.vehicleId, direction: p.direction, people: [...p.personIds].sort(),
    departure: epoch(p.timing.departureAt), pickup: pickup(p.timing), readyFrom: epoch(p.timing.readyFromAt), readyUntil: epoch(p.timing.readyUntilAt),
    end: epoch(p.timing.promisedLegEndAt), timezone: p.timing.timeZone, stops: p.stops,
    occupants: [...p.occupants].sort((a, b) => a.segment - b.segment || a.personId.localeCompare(b.personId) || a.role.localeCompare(b.role)) });
}

/** IDs/revision/digest churn alone is not a newly changed promise. Missing or
 * changed request/person/leg lineage is unknown here, never a first assignment,
 * cancellation or an inferred return promise. Historical timing is not a grant. */
export function classifyPersistedPublicationPromises(before: readonly PersistedPublicationPromise[],
  after: readonly PersistedPublicationPromise[], aboutPersonIds: readonly string[]): PublicationPromiseChange | null {
  try {
    if (!ids(aboutPersonIds) || !before.length || !after.length || [...before, ...after].some(p => !valid(p))) return null;
    const scope = before[0]!;
    if ([...before, ...after].some(p => p.tenantId !== scope.tenantId || p.occurrenceId !== scope.occurrenceId)
      || before.some(p => p.planId !== scope.planId || p.planRevision !== scope.planRevision)
      || after.some(p => p.planId !== after[0]!.planId || p.planRevision !== after[0]!.planRevision)) return null;
    const scoped = (rows: readonly PersistedPublicationPromise[]) => {
      const map = new Map<string, PersistedPublicationPromise>();
      for (const row of rows) {
        const people = row.personIds.filter(p => aboutPersonIds.includes(p)); if (!people.length) return null;
        for (const person of people) {
          const key = `${row.requestId}/${row.direction}/${person}`; if (map.has(key)) return null; map.set(key, row);
        }
      }
      return map;
    };
    const old = scoped(before), current = scoped(after);
    if (!old || !current || old.size !== current.size || [...old.keys()].some(k => !current.has(k))
      || aboutPersonIds.some(person => !before.some(p => p.personIds.includes(person)) || !after.some(p => p.personIds.includes(person)))) return null;
    let changed = false, pickupChanged = false;
    for (const [key, previous] of old) {
      const next = current.get(key)!;
      if (previous.tenantId !== next.tenantId || previous.occurrenceId !== next.occurrenceId) return null;
      pickupChanged ||= pickup(previous.timing) !== pickup(next.timing) || epoch(previous.timing.readyFromAt) !== epoch(next.timing.readyFromAt)
        || epoch(previous.timing.readyUntilAt) !== epoch(next.timing.readyUntilAt);
      changed ||= semantic(previous) !== semantic(next);
    }
    return pickupChanged ? "changed_pickup" : changed ? "other_plan_change" : "unchanged";
  } catch { return null; }
}
