// BL-028 required proof: the successor-2 case table for Daniel and (sex-mirrored) Grace, every
// rider/ride-along labelling, both legs and every stop order. Each row's expected result comes
// from the accepted source rows (02-policy-matching.md "Required policy oracle", BL-028 A1-A5,
// G1, G2), never from the implementation.
import assert from "node:assert/strict";
import test from "node:test";
import {
  POLICY_V1,
  POLICY_V2,
  acceptedPolicy,
  alightEarlier,
  evaluateRoute,
  withoutPerson,
  type Decision,
} from "../../packages/policy/src/index.ts";
import {
  DANIEL,
  GRACE,
  SUNDAY,
  birthdayOn,
  context,
  legRoute,
  runDanielAndGrace,
  runRow,
  type Links,
  type Spec,
  type Variant,
} from "./support.ts";

const woman = (id: string, age = 34): Spec => ({ id, sex: "female", age });
const man = (id: string, age = 41): Spec => ({ id, sex: "male", age });
const girl = (id: string, age: number): Spec => ({ id, sex: "female", age });
const boy = (id: string, age: number): Spec => ({ id, sex: "male", age });
const wife: Spec = { id: "wife", sex: "female", age: 39 };

function expectEvery(variants: readonly Variant[], expected: Decision): void {
  assert.ok(variants.length > 0, "no variants generated");
  const wrong = variants.filter((variant) => variant.decision !== expected);
  assert.deepEqual(wrong, [], `${wrong.length} of ${variants.length} variants were not ${expected}`);
}

function row(id: string, groups: Spec[][], expected: Decision, links: Links = {}, what = ""): void {
  test(`${id} ${what}`.trim(), () => {
    expectEvery(runDanielAndGrace(groups, links), expected);
  });
}

// what_bug_this_catches: each row of the accepted table, so a wrong branch, a missing mirror or a
// label- or order-dependent rule fails the specific row it breaks.
row("P01", [[woman("carla")]], "deny", {}, "adult of the opposite sex alone");
row("P02", [[woman("carla"), wife]], "allow", { spouse: "wife" }, "woman with the driver's recorded wife");
row("P03", [[woman("carla"), woman("eva", 29)]], "allow", {}, "two adult women aboard together");
row("P03-stops", [[woman("carla")], [woman("eva", 29)]], "deny", {}, "two women at separate stops: a lone segment in either order");
row("P04-boy", [[boy("leo", 14)]], "deny", {}, "one unrelated minor alone");
row("P04-girl", [[girl("ana", 14)]], "deny", {}, "one unrelated minor alone, other sex");
row("P05", [[boy("leo", 13), boy("max", 15)]], "allow", {}, "two boys 13 and 15");
row("P06", [[girl("ana", 13), girl("bea", 15)]], "deny", {}, "unrelated girls 13 and 15, including as ride-along");
row("P07", [[girl("ana", 13), girl("bea", 11), girl("cora", 10)]], "allow", {}, "three girls 13, 11, 10");
row("P07-young", [[girl("ana", 10), girl("bea", 11), girl("cora", 12)]], "deny", {}, "girls 10, 11, 12 with nobody 13+");
row("P08", [[boy("leo", 13), girl("ana", 13)]], "allow", {}, "boy 13 and girl 13");
row("P09", [[boy("leo", 13), girl("cora", 10)]], "allow", {}, "boy 13 and girl 10");
row("P10", [[boy("leo", 10), boy("max", 12)]], "deny", {}, "boys 10 and 12 without other support");
row("P11", [[boy("sam", 8), boy("leo", 13)]], "deny", {}, "child 8 beside a youth 13, no adult");
row("P12-man", [[girl("ana", 14), girl("bea", 16), man("omar")]], "allow", {}, "two girls with an unrelated man");
row("P12-young-man", [[girl("ana", 8), girl("bea", 11), man("omar")]], "allow", {}, "two young girls with an unrelated man");
row("P12-wife", [[girl("ana", 14), girl("bea", 16), wife]], "allow", { spouse: "wife" }, "two girls with the driver's wife");
row("P12-woman", [[girl("ana", 14), girl("cora", 10), woman("carla")]], "allow", {}, "two girls and a woman supported by a girl 13+");
row("P13", [[girl("mia", 13), girl("lily", 10)]], "allow", { ownChildren: ["mia"] }, "recorded own daughter 13 plus unrelated girl 10");
row("P13-own-8", [[girl("mia", 8), girl("lily", 10)]], "deny", { ownChildren: ["mia"] }, "own daughter 8 supervises nobody");
row("P13-own-10", [[girl("mia", 10), girl("lily", 11)]], "deny", { ownChildren: ["mia"] }, "own daughter 10 supervises nobody");
row("P13-15", [[girl("mia", 15), girl("ivy", 15)]], "allow", { ownChildren: ["mia"] }, "own daughter 15 plus unrelated girl 15");
row("P14-son", [[boy("noah", 13), woman("carla")]], "allow", { ownChildren: ["noah"] }, "own son 13 with an unrelated woman");
row("P14-daughter", [[girl("mia", 13), woman("carla")]], "allow", { ownChildren: ["mia"] }, "own daughter 13 with an unrelated woman");
row("P14-12", [[boy("noah", 12), woman("carla")]], "deny", { ownChildren: ["noah"] }, "own child 12 does not accompany the woman");
row("P15", [[woman("carla"), boy("tomas", 13)]], "allow", { parents: [["carla", "tomas"]] }, "woman and her own child 13");
row("P15-12", [[woman("carla"), boy("tomas", 12)]], "deny", { parents: [["carla", "tomas"]] }, "woman and her own child 12");
row("P16", [[woman("carla"), girl("ana", 13)]], "allow", {}, "woman and unrelated minor 13");
row("P16-12", [[woman("carla"), boy("max", 12)]], "deny", {}, "minor 12 denies the woman though she supports the minor");
row("P17", [[boy("leo", 13), girl("ana", 13), boy("sam", 10)]], "allow", {}, "boy 13, girl 13, boy 10");
row("P18", [[girl("mia", 10)]], "allow", { ownChildren: ["mia"] }, "own child as rider is accompanied by her parent");
row("P18-only", [[girl("mia", 6), boy("noah", 9)]], "allow", { ownChildren: ["mia", "noah"] }, "own children only");
row("P19-man", [[man("omar")]], "allow", {}, "adult of the driver's sex");
row("P19-wife", [[wife]], "allow", { spouse: "wife" }, "the driver's recorded adult spouse alone");
row("P20", [[woman("carla"), girl("bea", 10), girl("cora", 11)]], "deny", {}, "woman plus girls 10 and 11: composition never waives adult accompaniment");
row("A1-son12", [[woman("carla"), boy("tomas", 12)]], "deny", {}, "a woman with only a child under 13");

test("P18-block own child with a block still denies", () => {
  // what_bug_this_catches: the own-child branch short-circuiting the independent block dimension.
  expectEvery(runRow(DANIEL, [[girl("mia", 10)]], { ownChildren: ["mia"], blocks: [["daniel", "mia"]] }), "deny");
});

test("successor-2 table runs every variant for both drivers", () => {
  // what_bug_this_catches: a generator that silently produces one variant per row.
  const variants = runDanielAndGrace([[girl("ana", 13), girl("bea", 11), girl("cora", 10)]]);
  // 2^3 labellings x 1 order x 2 legs x 2 drivers.
  assert.equal(variants.length, 32);
  const separate = runDanielAndGrace([[woman("carla")], [woman("eva", 29)]]);
  // 2^2 labellings x 2 orders x 2 legs x 2 drivers.
  assert.equal(separate.length, 32);
});

// Unknown or ineligible: held for leaders, never inferred; a known denial stays a denial (A5).
row("A5-sex-unknown", [[{ id: "pat", sex: null, age: 30 }]], "missing_fact", {}, "rider sex unknown");
row("A5-age-unknown", [[woman("carla"), { id: "kim", sex: "female", age: null }]], "missing_fact", {}, "support age unknown");
row("A5-known-deny-kept", [[boy("sam", 7), { id: "kit", sex: null, age: 13 }]], "deny", {}, "under 9 without an adult stays denied beside an unknown");
row("A5-household", [[{ id: "ava", sex: "female", age: 12, household: true }]], "missing_fact", {}, "household minor without a parent record");
row("D13-surname", [[{ id: "mia-daniels", sex: "female", age: 12, household: false }]], "deny", {}, "same surname, no link, outside the household is unrelated");
row("D13-step", [[{ id: "step", sex: "male", age: 10 }, { id: "step-sib", sex: "female", age: 11 }]], "deny", {}, "step-children without a recorded link are unrelated");
row("D13-grandparent", [[man("grandpa", 70), girl("grandchild", 8)]], "allow", {}, "an unrelated adult aboard supports a child under 9");

function driverCase(name: string, driver: typeof DANIEL, expected: Decision, what: string): void {
  test(`${name} ${what}`, () => {
    // what_bug_this_catches: driver eligibility read from a ward toggle, guessed, or ignored.
    expectEvery(runRow(driver, [[man("omar")]]), expected);
  });
}
driverCase("A5-driver-17", { ...DANIEL, birthDate: "2009-05-01" }, "deny", "driver aged 17");
driverCase("G1-driver-18-today", { ...DANIEL, birthDate: birthdayOn(18) }, "allow", "driver turns 18 on the Sunday");
driverCase("A5-licence-no", { ...DANIEL, licenseAttested: false }, "deny", "licence not attested");
driverCase("A5-licence-unknown", { ...DANIEL, licenseAttested: null }, "missing_fact", "licence attestation unknown");
driverCase("A5-missionary", { ...DANIEL, fullTimeMissionary: true }, "deny", "full-time missionary never drives");
driverCase("A5-missionary-unknown", { ...DANIEL, fullTimeMissionary: null }, "missing_fact", "missionary status unknown");
driverCase("A5-driver-age-unknown", { ...DANIEL, birthDate: null }, "missing_fact", "driver age unknown");

test("G1 ages are judged on the Sunday and recomputed when the date moves", () => {
  // what_bug_this_catches: ages computed from today, a stored age, or the request date.
  const turning13: Spec = { id: "leo", sex: "male", age: 13, birthDate: birthdayOn(13) };
  const turning9: Spec = { id: "sam", sex: "male", age: 9, birthDate: birthdayOn(9) };
  expectEvery(runRow(DANIEL, [[turning13, girl("cora", 10)]]), "allow");
  expectEvery(runRow(DANIEL, [[turning9, boy("leo", 13)]]), "allow");
  const saturday = "2026-10-10";
  expectEvery(runRow(DANIEL, [[turning13, girl("cora", 10)]], {}, { occurrenceDate: saturday }), "deny");
  expectEvery(runRow(DANIEL, [[turning9, boy("leo", 13)]], {}, { occurrenceDate: saturday }), "deny");
});

test("G1 own-child rights end on the 18th birthday, judged on the Sunday", () => {
  // what_bug_this_catches: a parent link treated as permanent, or ending a day early or late.
  const mia: Spec = { id: "mia", sex: "female", age: 18, birthDate: birthdayOn(18) };
  expectEvery(runRow(DANIEL, [[mia]], { ownChildren: ["mia"] }), "deny");
  expectEvery(runRow(DANIEL, [[mia]], { ownChildren: ["mia"] }, { occurrenceDate: "2026-10-10" }), "allow");
  expectEvery(runRow(DANIEL, [[mia, boy("noah", 13)]], { ownChildren: ["mia"] }), "allow");
});

test("G2 a supporter who does not board or is dropped first re-checks every later segment", () => {
  // what_bug_this_catches: validating the planned route only, not the route as actually driven.
  const groups = [[woman("carla"), woman("eva", 29)]];
  for (const direction of ["outbound", "return"] as const) {
    const route = legRoute(groups, direction);
    const ctx = context(DANIEL);
    assert.equal(evaluateRoute(route, ctx).overall, "allow");
    assert.equal(evaluateRoute(withoutPerson(route, "eva"), ctx).overall, "deny");
  }
  const supported = legRoute([[girl("ana", 13), girl("bea", 11), girl("cora", 10)]], "outbound");
  assert.equal(evaluateRoute(withoutPerson(supported, "ana"), context(DANIEL)).overall, "deny");
  const mixed = legRoute([[woman("carla")], [woman("eva", 29)]], "return");
  // Carla and Eva board together at the venue; Eva dropped first leaves Carla alone.
  const together = { ...mixed, stops: [{ stopId: "drop-eva", board: [], alight: ["eva"] }, { stopId: "drop-carla", board: [], alight: ["carla"] }] };
  const result = evaluateRoute(together, context(DANIEL));
  assert.equal(result.overall, "deny");
  assert.equal(result.firstNonAllowing, 1);
  const outbound = legRoute([[woman("carla"), woman("eva", 29)]], "outbound");
  const early = alightEarlier({ ...outbound, stops: [outbound.stops[0]!, { stopId: "midway", board: [], alight: [] }, outbound.stops[1]!] }, "eva", "midway");
  assert.equal(evaluateRoute(early, context(DANIEL)).overall, "deny");
});

test("capacity and block deny an otherwise allowing row", () => {
  // what_bug_this_catches: accompaniment passing being treated as a complete check.
  const pair = [[boy("leo", 13), boy("max", 15)]];
  expectEvery(runRow(DANIEL, pair, { blocks: [["leo", "max"]] }), "deny");
  expectEvery(runRow(DANIEL, pair, { blocks: [["daniel", "max"]] }), "deny");
  const twoSeats = { ...context(DANIEL).vehicle, declaredSeats: 2 };
  expectEvery(runRow(DANIEL, pair, {}, { vehicle: twoSeats }), "deny");
  const unknownSeats = { ...context(DANIEL).vehicle, declaredSeats: null };
  expectEvery(runRow(DANIEL, pair, {}, { vehicle: unknownSeats }), "missing_fact");
});

test("BL-029.A1 seats are counted after the driver and named ride-alongs", () => {
  // what_bug_this_catches: counting the driver or a ride-along as a free seat, or double-using one.
  const fiveSeats = { ...context(DANIEL).vehicle, declaredSeats: 5 };
  const ctx = context(DANIEL, { spouse: "wife" }, { vehicle: fiveSeats });
  const wifeAlong: Spec = { ...wife, role: "ride_along" };
  const manRoute = legRoute([[wifeAlong, { ...man("omar"), role: "rider" }]], "outbound");
  assert.equal(evaluateRoute(manRoute, ctx).overall, "allow");
  const party = [woman("rosa", 38), girl("ana", 13), boy("leo", 14), boy("max", 16)].map((spec) => ({ ...spec, role: "rider" as const }));
  const partyRoute = legRoute([[wifeAlong, ...party]], "outbound");
  const decision = evaluateRoute(partyRoute, ctx);
  assert.equal(decision.overall, "deny");
  assert.deepEqual(decision.segments[1]?.decision.dimensions.capacity, { decision: "deny", reasons: ["no_seat"] });
  assert.equal(decision.segments[1]?.decision.dimensions.accompaniment.decision, "allow");
});

test("restraints and equipment are separate requirements", () => {
  // what_bug_this_catches: a booster accepted for an infant, undeclared positions defaulting to two,
  // or rider equipment not consuming a position.
  const base = context(DANIEL, { parents: [["rosa", "baby"], ["rosa", "kid"]] });
  const people = (restraint: { kind: "infant_seat" | "booster_seat"; suppliedBy: "rider" | "vehicle" }) => ({
    initialAboard: [],
    stops: [
      { stopId: "pickup", board: ["rosa", "baby"], alight: [] },
      { stopId: "venue", board: [], alight: ["rosa", "baby"] },
    ],
    occupants: {
      rosa: { id: "rosa", sex: "female" as const, birthDate: "1988-01-01", role: "rider" as const, inDriverHousehold: false, restraint: null, seatOccupyingEquipment: 0, travelNeeds: [] },
      baby: { id: "baby", sex: "male" as const, birthDate: "2026-02-01", role: "rider" as const, inDriverHousehold: false, restraint, seatOccupyingEquipment: 0, travelNeeds: [] },
    },
  });
  const boosterOnly = { ...base.vehicle, restraintPositions: [{ positionId: "rear-left", fits: ["booster_seat" as const] }] };
  const infantOk = { ...base.vehicle, restraintPositions: [{ positionId: "rear-left", fits: ["infant_seat" as const, "convertible_seat" as const] }] };
  const decide = (route: ReturnType<typeof people>, vehicle: typeof boosterOnly | typeof infantOk | null) =>
    evaluateRoute(route, { ...base, vehicle: vehicle === null ? { ...base.vehicle, restraintPositions: null } : vehicle }).segments[1]!.decision.dimensions.restraints;
  assert.equal(decide(people({ kind: "infant_seat", suppliedBy: "rider" }), boosterOnly).decision, "deny");
  assert.equal(decide(people({ kind: "infant_seat", suppliedBy: "rider" }), infantOk).decision, "allow");
  assert.deepEqual(decide(people({ kind: "infant_seat", suppliedBy: "rider" }), null), { decision: "deny", reasons: ["restraint_positions_undeclared"] });
  assert.deepEqual(decide(people({ kind: "infant_seat", suppliedBy: "vehicle" }), infantOk), { decision: "deny", reasons: ["vehicle_restraint_not_provided"] });
  assert.equal(decide(people({ kind: "infant_seat", suppliedBy: "vehicle" }), { ...infantOk, providedRestraints: ["infant_seat"] }).decision, "allow");
  // Equipment consumes a position: 3 seats - driver - 1 equipment leaves 1 for two riders.
  const equipped = people({ kind: "infant_seat", suppliedBy: "rider" });
  const withEquipment = { ...equipped, occupants: { ...equipped.occupants, rosa: { ...equipped.occupants.rosa, seatOccupyingEquipment: 1 } } };
  const threeSeats = { ...infantOk, declaredSeats: 3 };
  assert.equal(evaluateRoute(withEquipment, { ...base, vehicle: threeSeats }).segments[1]!.decision.dimensions.capacity.decision, "deny");
  assert.equal(evaluateRoute(equipped, { ...base, vehicle: threeSeats }).segments[1]!.decision.dimensions.capacity.decision, "allow");
});

test("declared travel needs are hard and an unrepresentable one stays with a leader", () => {
  // what_bug_this_catches: a travel need traded for a lower cost or assumed compatible.
  const route = (representable: boolean) => ({
    ...legRoute([[man("omar")]], "outbound"),
    occupants: { omar: { id: "omar", sex: "male" as const, birthDate: "1985-01-01", role: "rider" as const, inDriverHousehold: false, restraint: null, seatOccupyingEquipment: 0, travelNeeds: [{ code: "front_seat", representable }] } },
  });
  const vehicle = context(DANIEL).vehicle;
  const decide = (representable: boolean, supported: readonly string[] | null) =>
    evaluateRoute(route(representable), context(DANIEL, {}, { vehicle: { ...vehicle, supportedNeeds: supported } })).overall;
  assert.equal(decide(true, ["front_seat"]), "allow");
  assert.equal(decide(true, []), "deny");
  assert.equal(decide(true, null), "missing_fact");
  assert.equal(decide(false, ["front_seat"]), "missing_fact");
});

test("an unaccepted, tampered or superseded policy version never allows", () => {
  // what_bug_this_catches: evaluating against an unaccepted or edited rule set.
  const routeRow = [[man("omar")]];
  expectEvery(runRow(DANIEL, routeRow, {}, { policy: acceptedPolicy(POLICY_V2, null) }), "missing_fact");
  expectEvery(runRow(DANIEL, routeRow, {}, { policy: null }), "missing_fact");
  const tampered = { ...acceptedPolicy(POLICY_V2, { actor: "roy-site-admin", acceptedAt: "2026-10-09T20:00:00Z" }), content: { ...POLICY_V2, missionary_driving: true } };
  expectEvery(runRow(DANIEL, routeRow, {}, { policy: tampered }), "deny");
  expectEvery(runRow(DANIEL, routeRow, {}, { policy: acceptedPolicy(POLICY_V1, { actor: "roy-site-admin", acceptedAt: "2026-10-01T20:00:00Z" }) }), "deny");
  assert.equal(POLICY_V2.minimum_driver_age, 18);
  assert.equal(POLICY_V2.missionary_driving, false);
});

test("direction, time window, availability and membership are independent hard checks", () => {
  // what_bug_this_catches: a passing occupant set hiding a wrong-direction or unavailable driver.
  const routeRow = [[man("omar")]];
  const conditions = context(DANIEL).conditions;
  expectEvery(runRow(DANIEL, routeRow, {}, { conditions: { ...conditions, directionMatches: false } }), "deny");
  expectEvery(runRow(DANIEL, routeRow, {}, { conditions: { ...conditions, withinTimeWindow: null } }), "missing_fact");
  expectEvery(runRow(DANIEL, routeRow, {}, { conditions: { ...conditions, vehicleAvailable: false } }), "deny");
  expectEvery(runRow(DANIEL, routeRow, {}, { conditions: { ...conditions, membershipActive: null } }), "missing_fact");
  expectEvery(runRow(DANIEL, routeRow, {}, { conditions: { ...conditions, requiredFacts: [{ name: "pickup_confirmed", known: false }] } }), "missing_fact");
});

test("Grace's swapped cases from BL-028.A4 are the mirrors, checked explicitly", () => {
  // what_bug_this_catches: a mirror helper that silently fails to swap and passes Daniel twice.
  const grace = (groups: Spec[][], links: Links = {}) => runRow(GRACE, groups, links);
  expectEvery(grace([[man("omar")]]), "deny");
  expectEvery(grace([[man("husband")]], { spouse: "husband" }), "allow");
  expectEvery(grace([[man("omar"), girl("ana", 13)]]), "allow");
  expectEvery(grace([[man("omar"), boy("sam", 12)]]), "deny");
  expectEvery(grace([[boy("leo", 13), boy("max", 15)]]), "deny");
  expectEvery(grace([[boy("leo", 13), boy("sam", 11), boy("tim", 10)]]), "allow");
  expectEvery(grace([[girl("ana", 13), boy("sam", 10)]]), "allow");
  expectEvery(grace([[girl("ana", 10), girl("bea", 12)]]), "deny");
  expectEvery(grace([[boy("sam", 7), girl("ana", 13)]]), "deny");
  expectEvery(grace([[girl("ana", 13), boy("leo", 13), girl("cora", 10)]]), "allow");
  expectEvery(grace([[boy("son", 13), boy("tim", 10)]], { ownChildren: ["son"] }), "allow");
  expectEvery(grace([[boy("son", 10), boy("tim", 10)]], { ownChildren: ["son"] }), "deny");
});

test("the fixture date is the BL-028 Sunday", () => {
  assert.equal(SUNDAY, "2026-10-11");
});

test("a ride-along from the driver's home rides the stretch before the first pickup", () => {
  // what_bug_this_catches: treating a ride-along as present only where the case table lists them,
  // missing the real lone stretch from the driver's home to the first pickup.
  const occupants = {
    carla: { id: "carla", sex: "female" as const, birthDate: "1992-02-02", role: "ride_along" as const, inDriverHousehold: false, restraint: null, seatOccupyingEquipment: 0, travelNeeds: [] },
    eva: { id: "eva", sex: "female" as const, birthDate: "1997-03-03", role: "rider" as const, inDriverHousehold: false, restraint: null, seatOccupyingEquipment: 0, travelNeeds: [] },
  };
  const fromHome = {
    initialAboard: ["carla"],
    stops: [
      { stopId: "pickup-eva", board: ["eva"], alight: [] },
      { stopId: "venue", board: [], alight: ["carla", "eva"] },
    ],
    occupants,
  };
  const decision = evaluateRoute(fromHome, context(DANIEL));
  assert.equal(decision.overall, "deny");
  assert.equal(decision.firstNonAllowing, 0);
  assert.equal(decision.segments[1]?.decision.overall, "allow");
});

row("R2-1-twelves", [[boy("leo", 12), boy("max", 12)]], "deny", {}, "two 12-year-olds of the driver's sex still need someone 13+");
row("R2-1-mixed-twelves", [[boy("leo", 12), girl("ana", 12), boy("max", 12)]], "deny", {}, "a mixed group of 12-year-olds still needs someone 13+");

test("an unknown supporter leaves the supported occupant's own finding missing, not allowed", () => {
  // what_bug_this_catches: three-valued logic collapsing an unknown to allow, hidden in the overall
  // result by the unknown person's own missing finding.
  const route = legRoute([[woman("carla"), { id: "kim", sex: "female", age: null }]], "outbound");
  const segment = evaluateRoute(route, context(DANIEL)).segments[1]!.decision;
  const carla = segment.occupants.find((finding) => finding.id === "carla");
  assert.deepEqual(carla, { id: "carla", decision: "missing_fact", reason: "opposite_sex_adult_support_unknown" });
  const minorRoute = legRoute([[girl("ana", 10), { id: "kit", sex: null, age: 14 }]], "outbound");
  const minor = evaluateRoute(minorRoute, context(DANIEL)).segments[1]!.decision.occupants.find((finding) => finding.id === "ana");
  assert.deepEqual(minor, { id: "ana", decision: "missing_fact", reason: "minor_support_unknown" });
});

test("RV-3 a known sex with an unknown age is a known denial when every possible age is refused", () => {
  // what_bug_this_catches: a woman of unknown age alone with Daniel sent to leaders as a fact to fix
  // although no age could make that segment legal (review RV0140 F6, probe RV-3); and the opposite
  // slip, an unknown age turned into a denial or an allow where the age decides it.
  const kim: Spec = { id: "kim", sex: "female", age: null };
  const finding = (groups: Spec[][], driver = DANIEL) =>
    evaluateRoute(legRoute(groups, "outbound"), context(driver)).segments[1]!.decision.occupants.find((entry) => entry.id === "kim");
  const alone = evaluateRoute(legRoute([[kim]], "outbound"), context(DANIEL));
  assert.equal(alone.overall, "deny");
  assert.deepEqual(finding([[kim]]), { id: "kim", decision: "deny", reason: "refused_at_every_age" });
  // With Grace, an adult woman alone is allowed but a girl alone is not: the age decides.
  assert.deepEqual(finding([[kim]], GRACE), { id: "kim", decision: "missing_fact", reason: "occupant_age_or_sex_unknown" });
  // With a 14-year-old girl and Daniel: allowed as an adult (13+ support), refused as a girl 13-17.
  assert.deepEqual(finding([[kim, girl("ana", 14)]]), { id: "kim", decision: "missing_fact", reason: "occupant_age_or_sex_unknown" });
  // With another adult woman aboard every age is allowed, yet an unknown own age never allows.
  assert.deepEqual(finding([[kim, woman("carla")]]), { id: "kim", decision: "missing_fact", reason: "occupant_age_or_sex_unknown" });
});
