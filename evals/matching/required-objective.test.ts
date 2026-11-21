// Recovered from saved D13/d05 matching.test.ts; 11 original case bodies retained.
// Recovery provenance and historical changes-requested travel with the candidate receipt.
// Matcher scenarios from BL-028.G4, BL-029 (A1-A3, G1-G4), BL-030 (A1, A2, G1) and the
// 02-policy-matching solver contract. Expected outcomes come from those sources; the fixtures are
// fictional Riverside Ward people with a recorded-fixture travel matrix.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCandidate,
  compareVectors,
  ORACLE_MAX_PLANS,
  enumerateCandidates,
  exhaustiveBest,
  objectiveVector,
  solve,
  solveWithPool,
  summarize,
  type MatchInput,
  type MatchResult,
  type PartyLeg,
} from "../../packages/matching/src/index.ts";
import { baseInput, driver, leg, matrixFrom, offer, OUT_BUCKET, person, place, RETURN_BUCKET, vehicle, VENUE } from "./fixture.ts";

const V = VENUE.placeId;
const daniel = driver("daniel", "male");
const grace = driver("grace", "female");
const omar = () => person("omar", "male", 41);

function unmetOf(result: MatchResult, legId: string) {
  return result.unmet.find((entry) => entry.legId === legId);
}

function assignedTo(result: MatchResult, legId: string): string | undefined {
  return result.assignments.find((assignment) => assignment.legIds.includes(legId))?.offerId;
}


const vector = (covered: number, changes = 0, minutes = 0, excess = 0, flagged = 0) =>
  [covered, -changes || 0, -minutes || 0, -excess || 0, flagged, 0, 0, 0, 0, 0];
const man = (id: string) => person(id, "male", 35);
const rider = (id: string, extra: Partial<PartyLeg> = {}) =>
  leg(`${id}:outbound`, [man(id)], place(id), extra);
const car = (id: string, seats = 5) =>
  offer(id, driver(`driver-${id}`, "male"), vehicle(`car-${id}`, seats), place(`home-${id}`));
const fixtureInput = (...args: Parameters<typeof baseInput>): MatchInput =>
  ({ ...baseInput(...args), now: () => 0 });

function oracleAgreement(subject: MatchInput, expectedLegIds: string[], expectedVector: number[]) {
  const result = solve(subject, { restarts: 4, evaluationBudget: 500 });
  const oracle = exhaustiveBest(subject);
  assert.ok(oracle.plans > 0 && oracle.plans <= ORACLE_MAX_PLANS);
  assert.deepEqual(result.coveredLegIds, [...expectedLegIds].sort());
  assert.deepEqual(result.objective, expectedVector);
  assert.deepEqual(oracle.vector, expectedVector);
  assert.equal(result.timedOut, false);
  assert.equal(result.budgetExhausted, null);
  return result;
}

function completeMatrix(ids: string[]) {
  // Every directed segment is one measured minute; k pickups add exactly k minutes
  // over the driver's one-minute direct trip. No geographic-distance inference.
  return matrixFrom(ids.flatMap((from) => ids.filter((to) => to !== from)
    .map((to): [string, string, number] => [from, to, 1])));
}

test("BL-029.A3 fewer added minutes win: 9 beats 14", () => {
  // what_bug_this_catches: choosing by stop count, offer order or raw route length instead of added minutes.
  const matrix = matrixFrom([
    ["d-a", V, 10], ["d-a", "h-omar", 5], ["h-omar", V, 14],
    ["d-b", V, 10], ["d-b", "h-omar", 10],
  ]);
  const input = baseInput(
    [leg("omar:outbound", [omar()], place("h-omar"))],
    [offer("a", daniel, vehicle("car-a", 5), place("d-a")), offer("b", driver("ben", "male"), vehicle("car-b", 5), place("d-b"))],
    matrix,
  );
  const result = solve(input);
  assert.equal(assignedTo(result, "omar:outbound"), "a");
  assert.equal(result.assignments[0]?.addedMinutes, 9);
});

test("BL-029.A3 a third extra stop is used when it is the only way to cover a party", () => {
  // what_bug_this_catches: a hard two-stop limit refusing a ride that stop count alone must never refuse.
  const cells: [string, string, number][] = [["d-a", V, 10], ["d-a", "h-1", 3], ["h-1", "h-2", 3], ["h-2", "h-3", 3], ["h-3", V, 10]];
  for (const [from, to] of [["d-a", "h-2"], ["d-a", "h-3"], ["h-1", "h-3"], ["h-1", V], ["h-2", V], ["h-2", "h-1"], ["h-3", "h-1"], ["h-3", "h-2"]] as const) cells.push([from, to, 9]);
  const input = baseInput(
    [1, 2, 3].map((n) => leg(`p${n}:outbound`, [person(`man-${n}`, "male", 30 + n)], place(`h-${n}`))),
    [offer("a", daniel, vehicle("car-a", 7), place("d-a"))],
    matrixFrom(cells),
  );
  const result = solve(input);
  assert.deepEqual(result.coveredLegIds, ["p1:outbound", "p2:outbound", "p3:outbound"]);
  assert.equal(result.assignments[0]?.stops, 3);
  assert.equal(result.objective[3], -1);
});

test("BL-029.G2 a plan already sent outranks the flag", () => {
  // what_bug_this_catches: the flag displacing a notified pairing.
  const cells: [string, string, number][] = [["d-a", V, 10], ["d-a", "h-f", 4], ["h-f", V, 8], ["d-a", "h-n", 4], ["h-n", V, 8]];
  const input = baseInput(
    [leg("flag:outbound", [person("f1", "male", 50)], place("h-f"), { speakerFlag: true }), leg("sent:outbound", [person("n1", "male", 44)], place("h-n"))],
    [offer("a", daniel, vehicle("car-a", 2), place("d-a"))],
    matrixFrom(cells),
    { notified: [{ legId: "sent:outbound", offerId: "a", pickupOffsetMinutes: null }] },
  );
  assert.deepEqual(solve(input).coveredLegIds, ["sent:outbound"]);
});

test("BL-029.G2 fewer added minutes outrank the speaker flag", () => {
  // what_bug_this_catches: the flag ranked ahead of minutes (ADR-0004 puts minutes and stops first).
  const cells: [string, string, number][] = [["d-a", V, 10], ["d-a", "h-f", 9], ["h-f", V, 9], ["d-a", "h-u", 3], ["h-u", V, 9]];
  const legs = [leg("flag:outbound", [person("f1", "male", 50)], place("h-f"), { speakerFlag: true }), leg("near:outbound", [person("u1", "male", 44)], place("h-u"))];
  const result = solve(baseInput(legs, [offer("a", daniel, vehicle("car-a", 2), place("d-a"))], matrixFrom(cells)));
  assert.deepEqual(result.coveredLegIds, ["near:outbound"]);
});

test("BL-028.G4 each leg stands alone: outbound commits, a failing return is not arranged", () => {
  // what_bug_this_catches: an outbound assignment certifying the return, or the return failure blocking the outbound.
  const matrix = matrixFrom([["d-a", V, 10], ["d-a", "h-omar", 3], ["h-omar", V, 9], [V, "d-b", 10], [V, "h-omar", 9], ["h-omar", "d-b", 3]]);
  const result = solve(baseInput(
    [leg("omar:outbound", [omar()], place("h-omar")), leg("omar:return", [omar()], place("h-omar"))],
    [offer("out-a", daniel, vehicle("car-a", 5), place("d-a")), offer("ret-b", grace, vehicle("car-b", 5), place("d-b"), { direction: "return" })],
    matrix,
  ));
  assert.deepEqual(result.coveredLegIds, ["omar:outbound"]);
  assert.equal(unmetOf(result, "omar:return")?.reason, "policy_denied");
  assert.deepEqual(result.requests, [{ requestId: "req-omar", status: "partial" }]);
});

test("BL-030.A1/G1 missing travel times leave the leg with leaders and never become zero", () => {
  // what_bug_this_catches: an unknown leg treated as 0 minutes or as a proven infeasibility.
  const matrix = matrixFrom([["d-a", V, 10], ["d-a", "h-1", 3], ["h-1", V, 9], ["d-b", V, 10]]);
  const input = baseInput(
    [leg("known:outbound", [person("m1", "male", 30)], place("h-1")), leg("unknown:outbound", [person("m2", "male", 31)], place("h-2"))],
    [offer("a", daniel, vehicle("car-a", 5), place("d-a")), offer("b", driver("ben", "male"), vehicle("car-b", 5), place("d-b"))],
    matrix,
  );
  const result = solve(input);
  assert.deepEqual(result.coveredLegIds, ["known:outbound"]);
  assert.deepEqual(unmetOf(result, "unknown:outbound"), { legId: "unknown:outbound", reason: "route_uncertain", owner: "with_leaders" });
  const pool = enumerateCandidates(input);
  for (const candidate of pool.all.filter((entry) => entry.legIds.includes("unknown:outbound"))) {
    assert.equal(candidate.addedMinutes, null);
    assert.notEqual(candidate.status, "feasible");
  }
});

test("RV-1 a notified ready window (key 2) outranks added minutes (key 3)", () => {
  // what_bug_this_catches: a candidate pool that keeps only the fewest-minutes stop order, so a
  // re-solve moves Daniel's first pickup, already told "+5 minutes", to save six minutes; and an
  // oracle reading the same pool that agrees with it (review RV0140 F1, probe RV-1).
  const matrix = matrixFrom([
    ["d-a", V, 10], ["d-a", "h-1", 5], ["d-a", "h-2", 2], ["h-1", "h-2", 5], ["h-2", "h-1", 5], ["h-1", V, 6], ["h-2", V, 9],
  ]);
  const input = baseInput(
    [leg("p1:outbound", [person("m1", "male", 30)], place("h-1")), leg("p2:outbound", [person("m2", "male", 31)], place("h-2"))],
    [offer("a", daniel, vehicle("car-a", 5), place("d-a"))],
    matrix,
    { notified: [{ legId: "p1:outbound", offerId: "a", pickupOffsetMinutes: 5 }] },
  );
  const result = solve(input);
  // p1 then p2 keeps p1's window (+5) at 9 added minutes; p2 then p1 would take 3 but move it to +7.
  assert.deepEqual(result.assignments.map((entry) => [entry.candidateId, entry.stopOffsets]), [["a|p1:outbound>p2:outbound", [5, 10]]]);
  assert.deepEqual(result.objective, [2, 0, -9, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(exhaustiveBest(input).vector, result.objective);
  // Control: with no window sent, the six minutes win.
  const unsent = solve({ ...input, notified: [] });
  assert.deepEqual(unsent.assignments.map((entry) => entry.candidateId), ["a|p2:outbound>p1:outbound"]);
  assert.deepEqual(unsent.objective.slice(0, 3), [2, 0, -3]);
});

test("RV-7 a feasible singleton left by an omitted carrying set is undecided with leaders", () => {
  // what_bug_this_catches: a feasible singleton hides an unevaluated combined route and incorrectly assigns its unmet leg to automatic resolution.
  const matrix = matrixFrom([["d-a", V, 10], ["d-a", "h-1", 3], ["h-1", V, 9], ["d-a", "h-2", 3], ["h-2", V, 9], ["h-1", "h-2", 2], ["h-2", "h-1", 2]]);
  const input = baseInput(
    [leg("p1:outbound", [person("m1", "male", 30)], place("h-1")), leg("p2:outbound", [person("m2", "male", 31)], place("h-2"))],
    [offer("a", daniel, vehicle("car-a", 5), place("d-a"))],
    matrix,
    { enumerationBudget: 2, now: () => 0 },
  );
  const pool = enumerateCandidates(input);
  assert.equal(pool.all.filter((candidate) => candidate.status === "feasible").length, 2);
  assert.deepEqual([...pool.omittedLegIds].sort(), ["p1:outbound", "p2:outbound"]);
  const result = solve(input);
  assert.equal(result.timedOut, false);
  assert.equal(result.budgetExhausted, "candidate_budget");
  assert.equal(result.coveredLegIds.length, 1);
  assert.equal(result.unmet.length, 1);
  assert.deepEqual(result.unmet[0], { legId: result.unmet[0]!.legId, reason: "truncated_budget", owner: "with_leaders" });
});

test("RV-7 full enumeration distinguishes an evaluated conflict from an omitted carrying set", () => {
  // what_bug_this_catches: treating a completed capacity conflict as truncation, or preventing a fully evaluated legal combined route from covering both riders.
  const matrix = matrixFrom([["d-a", V, 10], ["d-a", "h-1", 3], ["h-1", V, 9], ["d-a", "h-2", 3], ["h-2", V, 9], ["h-1", "h-2", 2], ["h-2", "h-1", 2]]);
  const input = baseInput(
    [leg("p1:outbound", [person("m1", "male", 30)], place("h-1")), leg("p2:outbound", [person("m2", "male", 31)], place("h-2"))],
    [offer("a", daniel, vehicle("car-a", 2), place("d-a"))],
    matrix,
    { now: () => 0 },
  );
  const conflict = solve(input);
  assert.equal(conflict.truncation.truncated, false);
  assert.equal(conflict.timedOut, false);
  assert.equal(conflict.budgetExhausted, null);
  assert.equal(conflict.coveredLegIds.length, 1);
  assert.equal(conflict.unmet.length, 1);
  assert.deepEqual(conflict.unmet[0], { legId: conflict.unmet[0]!.legId, reason: "conflict_not_selected", owner: "automatic" });
  const complete = solve({ ...input, offers: [offer("a", daniel, vehicle("car-a", 5), place("d-a"))] });
  assert.equal(complete.budgetExhausted, null);
  assert.deepEqual(complete.coveredLegIds, ["p1:outbound", "p2:outbound"]);
  assert.deepEqual(complete.unmet, []);
});

test("a wall-clock cut of the search is an explicit budget-exhausted result, never a quiet different plan", () => {
  // what_bug_this_catches: the safety-net clock changing which legs are covered while the result
  // still reads as a finished run, with the dropped legs labelled conflict_not_selected (F3).
  const cells: [string, string, number][] = [["d-a", V, 10]];
  for (const home of ["h-f", "h-p1", "h-p2"]) cells.push(["d-a", home, 4], [home, V, 8]);
  cells.push(["h-p1", "h-p2", 2], ["h-p2", "h-p1", 2]);
  const input = baseInput(
    [
      leg("flag:outbound", [person("f1", "male", 50), person("f2", "male", 52)], place("h-f"), { speakerFlag: true }),
      leg("p1:outbound", [person("p1", "male", 40)], place("h-p1")),
      leg("p2:outbound", [person("p2", "male", 42)], place("h-p2")),
    ],
    [offer("a", daniel, vehicle("car-a", 3), place("d-a"))],
    matrixFrom(cells),
  );
  const finished = solve(input);
  assert.deepEqual(finished.coveredLegIds, ["p1:outbound", "p2:outbound"]);
  assert.equal(finished.budgetExhausted, null);
  assert.equal(finished.timedOut, false);
  // Same candidates, but the clock has already run out when the search starts: only greedy runs.
  const pool = enumerateCandidates(input);
  let clock = 0;
  const late: MatchInput = { ...input, computeBudgetMs: 10, now: () => (clock += 100) };
  const search = solveWithPool(late, pool, 0);
  assert.equal(search.timedOut, true);
  const cut = summarize(late, pool, search.plan, search.timedOut, search.moves, 0, search);
  assert.deepEqual(cut.coveredLegIds, ["flag:outbound"]);
  assert.equal(cut.budgetExhausted, "deadline");
  for (const legId of ["p1:outbound", "p2:outbound"]) {
    assert.deepEqual(unmetOf(cut, legId), { legId, reason: "truncated_budget", owner: "with_leaders" });
  }
});

test("BL-030.G5 a published stop timed from another hour or a stale cell is never labelled exact", () => {
  // what_bug_this_catches: the matcher attaching "exact" to an assignment whose minutes came from a
  // different departure hour or an expired matrix cell, so a guess is shown as a measured time
  // (review RV0140 F4, mutant R7).
  const cells: [string, string, number][] = [["d-a", V, 10], ["d-a", "h-1", 3], ["h-1", V, 9]];
  const solveWith = (matrix: ReturnType<typeof matrixFrom>) => {
    const result = solve(baseInput([leg("p1:outbound", [omar()], place("h-1"))], [offer("a", daniel, vehicle("car-a", 5), place("d-a"))], matrix));
    assert.deepEqual(result.coveredLegIds, ["p1:outbound"]);
    return result.assignments[0]!;
  };
  // Control: every cell recorded for the outbound hour and fresh.
  assert.equal(solveWith(matrixFrom(cells, [OUT_BUCKET])).timingQuality, "exact");
  // The pickup cell exists only for the return hour: the minutes are an estimate from another hour.
  const differentHour = solveWith(matrixFrom(cells, [OUT_BUCKET], { onlyBucket: { "d-a>h-1": RETURN_BUCKET } }));
  assert.equal(differentHour.timingQuality, "different_hour");
  assert.deepEqual(differentHour.stopOffsets, [3]);
  // A fresh outbound-hour matrix whose venue cell expired before the solve.
  const stale = solveWith(matrixFrom(cells, [OUT_BUCKET], { stale: [`h-1>${V}`] }));
  assert.equal(stale.timingQuality, "stale");
  assert.equal(stale.addedMinutes, 2);
});

test("BL029 A1/G4 scarcity preserves the four-person party and both required identities", () => {
  // what_bug_this_catches: flexible rider consuming the only family-sized car;
  // double-counting the ride-along, splitting a family, or hiding its unmet return.
  const familyMembers = [0, 1, 2, 3].map((n) => man(`family-${n}`));
  const family = leg("family:outbound", familyMembers, place("family"));
  const returning = leg("family:return", familyMembers, place("family"));
  const flexible = rider("flex");
  const small = { ...car("small"), rideAlongs: [man("ride-along")] };
  const large = car("large");
  const subject = fixtureInput([family, returning, flexible], [small, large],
    completeMatrix(["home-small", "home-large", "family", "flex", VENUE.placeId]),
    { maxPartiesPerRoute: 1 });
  assert.equal(buildCandidate(subject, small, [family]).status, "policy_denied");
  const result = oracleAgreement(subject, [family.legId, flexible.legId], vector(2, 0, 2));
  assert.deepEqual(result.assignments.map((a) => [a.offerId, a.legIds]),
    [["large", [family.legId]], ["small", [flexible.legId]]]);
  assert.deepEqual(result.requests, [
    { requestId: "req-family", status: "partial" },
    { requestId: "req-flex", status: "complete" },
  ]);
  assert.deepEqual(result.unmet, [
    { legId: returning.legId, reason: "no_offer_in_direction", owner: "automatic" },
  ]);
});

test("BL029 G2 excess stops outrank the flag when coverage and minutes tie", () => {
  // what_bug_this_catches: ranking a flagged three-stop plan above a two-plus-one plan.
  const [a, b, c, d] = [rider("a"), rider("b"), rider("c", { speakerFlag: true }), rider("d")];
  const first = car("first");
  const second = car("second");
  const subject = fixtureInput([a!, b!, c!, d!], [first, second],
    completeMatrix(["home-first", "home-second", "a", "b", "c", "d", VENUE.placeId]));
  const three = [buildCandidate(subject, first, [a!, b!, c!])];
  const twoPlusOne = [buildCandidate(subject, first, [a!, b!]), buildCandidate(subject, second, [d!])];
  assert.ok([...three, ...twoPlusOne].every((r) => r.status === "feasible"));
  const offers = new Map(subject.offers.map((o) => [o.offerId, o]));
  assert.deepEqual(objectiveVector(three, subject, offers), vector(3, 0, 3, 1, 1));
  assert.deepEqual(objectiveVector(twoPlusOne, subject, offers), vector(3, 0, 3));
  assert.equal(compareVectors(vector(3, 0, 3), vector(3, 0, 3, 1, 1)), 1);
});
