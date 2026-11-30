/** Held supply SQL-recording controls only. No PostgreSQL/parser/RLS/contention execution. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { createSqlYesSupplyReader, SUPPLY_ACCEPTED_RECEIPT_SQL, SUPPLY_PEOPLE_SQL, SUPPLY_SNAPSHOT_SQL, type SupplySqlDependencies, type SupplySupplement } from "../src/matching-supply-sql.ts";
import { createHeldPublicationSqlSupplyReader, HELD_SUPPLY_STATE_SQL, HELD_SUPPLY_DRIVER_SQL, type HeldSupplySqlDependencies } from "../src/matching-held-publication-sql.ts";
import type { HeldPublicationSupplyAccess } from "../../dispatch/src/producer-bindings.ts";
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
  let hook: ((phase: string, sql?: string) => void | Promise<void>) | undefined;
  let approved = true;
  let accessValid = true; const clocks: string[] = [];
  const scope = { tenantId: T, occurrenceId: O, inputVersion: "7" };
  const occurrence = { kind:"sunday", event_digest:null as string|null, sunday: "2026-10-18", status: "scheduled", revision: 2, input_version: 7, fresh_answers_from: null as string | null, context_tenant: T, isolation: "read committed", timezone: "America/New_York", local_today: "2026-10-17", database_now: "2026-10-17T15:00:00Z" };
  let stateTransform: ((row: typeof occurrence) => void) | undefined;
  let lastState: typeof occurrence | undefined;
  const driver = { person_id: D, account_state: "claimed", birth_date: "1980-01-01" as string | null, profile_revision: 3, membership_revision: "12", member_active: true, full_time_missionary: false as boolean | null, missionary_recorded_at: "2026-10-16T17:00:00Z" as string | null, missionary_recorded_by: D };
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
    assert.equal(failSql, false, "synthetic SQL failure"); calls.push({ sql, params: structuredClone(params) }); await hook?.("query", sql);
    if (sql === HELD_SUPPLY_STATE_SQL) { snapshots++; lastState = { ...occurrence }; stateTransform?.(lastState); return [lastState]; }
    if (sql === HELD_SUPPLY_DRIVER_SQL) return [{ ...driver }];
    if (sql.includes("SELECT e.preview_digest")) return [{preview_digest:occurrence.event_digest}];
    if (sql.includes("FROM occurrence_member_grant")) return approved ? [{ approved:true }] : [];
    if (sql === SUPPLY_SNAPSHOT_SQL) { snapshots++; return [{ ...occurrence }]; }
    if (sql === YES_SUPPLY_SQL) return rows;
    if (sql === SUPPLY_PEOPLE_SQL) return people;
    if (sql === SUPPLY_ACCEPTED_RECEIPT_SQL) return receipts;
    throw new Error("unexpected query");
  } } as Tx;
  const deps: SupplySqlDependencies = {
    authorize: async (_scope, received) => { assert.equal(received, tx); await hook?.("authorize"); return allowed && !(denyRecheck && snapshots > 0); },
    localDate: () => "2026-10-17",
    disposition: async (grant, _stored, received) => { assert.equal(received, tx); assert.equal(grant.occurrenceRevision, 2); assert.equal(grant.numericInputVersion, 7); clocks.push((grant as {databaseNow?:string}).databaseNow!); await hook?.("disposition"); return "automatic"; },
    supplement: async (_grant, row, received) => { assert.equal(received, tx); assert.equal(row.vehicle_id, V); await hook?.("supplement"); return extra; },
    acceptedSmsIntake: async (_grant, row, accepted, received) => { assert.equal(received, tx); assert.equal(row.offer_id, OFFER);
      assert.deepEqual(accepted, { commandId: OFFER, outboxId: V, committedVersion: 10, committedAt: receipt.committed_at }); callsToIntake++; await hook?.("intake"); return acceptance; },
  };
  const originalScope = { ...scope };
  const access = { scope: Object.freeze({ ...scope }), async assertCurrent(received: Tx, requested: typeof scope) {
    assert.equal(accessValid, true, "synthetic private access invalidated"); assert.equal(received, tx);
    assert.deepEqual(requested, originalScope);
    await hook?.("access");
  } } as unknown as HeldPublicationSupplyAccess<Tx>;
  const reader = createHeldPublicationSqlSupplyReader(deps as HeldSupplySqlDependencies);
  return { scope, occurrence, stored, people, extra, receipt, calls, deps, tx, access, driver, clocks,
    revokeAudience:()=>{approved=false;},
    setStateTransform: (value: typeof stateTransform) => { stateTransform = value; }, get lastState() { return lastState; },
    setHook: (value: typeof hook) => { hook = value; }, invalidate: () => { accessValid = false; },
    held: (s = scope, actualTx = tx, a = access) => reader.yesOffersForHeldPublication(s, actualTx, a),
    run: () => createSqlYesSupplyReader(deps).yesOffersForMatching(scope, tx),
    setAcceptance: (value: typeof acceptance) => { acceptance = value; }, setReceipts: (value: typeof receipts) => { receipts = value; },
    setAllowed: (value: boolean) => { allowed = value; }, denyRecheck: () => { denyRecheck = true; },
    setRows: (value: StoredYes[]) => { rows = value; }, failSql: () => { failSql = true; }, intakeCalls: () => callsToIntake };
}

test("actual held SQL projects stored car, legs and ordered ride-alongs under RC", async () => {
  // what_bug_this_catches: another port-only bridge, guessed vehicle or dropped return/occupancy.
  const f = fixture(); const result = await f.held(); assert.equal(result.ok, true); if (!result.ok) return;
  assert.deepEqual(result.snapshot.scope, f.scope);
  assert.deepEqual(result.snapshot.yesOffers.map(o => [o.direction, o.vehicle.vehicleId]), [["outbound",V],["return",V]]);
  assert.deepEqual(result.snapshot.yesOffers[0]!.rideAlongs.map(p => p.id), [CHILD2,CHILD1]);
  for (const sql of [HELD_SUPPLY_STATE_SQL,YES_SUPPLY_SQL,HELD_SUPPLY_DRIVER_SQL,SUPPLY_PEOPLE_SQL,SUPPLY_ACCEPTED_RECEIPT_SQL]) assert.ok(f.calls.some(c => c.sql === sql));
  assert.deepEqual(f.calls.find(c => c.sql === YES_SUPPLY_SQL)!.params, [T,O]);
  assert.deepEqual(f.calls.find(c => c.sql === HELD_SUPPLY_DRIVER_SQL)!.params, [T,D]);
  assert.deepEqual(f.calls.find(c => c.sql === SUPPLY_PEOPLE_SQL)!.params, [T,[D,CHILD2,CHILD1]]);
  assert.deepEqual(f.calls.find(c => c.sql === SUPPLY_ACCEPTED_RECEIPT_SQL)!.params, [T,D,OFFER,V,O,JSON.stringify(["outbound","return"])]);
  assert.equal(f.clocks[0], f.occurrence.database_now); assert.equal(f.intakeCalls(), 1);
  assert.equal(f.calls.some(c => /BEGIN|COMMIT|ROLLBACK|set_config|FOR UPDATE|pg_advisory/.test(c.sql)), false);
});
test("held supplement receives actual captured private access and original Tx, never DTO replacement",async()=>{
  const f=fixture();let called=false;
  (f.deps as HeldSupplySqlDependencies).supplement=async(grant,row,tx,access)=>{
    called=true;assert.equal(tx,f.tx);assert.equal(access,f.access);assert.equal(row.offer_id,OFFER);assert.equal(grant.databaseNow,f.occurrence.database_now);
    await access.assertCurrent(tx,grant.scope);return f.extra;
  };
  assert.equal((await f.held()).ok,true);assert.equal(called,true);
});

test("snapshot public reader still denies RC; distinct held reader works on same facts", async () => {
  // what_bug_this_catches: weakening the public RR/SERIALIZABLE signature with an allowRC flag.
  const f = fixture(); assert.deepEqual(await f.run(), {ok:false,reason:"not_authorized"});
  assert.equal((await f.held()).ok, true);
});

for (const [name, mutate] of [
  ["unclaimed driver", (f: ReturnType<typeof fixture>) => { f.driver.account_state = "record"; }],
  ["inactive member", (f: ReturnType<typeof fixture>) => { f.driver.member_active = false; }],
  ["missing membership epoch", (f: ReturnType<typeof fixture>) => { f.driver.membership_revision = ""; }],
  ["missionary", (f: ReturnType<typeof fixture>) => { f.driver.full_time_missionary = true; }],
  ["unknown missionary fact", (f: ReturnType<typeof fixture>) => { f.driver.full_time_missionary = null; }],
  ["missing missionary attribution", (f: ReturnType<typeof fixture>) => { f.driver.missionary_recorded_at = null; }],
  ["foreign missionary attribution", (f: ReturnType<typeof fixture>) => { f.driver.missionary_recorded_by = CHILD1; }],
  ["missing eligibility age", (f: ReturnType<typeof fixture>) => { f.driver.birth_date = null; }],
  ["underage driver", (f: ReturnType<typeof fixture>) => { f.driver.birth_date = "2010-01-01"; }],
  ["license revoked", (f: ReturnType<typeof fixture>) => { f.people[0]!.license_attested = false; }],
  ["ride-along capacity exceeded", (f: ReturnType<typeof fixture>) => { f.stored.seat_count = 2; }],
  ["current vehicle changed", (f: ReturnType<typeof fixture>) => { f.stored.current_vehicle_revision = 4; }],
  ["household changed", (f: ReturnType<typeof fixture>) => { f.people[1]!.household_id = O; }],
  ["inactive offer", (f: ReturnType<typeof fixture>) => { f.stored.status = "withdrawn"; }],
  ["rest fact missing", (f: ReturnType<typeof fixture>) => { f.extra.resting = null; }],
  ["fresh answer requirement", (f: ReturnType<typeof fixture>) => { f.occurrence.fresh_answers_from = "2026-10-17T00:00:00Z"; }],
  ["cancelled occurrence", (f: ReturnType<typeof fixture>) => { f.occurrence.status = "cancelled"; }],
  ["stale input version", (f: ReturnType<typeof fixture>) => { f.occurrence.input_version = 8; }],
  ["unresolved supplement", (f: ReturnType<typeof fixture>) => { f.deps.supplement = async () => null; }],
  ["missing current purpose", (f: ReturnType<typeof fixture>) => { f.setAllowed(false); }],
  ["unaccepted original SMS", (f: ReturnType<typeof fixture>) => { f.setAcceptance("not_accepted_at_receipt"); }],
  ["missing SMS intake binding", (f: ReturnType<typeof fixture>) => { delete f.deps.acceptedSmsIntake; }],
  ["wrong DB context", (f: ReturnType<typeof fixture>) => { f.occurrence.context_tenant = O; }],
] as const) test(name + " holds all capacity", async () => {
  // what_bug_this_catches: incomplete or stale stored eligibility must not supply any partial offers.
  const f = fixture(); mutate(f); assert.equal((await f.held()).ok, false);
});

for (const isolation of ["repeatable read","serializable",""]) test(`held reader refuses actual isolation ${isolation || "missing"}`, async () => {
  const f = fixture(); f.occurrence.isolation = isolation; assert.equal((await f.held()).ok, false);
  assert.equal(f.calls.some(c => c.sql === YES_SUPPLY_SQL), false);
});

for (const phase of ["authorize","disposition","supplement","intake"]) test(`access invalidated during ${phase} await cannot return supply`, async () => {
  // what_bug_this_catches: stale generation/authority after a dependency resolves.
  const f = fixture(); f.setHook(p => { if (p === phase) f.invalidate(); });
  assert.equal((await f.held()).ok, false);
});

test("access invalidated by a SQL response cannot return supply", async () => {
  const f = fixture(); f.setHook((phase,sql) => { if (phase === "query" && sql === YES_SUPPLY_SQL) f.invalidate(); });
  assert.equal((await f.held()).ok, false);
});
test("foreign Tx, foreign scope and copied version are rejected before SQL", async () => {
  const f = fixture();
  assert.equal((await f.held(f.scope, { query:f.tx.query })).ok, false);
  assert.equal((await f.held({...f.scope,occurrenceId:T})).ok, false);
  assert.equal((await f.held({...f.scope,inputVersion:"07"})).ok, false);
  assert.equal(f.calls.length,0);
});
test("immutable caller scope survives mutation during authorize", async () => {
  const f = fixture(); f.setHook(p => { if (p === "authorize") f.scope.occurrenceId = T; });
  const result = await f.held(); assert.equal(result.ok,true); if (!result.ok) return;
  assert.equal(result.snapshot.scope.occurrenceId,O);
  assert.ok(f.calls.filter(c => c.sql === HELD_SUPPLY_STATE_SQL || c.sql === YES_SUPPLY_SQL).every(c => c.params[1] === O));
});
test("post-query occurrence revision or fresh-answer changes are held even without input bump", async () => {
  for (const change of ["revision","fresh"] as const) {
    const f = fixture(); f.setHook((phase,sql) => { if (phase === "query" && sql === SUPPLY_PEOPLE_SQL) {
      if (change === "revision") f.occurrence.revision++; else f.occurrence.fresh_answers_from="2026-10-16T00:00:00Z";
    } });
    assert.equal((await f.held()).ok,false);
  }
});
test("each new held call re-reads current capacity and actual database clock", async () => {
  const f = fixture(); assert.equal((await f.held()).ok,true);
  f.occurrence.database_now="2026-10-17T15:01:00Z"; f.stored.seat_count=2;
  assert.equal((await f.held()).ok,false);
  assert.equal(f.clocks.at(-1),f.occurrence.database_now);
  assert.equal(f.calls.filter(c => c.sql === YES_SUPPLY_SQL).length,2);
});
test("later STOP preserves accepted YES; app offers need no SMS history", async () => {
  const f = fixture(); assert.equal(f.extra.consent,"texts_stopped"); assert.equal((await f.held()).ok,true);
  f.stored.channel="app"; delete f.deps.acceptedSmsIntake; assert.equal((await f.held()).ok,true);
});

test("capture regression: returned two-seat SQL row cannot become five during the trailing guard", async () => {
  // what_bug_this_catches: rows cloned only after post-query authority/state awaits.
  const f = fixture(); f.stored.seat_count = 2;
  let returned = false, mutated = false;
  f.setHook((phase, sql) => {
    if (phase === "query" && sql === YES_SUPPLY_SQL) returned = true;
    else if (phase === "query" && sql === HELD_SUPPLY_STATE_SQL && returned && !mutated) {
      f.stored.seat_count = 5; mutated = true;
    }
  });
  assert.equal((await f.held()).ok, false); assert.equal(mutated, true);
});

test("capture regression: unresolved supplement stays unresolved through the driver recheck", async () => {
  // what_bug_this_catches: supplement eligibility borrowed from a later aliased mutation.
  const f = fixture(); f.extra.limitsResolved = false;
  let returned = false, mutated = false;
  f.setHook((phase, sql) => {
    if (phase === "supplement") returned = true;
    if (phase === "query" && sql === HELD_SUPPLY_DRIVER_SQL && returned && !mutated) {
      f.extra.limitsResolved = true; mutated = true;
    }
  });
  assert.equal((await f.held()).ok, false); assert.equal(mutated, true);
});

test("capture regression: nested equipment occupancy is captured before the driver await", async () => {
  // what_bug_this_catches: shallow copies preserving aliases to nested ride-along facts.
  const f = fixture(); f.extra.rideAlongs[0]!.seatOccupyingEquipment = 4;
  let returned = false, mutated = false;
  f.setHook((phase, sql) => {
    if (phase === "supplement") returned = true;
    if (phase === "query" && sql === HELD_SUPPLY_DRIVER_SQL && returned && !mutated) {
      f.extra.rideAlongs[0]!.seatOccupyingEquipment = 0; mutated = true;
    }
  });
  assert.equal((await f.held()).ok, false); assert.equal(mutated, true);
});

test("capture regression: stale state result cannot change to the requested version during access recheck", async () => {
  // what_bug_this_catches: state rows left live across their trailing access await.
  const f = fixture(); let mutated = false;
  f.setStateTransform(row => { row.input_version = 8; });
  f.setHook(phase => {
    if (phase === "access" && f.lastState) { f.lastState.input_version = 7; mutated = true; }
  });
  assert.equal((await f.held()).ok, false); assert.equal(mutated, true);
  assert.equal(f.calls.some(c => c.sql === YES_SUPPLY_SQL), false);
});

test("held event supply requires the accepted revision and digest for this offer",async()=>{
  const f=fixture(), digest="a".repeat(64);
  Object.assign(f.occurrence,{kind:"one_off",event_digest:digest});
  Object.assign(f.receipt,{event_revision:2,event_digest:digest});
  f.stored.channel="app";
  (f.deps as HeldSupplySqlDependencies).supplement=async grant=>{
    assert.equal(grant.eventPreviewDigest,digest);
    return f.extra;
  };
  assert.equal((await f.held()).ok,true);
  Object.assign(f.receipt,{event_revision:1});
  assert.equal((await f.held()).ok,false);
  Object.assign(f.receipt,{event_revision:2,event_digest:"b".repeat(64)});
  assert.equal((await f.held()).ok,false);
  Object.assign(f.receipt,{event_digest:digest});
  f.stored.status="withdrawn";
  assert.equal((await f.held()).ok,false);
  f.stored.status="confirmed";
  assert.equal((await f.held({...f.scope,tenantId:D})).ok,false);
  f.revokeAudience();
  assert.equal((await f.held()).ok,false);
});
