// Brute-force development oracle for small cases. It is independent of the solver's candidate pool:
// for every offer it builds every ordered route (every set of up to maxPartiesPerRoute party-legs,
// in every stop order) through the same per-segment hard checks, keeps the feasible ones, and then
// enumerates every plan of at most one route per offer with no party-leg twice. Each plan is scored
// by the ADR-0004 vector. It shares with the solver only the hard checks (buildCandidate), the
// one-promise rule (compatible) and the objective, never the solver's enumeration order, pruning or
// choice of stop order, so a pool that drops a winning order is visible as an objective gap. It
// measures avoidable uncovered legs and objective gaps of the heuristic; it never runs in production.
import { buildCandidate } from "./candidates.ts";
import { better, objectiveVector, planKey } from "./objective.ts";
import { compatible } from "./solve.ts";
import type { MatchInput, PartyLeg, RouteCandidate } from "./types.ts";

export const ORACLE_MAX_PLANS = 2_000_000;

// Every sequence of distinct legs of length 1..max, in every order.
function orderedRoutes(legs: readonly PartyLeg[], max: number): PartyLeg[][] {
  const out: PartyLeg[][] = [];
  const extend = (prefix: PartyLeg[]) => {
    if (prefix.length > 0) out.push([...prefix]);
    if (prefix.length === max) return;
    for (const leg of legs) {
      if (prefix.includes(leg)) continue;
      prefix.push(leg);
      extend(prefix);
      prefix.pop();
    }
  };
  extend([]);
  return out;
}

export function exhaustiveBest(input: MatchInput): { vector: number[]; key: string; plans: number; feasibleRoutes: number } {
  // A fresh input object: no segment decision is shared with an earlier solve of the same input.
  const fresh: MatchInput = { ...input };
  const offers = [...fresh.offers].sort((a, b) => (a.offerId < b.offerId ? -1 : 1));
  const offerMap = new Map(offers.map((offer) => [offer.offerId, offer]));
  const legs = [...fresh.legs].sort((a, b) => (a.legId < b.legId ? -1 : 1));
  // Only what a route can physically be: an outbound route has only pickups and a return route only
  // drop-offs (a party's two legs would put the same people aboard twice), and a leg without a place
  // or an offer without an origin cannot be timed. Everything else is left to the hard checks.
  const routes = offers.map((offer) =>
    offer.origin === "at_venue"
      ? []
      : orderedRoutes(legs.filter((leg) => leg.place !== null && leg.direction === offer.direction), fresh.maxPartiesPerRoute)
          .map((ordered) => buildCandidate(fresh, offer, ordered))
          .filter((candidate) => candidate.status === "feasible"),
  );
  let plans = 0;
  let best: { vector: number[]; key: string } | null = null;
  const used = new Set<string>();
  const chosen: RouteCandidate[] = [];
  const visit = (index: number) => {
    if (index === offers.length) {
      plans += 1;
      if (plans > ORACLE_MAX_PLANS) throw new Error(`oracle refuses more than ${ORACLE_MAX_PLANS} plans`);
      const plan = new Map(chosen.map((route) => [route.offerId, route]));
      if (!compatible(plan, offerMap, fresh.legs)) return;
      const scored = { vector: objectiveVector(chosen, fresh, offerMap), key: planKey(chosen) };
      if (better(scored, best)) best = scored;
      return;
    }
    visit(index + 1);
    for (const route of routes[index]!) {
      if (route.legIds.some((legId) => used.has(legId))) continue;
      for (const legId of route.legIds) used.add(legId);
      chosen.push(route);
      visit(index + 1);
      chosen.pop();
      for (const legId of route.legIds) used.delete(legId);
    }
  };
  visit(0);
  const found = best as { vector: number[]; key: string } | null;
  return { ...(found ?? { vector: [], key: "" }), plans, feasibleRoutes: routes.reduce((sum, list) => sum + list.length, 0) };
}
