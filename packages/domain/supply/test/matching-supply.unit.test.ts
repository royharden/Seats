/** Labelled synthetic SQL-response recorder and provisional ports; not a SQL engine/RLS test. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { createYesSupplyReader, YES_SUPPLY_SQL, type CurrentYesFacts, type StoredYes, type SupplySnapshotGrant, type YesSupplyPorts } from "../src/matching-supply.ts";
import type { SundayMatchScope } from "../src/matching-supply-contract.ts";

const T = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const O = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const D = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const V = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const scope: SundayMatchScope = { tenantId: T, occurrenceId: O, inputVersion: "actual-authority-7" };
function fixture() {
  const row: StoredYes = { offer_id: ID, occurrence_id: O, sunday: "2026-10-18", driver_person_id: D, vehicle_id: V,
    status: "confirmed", source: "resting_yes", phase: "before_cutoff", channel: "app", answered_at: "2026-10-16T18:00:00Z", show_phone_on_day: false,
    household_revision: 2, vehicle_revision: 3, start_point: null, earliest_leave: null, legs: ["outbound", "return"], ride_alongs: [],
    occupancy: { outbound:{declared_by:D,declared_at:"2026-10-16T18:00:00Z",count:0,person_ids:[]}, return:{declared_by:D,declared_at:"2026-10-16T18:00:00Z",count:0,person_ids:[]} },
    vehicle_household_id: "fixture-home", seat_count: 5, restraint_positions: 0, current_vehicle_revision: 3, retired: false,
    member_present: true, volunteering: "driving", license_attested: true, tier: "every_week_with_breaks", rest_switch: true,
    default_start_point: null, default_earliest_leave: null };
  const leg = () => ({ origin: { placeId: "booked-origin", revision: 2 }, departureBucket: "2026-10-18T09",
    conditions: { directionMatches: true, withinTimeWindow: null, driverAvailable: null, vehicleAvailable: null, membershipActive: true,
      requiredFacts: [{ name: "current-confirmation", known: true }] } });
  const facts: CurrentYesFacts = { driver: { id: D, sex: null, birthDate: "1980-01-01", licenseAttested: true, fullTimeMissionary: false },
    vehicle: { vehicleId: V, declaredSeats: 5, restraintPositions: [], providedRestraints: [], supportedNeeds: null },
    householdId: "fixture-home", householdRevision: 2, membershipActive: true, rideAlongs: [], resting: true, servedWorkload: 3,
    standingLegIds: [], twoCarsOptIn: false, limitsResolved: true, consent: "allowed", legs: { outbound: leg(), return: leg() } };
  let grant: SupplySnapshotGrant | null = { scope: { ...scope }, sunday: "2026-10-18", localDate: "2026-10-17", scheduled: true };
  let disposition: Awaited<ReturnType<YesSupplyPorts["disposition"]>> = "automatic";
  let intake: "accepted_at_receipt" | "not_accepted_at_receipt" | "unknown" = "accepted_at_receipt";
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  let snapshots = 0;
  let after: SupplySnapshotGrant | null | undefined;
  let rows = [row];
  const tx = { async query(sql: string, params: readonly unknown[] = []) {
    calls.push({ sql, params });
    // Synthetic response filtering only. The separate PG case owns actual SQL semantics.
    return rows.filter(r => r.status === "confirmed" && r.occurrence_id === params[1]);
  } } as unknown as Tx;
  const ports: YesSupplyPorts = { snapshot: async (_scope, receivedTx) => { assert.equal(receivedTx, tx); snapshots++; return snapshots > 1 && after !== undefined ? after : grant; },
    disposition: async (_grant, stored, receivedTx) => { assert.equal(receivedTx, tx); assert.equal(stored, row); return disposition; },
    facts: async (_grant, _stored, receivedTx) => { assert.equal(receivedTx, tx); return facts; } };
  // Explicit synthetic historical fact; never derived from current texting state.
  Object.assign(ports, { acceptedReceipt: async (_grant: SupplySnapshotGrant, stored: StoredYes, receivedTx: Tx) => {
    assert.equal(receivedTx, tx); assert.equal(stored, row); return intake;
  } });
  return { row, facts, calls, tx, ports, run: () => createYesSupplyReader(ports).yesOffersForMatching(scope, tx),
    setGrant: (g: typeof grant) => { grant = g; }, setAfter: (g: SupplySnapshotGrant | null) => { after = g; },
    setDisposition: (d: typeof disposition) => { disposition = d; }, setRows: (r: StoredYes[]) => { rows = r; },
    setIntake: (value: typeof intake) => { intake = value; } };
}
const reason = async (f: ReturnType<typeof fixture>, expected: string) => assert.deepEqual(await f.run(), { ok: false, reason: expected });

test("persisted affirmative declaration is required for every leg; missing legacy rows never become empty",async()=>{
  for(const change of ["missing","wrong-actor","missing-time","wrong-count"]){const f=fixture();
    if(change==="missing")delete f.row.occupancy.outbound;
    if(change==="wrong-actor")f.row.occupancy.outbound!.declared_by=V;
    if(change==="missing-time")f.row.occupancy.outbound!.declared_at=null;
    if(change==="wrong-count")f.row.occupancy.outbound!.count=1;
    await reason(f,"missing_fact");
  }
});
test("named per-leg occupants do not leak into the independently empty return",async()=>{
  const f=fixture();const id="named-child";f.row.ride_alongs=[id];
  f.row.occupancy.outbound!.person_ids=[id];f.row.occupancy.outbound!.count=1;
  f.facts.rideAlongs=[{id,sex:"female",birthDate:"2010-01-01",role:"ride_along",inDriverHousehold:true,restraint:null,seatOccupyingEquipment:0,travelNeeds:[]}];
  const result=await f.run();assert.equal(result.ok,true);if(!result.ok)return;
  assert.deepEqual(result.snapshot.yesOffers.map(o=>o.rideAlongs.map(p=>p.id)),[[id],[]]);
});
test("capacity uses each leg's actual occupants rather than the union across both directions",async()=>{
  const f=fixture();const ids=["a","b","c","d","e","f"];f.row.ride_alongs=ids;
  f.row.occupancy.outbound!.person_ids=ids.slice(0,3);f.row.occupancy.outbound!.count=3;
  f.row.occupancy.return!.person_ids=ids.slice(3);f.row.occupancy.return!.count=3;
  f.facts.rideAlongs=ids.map(id=>({id,sex:"female",birthDate:"1990-01-01",role:"ride_along",inDriverHousehold:true,restraint:null,seatOccupyingEquipment:0,travelNeeds:[]}));
  const result=await f.run();assert.equal(result.ok,true);if(!result.ok)return;
  assert.deepEqual(result.snapshot.yesOffers.map(o=>o.rideAlongs.length),[3,3]);
  f.row.occupancy.outbound!.person_ids=ids;f.row.occupancy.outbound!.count=6;await reason(f,"missing_fact");
});
test("explicit V2 maps preserve each leg's inventory and travel equipment rather than union values",async()=>{
  const f=fixture(),id="named-child";f.row.ride_alongs=[id];
  for(const l of f.row.legs){f.row.occupancy[l]!.person_ids=[id];f.row.occupancy[l]!.count=1;}
  f.facts.rideAlongs=[{id,sex:"female",birthDate:"2010-01-01",role:"ride_along",inDriverHousehold:true,restraint:null,seatOccupyingEquipment:0,travelNeeds:[]}];
  f.facts.providedRestraintsByLeg={outbound:["booster_seat"],return:[]};
  f.facts.rideAlongFactsByLeg={outbound:[{id,restraint:{kind:"booster_seat",suppliedBy:"vehicle"},seatOccupyingEquipment:1,travelNeeds:[]}],
    return:[{id,restraint:{kind:"booster_seat",suppliedBy:"rider"},seatOccupyingEquipment:0,travelNeeds:[{code:"fixture-step",representable:true}]}]};
  const r=await f.run();assert.ok(r.ok);assert.deepEqual(r.snapshot.yesOffers.map(o=>o.vehicle.providedRestraints),[["booster_seat"],[]]);
  assert.deepEqual(r.snapshot.yesOffers.map(o=>[o.rideAlongs[0]!.restraint?.suppliedBy,o.rideAlongs[0]!.seatOccupyingEquipment]),[["vehicle",1],["rider",0]]);
  delete f.facts.rideAlongFactsByLeg.return;await reason(f,"missing_fact");
});
test("partial V2 inventory cannot fall back to common vehicle inventory and wrong named map order holds",async()=>{
  const f=fixture();f.facts.providedRestraintsByLeg={outbound:[]};await reason(f,"missing_fact");
  f.facts.providedRestraintsByLeg={outbound:[],return:[]};f.facts.rideAlongFactsByLeg={outbound:[],return:[{id:"not-declared",restraint:null,seatOccupyingEquipment:0,travelNeeds:[]}]};
  await reason(f,"missing_fact");
});

test("stored resting YES preserves two distinct legs, selected car and canonical unknowns", async () => {
  // what_bug_this_catches: treating rest as silence, collapsing legs, choosing the setup car or defaulting nullable conditions.
  const f = fixture(); const r = await f.run(); assert.equal(r.ok, true); if (!r.ok) return;
  assert.deepEqual(r.snapshot.scope, scope);
  assert.deepEqual(r.snapshot.yesOffers.map(o => [o.offerId, o.direction]), [[ID + ":outbound", "outbound"], [ID + ":return", "return"]]);
  const offer = r.snapshot.yesOffers[0]!;
  assert.equal(offer.vehicle.vehicleId, V); assert.equal(offer.driver.sex, null); assert.equal(offer.vehicle.supportedNeeds, null);
  assert.equal(offer.conditions.driverAvailable, null); assert.deepEqual(offer.vehicle.restraintPositions, []);
  assert.equal(offer.tier, "ready"); assert.equal(offer.servedWorkload, 3);
  assert.equal(f.calls[0]!.sql, YES_SUPPLY_SQL); assert.deepEqual(f.calls[0]!.params, [T, O]);
  assert.match(YES_SUPPLY_SQL, /LEFT JOIN supply_physical_vehicle/); assert.match(YES_SUPPLY_SQL, /r.position/);
  assert.match(YES_SUPPLY_SQL, /o.status = 'confirmed'/); assert.equal("show_phone_on_day" in offer, false);
});
for (const [label, mutate, expected] of [
  ["denied authorization", (g: SupplySnapshotGrant) => null, "not_authorized"],
  ["wrong tenant", (g: SupplySnapshotGrant) => ({ ...g, scope: { ...g.scope, tenantId: O } }), "scope_mismatch"],
  ["wrong occurrence", (g: SupplySnapshotGrant) => ({ ...g, scope: { ...g.scope, occurrenceId: T } }), "scope_mismatch"],
  ["stale authoritative version", (g: SupplySnapshotGrant) => ({ ...g, scope: { ...g.scope, inputVersion: "actual-newer-8" } }), "stale_snapshot"],
  ["cancelled occurrence", (g: SupplySnapshotGrant) => ({ ...g, scheduled: false }), "cancelled"],
] as const) test(label + " exposes nothing before SQL", async () => {
  // what_bug_this_catches: accepting requested stamps or reading rows before current scope authority.
  const f = fixture(); f.setGrant(mutate({ scope: { ...scope }, sunday: "2026-10-18", localDate: "2026-10-17", scheduled: true }));
  await reason(f, expected); assert.equal(f.calls.length, 0);
});
test("invalid requested scope refuses before any port or SQL", async () => {
  // what_bug_this_catches: invalid scopes reaching a UUID SQL cast or authorizing via string echo.
  const f = fixture(); f.ports.snapshot = async () => { throw new Error("must not call"); };
  assert.deepEqual(await createYesSupplyReader(f.ports).yesOffersForMatching({ ...scope, tenantId: "bad" }, f.tx), { ok: false, reason: "invalid_scope" });
  assert.equal(f.calls.length, 0);
});
test("withdrawn/replaced offers are excluded by real query construction", async () => {
  // what_bug_this_catches: continuing to offer capacity from superseded stored YES records.
  const f = fixture(); f.row.status = "withdrawn"; const r = await f.run();
  assert.deepEqual(r, { ok: true, snapshot: { scope, yesOffers: [] } });
});
for (const disposition of ["phase_unresolved", "current_plan_unresolved"] as const) test("live late YES holds when " + disposition, async () => {
  // what_bug_this_catches: silently discarding live accepted late supply or an unresolved existing promise.
  const f = fixture(); f.row.phase = "after_cutoff"; f.setDisposition(disposition); await reason(f, disposition);
});
test("authoritative pre-T150 late YES joins rather than inherited phase exclusion", async () => {
  // what_bug_this_catches: excluding same-occurrence accepted late YES before the full re-solve cutoff.
  const f = fixture(); f.row.phase = "after_cutoff"; const r = await f.run(); assert.equal(r.ok && r.snapshot.yesOffers.length, 2);
});
test("known outside-automatic disposition excludes without inventing withdrawal", async () => {
  // what_bug_this_catches: treating a specific-insertion-only offer as ordinary automatic supply.
  const f = fixture(); f.setDisposition("outside_automatic"); assert.deepEqual(await f.run(), { ok: true, snapshot: { scope, yesOffers: [] } });
  assert.equal(f.row.status, "confirmed");
});
for (const [label, change] of [
  ["household revision", (f: ReturnType<typeof fixture>) => { f.facts.householdRevision++; }],
  ["physical revision", (f: ReturnType<typeof fixture>) => { f.row.current_vehicle_revision = 4; }],
  ["retired car", (f: ReturnType<typeof fixture>) => { f.row.retired = true; }],
  ["selected-car household", (f: ReturnType<typeof fixture>) => { f.row.vehicle_household_id = "other-home"; }],
  ["physical seats mismatch", (f: ReturnType<typeof fixture>) => { f.facts.vehicle.declaredSeats = 7; }],
] as const) test(label + " holds whole snapshot", async () => {
  // what_bug_this_catches: silently skipping changed confirmed obligations or replacing physical facts.
  const f = fixture(); change(f); await reason(f, "source_changed");
});
for (const [label, change] of [
  ["inactive member", (f: ReturnType<typeof fixture>) => { f.facts.membershipActive = false; }],
  ["unknown current member", (f: ReturnType<typeof fixture>) => { f.facts.membershipActive = null; }],
  ["missing nonnullable optin", (f: ReturnType<typeof fixture>) => { f.facts.twoCarsOptIn = null; }],
  ["unknown consent", (f: ReturnType<typeof fixture>) => { f.facts.consent = "unknown"; }],
  ["unresolved limit provenance", (f: ReturnType<typeof fixture>) => { f.facts.limitsResolved = false; }],
  ["missing origin", (f: ReturnType<typeof fixture>) => { delete f.facts.legs.outbound; }],
  ["unnamed ridealong", (f: ReturnType<typeof fixture>) => { f.row.ride_alongs = [null]; }],
] as const) test(label + " never becomes a guessed default", async () => {
  // what_bug_this_catches: manufacturing false, zero or an origin to satisfy canonical required fields.
  const f = fixture(); change(f); await reason(f, "missing_fact");
});
test("named ridealong and equipment remain in canonical capacity input", async () => {
  // what_bug_this_catches: forgetting equipment/ridealong seats or inferring driver-relative household membership.
  const f = fixture(); f.row.ride_alongs = ["named-child"]; for(const leg of ["outbound","return"] as const){f.row.occupancy[leg]!.person_ids=["named-child"];f.row.occupancy[leg]!.count=1;}
  f.facts.rideAlongs = [{ id: "named-child", sex: null, birthDate: null, role: "ride_along", inDriverHousehold: true,
    restraint: null, seatOccupyingEquipment: 1, travelNeeds: [{ code: "fixture-need", representable: false }] }];
  const r = await f.run(); assert.equal(r.ok, true); if (!r.ok) return;
  assert.equal(r.snapshot.yesOffers[0]!.rideAlongs[0]!.seatOccupyingEquipment, 1);
  assert.equal(r.snapshot.yesOffers[0]!.rideAlongs[0]!.birthDate, null);
  f.facts.rideAlongs[0]!.inDriverHousehold = undefined as unknown as boolean; await reason(f, "missing_fact");
});
test("unknown physical restraints remain null, not zero compatible positions", async () => {
  // what_bug_this_catches: expanding undeclared physical positions into guessed restraint compatibility.
  const f = fixture(); f.row.restraint_positions = null; f.facts.vehicle.restraintPositions = null;
  const r = await f.run(); assert.equal(r.ok && r.snapshot.yesOffers[0]!.vehicle.restraintPositions, null);
});
test("text STOP does not withdraw a valid stored web YES", async () => {
  // what_bug_this_catches: misusing optional texting consent as a cancellation command.
  const f = fixture(); f.facts.consent = "texts_stopped"; const r = await f.run(); assert.equal(r.ok, true);
  assert.equal(f.row.status, "confirmed");
});
test("accepted SMS YES before later STOP remains supply with current texts stopped", async () => {
  // what_bug_this_catches: R1 current STOP incorrectly deleting historical valid intake from matching supply.
  const f = fixture(); f.row.channel = "sms"; f.facts.consent = "texts_stopped"; f.setIntake("accepted_at_receipt");
  const before = JSON.stringify(f.row); const r = await f.run();
  assert.equal(r.ok && r.snapshot.yesOffers.length, 2); assert.equal(JSON.stringify(f.row), before);
  assert.equal(f.facts.consent, "texts_stopped"); assert.equal(f.calls.length, 1); assert.match(f.calls[0]!.sql, /^SELECT/);
});
for (const current of ["texts_stopped", "allowed"] as const) test("SMS YES invalid after prior STOP cannot be rescued by current " + current, async () => {
  // what_bug_this_catches: a later START/current-active bit validating intake that was invalid when received.
  const f = fixture(); f.row.channel = "sms"; f.facts.consent = current; f.setIntake("not_accepted_at_receipt");
  await reason(f, "source_changed"); assert.equal(f.row.status, "confirmed"); assert.equal(f.facts.consent, current);
});
for (const current of ["texts_stopped", "allowed"] as const) test("unknown SMS chronology holds despite current " + current, async () => {
  // what_bug_this_catches: guessing historical intake acceptance from today's texting bit or stored YES alone.
  const f = fixture(); f.row.channel = "sms"; f.facts.consent = current; f.setIntake("unknown");
  await reason(f, "missing_fact");
});
test("absent accepted-receipt history port holds SMS instead of current-active fallback", async () => {
  // what_bug_this_catches: treating a missing historical authority adapter as permission.
  const f = fixture(); f.row.channel = "sms"; Object.assign(f.ports, { acceptedReceipt: undefined });
  await reason(f, "missing_fact");
});
test("known underage or missionary driver holds changed source", async () => {
  // what_bug_this_catches: stale confirmed offers overriding known current driver ineligibility.
  const f = fixture(); f.facts.driver.birthDate = "2010-01-01"; await reason(f, "source_changed");
  f.facts.driver.birthDate = "1980-01-01"; f.facts.driver.fullTimeMissionary = true; await reason(f, "source_changed");
});
test("post-read authoritative revision change refuses all assembled rows", async () => {
  // what_bug_this_catches: returning a plausible snapshot after current feasibility inputs advanced.
  const f = fixture(); f.setAfter({ scope: { ...scope, inputVersion: "new-8" }, sunday: "2026-10-18", localDate: "2026-10-17", scheduled: true });
  await reason(f, "stale_snapshot");
});
test("fact failures are neutral and leak no IDs or prior assembled rows", async () => {
  // what_bug_this_catches: sensitive upstream error text or partially assembled supply escaping a hold.
  const f = fixture(); f.ports.facts = async () => { throw new Error("private phone address " + D); };
  await reason(f, "source_unavailable");
});
test("a later missing live obligation holds the whole result instead of partial supply", async () => {
  // what_bug_this_catches: returning an apparently complete snapshot after silently dropping one driver's missing facts.
  const f = fixture(); const second = { ...f.row, offer_id: "ffffffff-ffff-4fff-8fff-ffffffffffff" };
  f.setRows([f.row, second]); f.ports.disposition = async () => "automatic";
  f.ports.facts = async (_grant, row) => row.offer_id === ID ? f.facts : null;
  await reason(f, "missing_fact");
});
