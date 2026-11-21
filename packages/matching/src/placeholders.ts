/**
 * NAMED PLACEHOLDER INTERFACE (standing-orders addition 002).
 *
 * PartyLeg and DriverOffer (types.ts) are the matcher's input contract. Their real producers are
 * packages/domain/demand (WP-04: requests, confirmed legs, pickup snapshots) and
 * packages/domain/supply (WP-03: Sunday YES offers, vehicles, ride-alongs, tiers, rest), with
 * people and relationships from packages/domain/people (WP-02) and blocks from WP-10. None of
 * those packages is integrated into this branch, and this module imports none of them. Until they
 * are, evals build the inputs from fictional fixtures; replacing that with the real adapters is
 * the hardening work once those packages land.
 *
 * validateMatchInput rejects malformed placeholder input instead of letting the solver guess.
 */
import type { MatchInput } from "./types.ts";

export const PLACEHOLDER_INPUT_PRODUCERS = {
  legs: "packages/domain/demand (WP-04)",
  offers: "packages/domain/supply (WP-03)",
  people: "packages/domain/people (WP-02)",
  blocks: "packages/domain/governance (WP-10)",
} as const;

export function validateMatchInput(input: MatchInput): void {
  const legIds = new Set<string>();
  const people = new Map<string, string>();
  for (const leg of input.legs) {
    if (!leg.legId || legIds.has(leg.legId)) throw new Error(`party-leg ${leg.legId} is missing or duplicated`);
    legIds.add(leg.legId);
    if (leg.direction !== "outbound" && leg.direction !== "return") throw new Error(`${leg.legId}: direction must be outbound or return`);
    if (leg.members.length === 0) throw new Error(`${leg.legId}: a party-leg names its riders`);
    for (const person of leg.members) {
      // One person may not ride twice in one direction (two household requests naming one child).
      const key = `${person.id}|${leg.direction}`;
      const prior = people.get(key);
      if (prior) throw new Error(`${person.id} is named by both ${prior} and ${leg.legId} for the ${leg.direction} leg`);
      people.set(key, leg.legId);
    }
  }
  const offerIds = new Set<string>();
  for (const offer of input.offers) {
    if (!offer.offerId || offerIds.has(offer.offerId)) throw new Error(`offer ${offer.offerId} is missing or duplicated`);
    offerIds.add(offer.offerId);
    if (offer.direction !== "outbound" && offer.direction !== "return") throw new Error(`${offer.offerId}: direction must be outbound or return`);
    for (const person of offer.rideAlongs) {
      if (people.has(`${person.id}|${offer.direction}`)) throw new Error(`${person.id} is both a ride-along and a requested rider`);
    }
  }
  for (const notified of input.notified) {
    if (!legIds.has(notified.legId)) throw new Error(`notified pairing names unknown leg ${notified.legId}`);
  }
  if (!(input.detourThresholdMinutes > 0)) throw new Error("detour threshold must be positive");
  if (!(input.maxPartiesPerRoute >= 1)) throw new Error("maxPartiesPerRoute must be at least 1");
}
