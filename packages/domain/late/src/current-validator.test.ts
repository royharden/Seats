import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizeCurrentPurpose } from "../../auth/src/current-purpose.ts";
import { acceptedPolicy, POLICY_V2 } from "../../../policy/src/version.ts";
import type { Occupant, Sex } from "../../../policy/src/types.ts";
import { createCurrentLateValidator, type CurrentLateValidatorDependencies, type QualifiedLateOwnOfferFacts } from "./current-validator.ts";
import { withConfirmedLateTransaction, type CurrentLateOffer } from "./postgres.ts";
import { ids, scope, before, scriptedDb } from "./postgres.fixture.ts";

// Fake qualified source ports are explicitly NOT evidence of a real own-offer
// capability, SupplyPorts, source reader, PostgreSQL or runtime. Actual shared
// grant/recheck + transaction bridge and the policy evaluator execute here.
const target = "synthetic-target";
const supporter = "synthetic-supporter";
function person(id: string, sex: Sex): Occupant {
  return { id, sex, birthDate: "1990-01-01", role: "rider", inDriverHousehold: false,
    householdMembership: { householdId: null, sourceRevision: "synthetic-household-revision" },
    restraint: null, seatOccupyingEquipment: 0, travelNeeds: [] };
}
function timing(assignmentId: string) {
  return { assignmentId, stopPosition: 0, departureAt: "2026-10-15T17:00:00Z",
    pickupOffsetMinutes: 5, dropoffOffsetMinutes: 20, readyFromAt: "2026-10-15T17:04:00Z",
    readyUntilAt: "2026-10-15T17:06:00Z", promisedLegEndAt: "2026-10-15T17:20:00Z",
    timeZone: "America/New_York", factId: "synthetic-timing", sourceRevision: 1,
    matrixRevision: "matrix-1", matrixDigest: "a".repeat(64), effectiveConfigRevision: "b".repeat(64),
    policyRevision: "policy-2", policySourceRef: "synthetic-policy-config", qualification: "synthetic-fixture" as const,
    projectionRevision: "c".repeat(64) };
}
function fixture(driverSex: Sex = "male") {
  const sql = scriptedDb();
  const offer: CurrentLateOffer = { offerId: ids.offer, requestId: ids.request, direction: "outbound",
    supplyOfferId: ids.supply, driverId: ids.actor, vehicleId: ids.vehicle, occurrenceRevision: 4,
    inputVersion: 7, progressVersion: 2, pickupWindow: "13:00–13:10", offerVersion: 3, promptRevision: 9 };
  const existing = { requestId: ids.otherRequest, direction: "outbound" as const, driverId: ids.actor,
    personIds: [supporter], pickupWindow: "unchanged", timing: timing("existing-assignment") };
  const facts: QualifiedLateOwnOfferFacts = { binding: { ...offer }, observedAt: before,
    validUntil: "2026-10-15T17:30:00Z", insertion: {
      target: { requestId: ids.request, direction: "outbound", personIds: [target], intent: "required", state: "late_pending" },
      progress: { knowledge: "known", origin: "remaining", onboardPersonIds: [supporter],
        observedAt: before, validUntil: "2026-10-15T17:30:00Z" },
      context: { occurrenceDate: "2026-10-15", policy: acceptedPolicy(POLICY_V2, { actor: "synthetic-operator", acceptedAt: before }),
        relationships: { guardianLinks: [], spouses: [], blocks: [] } },
      sourceOffer: { offerId: `${ids.supply}:outbound`, direction: "outbound", origin: { placeId: "synthetic-remaining", revision: 1 },
        departureBucket: "synthetic-current-bucket", rideAlongs: [], householdId: "driver-household",
        driver: { id: ids.actor, sex: driverSex, birthDate: "1980-01-01", licenseAttested: true, fullTimeMissionary: false },
        vehicle: { vehicleId: ids.vehicle, declaredSeats: 3, restraintPositions: [], providedRestraints: [], supportedNeeds: [] },
        conditions: { directionMatches: true, withinTimeWindow: true, driverAvailable: true, vehicleAvailable: true,
          membershipActive: true, requiredFacts: [{ name: "synthetic-current-source", known: true }] } },
      route: { initialAboard: [supporter], occupants: { [supporter]: person(supporter, driverSex),
        [target]: person(target, driverSex === "male" ? "female" : "male") },
        stops: [{ stopId: "current-pickup", board: [target], alight: [] },
          { stopId: "venue", board: [], alight: [supporter, target] }] },
      currentPromises: [existing], proposedPromises: [structuredClone(existing),
        { requestId: ids.request, direction: "outbound", driverId: ids.actor, personIds: [target],
          pickupWindow: offer.pickupWindow, timing: timing("inserted-assignment") }] } };
  let reads = 0;
  const deps: CurrentLateValidatorDependencies = {
    async currentPurpose(tx) {
      const authorized = await authorizeCurrentPurpose(tx, { userId: ids.actor, sessionId: ids.session }, { ...scope, purpose: "offer-own" });
      return authorized.ok ? authorized.grant : null;
    },
    source: { async read() { reads++; return facts; }, async recheck() { return true; } },
  };
  const run = () => withConfirmedLateTransaction(sql.pool, db => createCurrentLateValidator(deps).check(db, scope, ids.actor, offer));
  return { sql, facts, offer, deps, run, reads: () => reads };
}

// what_bug_this_catches: a typed prior allow cannot substitute for policy on
// actual remaining segments, including the stretch after a supporting adult exits.
for (const sex of ["male", "female"] as const) {
  test(`current late validator evaluates actual remaining occupants (${sex} driver)`, async () => {
    const f = fixture(sex);
    assert.deepEqual(await f.run(), { mayAcceptOwnInsertion: true, routeVerdict: "allow", announcedUnchanged: true });
    f.facts.insertion!.route.stops = [
      { stopId: "current-pickup", board: [target], alight: [supporter] },
      { stopId: "venue", board: [], alight: [target] },
    ];
    assert.deepEqual(await f.run(), { mayAcceptOwnInsertion: true, routeVerdict: "deny", announcedUnchanged: true });
  });
}
for (const cause of ["capacity", "block", "unknown-age", "missing-policy"] as const) {
  test(`current late validator independently handles ${cause}`, async () => {
    const f = fixture(), route = f.facts.insertion!;
    if (cause === "capacity") route.sourceOffer.vehicle.declaredSeats = 2;
    if (cause === "block") route.context.relationships.blocks = [{ aId: ids.actor, bId: target }];
    if (cause === "unknown-age") route.route.occupants[target]!.birthDate = null;
    if (cause === "missing-policy") route.context.policy = null;
    assert.equal((await f.run()).routeVerdict, cause === "capacity" || cause === "block" ? "deny" : "missing_fact");
  });
}

// what_bug_this_catches: source DTOs with stale/foreign scope, unknown progress,
// lost party members or a moved existing promise must never authorize insertion.
for (const cause of ["stale-input", "wrong-leg", "wrong-driver", "unknown-progress", "morning-origin", "onboard-mismatch",
  "missing-party-member", "missing-target-stop", "unpromised-rider", "moved-window", "changed-end", "malformed-timing"] as const) {
  test(`current late validator holds ${cause}`, async () => {
    const f = fixture(), r = f.facts.insertion!;
    if (cause === "stale-input") (f.facts.binding as CurrentLateOffer).inputVersion++;
    if (cause === "wrong-leg") r.target.direction = "return";
    if (cause === "wrong-driver") r.sourceOffer.driver.id = ids.otherRequest;
    if (cause === "unknown-progress") r.progress.knowledge = "unknown";
    if (cause === "morning-origin") r.progress.origin = "morning";
    if (cause === "onboard-mismatch") r.progress.onboardPersonIds = [];
    if (cause === "missing-party-member") r.target.personIds = [target, "missing-party-member"];
    if (cause === "missing-target-stop") { r.route.stops[0]!.board = []; r.route.stops[1]!.alight = [supporter]; }
    if (cause === "unpromised-rider") { r.route.initialAboard = [supporter, "extra"]; r.progress.onboardPersonIds = [...r.route.initialAboard];
      r.route.occupants = { ...r.route.occupants, extra: person("extra", "male") }; r.route.stops[1]!.alight = [supporter, target, "extra"]; }
    if (cause === "moved-window") r.proposedPromises[0]!.timing.readyFromAt = "2026-10-15T17:03:00Z";
    if (cause === "changed-end") r.proposedPromises[0]!.timing.promisedLegEndAt = "2026-10-15T17:21:00Z";
    if (cause === "malformed-timing") r.proposedPromises[1]!.timing.readyUntilAt = "unverified";
    const result = await f.run();
    assert.equal(result.routeVerdict, "missing_fact");
    assert.equal(result.announcedUnchanged, false);
  });
}

// what_bug_this_catches: neither a serialized/private grant nor an unrelated
// genuine same-Tx purpose can qualify the privileged own-offer source read.
for (const kind of ["copy", "other-purpose", "revoked", "missing-source", "reader-denial", "final-expiry"] as const) {
  test(`current late validator refuses ${kind} authority/source`, async () => {
    const f = fixture(), original = f.deps.currentPurpose;
    if (kind === "copy") f.deps.currentPurpose = async (...args) => JSON.parse(JSON.stringify(await original(...args)));
    if (kind === "other-purpose") f.deps.currentPurpose = async tx => {
      const a = await authorizeCurrentPurpose(tx, { userId: ids.actor, sessionId: ids.session }, { ...scope, purpose: "calendar-read" });
      return a.ok ? a.grant : null;
    };
    if (kind === "revoked") f.sql.state.sourceCurrent = false;
    if (kind === "missing-source") f.deps.source = undefined;
    if (kind === "reader-denial") f.deps.source!.recheck = async () => false;
    if (kind === "final-expiry") f.deps.source!.recheck = async () => { f.sql.state.clocks = [f.facts.validUntil]; return true; };
    assert.equal((await f.run()).mayAcceptOwnInsertion, false);
    if (["copy", "other-purpose", "revoked", "missing-source"].includes(kind)) assert.equal(f.reads(), 0);
  });
}

test("qualified own replay/loser context never fabricates an insertable route", async () => {
  const f = fixture(); f.facts.insertion = null;
  assert.deepEqual(await f.run(), { mayAcceptOwnInsertion: true, routeVerdict: "missing_fact", announcedUnchanged: false });
});

test("current household membership is derived for the actual driver instead of a stale relative boolean", async () => {
  const f = fixture(), rider = f.facts.insertion!.route.occupants[target]!;
  rider.birthDate = "2014-01-01";
  rider.inDriverHousehold = false;
  rider.householdMembership = { householdId: "driver-household", sourceRevision: "actual-source-revision" };
  assert.equal((await f.run()).routeVerdict, "missing_fact", "household minor needs the current recorded parent link");
});

test("an unbooked person cannot be relabelled as a ride-along to support the remaining route", async () => {
  const f = fixture(), r = f.facts.insertion!;
  r.sourceOffer.vehicle.declaredSeats = 4;
  r.route.initialAboard = [supporter, "unbooked"];
  r.progress.onboardPersonIds = [...r.route.initialAboard];
  r.route.occupants = { ...r.route.occupants, unbooked: { ...person("unbooked", "male"), role: "ride_along" } };
  r.route.stops[1]!.alight = [supporter, target, "unbooked"];
  assert.equal((await f.run()).routeVerdict, "missing_fact", "only actually named current offer ride-alongs may supply support");
});

test("an actually named current ride-along supplies support with its source facts", async () => {
  const f = fixture(), r = f.facts.insertion!;
  const named = { ...person("named", "male"), role: "ride_along" as const };
  r.sourceOffer.rideAlongs = [named];
  r.currentPromises = [];
  r.proposedPromises = [r.proposedPromises[1]!];
  r.progress.onboardPersonIds = ["named"];
  r.route.initialAboard = ["named"];
  r.route.occupants = { named, [target]: r.route.occupants[target]! };
  r.route.stops[1]!.alight = ["named", target];
  assert.deepEqual(await f.run(), { mayAcceptOwnInsertion: true, routeVerdict: "allow", announcedUnchanged: true });
});

test("late source capture cannot acquire a later caller-mutated rider during an awaited recheck", async () => {
  const f = fixture();
  f.deps.source!.recheck = async () => {
    await Promise.resolve();
    f.facts.insertion!.route.occupants[target]!.sex = null;
    return true;
  };
  assert.equal((await f.run()).routeVerdict, "allow", "snapshot is the qualified tuple returned before the await");
});

// what_bug_this_catches: global rider membership plus per-segment capacity can
// allow one indivisible party to be shuttled in smaller groups. Each party must
// share one boarding/alighting interval, including the already-driven boundary.
function partyFixture(direction: "outbound" | "return", kind: "target" | "existing" = "target") {
  const f = fixture(), r = f.facts.insertion!;
  const members = ["party-a", "party-b", "party-c", "party-d"];
  f.offer.direction = direction;
  (f.facts.binding as CurrentLateOffer).direction = direction;
  r.target.direction = direction;
  r.sourceOffer.direction = direction;
  r.sourceOffer.offerId = `${ids.supply}:${direction}`;
  r.currentPromises = kind === "existing" ? [{ ...r.currentPromises[0]!, direction, personIds: members }] : [];
  const added = { ...r.proposedPromises[1]!, direction, personIds: kind === "target" ? members : [target] };
  r.proposedPromises = [...structuredClone(r.currentPromises), added];
  r.target.personIds = added.personIds;
  r.progress.onboardPersonIds = [];
  r.route.initialAboard = [];
  r.route.occupants = Object.fromEntries([...members, ...(kind === "existing" ? [target] : [])]
    .map(id => [id, person(id, "male")]));
  return { ...f, members };
}

for (const direction of ["outbound", "return"] as const) {
  for (const kind of ["target", "existing"] as const) {
    test(`current late validator holds a shuttled ${kind} party (${direction})`, async () => {
      const f = partyFixture(direction, kind), r = f.facts.insertion!;
      r.route.stops = [
        { stopId: "pickup-first-half", board: f.members.slice(0, 2), alight: [] },
        { stopId: "swap-halves", board: f.members.slice(2), alight: f.members.slice(0, 2) },
        { stopId: "drop-second-half", board: [], alight: f.members.slice(2) },
        ...(kind === "existing" ? [
          { stopId: "target-pickup", board: [target], alight: [] },
          { stopId: "target-drop", board: [], alight: [target] },
        ] : []),
      ];
      assert.deepEqual(await f.run(), { mayAcceptOwnInsertion: true, routeVerdict: "missing_fact", announcedUnchanged: false });
    });
  }

  for (const split of ["partial-onboard", "staggered-pickup", "staggered-drop", "repeat-trip", "no-travel"] as const) {
    test(`current late validator holds ${split} party intervals (${direction})`, async () => {
      const f = partyFixture(direction), r = f.facts.insertion!;
      r.sourceOffer.vehicle.declaredSeats = 5;
      r.route.stops = [
        { stopId: "pickup", board: f.members, alight: [] },
        { stopId: "drop", board: [], alight: f.members },
      ];
      if (split === "partial-onboard") {
        r.progress.onboardPersonIds = f.members.slice(0, 2);
        r.route.initialAboard = [...r.progress.onboardPersonIds];
        r.route.stops[0]!.board = f.members.slice(2);
      }
      if (split === "staggered-pickup") r.route.stops = [
        { stopId: "first-pickup", board: f.members.slice(0, 2), alight: [] },
        { stopId: "second-pickup", board: f.members.slice(2), alight: [] },
        r.route.stops[1]!,
      ];
      if (split === "staggered-drop") r.route.stops = [r.route.stops[0]!,
        { stopId: "first-drop", board: [], alight: f.members.slice(0, 2) },
        { stopId: "second-drop", board: [], alight: f.members.slice(2) },
      ];
      if (split === "repeat-trip") r.route.stops = [...r.route.stops,
        { stopId: "second-pickup", board: f.members, alight: [] },
        { stopId: "second-drop", board: [], alight: f.members },
      ];
      if (split === "no-travel") {
        r.route.stops = [{ stopId: "final", board: f.members, alight: [] }];
      }
      assert.deepEqual(await f.run(), { mayAcceptOwnInsertion: true, routeVerdict: "missing_fact", announcedUnchanged: false });
    });
  }

  for (const kind of ["target", "existing"] as const) for (const onboard of [false, true]) {
    test(`current late validator permits intact ${kind} ${onboard ? "already-onboard" : "newly-boarded"} party (${direction})`, async () => {
      const f = partyFixture(direction, kind), r = f.facts.insertion!;
      r.sourceOffer.vehicle.declaredSeats = 5;
      r.route.initialAboard = onboard ? f.members : [];
      r.progress.onboardPersonIds = [...r.route.initialAboard];
      r.route.stops = [
        ...(onboard ? [] : [{ stopId: "pickup", board: f.members, alight: [] }]),
        { stopId: "drop", board: [], alight: f.members },
        ...(kind === "existing" ? [
          { stopId: "target-pickup", board: [target], alight: [] },
          { stopId: "target-drop", board: [], alight: [target] },
        ] : []),
      ];
      assert.deepEqual(await f.run(), { mayAcceptOwnInsertion: true, routeVerdict: "allow", announcedUnchanged: true });
      r.sourceOffer.vehicle.declaredSeats = 4;
      assert.equal((await f.run()).routeVerdict, "deny", "intact party still requires all four passenger seats");
    });
  }
}
