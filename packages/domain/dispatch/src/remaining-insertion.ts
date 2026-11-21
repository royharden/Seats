/** Pure computation on an explicitly qualified remaining-route snapshot.
 * This is neither a source qualifier nor permission to publish. D62 must bind
 * actual source/authority/Tx, and a writer must reobserve this exact input.
 * D60 driver reports remain provenance, not a cast to qualified progress.
 */
import { canonicalDigest } from "../../../shared/src/digest.ts";
import { createTravelMatrix, departureBucket, type PlaceRef } from "../../../geo/src/index.ts";
import { parseInstant } from "../../../geo/src/types.ts";
import { evaluateRoute, routeSegments, type RouteInput } from "../../../policy/src/route.ts";
import { routeOccupantForOffer, segmentContext } from "../../../matching/src/candidates.ts";
import type { CurrentRouteOffer, PartyLeg, RouteValidationContext } from "../../../matching/src/types.ts";
import type { ReportedProgress } from "../../late/src/progress-observation.ts";
import type { LateRemainingInsertion } from "../../late/src/current-validator.ts";
import { recordedMatrixDigest, planningConfigRevision, type RecordedMatrixSource } from "./recorded-matrix-source.ts";
import { assignmentTimingDigest, validNormalizedTiming, type NormalizedAssignmentTiming, type PublicationTimingPolicy } from "./assignment-timing.ts";
import { classifyPersistedPublicationPromises, type PersistedPublicationPromise } from "./publication-change.ts";

export interface InsertionObservationBounds { sourceRevision: string; observedAt: string; validUntil: string }
export interface RemainingInsertionInput {
  tenantId: string; occurrenceId: string; candidatePlanId: string;
  occurrenceRevision: number; inputVersion: number; progressVersion: number; now: string;
  source: InsertionObservationBounds;
  offer: CurrentRouteOffer;
  context: RouteValidationContext;
  /** Complete selected-direction remaining parties, not a caller-picked subset. */
  promises: readonly PersistedPublicationPromise[];
  route: RouteInput;
  /** Exact contiguous suffix of the persisted route; dwell is a source fact. */
  stops: readonly { stopId: string; position: number; dwellMinutes: number }[];
  progress: {
    reported: readonly ReportedProgress[];
    qualified: LateRemainingInsertion["progress"] | null;
    origin: PlaceRef | null;
    departureAt: string;
    sourceRevision: string;
  };
  matrix: RecordedMatrixSource; matrixDigest: string;
  configRevision: string; effectiveConfigRevision: string;
  policy: PublicationTimingPolicy;
  target: {
    leg: PartyLeg; assignmentId: string; factId: string; sourceRevision: number;
    bounds: InsertionObservationBounds;
    pickupFrom: string; pickupUntil: string; dropoffFrom: string; dropoffUntil: string;
    reservationFrom: string; reservationUntil: string;
    dwellMinutes: number; timeZone: string;
  };
}
export interface RemainingInsertionCandidate {
  kind: "candidate"; candidateId: string; candidatePlanId: string;
  sourceRevision: string; observedAt: string; validUntil: string;
  direction: "outbound" | "return"; driverId: string; vehicleId: string;
  insertionPosition: number; route: RouteInput;
  schedule: readonly { stopId: string; place: PlaceRef; at: string; persistedPosition: number | null }[];
  targetTiming: NormalizedAssignmentTiming;
  /** Historical source promises, not newly persisted rows or new plan authority. */
  preservedPromises: readonly PersistedPublicationPromise[];
  totalMinutes: number;
}
export type RemainingInsertionResult = RemainingInsertionCandidate | {
  kind: "hold"; reason: "missing_or_invalid_source" | "no_preserving_insertion";
};

const uuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);
const natural = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const minutes = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const nonempty = (s: unknown): s is string => typeof s === "string" && !!s.trim();
const sameSet = (a: readonly string[], b: readonly string[]) => new Set(a).size === a.length && new Set(b).size === b.length
  && a.length === b.length && a.every(id => b.includes(id));
const samePlace = (a: PlaceRef, b: PlaceRef) => a.placeId === b.placeId && a.revision === b.revision;
const place = (p: PlaceRef | null): p is PlaceRef => !!p && nonempty(p.placeId) && natural(p.revision);
const at = (s: string) => parseInstant(s, "insertion source clock");
const iso = (ms: number) => new Date(ms).toISOString();
const hold = (reason: Extract<RemainingInsertionResult, {kind:"hold"}>["reason"] = "missing_or_invalid_source"): RemainingInsertionResult => ({ kind:"hold", reason });
function bound(b: InsertionObservationBounds, now: number): number {
  if (!nonempty(b.sourceRevision) || at(b.observedAt) > now || now >= at(b.validUntil) || at(b.observedAt) >= at(b.validUntil)) throw Error("invalid source bound");
  return at(b.validUntil);
}

/** Canonical route traversal supplies actual occupancy per segment. Every
 * existing party must share exactly one uninterrupted interval, including the
 * observed origin. This guards the algorithm, not a new eligibility policy. */
function partiesIntact(route: RouteInput, parties: readonly (readonly string[])[]): boolean {
  const segments = routeSegments(route);
  return parties.every(ids => {
    if (!ids.length || new Set(ids).size !== ids.length) return false;
    const first = segments.map(s => s.aboard.includes(ids[0]!));
    const from = first.indexOf(true), to = first.lastIndexOf(true);
    return from >= 0 && first.slice(from, to + 1).every(Boolean)
      && ids.every(id => segments.every((s, i) => s.aboard.includes(id) === first[i]));
  });
}

export function computeRemainingInsertion(submitted: RemainingInsertionInput): RemainingInsertionResult {
  try {
    const x = structuredClone(submitted), now = at(x.now), departure = at(x.progress.departureAt);
    const target = x.target, leg = target.leg, offer = x.offer, q = x.progress.qualified;
    if (![x.tenantId,x.occurrenceId,x.candidatePlanId,target.assignmentId,target.factId].every(uuid)
      || !natural(x.occurrenceRevision) || x.occurrenceRevision<1 || !natural(x.inputVersion) || !natural(x.progressVersion) || !natural(target.sourceRevision) || target.sourceRevision < 1
      || !q || q.knowledge !== "known" || q.origin !== "remaining" || !place(x.progress.origin)
      || !nonempty(x.progress.sourceRevision) || departure < now || !Array.isArray(x.promises) || !x.promises.length
      || !place(leg.place) || !leg.required || leg.direction !== offer.direction || !["outbound","return"].includes(leg.direction)
      || !uuid(leg.requestId) || !uuid(offer.driver.id) || !uuid(offer.vehicle.vehicleId) || !nonempty(leg.legId)
      || !minutes(target.dwellMinutes) || !sameSet(q.onboardPersonIds, x.route.initialAboard)) return hold();
    const expiries = [bound(x.source, now), bound(target.bounds, now),
      bound({ sourceRevision:x.progress.sourceRevision, observedAt:q.observedAt, validUntil:q.validUntil }, now)];
    const policy = x.policy;
    if (!nonempty(policy.revision) || !nonempty(policy.sourceRef) || !["synthetic-fixture","accepted-configuration"].includes(policy.qualification)
      || ![policy.readyWindowBeforeMs,policy.readyWindowAfterMs,policy.graceAfterFinalPromisedLegMs].every(natural)
      || now < at(policy.effectiveFrom) || now >= at(policy.effectiveTo)) return hold();
    expiries.push(at(policy.effectiveTo));
    new Intl.DateTimeFormat("en", { timeZone:target.timeZone });
    const matrixDigest = recordedMatrixDigest(x.matrix);
    if (matrixDigest !== x.matrixDigest || planningConfigRevision(x.configRevision,x.matrix) !== x.effectiveConfigRevision) return hold();
    for (const cell of x.matrix.matrixEntries) {
      if (at(cell.result.generated_at) > now || now >= at(cell.result.freshness_expires_at)) return hold();
      expiries.push(at(cell.result.freshness_expires_at));
    }
    const matrix = createTravelMatrix(x.matrix.matrixEntries, { now:x.now, provider:"geoapify", profile:x.matrix.matrixProfile });
    const reference = x.promises[0]!, historicalStops = reference.stops;
    const parties = x.promises.map(p => p.personIds), riders = parties.flat(), rideAlongs = offer.rideAlongs.map(p => p.id);
    const targetIds = leg.members.map(p => p.id);
    if (!targetIds.length || ![...riders,...rideAlongs,...targetIds].every(uuid)
      || new Set([...riders,...rideAlongs,...targetIds,offer.driver.id]).size !== riders.length + rideAlongs.length + targetIds.length + 1
      || new Set(x.promises.map(p=>p.assignmentId)).size !== x.promises.length
      || new Set(x.promises.map(p=>p.requestId)).size !== x.promises.length
      || x.promises.some(p => p.tenantId !== x.tenantId || p.occurrenceId !== x.occurrenceId || p.planId !== reference.planId
        || p.planRevision !== reference.planRevision || p.direction !== leg.direction || p.driverId !== offer.driver.id
        || p.vehicleId !== offer.vehicle.vehicleId || p.requestId === leg.requestId || p.assignmentId === target.assignmentId
        || x.candidatePlanId === p.planId || canonicalDigest(p.stops) !== canonicalDigest(historicalStops)
        || at(p.timing.departureAt) !== at(reference.timing.departureAt)
        || classifyPersistedPublicationPromises([p],[p],p.personIds) !== "unchanged")) return hold();
    if (!sameSet(Object.keys(x.route.occupants),[...riders,...rideAlongs])
      || Object.entries(x.route.occupants).some(([id,p])=>p.id!==id || p.role!==(riders.includes(id)?"rider":"ride_along"))
      || rideAlongs.some(id=>!x.route.initialAboard.includes(id)) || !partiesIntact(x.route,parties)) return hold();
    // A report is not qualification. Check its source identity and known person
    // state against the separately qualified onboard snapshot; unknown HOLDs.
    if (x.progress.reported.length !== x.promises.length
      || new Set(x.progress.reported.map(r=>r.assignmentId)).size !== x.promises.length) return hold();
    for (const promise of x.promises) {
      const report = x.progress.reported.find(r=>r.assignmentId===promise.assignmentId);
      if (!report || report.direction !== leg.direction || report.progressVersion !== x.progressVersion
        || !sameSet(report.people.map(p=>p.personId),promise.personIds)) return hold();
      if(new Set(report.events.map(e=>e.command_id)).size!==report.events.length
        || report.events.some((e,i)=>!uuid(e.command_id) || e.actor_id!==offer.driver.id || !nonempty(e.authority_revision)
          || !natural(e.progress_version) || e.progress_version>x.progressVersion || (i>0&&e.progress_version<=report.events[i-1]!.progress_version)
          || e.occurrence_revision!==x.occurrenceRevision || !natural(e.input_version) || e.input_version>x.inputVersion
          || String(e.plan_revision)!==promise.planRevision || at(e.recorded_at)>at(q.observedAt)))return hold();
      for (const person of report.people) {
        const event = report.events.filter(e=>e.person_id===person.personId&&e.kind!=="not_here").at(-1);
        // Every promise in this bounded slice is still a remaining party.
        // Completed alighted riders cannot be reboarded at an old pickup;
        // completion reconciliation belongs to a separately qualified source.
        if (!["boarded","not_boarded"].includes(person.latest) || !event || event.person_id!==person.personId
          || event.command_id!==person.eventId || event.kind!==person.latest || event.actor_id!==offer.driver.id || !nonempty(event.authority_revision)
          || !natural(event.progress_version) || event.progress_version > x.progressVersion || at(event.recorded_at)>at(q.observedAt)
          || (person.latest==="boarded")!==x.route.initialAboard.includes(person.personId)) return hold();
      }
    }
    if (!x.stops.length || x.stops.length !== x.route.stops.length || new Set(x.stops.map(s=>s.stopId)).size!==x.stops.length
      || x.stops.some((s,i)=>!natural(s.position) || !minutes(s.dwellMinutes) || s.stopId!==x.route.stops[i]!.stopId
        || s.position !== x.stops[0]!.position+i || !historicalStops[s.position])
      || x.stops.at(-1)!.position!==historicalStops.length-1) return hold();
    const lastPlace = historicalStops.at(-1)!;
    const venue:PlaceRef = {placeId:x.matrix.venuePlaceId,revision:x.matrix.venuePlaceRevision};
    if (leg.direction==="outbound" ? !samePlace(lastPlace,venue)
      : !samePlace(x.progress.origin,venue) || offer.origin==="at_venue" || !samePlace(lastPlace,offer.origin)) return hold();
    const pickupFrom=at(target.pickupFrom), pickupUntil=at(target.pickupUntil), dropFrom=at(target.dropoffFrom), dropUntil=at(target.dropoffUntil);
    if (pickupFrom>pickupUntil || dropFrom>dropUntil || at(target.reservationFrom)>departure
      || at(target.reservationUntil)<=departure) return hold();
    const originalDeparture = at(reference.timing.departureAt);
    const fixedTimes = x.stops.map(s=>originalDeparture + historicalStops[s.position]!.offsetMinutes*60000);
    // Verify existing board/alight instants, not just copied timing metadata.
    for (const p of x.promises) for (const person of p.personIds) {
      const board=x.route.stops.findIndex(s=>s.board.includes(person)), alight=x.route.stops.findIndex(s=>s.alight.includes(person));
      const pickup=at(p.timing.departureAt)+p.timing.pickupOffsetMinutes*60000;
      if (alight<0 || fixedTimes[alight]!==at(p.timing.promisedLegEndAt)
        || (x.route.initialAboard.includes(person) ? board!==-1 || pickup>departure : board<0 || fixedTimes[board]!==pickup)) return hold();
    }
    const occupants = Object.fromEntries(Object.entries(x.route.occupants).map(([id,p])=>[id,routeOccupantForOffer(p,offer)]));
    for (const p of leg.members) occupants[p.id]={...routeOccupantForOffer(p,offer),role:"rider"};
    const context=segmentContext(x.context,offer,[leg]);
    const candidates:RemainingInsertionCandidate[]=[]; let missingMatrix=false;
    for (let position=0;position<x.stops.length;position++) {
      const insertedId=`insertion:${leg.requestId}:${leg.direction}`;
      if (x.route.stops.some(s=>s.stopId===insertedId)) return hold();
      const stops=x.route.stops.map(s=>({stopId:s.stopId,board:[...s.board],alight:[...s.alight]})), meta=x.stops.map((s,i)=>({place:historicalStops[s.position]! as PlaceRef,
        fixed:fixedTimes[i]!,dwell:s.dwellMinutes,persistedPosition:s.position as number|null}));
      stops.splice(position,0,{stopId:insertedId,board:leg.direction==="outbound"?[...targetIds]:[],alight:leg.direction==="return"?[...targetIds]:[]});
      meta.splice(position,0,{place:leg.place,fixed:NaN,dwell:target.dwellMinutes,persistedPosition:null});
      if(leg.direction==="outbound")stops.at(-1)!.alight.push(...targetIds);
      const route:RouteInput={initialAboard:[...x.route.initialAboard,...(leg.direction==="return"?targetIds:[])],stops,occupants};
      if (!partiesIntact(route,[...parties,targetIds]) || evaluateRoute(route,context).overall!=="allow") continue;
      let time=departure, from=x.progress.origin, targetAt=NaN, feasible=true;
      const schedule:{stopId:string;place:PlaceRef;at:string;persistedPosition:number|null}[]=[];
      for (let i=0;i<stops.length;i++) {
        const m=meta[i]!, travel=matrix.lookup(from,m.place,departureBucket(iso(time)));
        if (travel.quality!=="exact" || travel.minutes===null) {missingMatrix=true;feasible=false;break;}
        time+=travel.minutes*60000;
        if(i===position){time=Math.max(time,leg.direction==="outbound"?pickupFrom+policy.readyWindowBeforeMs:dropFrom);targetAt=time;}
        else {if(time>m.fixed){feasible=false;break;}time=m.fixed;}
        schedule.push({stopId:stops[i]!.stopId,place:{placeId:m.place.placeId,revision:m.place.revision},at:iso(time),persistedPosition:m.persistedPosition});
        time+=m.dwell*60000; from=m.place;
      }
      if(!feasible)continue;
      const pickup=leg.direction==="outbound"?targetAt:departure, end=leg.direction==="outbound"?at(schedule.at(-1)!.at):targetAt;
      const lastEnd=Math.max(time,end,...x.promises.map(p=>at(p.timing.promisedLegEndAt)));
      if(pickup-policy.readyWindowBeforeMs<pickupFrom || pickup+policy.readyWindowAfterMs>pickupUntil || end<dropFrom || end>dropUntil
        || lastEnd+policy.graceAfterFinalPromisedLegMs>at(policy.effectiveTo)
        || lastEnd+policy.graceAfterFinalPromisedLegMs>at(target.reservationUntil))continue;
      const timing:NormalizedAssignmentTiming={assignmentId:target.assignmentId,stopPosition:position,departureAt:iso(departure),
        pickupOffsetMinutes:(pickup-departure)/60000,dropoffOffsetMinutes:(end-departure)/60000,
        readyFromAt:iso(pickup-policy.readyWindowBeforeMs),readyUntilAt:iso(pickup+policy.readyWindowAfterMs),promisedLegEndAt:iso(end),
        timeZone:target.timeZone,factId:target.factId,sourceRevision:target.sourceRevision,matrixRevision:x.matrix.matrixRevision,matrixDigest,
        effectiveConfigRevision:x.effectiveConfigRevision,policyRevision:policy.revision,policySourceRef:policy.sourceRef,
        qualification:policy.qualification,projectionRevision:""};
      timing.projectionRevision=assignmentTimingDigest({tenantId:x.tenantId,occurrenceId:x.occurrenceId,planId:x.candidatePlanId,
        personIds:targetIds,driverId:offer.driver.id},timing);
      if(!validNormalizedTiming(timing))continue;
      const sourceRevision=canonicalDigest(x), candidateId=canonicalDigest({sourceRevision,position,schedule,targetTiming:timing});
      candidates.push({kind:"candidate",candidateId,candidatePlanId:x.candidatePlanId,sourceRevision,observedAt:x.now,validUntil:iso(Math.min(...expiries)),
        direction:leg.direction,driverId:offer.driver.id,vehicleId:offer.vehicle.vehicleId,insertionPosition:position,route,schedule,targetTiming:timing,
        preservedPromises:x.promises,totalMinutes:(at(schedule.at(-1)!.at)-departure)/60000});
    }
    // An incomplete matrix cannot prove which available position preserves the
    // full route. Do not report unknown positions as impossibility/optimality.
    if(missingMatrix)return hold();
    candidates.sort((a,b)=>a.totalMinutes-b.totalMinutes || a.insertionPosition-b.insertionPosition || a.candidateId.localeCompare(b.candidateId));
    return candidates[0] ?? hold("no_preserving_insertion");
  } catch { return hold(); }
}
