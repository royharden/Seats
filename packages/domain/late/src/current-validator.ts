/** Concrete policy/promise adapter over mandatory qualified current source ports.
 * D53 must bind own-offer source authority, D55 current route/timing facts. Those
 * as-built bindings are still absent; typed test ports are not source/RLS proof.
 * No publish-plan permission, nested pool or replacement custody algorithm exists here.
 */
import type { Tx } from "@seats/db";
import { recheckCurrentPurpose, type CurrentPurposeGrant } from "../../auth/src/current-purpose.ts";
import { validNormalizedTiming, type NormalizedAssignmentTiming } from "../../dispatch/src/assignment-timing.ts";
import { routeOccupantForOffer } from "../../../matching/src/candidates.ts";
import type { CurrentRouteOffer, RouteValidationContext } from "../../../matching/src/types.ts";
import { evaluateRoute, type RouteInput } from "../../../policy/src/route.ts";
import { lateTransaction, type CurrentLateOffer, type LateScope, type LateValidator } from "./postgres.ts";

export interface LatePromisedLeg {
  requestId: string;
  direction: "outbound" | "return";
  driverId: string;
  personIds: readonly string[];
  pickupWindow: string;
  timing: NormalizedAssignmentTiming;
}
export interface LateRemainingInsertion {
  target: { requestId: string; direction: "outbound" | "return"; personIds: readonly string[];
    intent: "required"; state: "confirmed" | "late_pending" | "unmet" };
  progress: { knowledge: "known" | "unknown"; origin: "remaining" | "morning";
    onboardPersonIds: readonly string[]; observedAt: string; validUntil: string };
  route: RouteInput;
  sourceOffer: CurrentRouteOffer;
  context: RouteValidationContext;
  currentPromises: readonly LatePromisedLeg[];
  proposedPromises: readonly LatePromisedLeg[];
}
export interface QualifiedLateOwnOfferFacts {
  binding: Readonly<CurrentLateOffer>;
  /** These bounds come from actual fact-specific source qualification, never a
   * default TTL. Reader also proves policy coverage through the promised leg and
   * explicitly qualified grace. This adapter cannot manufacture those proofs. */
  observedAt: string;
  validUntil: string;
  /** null is qualified own context for replay/covered only. It is not a route allow. */
  insertion: LateRemainingInsertion | null;
}
export interface LateOwnOfferSelection extends LateScope { actorId: string; offer: Readonly<CurrentLateOffer> }
export interface QualifiedLateOwnOfferReader {
  /** D53 narrow original-request own-offer capability + D55 actual source facts.
   * offer-own alone does not confer this read. Missing real qualification => null.
   * Must use existing private source/custody, same Tx and target after canonical locks.
   */
  read(tx: Tx, selection: Readonly<LateOwnOfferSelection>, grant: Readonly<CurrentPurposeGrant>): Promise<QualifiedLateOwnOfferFacts | null>;
  /** Recheck original capability AND exact emitted source against current storage.
   * No DTO reconstruction or cached allow bit; retain legitimate own loser context.
   */
  recheck(tx: Tx, selection: Readonly<LateOwnOfferSelection>, grant: Readonly<CurrentPurposeGrant>,
    facts: QualifiedLateOwnOfferFacts): Promise<boolean>;
}
export interface CurrentLateValidatorDependencies {
  /** Bootstrap closure retains the actual original request/session credential. */
  currentPurpose(tx: Tx, selection: Readonly<LateOwnOfferSelection>): Promise<Readonly<CurrentPurposeGrant> | null>;
  source?: QualifiedLateOwnOfferReader;
}
const missing = () => ({ mayAcceptOwnInsertion: false, routeVerdict: "missing_fact" as const, announcedUnchanged: false });
const bindingKeys = ["offerId", "requestId", "direction", "supplyOfferId", "driverId", "vehicleId",
  "occurrenceRevision", "inputVersion", "progressVersion", "pickupWindow", "offerVersion", "promptRevision"] as const;
const key = (p: Pick<LatePromisedLeg, "requestId" | "direction">) => JSON.stringify([p.requestId, p.direction]);
const nonemptySet = (values: readonly string[]) => values.length > 0 && values.every(v => typeof v === "string" && !!v)
  && new Set(values).size === values.length;
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length
  && new Set(a).size === a.length && new Set(b).size === b.length && a.every(v => b.includes(v));
function currentAt(now: number, from: string, until: string): boolean {
  const starts = Date.parse(from), ends = Date.parse(until);
  return Number.isFinite(now) && Number.isFinite(starts) && Number.isFinite(ends) && starts <= now && now < ends;
}
function unchanged(before: LatePromisedLeg, after: LatePromisedLeg): boolean {
  return key(before) === key(after) && before.driverId === after.driverId && sameSet(before.personIds, after.personIds)
    && before.pickupWindow === after.pickupWindow && before.timing.readyFromAt === after.timing.readyFromAt
    && before.timing.readyUntilAt === after.timing.readyUntilAt && before.timing.promisedLegEndAt === after.timing.promisedLegEndAt;
}

// A promised party shares one continuous travel interval. Global membership
// alone permits shuttling its members in separate, individually legal segments.
// -1 denotes the observed remaining-route origin, so a wholly onboard party is
// legal while a partially onboard party cannot be completed by a later pickup.
function intactPartyIntervals(parties: readonly LatePromisedLeg[], route: RouteInput): boolean {
  const riders = new Set(parties.flatMap(p => [...p.personIds]));
  const intervals = new Map<string, { board: number; alight: number | null }>();
  for (const id of route.initialAboard) {
    if (!riders.has(id)) continue;
    if (intervals.has(id)) return false;
    intervals.set(id, { board: -1, alight: null });
  }
  for (const [index, stop] of route.stops.entries()) {
    for (const id of stop.alight) {
      if (!riders.has(id)) continue;
      const interval = intervals.get(id);
      if (!interval || interval.alight !== null) return false;
      interval.alight = index;
    }
    for (const id of stop.board) {
      if (!riders.has(id)) continue;
      if (intervals.has(id)) return false;
      intervals.set(id, { board: index, alight: null });
    }
  }
  return parties.every(p => {
    const first = intervals.get(p.personIds[0]!);
    return first !== undefined && first.alight !== null && first.board < first.alight
      && p.personIds.every(id => {
        const interval = intervals.get(id);
        return interval !== undefined && interval.board === first.board && interval.alight === first.alight;
      });
  });
}

export function createCurrentLateValidator(deps: CurrentLateValidatorDependencies): LateValidator {
  return { async check(db, scope, actorId, supplied) {
    if (!deps.source) return missing();
    const tx = lateTransaction(db);
    const selection = Object.freeze({ tenantId: scope.tenantId, occurrenceId: scope.occurrenceId,
      actorId, offer: Object.freeze({ ...supplied }) });
    const offer = selection.offer;
    const purpose = { tenantId: scope.tenantId, occurrenceId: scope.occurrenceId, purpose: "offer-own" as const };
    const grant = await deps.currentPurpose(tx, selection);
    if (!grant || grant.principalId !== actorId || offer.driverId !== actorId
      || !await recheckCurrentPurpose(tx, grant, purpose)) return missing();
    const raw = await deps.source.read(tx, selection, grant);
    if (!raw) return missing();
    // Capture source DTOs synchronously before another trusted port can await.
    const facts = structuredClone(raw);
    if (bindingKeys.some(k => facts.binding[k] !== offer[k])) return missing();
    if (!await deps.source.recheck(tx, selection, grant, raw)
      || !await recheckCurrentPurpose(tx, grant, purpose)) return missing();
    const clocks = await tx.query<{ now: string }>("SELECT clock_timestamp()::text AS now");
    const now = clocks.length === 1 ? Date.parse(clocks[0]!.now) : NaN;
    if (!currentAt(now, facts.observedAt, facts.validUntil)) return missing();
    const allowed = { mayAcceptOwnInsertion: true, routeVerdict: "missing_fact" as const, announcedUnchanged: false };
    const next = facts.insertion;
    // Qualified historical own context may replay/see covered; never invent its route.
    if (!next) return allowed;
    if (next.target.requestId !== offer.requestId || next.target.direction !== offer.direction || next.target.intent !== "required"
      || !["confirmed", "late_pending", "unmet"].includes(next.target.state) || !nonemptySet(next.target.personIds)
      || next.progress.knowledge !== "known" || next.progress.origin !== "remaining"
      || !currentAt(now, next.progress.observedAt, next.progress.validUntil)
      || !sameSet(next.progress.onboardPersonIds, next.route.initialAboard) || !next.route.stops.length
      || next.sourceOffer.offerId !== `${offer.supplyOfferId}:${offer.direction}` || next.sourceOffer.direction !== offer.direction
      || next.sourceOffer.driver.id !== actorId || next.sourceOffer.vehicle.vehicleId !== offer.vehicleId) return allowed;
    const current = next.currentPromises, proposed = next.proposedPromises;
    if (new Set(current.map(key)).size !== current.length || new Set(proposed.map(key)).size !== proposed.length
      || proposed.length !== current.length + 1 || current.some(p => key(p) === key(next.target))
      || [...current, ...proposed].some(p => p.direction !== offer.direction || p.driverId !== actorId
        || !nonemptySet(p.personIds) || !validNormalizedTiming(p.timing))) return allowed;
    const added = proposed.find(p => key(p) === key(next.target));
    if (!added || !sameSet(added.personIds, next.target.personIds) || added.pickupWindow !== offer.pickupWindow) return allowed;
    const promisesUnchanged = current.every(p => {
      const successor = proposed.find(q => key(p) === key(q));
      return successor !== undefined && unchanged(p, successor);
    });
    if (!promisesUnchanged) return allowed;
    // Every promised rider must actually appear in the remaining route; every
    // carried rider must belong to a current promised party. Named ride-alongs
    // are source facts and still consume seats and support on each real segment.
    const promised = proposed.flatMap(p => [...p.personIds]);
    if (new Set(promised).size !== promised.length) return allowed;
    if (!intactPartyIntervals(proposed, next.route)) return allowed;
    const used = new Set([...next.route.initialAboard, ...next.route.stops.flatMap(s => [...s.board, ...s.alight])]);
    const rideAlongs = new Map(next.sourceOffer.rideAlongs.map(p => [p.id, p]));
    if (rideAlongs.size !== next.sourceOffer.rideAlongs.length || next.sourceOffer.rideAlongs.some(p => !p.id || p.role !== "ride_along")) return allowed;
    if (promised.some(id => !used.has(id) || next.route.occupants[id]?.role !== "rider")
      || [...used].some(id => next.route.occupants[id]?.id !== id
        || !["rider", "ride_along"].includes(next.route.occupants[id]!.role)
        || (next.route.occupants[id]!.role === "rider" && (!promised.includes(id) || rideAlongs.has(id)))
        || (next.route.occupants[id]!.role === "ride_along" && !rideAlongs.has(id)))) return allowed;
    const actualOccupant = (id: string) => rideAlongs.get(id) ?? next.route.occupants[id]!;
    if ([...used].some(id => !actualOccupant(id).householdMembership?.sourceRevision)) return allowed;
    // Reuse the canonical per-offer household derivation; a stale relative bool
    // cannot manufacture guardianship or classify someone against another driver.
    const occupants = Object.fromEntries([...used].map(id =>
      [id, routeOccupantForOffer(actualOccupant(id), next.sourceOffer)]));
    try {
      const context = { ...next.context, driver: next.sourceOffer.driver, vehicle: next.sourceOffer.vehicle,
        conditions: next.sourceOffer.conditions };
      const verdict = evaluateRoute({ ...next.route, occupants }, context).overall;
      return { mayAcceptOwnInsertion: true, routeVerdict: verdict, announcedUnchanged: true };
    } catch {
      // Malformed progress/boarding cannot be a safe remaining-route witness.
      return allowed;
    }
  } };
}
