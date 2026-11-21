// ADR-0004 lexicographic objective. Larger is better at every position; earlier positions always
// dominate later ones, so no soft preference can buy a longer route ahead of coverage, notified
// stability or minutes, and the speaker flag only breaks true ties (BL-029.G2).
import { pickupOffsetMinutes } from "./pickup-offset.ts";
import type { DriverOffer, MatchInput, RouteCandidate } from "./types.ts";

export const OBJECTIVE_KEYS = [
  "covered_required_party_legs",
  "neg_notified_changes",
  "neg_added_minutes",
  "neg_stops_beyond_two",
  "covered_flagged_party_legs",
  "neg_emergency_drivers",
  "neg_ask_others_first_drivers",
  "neg_served_workload",
  "standing_continuity",
  "neg_household_spouse_pairs",
] as const;

export function objectiveVector(plan: readonly RouteCandidate[], input: MatchInput, offers: ReadonlyMap<string, DriverOffer>): number[] {
  const holder = new Map<string, RouteCandidate>();
  for (const route of plan) for (const legId of route.legIds) holder.set(legId, route);
  const required = input.legs.filter((leg) => leg.required);
  const covered = required.filter((leg) => holder.has(leg.legId));
  let changes = 0;
  for (const notified of input.notified) {
    const route = holder.get(notified.legId);
    if (!route || route.offerId !== notified.offerId) {
      changes += 1;
      continue;
    }
    if (notified.pickupOffsetMinutes !== null) {
      const offset = pickupOffsetMinutes(route.direction,route.stopOffsets,route.legIds.indexOf(notified.legId));
      if (offset !== notified.pickupOffsetMinutes) changes += 1;
    }
  }
  const minutes = plan.reduce((sum, route) => sum + (route.addedMinutes ?? 0), 0);
  const beyondTwo = plan.reduce((sum, route) => sum + Math.max(0, route.legIds.length - 2), 0);
  const flagged = covered.filter((leg) => leg.speakerFlag).length;
  const used = plan.map((route) => offers.get(route.offerId)!);
  const emergency = used.filter((offer) => offer.tier === "emergency").length;
  const askOthers = used.filter((offer) => offer.tier === "ask_others_first").length;
  const workload = used.reduce((sum, offer) => sum + offer.servedWorkload, 0);
  const standing = plan.reduce(
    (sum, route) => sum + route.legIds.filter((legId) => offers.get(route.offerId)!.standingLegIds.includes(legId)).length,
    0,
  );
  const households = new Map<string, DriverOffer[]>();
  for (const offer of used) {
    if (offer.householdId === null) continue;
    const key = `${offer.householdId}|${offer.direction}`;
    households.set(key, [...(households.get(key) ?? []), offer]);
  }
  const spousePairs = [...households.values()].filter((group) => group.length >= 2 && !group.every((offer) => offer.twoCarsOptIn)).length;
  const negative = (value: number) => (value === 0 ? 0 : -value);
  return [
    covered.length,
    negative(changes),
    negative(minutes),
    negative(beyondTwo),
    flagged,
    negative(emergency),
    negative(askOthers),
    negative(workload),
    standing,
    negative(spousePairs),
  ];
}

export function compareVectors(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}

export function planKey(plan: readonly RouteCandidate[]): string {
  return plan.map((route) => route.candidateId).sort().join(",");
}

// Strictly better, with stable candidate ids breaking an exact tie reproducibly.
export function better(
  left: { vector: readonly number[]; key: string },
  right: { vector: readonly number[]; key: string } | null,
): boolean {
  if (right === null) return true;
  const order = compareVectors(left.vector, right.vector);
  if (order !== 0) return order > 0;
  return left.key < right.key;
}
