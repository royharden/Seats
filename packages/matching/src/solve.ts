// Deterministic selector: constrained-first greedy over validated route candidates, then seeded
// relocate/swap/insert local search that accepts only strict lexicographic improvements. Every
// state is built from fully validated candidates, so a timeout keeps a checked incumbent, never a
// partial one. Unmet legs carry an honest reason and owner.
import { enumerateCandidates, setKey, type CandidatePool } from "./candidates.ts";
import { better, objectiveVector, planKey } from "./objective.ts";
import type { DriverOffer, MatchInput, MatchResult, PartyLeg, RouteCandidate, UnmetLeg } from "./types.ts";

type Plan = Map<string, RouteCandidate>;

// Small seeded PRNG (mulberry32) so local-search move order is reproducible.
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap]!, copy[index]!];
  }
  return copy;
}

export function parsedCommitment(window: { from: string; to: string } | null | undefined): { from: number; to: number } | null {
  if (!window) return null;
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return null;
  return { from, to };
}

/** Half-open [from, to). A shared endpoint is not an overlap. */
export function intervalsOverlap(left: { from: number; to: number }, right: { from: number; to: number }): boolean {
  return left.from < right.to && right.from < left.to;
}

/** Same physical person or vehicle. Checked intervals reject a real overlap in either direction.
 * A missing or unusable interval is not treated as free time: the direction rule remains. */
export function resourceConflict(
  left: DriverOffer,
  right: DriverOffer,
  leftRequestedIds: readonly string[] = [],
  rightRequestedIds: readonly string[] = [],
): boolean {
  const driver = left.driver.id === right.driver.id;
  const vehicle = left.vehicle.vehicleId === right.vehicle.vehicleId;
  if (!driver && !vehicle) {
    const occupied = new Set([left.driver.id, ...left.rideAlongs.map((person) => person.id), ...leftRequestedIds]
      .filter((id) => typeof id === "string" && id.trim().length > 0));
    const sharedPerson = occupied.has(right.driver.id)
      || right.rideAlongs.some((person) => occupied.has(person.id))
      || rightRequestedIds.some((id) => occupied.has(id));
    if (!sharedPerson) return false;
  }
  const a = parsedCommitment(left.commitmentWindow);
  const b = parsedCommitment(right.commitmentWindow);
  if (a && b) return intervalsOverlap(a, b);
  return left.direction === right.direction;
}

// One route per offer. Overlapping person or vehicle intervals are rejected.
// Offers with no checked interval still cannot share a direction. Supplying the
// requested-leg context additionally checks actual selected rider identities;
// legacy offer-only callers retain driver/ride-along resource checks.
export function compatible(
  plan: Plan,
  offers: ReadonlyMap<string, DriverOffer>,
  requestedLegs?: readonly PartyLeg[],
): boolean {
  const requested = requestedLegs === undefined ? null : new Map(requestedLegs.map((leg) => [leg.legId, leg]));
  const chosen: { offer: DriverOffer; requestedIds: string[] }[] = [];
  const legs = new Set<string>();
  for (const route of plan.values()) {
    const offer = offers.get(route.offerId);
    if (!offer) return false;
    const requestedIds: string[] = [];
    for (const legId of route.legIds) {
      if (legs.has(legId)) return false;
      legs.add(legId);
      if (requested !== null) {
        const leg = requested.get(legId);
        if (!leg) return false;
        requestedIds.push(...leg.members.map((person) => person.id));
      }
    }
    if (chosen.some((prior) => resourceConflict(prior.offer, offer, prior.requestedIds, requestedIds))) return false;
    chosen.push({ offer, requestedIds });
  }
  return true;
}

function score(plan: Plan, input: MatchInput, offers: ReadonlyMap<string, DriverOffer>) {
  const routes = [...plan.values()];
  return { vector: objectiveVector(routes, input, offers), key: planKey(routes) };
}

function withRoute(plan: Plan, offerId: string, legIds: readonly string[], pool: CandidatePool): Plan | null {
  const next = new Map(plan);
  if (legIds.length === 0) {
    next.delete(offerId);
    return next;
  }
  const route = pool.bestFeasible.get(offerId)?.get(setKey(legIds));
  if (!route) return null;
  next.set(offerId, route);
  return next;
}

export interface SolveOptions {
  // Skip local search and restarts (used to measure what greedy alone finds).
  greedyOnly?: boolean;
  // Seeded restarts after the first constrained-first pass; each is greedy plus local search from
  // a shuffled leg order.
  restarts?: number;
  // Deterministic work budget: plan evaluations local search and restarts may spend. The result
  // then depends only on input and seed; the wall-clock budget is a reported safety net.
  evaluationBudget?: number;
}

export const DEFAULT_RESTARTS = 24;
export const DEFAULT_EVALUATION_BUDGET = 10_000;

export function solveWithPool(input: MatchInput, pool: CandidatePool, started: number, options: SolveOptions = {}) {
  const now = input.now ?? Date.now;
  const offers = new Map(input.offers.map((offer) => [offer.offerId, offer]));
  const offerIds = [...offers.keys()].sort();
  const feasibleOffers = (leg: PartyLeg) =>
    offerIds.filter((offerId) => pool.bestFeasible.get(offerId)?.has(setKey([leg.legId]))).length;
  const needsSpecial = (leg: PartyLeg) =>
    leg.members.some((person) => person.restraint !== null || person.travelNeeds.length > 0 || person.seatOccupyingEquipment > 0);
  // Constrained first: fewest feasible drivers, then restraint/travel needs, then party size.
  const order = [...input.legs].sort(
    (a, b) =>
      feasibleOffers(a) - feasibleOffers(b) ||
      Number(needsSpecial(b)) - Number(needsSpecial(a)) ||
      b.members.length - a.members.length ||
      (a.legId < b.legId ? -1 : 1),
  );
  let timedOut = false;
  let moves = 0;
  let evaluations = 0;
  const evaluationBudget = options.evaluationBudget ?? DEFAULT_EVALUATION_BUDGET;
  const budgetSpent = () => evaluations >= evaluationBudget;
  const overBudget = () => now() - started > input.computeBudgetMs;
  const scoreCounted = (plan: Plan) => {
    evaluations += 1;
    return score(plan, input, offers);
  };

  // Insert each leg of `legs` (in order) where it scores best. `deferred` goes last.
  const fill = (start: Plan, legs: readonly PartyLeg[], deferred?: string): Plan => {
    let current = start;
    const held = new Set([...current.values()].flatMap((route) => route.legIds));
    const queue = deferred ? [...legs.filter((leg) => leg.legId !== deferred), ...legs.filter((leg) => leg.legId === deferred)] : legs;
    for (const leg of queue) {
      if (held.has(leg.legId)) continue;
      let best: { plan: Plan; vector: number[]; key: string } | null = null;
      for (const offerId of offerIds) {
        const target = current.get(offerId)?.legIds ?? [];
        const trial = withRoute(current, offerId, [...target, leg.legId], pool);
        if (!trial || !compatible(trial, offers, input.legs)) continue;
        const scored = scoreCounted(trial);
        if (better(scored, best)) best = { plan: trial, ...scored };
      }
      if (best) {
        current = best.plan;
        held.add(leg.legId);
      }
    }
    return current;
  };

  // Local search: every structural move (eject, relocate, swap) is followed by a refill of the
  // unmet legs, and the combination is accepted only on a strict lexicographic improvement.
  const improve = (start: Plan, random: () => number): Plan => {
    let plan = start;
    let incumbent = score(plan, input, offers);
    const tryPlan = (candidate: Plan | null, deferred?: string): boolean => {
      if (!candidate || !compatible(candidate, offers, input.legs)) return false;
      const filled = fill(candidate, order, deferred);
      const scored = scoreCounted(filled);
      if (scored.vector.join() === incumbent.vector.join() || !better(scored, incumbent)) return false;
      plan = filled;
      incumbent = scored;
      moves += 1;
      return true;
    };
    tryPlan(plan);
    let improved = true;
    while (improved && !timedOut && !budgetSpent()) {
      improved = false;
      search: for (const route of shuffled([...plan.values()], random)) {
        // Transfer a whole route into another offer (merged with what it holds), so legs that
        // cannot move one at a time (a party and the passengers it supports) move together.
        for (const offerId of shuffled(offerIds, random)) {
          if (offerId === route.offerId) continue;
          if (budgetSpent()) break search;
          if (overBudget()) {
            timedOut = true;
            break search;
          }
          const emptied = withRoute(plan, route.offerId, [], pool);
          const target = emptied?.get(offerId)?.legIds ?? [];
          if (emptied && tryPlan(withRoute(emptied, offerId, [...target, ...route.legIds], pool))) {
            improved = true;
            break search;
          }
        }
        for (const legId of route.legIds) {
          if (budgetSpent()) break search;
          if (overBudget()) {
            timedOut = true;
            break search;
          }
          const remaining = route.legIds.filter((id) => id !== legId);
          const base = withRoute(plan, route.offerId, remaining, pool);
          if (!base) continue;
          if (tryPlan(base, legId)) {
            improved = true;
            break search;
          }
          for (const offerId of shuffled(offerIds, random)) {
            if (offerId === route.offerId) continue;
            const target = base.get(offerId)?.legIds ?? [];
            if (tryPlan(withRoute(base, offerId, [...target, legId], pool))) {
              improved = true;
              break search;
            }
          }
          for (const other of shuffled([...plan.values()], random)) {
            if (other.offerId === route.offerId) continue;
            for (const otherLeg of other.legIds) {
              const first = withRoute(plan, route.offerId, [...remaining, otherLeg], pool);
              const second = first && withRoute(first, other.offerId, [...other.legIds.filter((id) => id !== otherLeg), legId], pool);
              if (tryPlan(second)) {
                improved = true;
                break search;
              }
            }
          }
        }
      }
    }
    return plan;
  };

  // Greedy always completes (bounded by legs x offers lookups): it is the validated incumbent that
  // a timeout keeps. Only local search and restarts are cut by the compute budget.
  let best = fill(new Map(), order);
  if (options.greedyOnly) return { plan: best, timedOut, moves, evaluations, budgetSpent: false };
  const random = seededRandom(input.seed);
  best = improve(best, random);
  let bestScore = score(best, input, offers);
  const restarts = options.restarts ?? DEFAULT_RESTARTS;
  for (let restart = 0; restart < restarts && !timedOut && !budgetSpent(); restart += 1) {
    if (overBudget()) {
      timedOut = true;
      break;
    }
    const candidate = improve(fill(new Map(), shuffled(order, random)), random);
    const scored = score(candidate, input, offers);
    if (better(scored, bestScore) && scored.vector.join() !== bestScore.vector.join()) {
      best = candidate;
      bestScore = scored;
    }
  }
  return { plan: best, timedOut, moves, evaluations, budgetSpent: budgetSpent() };
}

// Honest unmet reasons. A refusal (policy_denied, no_seat, no_compatible_seat) is reported only when
// every leg set that could carry the leg was evaluated; a leg left undecided by the candidate budget
// or by the wall-clock safety net is truncated_budget and goes to leaders.
function unmetReason(leg: PartyLeg, input: MatchInput, pool: CandidatePool, searchCut: boolean): UnmetLeg {
  if (leg.place === null) return { legId: leg.legId, reason: "no_routable_place", owner: "with_leaders" };
  const routableOffers = input.offers.filter((offer) => offer.direction === leg.direction && offer.origin !== "at_venue");
  if (routableOffers.length === 0) return { legId: leg.legId, reason: "no_offer_in_direction", owner: "automatic" };
  const covering = pool.all.filter((candidate) => candidate.legIds.includes(leg.legId));
  if (covering.some((candidate) => candidate.status === "feasible")) {
    // A feasible route existed; only a finished search may say the plan had no room for it.
    if (searchCut || pool.omittedLegIds.has(leg.legId)) return { legId: leg.legId, reason: "truncated_budget", owner: "with_leaders" };
    return { legId: leg.legId, reason: "conflict_not_selected", owner: "automatic" };
  }
  if (pool.omittedLegIds.has(leg.legId)) return { legId: leg.legId, reason: "truncated_budget", owner: "with_leaders" };
  if (covering.some((candidate) => candidate.status === "long_detour_confirm")) return { legId: leg.legId, reason: "long_detour_confirm", owner: "with_leaders" };
  if (covering.some((candidate) => candidate.status === "route_unknown")) return { legId: leg.legId, reason: "route_uncertain", owner: "with_leaders" };
  if (covering.some((candidate) => candidate.status === "missing_fact")) return { legId: leg.legId, reason: "missing_fact", owner: "with_leaders" };
  const denials = covering.filter((candidate) => candidate.status === "policy_denied");
  // A block is never named: leaders see only "no compatible seat".
  if (denials.some((candidate) => candidate.denialDimensions.includes("blocks"))) return { legId: leg.legId, reason: "no_compatible_seat", owner: "automatic" };
  if (denials.length > 0 && denials.every((candidate) => candidate.denialDimensions.every((name) => name === "capacity"))) {
    return { legId: leg.legId, reason: "no_seat", owner: "automatic" };
  }
  return { legId: leg.legId, reason: "policy_denied", owner: "automatic" };
}

export function summarize(
  input: MatchInput,
  pool: CandidatePool,
  plan: Plan,
  timedOut: boolean,
  moves: number,
  started: number,
  search: { evaluations: number; budgetSpent: boolean } = { evaluations: 0, budgetSpent: false },
): MatchResult {
  const now = input.now ?? Date.now;
  const offers = new Map(input.offers.map((offer) => [offer.offerId, offer]));
  const routes = [...plan.values()].sort((a, b) => (a.offerId < b.offerId ? -1 : 1));
  const covered = new Set(routes.flatMap((route) => route.legIds));
  const requestIds = [...new Set(input.legs.map((leg) => leg.requestId))].sort();
  return {
    inputVersion: input.inputVersion,
    assignments: routes.map((route) => ({
      offerId: route.offerId,
      driverId: route.driverId,
      candidateId: route.candidateId,
      legIds: route.legIds,
      addedMinutes: route.addedMinutes!,
      stops: route.legIds.length,
      stopOffsets: route.stopOffsets,
      timingQuality: route.timingQuality,
    })),
    coveredLegIds: [...covered].sort(),
    unmet: input.legs.filter((leg) => !covered.has(leg.legId)).map((leg) => unmetReason(leg, input, pool, timedOut)).sort((a, b) => (a.legId < b.legId ? -1 : 1)),
    requests: requestIds.map((requestId) => {
      const legs = input.legs.filter((leg) => leg.requestId === requestId);
      const count = legs.filter((leg) => covered.has(leg.legId)).length;
      return { requestId, status: count === legs.length ? "complete" : count === 0 ? "uncovered" : "partial" };
    }),
    objective: objectiveVector(routes, input, offers),
    truncation: { enumerated: pool.enumerated, budget: input.enumerationBudget, truncated: pool.truncated, omittedLegSets: pool.omittedLegSets, cut: pool.cut },
    timedOut,
    budgetExhausted: timedOut || pool.cut === "deadline" ? "deadline" : pool.cut,
    stats: {
      candidates: pool.all.length,
      feasible: pool.all.filter((candidate) => candidate.status === "feasible").length,
      localSearchMoves: moves,
      evaluations: search.evaluations,
      evaluationBudgetSpent: search.budgetSpent,
      elapsedMs: now() - started,
    },
  };
}

export function solve(input: MatchInput, options: SolveOptions = {}): MatchResult {
  const now = input.now ?? Date.now;
  const started = now();
  // The deterministic budgets are the candidate count (input.enumerationBudget) and the evaluation
  // count (options.evaluationBudget); with the seed they fix the plan. Wall-clock is only a safety
  // net: enumeration may use up to 80% of input.computeBudgetMs and search the rest. When it fires
  // the result says so explicitly (budgetExhausted "deadline", truncation.cut, timedOut) and every
  // leg it left undecided is truncated_budget with leaders, so a load-dependent plan is never
  // published as if it were the deterministic one.
  const pool = enumerateCandidates(input, started + input.computeBudgetMs * 0.8);
  const { plan, timedOut, moves, evaluations, budgetSpent } = solveWithPool(input, pool, started, options);
  return summarize(input, pool, plan, timedOut, moves, started, { evaluations, budgetSpent });
}

// Publication guard: a result computed against another input revision is stale and publishes
// nothing (the caller re-solves). It applies equally to a solve and to a gated advisor outcome.
export function publishable(result: Pick<MatchResult, "inputVersion">, currentInputVersion: string): { ok: true } | { ok: false; reason: "stale_candidate" } {
  return result.inputVersion === currentInputVersion ? { ok: true } : { ok: false, reason: "stale_candidate" };
}
