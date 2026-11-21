// what_bug_this_catches: a known person selected as one car's driver must not
// simultaneously be a requested passenger in another selected car. The census
// below is independent of matching compatible/resourceConflict and its oracle.
import assert from "node:assert/strict";
import test from "node:test";
import { buildCandidate, compatible, exhaustiveBest, solve, validateMatchInput } from "../../packages/matching/src/index.ts";
import { gateProposal } from "../../packages/ai/advisor/src/index.ts";
import type { MatchInput, MatchResult } from "../../packages/matching/src/types.ts";
import { baseInput, driver, leg, matrixFrom, offer, person, place, vehicle, VENUE } from "./fixture.ts";

const A_WINDOW = { from: "2026-10-11T16:00:00Z", to: "2026-10-11T16:30:00Z" };
const OVERLAP = { from: "2026-10-11T16:15:00Z", to: "2026-10-11T16:45:00Z" };
const ADJACENT = { from: A_WINDOW.to, to: "2026-10-11T17:00:00Z" };
const LATER = { from: "2026-10-11T17:00:00Z", to: "2026-10-11T17:30:00Z" };

function fixture(secondWindow = OVERLAP, reverse = false, unrelated = false): MatchInput {
  const a = driver("adult-a", "male");
  const b = driver("adult-b", "male");
  const offers = [
    offer("offer-a", a, vehicle("vehicle-a", 2), place("home-a"), { commitmentWindow: A_WINDOW }),
    // Opposite direction isolates cross-vehicle occupancy from the policy
    // evaluator's separate rejection of the driver aboard their own vehicle.
    // Both offers have explicit checked windows; direction cannot waive overlap.
    offer("offer-b", b, vehicle("vehicle-b", 2), place("home-b"), {
      direction: "return", commitmentWindow: secondWindow,
      departureBucket: secondWindow.from.slice(0, 13),
    }),
  ];
  const legs = [
    leg("adult-c:outbound", [person("adult-c", "male", 45)], place("pickup-c")),
    leg("requested-adult:return", [person(unrelated ? "adult-d" : a.id, "male", 45)], place("dropoff-a")),
  ];
  const places = ["home-a", "home-b", "pickup-c", "dropoff-a", VENUE.placeId];
  const cells: [string, string, number][] = [];
  for (const from of places) for (const to of places) if (from !== to) cells.push([from, to, 1]);
  return baseInput(reverse ? legs.reverse() : legs, reverse ? offers.reverse() : offers,
    matrixFrom(cells, ["2026-10-11T16", "2026-10-11T17", "2026-10-11T18"]), {
      now: () => 0, maxPartiesPerRoute: 1,
    });
}

type Selected = Pick<MatchResult, "assignments">;

// Independent oracle: reconstruct people from selected offers AND requested-leg
// membership, then compare explicit half-open intervals. No solver overlap,
// objective, candidate compatibility or brute-force oracle helper is called.
function occupantConflicts(input: MatchInput, result: Selected) {
  const selected = result.assignments.map(assignment => {
    const selectedOffer = input.offers.find(value => value.offerId === assignment.offerId);
    assert.ok(selectedOffer, "selected offer must exist");
    const window = selectedOffer.commitmentWindow;
    assert.ok(window, "fixture always supplies checked commitment intervals");
    const from = Date.parse(window.from), to = Date.parse(window.to);
    assert.ok(Number.isFinite(from) && Number.isFinite(to) && from < to);
    const ids = [selectedOffer.driver.id, ...selectedOffer.rideAlongs.map(value => value.id)];
    for (const id of assignment.legIds) {
      const requested = input.legs.find(value => value.legId === id);
      assert.ok(requested, "selected requested leg must exist");
      ids.push(...requested.members.map(value => value.id));
    }
    return { offerId: selectedOffer.offerId, vehicleId: selectedOffer.vehicle.vehicleId,
      from, to, ids: [...new Set(ids.filter(id => typeof id === "string" && id.trim().length > 0))].sort() };
  });
  const conflicts: { personId: string; offers: string[]; vehicles: string[] }[] = [];
  for (let i = 0; i < selected.length; i++) for (let j = i + 1; j < selected.length; j++) {
    const left = selected[i]!, right = selected[j]!;
    if (left.vehicleId === right.vehicleId || left.from >= right.to || right.from >= left.to) continue;
    for (const personId of left.ids.filter(id => right.ids.includes(id))) {
      conflicts.push({ personId, offers: [left.offerId, right.offerId].sort(),
        vehicles: [left.vehicleId, right.vehicleId].sort() });
    }
  }
  return conflicts.sort((a, b) => a.personId.localeCompare(b.personId));
}

function run(input: MatchInput) {
  validateMatchInput(input);
  const result = solve(input, { restarts: 2, evaluationBudget: 200 });
  assert.equal(result.timedOut, false);
  assert.equal(result.budgetExhausted, null);
  return result;
}

test("fixture validation admits known driver/requested identity without real facts joins", t => {
  const input = fixture();
  assert.doesNotThrow(() => validateMatchInput(input));
  assert.equal(input.offers[0]!.rideAlongs.length + input.offers[1]!.rideAlongs.length, 0);
  assert.notEqual(input.offers[0]!.vehicle.vehicleId, input.offers[1]!.vehicle.vehicleId);
  t.diagnostic(`native runtime ${process.version}; synthetic recorded matrix and fixture policy only`);
});

test("each intended route is individually feasible; selected-pair compatibility is recorded", t => {
  const input = fixture();
  const routes = input.offers.map((value, index) => buildCandidate(input, value, [input.legs[index]!]));
  assert.deepEqual(routes.map(value => value.status), ["feasible", "feasible"]);
  const pair = new Map(routes.map(value => [value.offerId, value]));
  const offers = new Map(input.offers.map(value => [value.offerId, value]));
  t.diagnostic(JSON.stringify({ individuallyFeasible: routes.map(value => value.candidateId),
    productionPairCompatible: compatible(pair, offers, input.legs) }));
  assert.equal(compatible(pair, offers, input.legs), false);
  assert.equal(compatible(new Map([...pair].reverse()), offers, input.legs), false);
  assert.equal(compatible(pair, offers, input.legs.slice(0, 1)), false, "explicit context cannot omit a selected leg");
  // Finite direct compatibility controls: no candidate enumeration or search.
  for (const window of [undefined, null, { from: "bad", to: "bad" }]) {
    for (const direction of ["outbound", "return"] as const) {
      const changed = new Map(input.offers.map(value => [value.offerId,
        value.offerId === "offer-b" ? { ...value, direction, commitmentWindow: window } : value]));
      assert.equal(compatible(pair, changed, input.legs), direction === "return");
      assert.equal(compatible(new Map([...pair].reverse()), changed, input.legs), direction === "return");
    }
  }
});

test("independent occupant census catches overlap and preserves adjacent intervals", () => {
  const assignments = [{ offerId: "offer-a", legIds: ["adult-c:outbound"] },
    { offerId: "offer-b", legIds: ["requested-adult:return"] }] as unknown as MatchResult["assignments"];
  assert.deepEqual(occupantConflicts(fixture(), { assignments }), [{ personId: "adult-a",
    offers: ["offer-a", "offer-b"], vehicles: ["vehicle-a", "vehicle-b"] }]);
  assert.deepEqual(occupantConflicts(fixture(ADJACENT), { assignments }), []);
});

for (const reverse of [false, true]) test(`selected overlapping vehicles cannot share driver/requested adult; reverse=${reverse}`, t => {
  const input = fixture(OVERLAP, reverse);
  const result = run(input);
  const conflicts = occupantConflicts(input, result);
  t.diagnostic(JSON.stringify({ checkedWindows: input.offers.map(value => [value.offerId, value.commitmentWindow]),
    assignments: result.assignments, coveredLegIds: result.coveredLegIds, conflicts }));
  assert.deepEqual(conflicts, [], "one known adult cannot drive one selected vehicle and ride in another during overlap");
  assert.equal(result.coveredLegIds.length, 1, "preserve one feasible leg instead of clearing every alternative");
  // Exactly two direction-specific singleton candidates => four oracle plans,
  // not an unbounded/randomized corpus. The occupant census above stays independent.
  const oracle = exhaustiveBest(input);
  assert.equal(oracle.plans, 4);
  assert.equal(oracle.vector[0], 1);
  const proposed = gateProposal(input, result, [
    { offerId: "offer-a", legIds: ["adult-c:outbound"] },
    { offerId: "offer-b", legIds: ["requested-adult:return"] },
  ], { runRef: "synthetic-occupancy", tenant: "synthetic-ward", now: () => "2026-10-11T15:00:00Z" });
  assert.equal(proposed.published, false);
  if (!proposed.published) assert.equal(proposed.record.rule_class, "hard_check_failed");
});

for (const reverse of [false, true]) test(`adjacent windows preserve both valid selected routes; reverse=${reverse}`, () => {
  const input = fixture(ADJACENT, reverse), result = run(input);
  assert.deepEqual(result.coveredLegIds, ["adult-c:outbound", "requested-adult:return"]);
  assert.deepEqual(occupantConflicts(input, result), []);
});

test("later nonoverlapping return preserves both selected routes", () => {
  const input = fixture(LATER), result = run(input);
  assert.equal(result.coveredLegIds.length, 2);
  assert.deepEqual(occupantConflicts(input, result), []);
});

for (const index of [0, 1]) test(`singleton alternative ${index} remains usable`, () => {
  const source = fixture();
  const input = { ...source, offers: [source.offers[index]!], legs: [source.legs[index]!] };
  const result = run(input);
  assert.deepEqual(result.coveredLegIds, [input.legs[0]!.legId]);
  assert.deepEqual(occupantConflicts(input, result), []);
});

test("an unused offer by the requested adult is not a blanket input rejection", () => {
  const source = fixture(), input = { ...source, legs: [source.legs[1]!] };
  const result = run(input);
  assert.deepEqual(result.coveredLegIds, ["requested-adult:return"]);
  assert.deepEqual(result.assignments.map(value => value.offerId), ["offer-b"]);
  assert.deepEqual(occupantConflicts(input, result), []);
});

test("unrelated requested identity preserves simultaneous full coverage", () => {
  const input = fixture(OVERLAP, false, true), result = run(input);
  assert.equal(result.coveredLegIds.length, 2);
  assert.deepEqual(occupantConflicts(input, result), []);
});
