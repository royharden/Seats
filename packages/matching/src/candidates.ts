// Route candidate enumeration. Every candidate is one driver offer carrying an ordered set of
// party-legs, validated segment by segment by the policy package and timed only from the travel
// matrix. Unknown minutes stay unknown (never zero); a truncated budget is recorded separately from
// a proven infeasibility.
import { pickupOffsetMinutes } from "./pickup-offset.ts";
import type { MatrixQuality, PlaceRef } from "../../geo/src/index.ts";
import { combine, evaluateSegment, routeSegments, type Decision, type DimensionName, type Occupant, type RouteInput, type SegmentContext, type SegmentDecision } from "../../policy/src/index.ts";
import type { CurrentRouteOffer, DriverOffer, MatchInput, PartyLeg, RouteCandidate, RouteValidationInput, RouteValidationContext } from "./types.ts";

const QUALITY_RANK: Record<MatrixQuality, number> = { exact: 0, different_hour: 1, stale: 2, unknown: 3 };

export function setKey(legIds: readonly string[]): string {
  return [...legIds].sort().join("+");
}

function combinations<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  const pick = (start: number, chosen: T[]) => {
    if (chosen.length === size) {
      out.push([...chosen]);
      return;
    }
    for (let index = start; index < items.length; index += 1) {
      chosen.push(items[index]!);
      pick(index + 1, chosen);
      chosen.pop();
    }
  };
  pick(0, []);
  return out;
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

/** Legacy pure fixtures may carry an explicit relative boolean. Actual current
 * fact producers supply householdMembership; derive it anew for each offer. */
export function routeOccupantForOffer(person: Occupant, offer: CurrentRouteOffer): Occupant {
  if (person.householdMembership === undefined) return { ...person };
  const membership=person.householdMembership;
  const known=typeof membership.sourceRevision==="string" && !!membership.sourceRevision.trim();
  const relative=!known ? null : membership.householdId===null ? false
    : typeof membership.householdId!=="string" || !membership.householdId.trim() || !offer.householdId ? null
    : membership.householdId===offer.householdId;
  return { ...person, inDriverHousehold:relative };
}
export function routeInput(offer: CurrentRouteOffer, ordered: readonly PartyLeg[]): RouteInput {
  const rideAlongIds = offer.rideAlongs.map((person) => person.id);
  const occupants: Record<string, Occupant> = {};
  for (const person of offer.rideAlongs) occupants[person.id] = { ...routeOccupantForOffer(person,offer), role: "ride_along" };
  for (const leg of ordered) for (const person of leg.members) occupants[person.id] = { ...routeOccupantForOffer(person,offer), role: "rider" };
  const memberIds = ordered.flatMap((leg) => leg.members.map((person) => person.id));
  if (offer.direction === "outbound") {
    return {
      initialAboard: rideAlongIds,
      stops: [
        ...ordered.map((leg) => ({ stopId: `pickup:${leg.legId}`, board: leg.members.map((person) => person.id), alight: [] })),
        { stopId: "venue", board: [], alight: [...rideAlongIds, ...memberIds] },
      ],
      occupants,
    };
  }
  return {
    initialAboard: [...rideAlongIds, ...memberIds],
    stops: [
      ...ordered.map((leg) => ({ stopId: `dropoff:${leg.legId}`, board: [], alight: leg.members.map((person) => person.id) })),
      { stopId: "driver-end", board: [], alight: rideAlongIds },
    ],
    occupants,
  };
}

export function segmentContext(input: RouteValidationContext, offer: CurrentRouteOffer, ordered: readonly PartyLeg[]): SegmentContext {
  return {
    occurrenceDate: input.occurrenceDate,
    policy: input.policy,
    driver: offer.driver,
    vehicle: offer.vehicle,
    relationships: input.relationships,
    conditions: { ...offer.conditions, directionMatches: ordered.every((leg) => leg.direction === offer.direction) },
  };
}

interface Timing {
  total: number | null;
  baseline: number | null;
  offsets: (number | null)[];
  quality: RouteCandidate["timingQuality"];
}

function timing(input: RouteValidationInput, offer: CurrentRouteOffer, ordered: readonly PartyLeg[]): Timing {
  const origin = offer.origin as PlaceRef;
  const stops = ordered.map((leg) => leg.place as PlaceRef);
  const points = offer.direction === "outbound" ? [origin, ...stops, input.venue] : [input.venue, ...stops, origin];
  let worst = 0;
  let total: number | null = 0;
  const offsets: (number | null)[] = [];
  for (let index = 0; index + 1 < points.length; index += 1) {
    const lookup = input.matrix.lookup(points[index]!, points[index + 1]!, offer.departureBucket);
    worst = Math.max(worst, QUALITY_RANK[lookup.quality]);
    total = total === null || lookup.minutes === null ? null : total + lookup.minutes;
    if (index < stops.length) offsets.push(total);
  }
  const base = offer.direction === "outbound"
    ? input.matrix.lookup(origin, input.venue, offer.departureBucket)
    : input.matrix.lookup(input.venue, origin, offer.departureBucket);
  worst = Math.max(worst, QUALITY_RANK[base.quality]);
  const quality = (Object.keys(QUALITY_RANK) as MatrixQuality[]).find((key) => QUALITY_RANK[key] === worst) ?? "unknown";
  return { total, baseline: base.minutes, offsets, quality };
}

function seatsShort(offer: DriverOffer, legs: readonly PartyLeg[]): boolean {
  const seats = offer.vehicle.declaredSeats;
  if (seats === null) return false;
  const equipment = [...offer.rideAlongs, ...legs.flatMap((leg) => leg.members)].reduce((sum, person) => sum + person.seatOccupyingEquipment, 0);
  const riders = legs.reduce((sum, leg) => sum + leg.members.length, 0);
  return riders > seats - 1 - offer.rideAlongs.length - equipment;
}

// A segment's decision depends only on who is aboard (as a set) under one offer's fixed context, so
// the many stop orders and overlapping sets of an enumeration share segment evaluations. The memo is
// keyed by the input object, so a changed input never reuses a stale decision.
const segmentMemo = new WeakMap<RouteValidationInput, Map<string, SegmentDecision>>();

function evaluateRouteMemo(input: RouteValidationInput, offer: CurrentRouteOffer, route: RouteInput, context: SegmentContext): { overall: Decision; segments: { decision: SegmentDecision }[] } {
  let memo = segmentMemo.get(input);
  if (!memo) {
    memo = new Map();
    segmentMemo.set(input, memo);
  }
  const segments = routeSegments(route).map((segment) => {
    const key = `${offer.offerId}|${context.conditions.directionMatches}|${[...segment.aboard].sort().join(",")}`;
    let decision = memo.get(key);
    if (!decision) {
      decision = evaluateSegment(segment.aboard.map((id) => route.occupants[id]!), context);
      memo.set(key, decision);
    }
    return { decision };
  });
  return { overall: combine(segments.map((segment) => segment.decision.overall)), segments };
}

export function buildCandidate(input: RouteValidationInput, offer: CurrentRouteOffer, ordered: readonly PartyLeg[], known?: Timing): RouteCandidate {
  const legIds = ordered.map((leg) => leg.legId);
  const candidateId = `${offer.offerId}|${legIds.join(">")}`;
  const decision = evaluateRouteMemo(input, offer, routeInput(offer, ordered), segmentContext(input, offer, ordered));
  const denied = new Set<DimensionName>();
  const missing = new Set<DimensionName>();
  for (const segment of decision.segments) {
    for (const [name, result] of Object.entries(segment.decision.dimensions) as [DimensionName, { decision: string }][]) {
      if (result.decision === "deny") denied.add(name);
      if (result.decision === "missing_fact") missing.add(name);
    }
  }
  const time = known ?? timing(input, offer, ordered);
  const added = time.total === null || time.baseline === null ? null : time.total - time.baseline;
  let status: RouteCandidate["status"];
  if (decision.overall === "deny") status = "policy_denied";
  else if (decision.overall === "missing_fact") status = "missing_fact";
  else if (added === null) status = "route_unknown";
  else if (added > input.detourThresholdMinutes) status = "long_detour_confirm";
  else status = "feasible";
  return {
    candidateId,
    offerId: offer.offerId,
    driverId: offer.driver.id,
    direction: offer.direction,
    legIds,
    status,
    denialDimensions: [...(decision.overall === "deny" ? denied : missing)].sort(),
    totalMinutes: time.total,
    baselineMinutes: time.baseline,
    addedMinutes: added,
    stopOffsets: time.offsets,
    timingQuality: time.quality,
  };
}

export interface CandidatePool {
  all: RouteCandidate[];
  // offerId -> leg-set key -> best feasible ordering under the full ADR-0004 vector: fewest broken
  // notified ready windows on this offer (key 2), then fewest added minutes (key 3), then candidate id.
  bestFeasible: Map<string, Map<string, RouteCandidate>>;
  // offerId -> leg-set keys whose every ordering was evaluated.
  evaluatedSets: Map<string, Set<string>>;
  enumerated: number;
  truncated: boolean;
  omittedLegSets: number;
  // Party-legs that belong to at least one leg set the budget or deadline left unevaluated: for
  // these, no evaluated refusal proves the leg cannot be carried.
  omittedLegIds: Set<string>;
  // Why enumeration stopped early, if it did.
  cut: "candidate_budget" | "deadline" | null;
}

function routable(offer: DriverOffer, leg: PartyLeg): boolean {
  return leg.direction === offer.direction && leg.place !== null && offer.origin !== "at_venue";
}

interface TimedOrder {
  order: PartyLeg[];
  time: Timing;
  added: number | null;
  id: string;
  // Notified ready windows on this offer that this stop order would move (ADR-0004 key 2).
  broken: number;
}

// Ascending added minutes, unknown last, then stable order id.
function byMinutes(a: TimedOrder, b: TimedOrder): number {
  if (a.added === null || b.added === null) return a.added === null ? (b.added === null ? 0 : 1) : -1;
  return a.added - b.added || (a.id < b.id ? -1 : 1);
}

// Size-major enumeration across all offers, so a budget or deadline cut drops the largest leg sets
// first and never starves a later offer of single-party routes. For a multi-party set, orders are
// timed first and validated best-first until the first feasible one, which becomes the set's route.
//
// Which order is best is decided by the full ADR-0004 vector, not by minutes alone. Only two keys
// depend on the stop order of one route, and both are sums over routes: key 2 (notified ready
// windows on this offer kept) and key 3 (added minutes). Every other key depends only on which legs
// ride with which offer. So for a fixed leg set on a fixed offer, the order that is best on (key 2,
// key 3) is best in every plan that contains that route, and no other order of that set can ever be
// selected; this also makes it the exact result of a "reorder" move. With no notified window on the
// offer for the set, key 2 is the same for every order and minutes decide, as before. A cut is
// recorded as truncation, never as infeasibility.
export function enumerateCandidates(input: MatchInput, deadline = Number.POSITIVE_INFINITY): CandidatePool {
  const now = input.now ?? Date.now;
  const offers = [...input.offers].sort((a, b) => (a.offerId < b.offerId ? -1 : 1));
  const legs = [...input.legs].sort((a, b) => (a.legId < b.legId ? -1 : 1));
  const pool: CandidatePool = { all: [], bestFeasible: new Map(), evaluatedSets: new Map(), enumerated: 0, truncated: false, omittedLegSets: 0, omittedLegIds: new Set(), cut: null };
  for (const offer of offers) {
    pool.bestFeasible.set(offer.offerId, new Map());
    pool.evaluatedSets.set(offer.offerId, new Set());
  }
  // Ready windows already sent for each offer (a pairing without a window is order-independent).
  const windows = new Map(offers.map((offer) => [offer.offerId, input.notified.filter((entry) => entry.offerId === offer.offerId && entry.pickupOffsetMinutes !== null)]));
  const capacityFailed = new Map<string, Set<string>>(offers.map((offer) => [offer.offerId, new Set<string>()]));
  const outOfBudget = () => {
    if (pool.enumerated >= input.enumerationBudget) pool.cut ??= "candidate_budget";
    else if (now() > deadline) pool.cut ??= "deadline";
    else return false;
    return true;
  };
  for (let size = 1; size <= input.maxPartiesPerRoute; size += 1) {
    for (const offer of offers) {
      const eligible = legs.filter((leg) => routable(offer, leg));
      for (const set of combinations(eligible, size)) {
        if (outOfBudget()) {
          pool.truncated = true;
          pool.omittedLegSets += 1;
          for (const leg of set) pool.omittedLegIds.add(leg.legId);
          continue;
        }
        const key = setKey(set.map((leg) => leg.legId));
        const failed = capacityFailed.get(offer.offerId)!;
        // Capacity is monotone: a superset of a set with no seat has no seat either.
        const subsetFailed = set.some((_, drop) => failed.has(setKey(set.filter((__, index) => index !== drop).map((leg) => leg.legId))));
        if (subsetFailed || seatsShort(offer, set)) {
          failed.add(key);
          pool.enumerated += 1;
          pool.all.push(buildCandidate(input, offer, set));
          pool.evaluatedSets.get(offer.offerId)!.add(key);
          continue;
        }
        // Ready windows sent for legs of this set on this offer: the only order-dependent part of key 2.
        const stability = windows.get(offer.offerId)!.filter((entry) => set.some((leg) => leg.legId === entry.legId));
        const timed: TimedOrder[] = permutations(set).map((order) => {
          const time = timing(input, offer, order);
          const broken = stability.filter((entry) => pickupOffsetMinutes(offer.direction,time.offsets,order.findIndex((leg) => leg.legId === entry.legId)) !== entry.pickupOffsetMinutes).length;
          const added = time.total === null || time.baseline === null ? null : time.total - time.baseline;
          return { order, time, added, id: order.map((leg) => leg.legId).join(">"), broken };
        });
        // Minutes alone are monotone over the sorted orders; key 2 first is not.
        const monotone = stability.length === 0;
        timed.sort(monotone ? byMinutes : (a, b) => a.broken - b.broken || byMinutes(a, b));
        for (const entry of timed) {
          pool.enumerated += 1;
          const candidate = buildCandidate(input, offer, entry.order, entry.time);
          pool.all.push(candidate);
          if (candidate.status === "feasible") {
            pool.bestFeasible.get(offer.offerId)!.set(key, candidate);
            break;
          }
          // In ascending minutes, once one order is over the detour bound or untimed, every later
          // order is too, so its status is already known for reporting.
          if (monotone && (candidate.status === "long_detour_confirm" || candidate.status === "route_unknown")) break;
        }
        pool.evaluatedSets.get(offer.offerId)!.add(key);
      }
    }
  }
  return pool;
}
