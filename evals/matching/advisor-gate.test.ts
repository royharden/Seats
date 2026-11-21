// BL-030 A3/G2/G3, pure gate only. Synthetic fixtures; no model or publication effect.
import assert from "node:assert/strict";
import test from "node:test";
import { gateProposal, type AdvisorOutcome, type RuleClass } from "../../packages/ai/advisor/src/index.ts";
import { buildCandidate, objectiveVector, publishable, type MatchInput, type MatchResult } from "../../packages/matching/src/index.ts";
import { baseInput, driver, leg, matrixFrom, offer, person, place, vehicle, VENUE } from "./fixture.ts";

const context = { runRef: "advisor-gate-fixture", tenant: "synthetic-community", now: () => "2026-10-10T18:00:05Z" };
type Routes = { offerId: string; legIds: string[] }[];

function world(extra: Partial<MatchInput> = {}): MatchInput {
  return baseInput(
    [leg("p1:outbound", [person("omar", "male", 41)], place("h1")),
      leg("p2:outbound", [person("pete", "male", 52)], place("h2"))],
    [offer("a", driver("daniel", "male"), vehicle("car-a", 5), place("da")),
      offer("b", driver("ben", "male"), vehicle("car-b", 5), place("db"))],
    matrixFrom([["da", VENUE.placeId, 10], ["db", VENUE.placeId, 10],
      ["da", "h1", 3], ["da", "h2", 6], ["db", "h1", 8], ["db", "h2", 3],
      ["h1", VENUE.placeId, 9], ["h2", VENUE.placeId, 9], ["h1", "h2", 2], ["h2", "h1", 2]]), extra,
  );
}

// Build baseline independently of gateProposal; no tested gate call seeds its own expected result.
function baseline(input: MatchInput, routes: Routes): MatchResult {
  const offers = new Map(input.offers.map((entry) => [entry.offerId, entry]));
  const candidates = routes.map((route) => buildCandidate(input, offers.get(route.offerId)!,
    route.legIds.map((id) => input.legs.find((entry) => entry.legId === id)!)));
  for (const candidate of candidates) assert.equal(candidate.status, "feasible");
  return {
    inputVersion: input.inputVersion,
    assignments: candidates.map((candidate) => ({
      offerId: candidate.offerId, driverId: candidate.driverId, candidateId: candidate.candidateId,
      legIds: candidate.legIds, addedMinutes: candidate.addedMinutes!, stops: candidate.legIds.length,
      stopOffsets: candidate.stopOffsets, timingQuality: candidate.timingQuality,
    })),
    coveredLegIds: candidates.flatMap((candidate) => [...candidate.legIds]), unmet: [], requests: [],
    objective: objectiveVector(candidates, input, offers),
    truncation: { enumerated: 0, budget: 0, truncated: false, omittedLegSets: 0, cut: null },
    timedOut: false, budgetExhausted: null,
    stats: { candidates: 0, feasible: 0, localSearchMoves: 0, evaluations: 0, evaluationBudgetSpent: false, elapsedMs: 0 },
  };
}

function rejected(outcome: AdvisorOutcome, rule: RuleClass): void {
  assert.equal(outcome.published, false);
  if (outcome.published) assert.fail("proposal unexpectedly accepted");
  assert.deepEqual(outcome.record, { rule_class: rule, run_ref: context.runRef, tenant: context.tenant, at: context.now() });
  assert.deepEqual(Object.keys(outcome.record).sort(), ["at", "rule_class", "run_ref", "tenant"]);
}

test("same and improved plans are rebuilt; accepted value carries publishable revision", () => {
  // what_bug_this_catches: accepting unvalidated moves or losing the existing stale-publication fence.
  const input = world();
  const better = [{ offerId: "a", legIds: ["p1:outbound"] }];
  const base = baseline(input, [{ offerId: "b", legIds: ["p1:outbound"] }]);
  const before = JSON.stringify(base);
  const outcome = gateProposal(input, base, better, context);
  assert.equal(outcome.published, true);
  if (!outcome.published) assert.fail("valid improvement rejected");
  assert.deepEqual(outcome.assignments, better);
  assert.ok(outcome.objective[2]! > base.objective[2]!);
  assert.deepEqual(publishable(outcome, input.inputVersion), { ok: true });
  assert.deepEqual(publishable(outcome, "changed"), { ok: false, reason: "stale_candidate" });
  assert.equal(gateProposal(input, baseline(input, better), better, context).published, true);
  assert.equal(JSON.stringify(base), before);
});

test("equal-count replacement cannot drop a formerly covered required identity", () => {
  // what_bug_this_catches: using only coverage count instead of preserving each covered required leg.
  const input = world();
  const base = baseline(input, [{ offerId: "a", legIds: ["p1:outbound"] }]);
  const before = JSON.stringify(base);
  rejected(gateProposal(input, base, [{ offerId: "b", legIds: ["p2:outbound"] }], context), "coverage_dropped");
  assert.equal(JSON.stringify(base), before);
});

test("notified driver pairing and outbound pickup promise cannot change", () => {
  // what_bug_this_catches: trading an already-sent pairing/window for route or objective improvements.
  const input = world({ notified: [{ legId: "p1:outbound", offerId: "a", pickupOffsetMinutes: 3 }] });
  const base = baseline(input, [{ offerId: "a", legIds: ["p1:outbound"] }]);
  rejected(gateProposal(input, base, [{ offerId: "b", legIds: ["p1:outbound"] }], context), "notified_commitment_changed");
  rejected(gateProposal(input, base, [{ offerId: "a", legIds: ["p2:outbound", "p1:outbound"] }], context), "notified_commitment_changed");
});

test("return notified pickup is departure zero rather than a dropoff offset", () => {
  // what_bug_this_catches: saved gate compared return dropoff 9 to the promised venue departure 0.
  const input = baseInput([leg("p:return", [person("rider", "male", 40)], place("home"))],
    [offer("ret", driver("driver", "male"), vehicle("ret-car", 5), place("end"), { direction: "return" })],
    matrixFrom([[VENUE.placeId, "home", 9], ["home", "end", 4], [VENUE.placeId, "end", 10]]),
    { notified: [{ legId: "p:return", offerId: "ret", pickupOffsetMinutes: 0 }] });
  const routes = [{ offerId: "ret", legIds: ["p:return"] }];
  const base = baseline(input, routes);
  assert.deepEqual(base.assignments[0]!.stopOffsets, [9]);
  assert.equal(gateProposal(input, base, routes, context).published, true);
});

test("unknown and duplicate offer or leg references are rejected", () => {
  // what_bug_this_catches: silently truncating or double-counting untrusted route identities.
  const input = world();
  const base = baseline(input, []);
  for (const routes of [
    [{ offerId: "unknown", legIds: ["p1:outbound"] }],
    [{ offerId: "a", legIds: ["unknown"] }],
    [{ offerId: "a", legIds: ["p1:outbound", "p1:outbound"] }],
    [{ offerId: "a", legIds: ["p1:outbound"] }, { offerId: "a", legIds: ["p2:outbound"] }],
  ]) rejected(gateProposal(input, base, routes, context), "invalid");
  rejected(gateProposal(input, base, [{ offerId: "a", legIds: ["p1:outbound"] },
    { offerId: "b", legIds: ["p1:outbound"] }], context), "hard_check_failed");
});

test("wrong direction and missing place cannot create feasible proposals", () => {
  // what_bug_this_catches: bypassing direction or routing facts because the model proposed a move.
  const original = world();
  const route = [{ offerId: "a", legIds: ["p1:outbound"] }];
  const opposite = { ...original, legs: original.legs.map((entry) => ({ ...entry, direction: "return" as const })) };
  rejected(gateProposal(opposite, baseline(opposite, []), route, context), "hard_check_failed");
  const missing = { ...original, legs: original.legs.map((entry) => ({ ...entry, place: null })) };
  rejected(gateProposal(missing, baseline(missing, []), route, context), "invalid");
});

test("every segment is revalidated, including a lone opposite-sex rider after a dropoff", () => {
  // what_bug_this_catches: checking only the complete departure group and missing a denied segment.
  const input = baseInput([
    leg("helper:return", [person("helper", "male", 40)], place("first")),
    leg("woman:return", [person("woman", "female", 40)], place("last")),
  ], [offer("ret", driver("driver", "male"), vehicle("car", 5), place("end"), { direction: "return" })],
  matrixFrom([[VENUE.placeId, "first", 3], ["first", "last", 2], ["last", "end", 4], [VENUE.placeId, "end", 8]]));
  rejected(gateProposal(input, baseline(input, []), [{ offerId: "ret", legIds: ["helper:return", "woman:return"] }], context), "hard_check_failed");
});

test("duplicate physical driver or vehicle across routes fails compatibility", () => {
  // what_bug_this_catches: individually feasible routes double-booking one driver or vehicle.
  const original = world();
  const routes = [{ offerId: "a", legIds: ["p1:outbound"] }, { offerId: "b", legIds: ["p2:outbound"] }];
  assert.equal(gateProposal(original, baseline(original, []), routes, context).published, true);
  for (const conflict of ["driver", "vehicle"] as const) {
    const offers = original.offers.map((entry, index) => index === 0 ? entry : { ...entry, [conflict]: original.offers[0]![conflict] });
    const input = { ...original, offers };
    rejected(gateProposal(input, baseline(input, []), routes, context), "hard_check_failed");
  }
});

test("current capacity, consent facts, blocks, needs and availability still gate a proposal", () => {
  // what_bug_this_catches: model authority overriding any independent non-composition hard check.
  const original = world();
  const firstOffer = original.offers[0]!;
  const firstLeg = original.legs[0]!;
  const inputs: MatchInput[] = [
    { ...original, policy: null },
    { ...original, offers: [{ ...firstOffer, vehicle: { ...firstOffer.vehicle, declaredSeats: 1 } }] },
    { ...original, offers: [{ ...firstOffer, conditions: { ...firstOffer.conditions, membershipActive: false } }] },
    { ...original, offers: [{ ...firstOffer, conditions: { ...firstOffer.conditions, driverAvailable: false } }] },
    { ...original, offers: [{ ...firstOffer, conditions: { ...firstOffer.conditions, requiredFacts: [{ name: "required", known: false }] } }] },
    { ...original, relationships: { ...original.relationships, blocks: [{ aId: firstOffer.driver.id, bId: firstLeg.members[0]!.id }] } },
    { ...original, legs: [{ ...firstLeg, members: [{ ...firstLeg.members[0]!, travelNeeds: [{ code: "unsupported", representable: true }] }] }] },
  ];
  for (const input of inputs) rejected(gateProposal(input, baseline(input, []),
    [{ offerId: "a", legIds: ["p1:outbound"] }], context), "hard_check_failed");
});

test("worse objective and stale base are thin rejections without baseline mutation", () => {
  // what_bug_this_catches: preserving feasibility while weakening the selected objective or revision.
  const input = world();
  const base = baseline(input, [{ offerId: "a", legIds: ["p1:outbound"] }]);
  const before = JSON.stringify(base);
  rejected(gateProposal(input, base, [{ offerId: "b", legIds: ["p1:outbound"] }], context), "objective_worse");
  rejected(gateProposal({ ...input, inputVersion: "new-revision" }, base, [], context), "stale_candidate");
  assert.equal(JSON.stringify(base), before);
});
