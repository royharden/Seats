/** Pure proposal gate recovered selectively from the saved d05 advisor.
 * `published` means a validated proposal value, never a database/app publication.
 * Model payloads, ports, timers and runtime mounting are outside this module.
 * Caller supplies the immutable matching input and its deterministic solved base.
 */
import {
  buildCandidate, compatible, objectiveVector, compareVectors,
  type MatchInput, type MatchResult, type RouteCandidate,
} from "../../../matching/src/index.ts";
import { pickupOffsetMinutes } from "../../../matching/src/pickup-offset.ts";

export type RuleClass =
  | "invalid"
  | "timeout"
  | "model_error"
  | "stale_candidate"
  | "hard_check_failed"
  | "coverage_dropped"
  | "notified_commitment_changed"
  | "objective_worse";

export interface ThinRejection {
  rule_class: RuleClass;
  run_ref: string;
  tenant: string;
  at: string;
}

export type AdvisorOutcome =
  | { published: true; inputVersion: string; assignments: { offerId: string; legIds: string[] }[]; objective: number[] }
  | { published: false; record: ThinRejection };

export interface GateContext {
  runRef: string;
  tenant: string;
  now: () => string;
}

// Validate a parsed proposal against the same checks as the deterministic plan.
export function gateProposal(
  input: MatchInput,
  base: MatchResult,
  routes: { offerId: string; legIds: string[] }[],
  context: GateContext,
): AdvisorOutcome {
  const reject = (rule_class: RuleClass): AdvisorOutcome => ({
    published: false,
    record: { rule_class, run_ref: context.runRef, tenant: context.tenant, at: context.now() },
  });
  // The coverage, notified and objective comparisons below are only meaningful against a base
  // solved from this same input revision.
  if (base.inputVersion !== input.inputVersion) return reject("stale_candidate");
  const offers = new Map(input.offers.map((offer) => [offer.offerId, offer]));
  const legs = new Map(input.legs.map((leg) => [leg.legId, leg]));
  const plan = new Map<string, RouteCandidate>();
  for (const route of routes) {
    const offer = offers.get(route.offerId);
    if (!offer || plan.has(route.offerId)) return reject("invalid");
    const ordered = route.legIds.map((legId) => legs.get(legId));
    if (ordered.some((leg) => leg === undefined || leg.place === null) || new Set(route.legIds).size !== route.legIds.length) return reject("invalid");
    if (offer.origin === "at_venue" || ordered.some((leg) => leg!.direction !== offer.direction)) return reject("hard_check_failed");
    const candidate = buildCandidate(input, offer, ordered as NonNullable<(typeof ordered)[number]>[]);
    if (candidate.status !== "feasible") return reject("hard_check_failed");
    plan.set(route.offerId, candidate);
  }
  if (!compatible(plan, offers, input.legs)) return reject("hard_check_failed");
  const covered = new Set([...plan.values()].flatMap((route) => route.legIds));
  for (const legId of base.coveredLegIds) {
    if (legs.get(legId)?.required && !covered.has(legId)) return reject("coverage_dropped");
  }
  for (const notified of input.notified) {
    const before = base.assignments.find((assignment) => assignment.legIds.includes(notified.legId));
    if (!before || before.offerId !== notified.offerId) continue;
    const after = plan.get(notified.offerId);
    if (!after || !after.legIds.includes(notified.legId)) return reject("notified_commitment_changed");
    if (notified.pickupOffsetMinutes !== null && pickupOffsetMinutes(after.direction, after.stopOffsets, after.legIds.indexOf(notified.legId)) !== notified.pickupOffsetMinutes) {
      return reject("notified_commitment_changed");
    }
  }
  const vector = objectiveVector([...plan.values()], input, offers);
  if (compareVectors(vector, base.objective) < 0) return reject("objective_worse");
  return {
    published: true,
    inputVersion: input.inputVersion,
    assignments: [...plan.values()].map((route) => ({ offerId: route.offerId, legIds: [...route.legIds] })),
    objective: vector,
  };
}

