/** SQL-response recorder tests, NOT PostgreSQL execution or RLS evidence. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { createSqlYesSupplyReader, SUPPLY_ACCEPTED_RECEIPT_SQL, SUPPLY_PEOPLE_SQL, SUPPLY_SNAPSHOT_SQL, type SupplySqlDependencies, type SupplySupplement } from "../src/matching-supply-sql.ts";
import { YES_SUPPLY_SQL, type StoredYes } from "../src/matching-supply.ts";

const T = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const O = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OFFER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const V = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const CHILD1 = "11111111-1111-4111-8111-111111111111";
const CHILD2 = "22222222-2222-4222-8222-222222222222";
const H = "ffffffff-ffff-4fff-8fff-ffffffffffff";
function fixture() {
  const scope = { tenantId: T, occurrenceId: O, inputVersion: "7" };
  const occurrence = { sunday: "2026-10-18", status: "scheduled", revision: 2, input_version: 7, fresh_answers_from: null as string | null, context_tenant: T, isolation: "repeatable read" };
  const stored: StoredYes = { offer_id: OFFER, occurrence_id: O, sunday: occurrence.sunday, driver_person_id: D, vehicle_id: V,
    status: "confirmed", source: "friday_yes", phase: "before_cutoff", channel: "sms", answered_at: "2026-10-16T18:00:00Z", show_phone_on_day: false,
    household_revision: 2, vehicle_revision: 3, start_point: "Sunday origin", earliest_leave: "09:30", legs: ["outbound", "return"], ride_alongs: [CHILD2, CHILD1],
    occupancy: { outbound:{declared_by:D,declared_at:"2026-10-16T18:00:00Z",count:2,person_ids:[CHILD2, CHILD1]}, return:{declared_by:D,declared_at:"2026-10-16T18:00:00Z",count:2,person_ids:[CHILD2, CHILD1]} },
    vehicle_household_id: H, seat_count: 5, restraint_positions: 0, current_vehicle_revision: 3, retired: false,
    member_present: true, volunteering: "driving", license_attested: true, tier: "every_week", rest_switch: false, default_start_point: "different default", default_earliest_leave: "08:00" };
  const people = [D, CHILD2, CHILD1].map((person_id, i) => ({ person_id, position: i+1, birth_date: i ? "2010-01-01" : "1980-01-01", sex: "unspecified", household_id: H, household_revision: 2, joined_on:"2020-01-01",left_on:null,profile_present:true, member_present: true, license_attested: !i }));
  const leg = (placeId: string) => ({ origin: { placeId, revision: 4 }, departureBucket: "2026-10-18T09", conditions: { directionMatches: true, withinTimeWindow: null, driverAvailable: null, vehicleAvailable: null, membershipActive: true, requiredFacts: [] } });
  const extra: SupplySupplement = { fullTimeMissionary: false, resting: false, servedWorkload: 2, standingLegIds: [], twoCarsOptIn: true, limitsResolved: true,
    legs: { outbound: leg("resolved-sunday-origin"), return: leg("venue") }, consent: "texts_stopped",
    vehicle: { restraintPositions: [], providedRestraints: [], supportedNeeds: null },
    rideAlongs: [CHILD2, CHILD1].map(id => ({ id, restraint: null, seatOccupyingEquipment: 0, travelNeeds: [] })) };
  const receipt = { command_id: OFFER, outbox_id: V, committed_version: 10, committed_at: "2026-10-16T18:00:00.100Z" };
  let receipts = [receipt]; let allowed = true; let callsToIntake = 0; let snapshots = 0;
  let acceptance: "accepted_at_receipt" | "not_accepted_at_receipt" | "unknown" = "accepted_at_receipt";
  let rows = [stored]; let failSql = false; let denyRecheck = false;
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const tx = { async query(sql: string, params: readonly unknown[] = []) {
    assert.equal(failSql, false, "synthetic SQL failure"); calls.push({ sql, params });
    if (sql === SUPPLY_SNAPSHOT_SQL) { snapshots++; return [{ ...occurrence }]; }
    if (sql === YES_SUPPLY_SQL) return rows;
    if (sql === SUPPLY_PEOPLE_SQL) return people;
    if (sql === SUPPLY_ACCEPTED_RECEIPT_SQL) return receipts;
    throw new Error("unexpected query");
  } } as Tx;
  const deps: SupplySqlDependencies = {
    authorize: async (_scope, received) => { assert.equal(received, tx); return allowed && !(denyRecheck && snapshots > 0); },
    localDate: () => "2026-10-17",
    disposition: async (grant, _stored, received) => { assert.equal(received, tx); assert.equal(grant.occurrenceRevision, 2); assert.equal(grant.numericInputVersion, 7); return "automatic"; },
    supplement: async (_grant, row, received) => { assert.equal(received, tx); assert.equal(row.vehicle_id, V); return extra; },
    acceptedSmsIntake: async (_grant, row, accepted, received) => { assert.equal(received, tx); assert.equal(row.offer_id, OFFER);
      assert.deepEqual(accepted, { commandId: OFFER, outboxId: V, committedVersion: 10, committedAt: receipt.committed_at }); callsToIntake++; return acceptance; },
  };
  return { scope, occurrence, stored, people, extra, receipt, calls, deps,
    run: () => createSqlYesSupplyReader(deps).yesOffersForMatching(scope, tx),
    setAcceptance: (value: typeof acceptance) => { acceptance = value; }, setReceipts: (value: typeof receipts) => { receipts = value; },
    setAllowed: (value: boolean) => { allowed = value; }, denyRecheck: () => { denyRecheck = true; },
    setRows: (value: StoredYes[]) => { rows = value; }, failSql: () => { failSql = true; }, intakeCalls: () => callsToIntake };
}
async function expectHold(f: ReturnType<typeof fixture>, reason: string) { assert.deepEqual(await f.run(), { ok: false, reason }); }
test("dependent people profiles need no claimed community membership while principal driver still does",async()=>{
  const f=fixture();f.people[1]!.member_present=false;f.people[2]!.member_present=false;assert.equal((await f.run()).ok,true);
  f.people[0]!.member_present=false;await expectHold(f,"missing_fact");
});
test("SQL fact adapter forwards explicit perleg maps to the actual matcher",async()=>{
  const f=fixture();f.extra.providedRestraintsByLeg={outbound:["booster_seat"],return:[]};
  f.extra.rideAlongFactsByLeg={outbound:structuredClone(f.extra.rideAlongs),return:structuredClone(f.extra.rideAlongs)};
  const r=await f.run();assert.ok(r.ok);assert.deepEqual(r.snapshot.yesOffers.map(o=>o.vehicle.providedRestraints),[["booster_seat"],[]]);
  delete f.extra.rideAlongFactsByLeg.return;await expectHold(f,"missing_fact");
});
test("actual current household epoch is forwarded with unknown relative flag before driver selection",async()=>{
  const f=fixture(),r=await f.run();assert.ok(r.ok);
  const occupants=r.snapshot.yesOffers[0]!.rideAlongs;assert.ok(occupants.every(p=>p.inDriverHousehold===null));
  assert.ok(occupants.every(p=>p.householdMembership?.householdId===H&&/^[a-f0-9]{64}$/.test(p.householdMembership.sourceRevision)));
  const old=occupants[0]!.householdMembership!.sourceRevision;f.people[1]!.joined_on="2021-01-01";
  const after=await f.run();assert.ok(after.ok);assert.notEqual(after.snapshot.yesOffers[0]!.rideAlongs[0]!.householdMembership!.sourceRevision,old);
  f.people[1]!.joined_on="2026-10-19";await expectHold(f,"missing_fact");
});

test("SQL-backed facts preserve selected car, distinct legs and nonlexical ride-along order after later STOP", async () => {
  // what_bug_this_catches: setup car/default substitution, order sorting and treating STOP as ride withdrawal.
  const f = fixture(); const result = await f.run(); assert.equal(result.ok, true); if (!result.ok) return;
  assert.deepEqual(result.snapshot.yesOffers.map(o => [o.direction, o.vehicle.vehicleId]), [["outbound", V], ["return", V]]);
  assert.deepEqual(result.snapshot.yesOffers[0]!.rideAlongs.map(p => p.id), [CHILD2, CHILD1]);
  assert.equal(result.snapshot.yesOffers[0]!.driver.birthDate, "1980-01-01");
  assert.deepEqual(result.snapshot.yesOffers[0]!.origin, { placeId: "resolved-sunday-origin", revision: 4 });
  assert.equal(f.extra.consent, "texts_stopped"); assert.equal(f.intakeCalls(), 1);
  assert.deepEqual(f.calls.find(c => c.sql === SUPPLY_PEOPLE_SQL)!.params, [T, [D, CHILD2, CHILD1]]);
  assert.deepEqual(f.calls.find(c => c.sql === SUPPLY_ACCEPTED_RECEIPT_SQL)!.params, [T,D,OFFER,V,O,JSON.stringify(["outbound","return"])]);
});

for (const [name, mutate, reason] of [
  ["denied principal", (f: ReturnType<typeof fixture>) => f.setAllowed(false), "not_authorized"],
  ["foreign transaction context", (f: ReturnType<typeof fixture>) => { f.occurrence.context_tenant = O; }, "not_authorized"],
  ["read-committed cross-query snapshots", (f: ReturnType<typeof fixture>) => { f.occurrence.isolation = "read committed"; }, "not_authorized"],
  ["stale occurrence stamp", (f: ReturnType<typeof fixture>) => { f.scope.inputVersion = "6"; }, "stale_snapshot"],
  ["leading-zero stamp", (f: ReturnType<typeof fixture>) => { f.scope.inputVersion = "07"; }, "stale_snapshot"],
  ["invalid actual version", (f: ReturnType<typeof fixture>) => { f.occurrence.input_version = Number.NaN; }, "not_authorized"],
  ["cancelled Sunday", (f: ReturnType<typeof fixture>) => { f.occurrence.status = "cancelled"; }, "cancelled"],
] as const) test(name + " exposes no supply", async () => {
  // what_bug_this_catches: echoing requested stamps, reading another ward or mixing snapshots.
  const f = fixture(); mutate(f); await expectHold(f, reason); assert.equal(f.calls.some(c => c.sql === YES_SUPPLY_SQL), false);
});

for (const [name, mutate] of [
  ["YES older than restored occurrence", (f: ReturnType<typeof fixture>) => { f.occurrence.fresh_answers_from = "2026-10-17T00:00:00Z"; }],
  ["current household changed", (f: ReturnType<typeof fixture>) => { f.people[1]!.household_id = O; }],
  ["principal membership removed", (f: ReturnType<typeof fixture>) => { f.people[0]!.member_present = false; }],
  ["dependent profile unavailable", (f: ReturnType<typeof fixture>) => { f.people[1]!.profile_present = false; }],
  ["SQL person order changed", (f: ReturnType<typeof fixture>) => { f.people.reverse(); }],
  ["profile unavailable", (f: ReturnType<typeof fixture>) => { f.people[0]!.sex = null as unknown as string; }],
  ["unresolved supplement", (f: ReturnType<typeof fixture>) => { f.deps.supplement = async () => null; }],
  ["unknown intake origin", (f: ReturnType<typeof fixture>) => { delete f.deps.acceptedSmsIntake; }],
  ["SMS accepted after STOP", (f: ReturnType<typeof fixture>) => { f.setAcceptance("not_accepted_at_receipt"); }],
  ["absent committed receipt", (f: ReturnType<typeof fixture>) => { f.setReceipts([]); }],
  ["ambiguous receipt", (f: ReturnType<typeof fixture>) => { f.setReceipts([f.receipt, f.receipt]); }],
] as const) test(name + " holds the whole input", async () => {
  // what_bug_this_catches: rescuing incomplete/foreign current facts or invalid historical intake with a live offer.
  const f = fixture(); mutate(f); await expectHold(f, name === "SMS accepted after STOP" ? "source_changed" : "missing_fact");
});

test("changed household revision holds instead of silently rematching", async () => {
  // what_bug_this_catches: current SQL facts being overwritten by old offer revisions.
  const f = fixture(); f.people[0]!.household_revision++; await expectHold(f, "source_changed");
});
test("app YES needs no invented SMS acceptance history", async () => {
  // what_bug_this_catches: applying the SMS-origin requirement to app commands after delivery STOP.
  const f = fixture(); f.stored.channel = "app"; delete f.deps.acceptedSmsIntake;
  assert.equal((await f.run()).ok, true); assert.equal(f.calls.some(c => c.sql === SUPPLY_ACCEPTED_RECEIPT_SQL), false);
});
test("withdrawal result supplies no phantom capacity", async () => {
  // what_bug_this_catches: retaining a cached offer after confirmed-only SQL returns no offers.
  const f = fixture(); f.setRows([]); assert.deepEqual(await f.run(), { ok: true, snapshot: { scope: f.scope, yesOffers: [] } });
});
test("authority revoked on final recheck erases all projected offers", async () => {
  // what_bug_this_catches: returning private supply when current server authority is no longer valid.
  const f = fixture(); f.denyRecheck(); await expectHold(f, "not_authorized");
});
test("SQL failure returns no partial snapshot", async () => {
  // what_bug_this_catches: publishing cached or partial capacity after a current-source error.
  const f = fixture(); f.failSql(); await expectHold(f, "source_unavailable");
});

test("snapshot factory retains SERIALIZABLE support after shared fact extraction", async () => {
  // what_bug_this_catches: common fact factoring accidentally narrowing the old public isolation contract.
  const f = fixture(); f.occurrence.isolation = "serializable";
  assert.equal((await f.run()).ok, true);
});
