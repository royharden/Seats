/** AUTHORED NOTRUN: run only after reviewed 0006/0007/0008 are staged and a fresh
 * concrete scratch-target/create/drop grant. Existing ./support owns the harness.
 * Raw fictional SQL fixtures; no supply service/release helper or legacy support.
 * Canonical phase/gear/intake-history facts remain explicitly fictional ports.
 */
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import pg from "pg";
import { assertWritableTablesForceRls, migrate, setTransactionContext, withTransaction, type Tx } from "../src/index.ts";
import { createYesSupplyReader, YES_SUPPLY_SQL, type YesSupplyPorts } from "../../domain/supply/src/matching-supply.ts";
import { createScratchDatabase, migrationsDir, ownerQuery, passwords, readFixture, seedWards, type Fixture, type ScratchDatabase } from "./support.ts";

const TABLES = ["supply_physical_vehicle", "supply_vehicle", "supply_driver_setup", "supply_offer", "supply_offer_leg", "supply_ride_along"];
const ids = {
  household: ["50000000-0000-4000-8000-000000000801", "50000000-0000-4000-8000-000000000802"],
  series: ["60000000-0000-4000-8000-000000000801", "60000000-0000-4000-8000-000000000802"],
  occurrence: ["80000000-0000-4000-8000-000000000801", "80000000-0000-4000-8000-000000000802"],
  vehicle: ["40000000-0000-4000-8000-000000000801", "40000000-0000-4000-8000-000000000802"],
  unlinked: ["40000000-0000-4000-8000-000000000803", "40000000-0000-4000-8000-000000000804"],
  offer: ["90000000-0000-4000-8000-000000000801", "90000000-0000-4000-8000-000000000802"],
  along: ["20000000-0000-4000-8000-000000000801", "20000000-0000-4000-8000-000000000802"],
} as const;
const SUNDAY = "2026-10-18";
const ANSWERED = "2026-10-16T18:00:00Z";
const STAMP = "FICTIONAL-PORT-STAMP-NOT-INPUT-VERSION-CONVERSION";
let db: ScratchDatabase;
let f: Fixture;
let app: pg.Pool;
const owner = <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => ownerQuery<T>(db.ownerUrl, sql, params);
const ward = (index: number) => index === 0 ? f.tenant_id : f.other_tenant_id;
const driver = (index: number) => index === 0 ? f.actor_id : f.other_actor_id;

async function inWard<T>(index: number, action: (tx: Tx) => Promise<T>): Promise<T> {
  return withTransaction(app, async tx => {
    await setTransactionContext(tx, { tenantId: ward(index), actorId: driver(index), capabilities: ["member"] });
    return action(tx);
  });
}

before(async () => {
  db = await createScratchDatabase("sp_core");
  const applied = await migrate(db.ownerUrl, migrationsDir, await passwords());
  assert.ok(applied.includes("0006_matching_calendar_core"));
  assert.ok(applied.includes("0008_supply_matching_core"));
  f = await readFixture();
  await seedWards(db.ownerUrl, f, ANSWERED);
  app = new pg.Pool({ connectionString: db.appUrl, max: 2 });
  for (const index of [0, 1]) {
    const tenant = ward(index), person = driver(index);
    const household = ids.household[index]!, occurrence = ids.occurrence[index]!, car = ids.vehicle[index]!;
    await owner("INSERT INTO person (person_id,display_name,created_at) VALUES ($1,'Fictional ride-along',$2)", [ids.along[index], ANSWERED]);
    await owner("INSERT INTO membership (tenant_id,person_id,capabilities) VALUES ($1,$2,ARRAY['member']::text[])", [tenant, ids.along[index]]);
    for (const id of [person, ids.along[index]]) {
      await owner(`INSERT INTO people_profile (tenant_id,person_id,given_name,birth_date,sex,car_seat_need,account_state,message_language,created_by,created_at)
        VALUES ($1,$2,'Fictional member','1980-01-01','unspecified','none','claimed','en',$3,$4)`, [tenant, id, person, ANSWERED]);
    }
    await owner(`INSERT INTO household (tenant_id,household_id,started_on,created_by,created_at,revision)
      VALUES ($1,$2,'2026-01-01',$3,$4,2)`, [tenant, household, person, ANSWERED]);
    for (const id of [person, ids.along[index]]) {
      await owner(`INSERT INTO household_member (tenant_id,household_id,person_id,joined_on,added_by)
        VALUES ($1,$2,$3,'2026-01-01',$4)`, [tenant, household, id, person]);
    }
    await owner(`INSERT INTO event_series (tenant_id,series_id,label,start_local,duration_minutes,venue,effective_from,version)
      VALUES ($1,$2,'Fictional Sunday','11:00',60,'Fictional venue','2026-01-01',1)`, [tenant, ids.series[index]]);
    await owner(`INSERT INTO occurrence (tenant_id,occurrence_id,series_id,local_date,start_local,venue,status,revision,input_version,progress_version)
      VALUES ($1,$2,$3,$4,'11:00','Fictional venue','scheduled',1,7,0)`, [tenant, occurrence, ids.series[index], SUNDAY]);
    for (const vehicle of [car, ids.unlinked[index]]) {
      await owner(`INSERT INTO supply_physical_vehicle (vehicle_id,owner_person_id,seat_count,restraint_positions,revision,created_at,updated_at)
        VALUES ($1,$2,5,0,3,$3,$3)`, [vehicle, person, ANSWERED]);
    }
    await owner(`INSERT INTO supply_vehicle (tenant_id,vehicle_id,household_id,declared_by,label,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'Fictional sedan',$5,$5)`, [tenant, car, household, person, ANSWERED]);
    await owner(`INSERT INTO supply_driver_setup (tenant_id,person_id,volunteering,license_attested_at,tier,rest_switch,driving_vehicle_id,updated_at)
      VALUES ($1,$2,'driving',$3,'every_week_with_breaks',true,$4,$3)`, [tenant, person, ANSWERED, car]);
    await owner(`INSERT INTO supply_offer (tenant_id,offer_id,occurrence_id,sunday,driver_person_id,vehicle_id,show_phone_on_day,status,source,household_revision,vehicle_revision,phase,channel,answered_at)
      VALUES ($1,$2,$3,$4,$5,$6,false,'confirmed','resting_yes',2,3,'before_cutoff','app',$7)`, [tenant, ids.offer[index], occurrence, SUNDAY, person, car, ANSWERED]);
    for (const [legIndex, direction] of (["outbound", "return"] as const).entries()) {
      const commitments: string[] = [];
      for (const [resourceIndex, kind] of (["driver", "vehicle"] as const).entries()) {
        const commitment = `70000000-0000-4000-8000-${String(8100 + index * 10 + legIndex * 2 + resourceIndex).padStart(12, "0")}`;
        commitments.push(commitment);
        const start = legIndex === 0 ? "2026-10-18T13:00:00Z" : "2026-10-18T18:00:00Z";
        const end = legIndex === 0 ? "2026-10-18T15:00:00Z" : "2026-10-18T20:00:00Z";
        await owner(`INSERT INTO resource_commitment (tenant_id,commitment_id,resource_kind,resource_id,during)
          VALUES ($1,$2,$3,$4,tstzrange($5,$6,'[)'))`, [tenant, commitment, kind, kind === "driver" ? person : car, start, end]);
      }
      await owner(`INSERT INTO supply_offer_leg (tenant_id,offer_id,leg,driver_commitment_id,vehicle_commitment_id,
        occupancy_declared_by,occupancy_declared_at,occupancy_declared_count)
        VALUES ($1,$2,$3,$4,$5,$6,$7,1)`, [tenant, ids.offer[index], direction, ...commitments, person, ANSWERED]);
      await owner(`INSERT INTO supply_offer_leg_ride_along (tenant_id,offer_id,leg,position,person_id)
        VALUES ($1,$2,$3,1,$4)`, [tenant, ids.offer[index], direction, ids.along[index]]);
    }
    await owner("INSERT INTO supply_ride_along (tenant_id,offer_id,position,person_id) VALUES ($1,$2,1,$3)", [tenant, ids.offer[index], ids.along[index]]);
  }
});
after(async () => { await app?.end(); await db?.drop(); });

/** Explicit fictional ports: this does not establish production accepted history,
 * current phase, equipment compatibility, policy or numeric input_version conversion.
 * Scope/household queries below do use the same actual test Tx and RLS context.
 */
function fixtureReader(index: number) {
  const scope = { tenantId: ward(index), occurrenceId: ids.occurrence[index]!, inputVersion: STAMP };
  const ports: YesSupplyPorts = {
    snapshot: async (requested, tx) => {
      if (requested.tenantId !== scope.tenantId || requested.occurrenceId !== scope.occurrenceId || requested.inputVersion !== STAMP) return null;
      const rows = await tx.query<{ sunday: string; status: string }>("SELECT local_date::text AS sunday,status FROM occurrence WHERE tenant_id=$1 AND occurrence_id=$2", [scope.tenantId, scope.occurrenceId]);
      if (!rows[0]) return null;
      return { scope: { ...scope }, sunday: rows[0].sunday, localDate: "2026-10-17", scheduled: rows[0].status === "scheduled" };
    },
    disposition: async () => "automatic",
    acceptedReceipt: async () => "unknown", // Fixtures are web YES; no SMS chronology is invented.
    facts: async (_grant, row, tx) => {
      const h = await tx.query<{ household_id: string; revision: number }>(`SELECT h.household_id::text,h.revision FROM household h
        JOIN household_member m ON m.tenant_id=h.tenant_id AND m.household_id=h.household_id
        WHERE h.tenant_id=$1 AND m.person_id=$2 AND m.left_on IS NULL`, [scope.tenantId, row.driver_person_id]);
      if (!h[0]) return null;
      const leg = { origin: { placeId: "fictional-booked-place", revision: 1 }, departureBucket: SUNDAY + "T09",
        conditions: { directionMatches: true, withinTimeWindow: null, driverAvailable: null, vehicleAvailable: null, membershipActive: true,
          requiredFacts: [{ name: "fictional-full-fact-port", known: true }] } };
      return { driver: { id: row.driver_person_id, sex: null, birthDate: "1980-01-01", licenseAttested: true, fullTimeMissionary: false },
        vehicle: { vehicleId: row.vehicle_id, declaredSeats: row.seat_count, restraintPositions: [], providedRestraints: [], supportedNeeds: null },
        householdId: h[0].household_id, householdRevision: h[0].revision, membershipActive: true, resting: true,
        servedWorkload: 3, standingLegIds: [], twoCarsOptIn: false, limitsResolved: true, consent: "texts_stopped",
        rideAlongs: row.ride_alongs.map(id => ({ id: id!, sex: null, birthDate: "1980-01-01", role: "ride_along" as const,
          inDriverHousehold: true, restraint: null, seatOccupyingEquipment: 0, travelNeeds: [] })), legs: { outbound: leg, return: leg } };
    },
  };
  return { scope, reader: createYesSupplyReader(ports) };
}

test("0008 catalog retains six forced walls, exact FKs, live uniqueness and scoped physical vehicle declaration", async () => {
  // what_bug_this_catches: a missing RLS wall/real composite FK or accidental new global physical privilege.
  const tables = await owner<{ name: string; rls: boolean; forced: boolean }>(`SELECT c.relname AS name,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname`, [TABLES]);
  assert.equal(tables.length, 6); assert.ok(tables.every(t => t.rls && t.forced));
  const policies = await owner<{ tablename: string; roles: string[]; cmd: string; qual: string | null; with_check: string | null }>(
    "SELECT tablename,roles::text[] AS roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='public' AND tablename=ANY($1::text[])", [TABLES]);
  assert.equal(policies.length, 7);
  for (const p of policies) { assert.deepEqual(p.roles, ["seats_app"]); if (p.tablename === "supply_physical_vehicle" && p.cmd === "INSERT") {
      assert.equal(p.qual, null);
      assert.match(p.with_check ?? "", /owner_person_id/);
      assert.match(p.with_check ?? "", /seats.actor_id/);
      assert.match(p.with_check ?? "", /seats.tenant_id/);
      assert.match(p.with_check ?? "", /member.*ANY/);
      continue;
    }
    assert.ok(p.qual?.includes("seats.tenant_id"));
    if (p.tablename === "supply_physical_vehicle") { assert.equal(p.cmd, "SELECT"); assert.match(p.qual ?? "", /owner_person_id/); assert.match(p.qual ?? "", /EXISTS/); }
    else { assert.equal(p.cmd, "ALL"); assert.ok(p.with_check?.includes("seats.tenant_id")); } }
  const privileges = await owner<{ sel: boolean; ins: boolean; upd: boolean; del: boolean; worker: boolean }>(`SELECT
    has_table_privilege('seats_app','supply_physical_vehicle','SELECT') AS sel,
    has_table_privilege('seats_app','supply_physical_vehicle','INSERT') AS ins,
    has_table_privilege('seats_app','supply_physical_vehicle','UPDATE') AS upd,
    has_table_privilege('seats_app','supply_physical_vehicle','DELETE') AS del,
    EXISTS (SELECT 1 FROM pg_class c WHERE c.relname=ANY($1::text[]) AND
      (has_table_privilege('seats_worker',c.oid,'SELECT') OR has_table_privilege('seats_worker',c.oid,'INSERT') OR has_table_privilege('seats_worker',c.oid,'UPDATE') OR has_table_privilege('seats_worker',c.oid,'DELETE'))) AS worker`, [TABLES]);
  assert.deepEqual(privileges[0], { sel: true, ins: false, upd: false, del: false, worker: false });
  const roles = await owner<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>("SELECT rolname,rolsuper,rolbypassrls FROM pg_roles WHERE rolname='seats_app'");
  assert.equal(roles[0]?.rolsuper, false); assert.equal(roles[0]?.rolbypassrls, false);
  assert.equal((await owner("SELECT 1 FROM information_schema.role_table_grants WHERE table_schema='public' AND table_name=ANY($1::text[]) AND grantee='PUBLIC'", [TABLES])).length, 0);
  const definitions = await owner<{ table_name: string; definition: string }>(`SELECT c.relname AS table_name,pg_get_constraintdef(k.oid) AS definition
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid WHERE c.relname=ANY($1::text[])`, [TABLES]);
  assert.ok(definitions.some(k => k.table_name === "supply_vehicle" && /FOREIGN KEY \(tenant_id, household_id\) REFERENCES household/.test(k.definition)));
  assert.ok(definitions.some(k => k.table_name === "supply_offer" && /FOREIGN KEY \(tenant_id, occurrence_id\) REFERENCES occurrence/.test(k.definition)));
  assert.equal(definitions.filter(k => k.table_name === "supply_offer_leg" && /REFERENCES resource_commitment/.test(k.definition)).length, 2);
  const index = await owner<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND indexname='supply_offer_one_live_per_driver'");
  assert.match(index[0]!.indexdef, /UNIQUE/); assert.match(index[0]!.indexdef, /WHERE.*confirmed/);
  await assertWritableTablesForceRls(db.ownerUrl);
});

test("real app reader observes selected car, two legs, ordered ridealong and stored withdrawal; ledger remains global", async () => {
  // what_bug_this_catches: actual aggregation/joins or status filtering drifting from the reviewed reader, or tenant-keying a global booking wall.
  const { reader, scope } = fixtureReader(0);
  const positive = await inWard(0, tx => reader.yesOffersForMatching(scope, tx));
  assert.equal(positive.ok, true); if (!positive.ok) assert.fail("expected positive stored supply");
  assert.deepEqual(positive.snapshot.yesOffers.map(o => [o.offerId,o.direction,o.vehicle.vehicleId]), [
    [ids.offer[0] + ":outbound","outbound",ids.vehicle[0]], [ids.offer[0] + ":return","return",ids.vehicle[0]],
  ]);
  for (const offer of positive.snapshot.yesOffers) { assert.deepEqual(offer.rideAlongs.map(p => p.id), [ids.along[0]]); assert.equal(offer.vehicle.declaredSeats, 5); assert.deepEqual(offer.vehicle.restraintPositions, []); }
  for (const [kind, resource] of [["driver", f.actor_id], ["vehicle", ids.vehicle[0]]] as const) {
    await assert.rejects(() => owner(`INSERT INTO resource_commitment (tenant_id,commitment_id,resource_kind,resource_id,during)
      VALUES ($1,gen_random_uuid(),$2,$3,tstzrange('2026-10-18T14:00Z','2026-10-18T14:30Z','[)'))`, [f.other_tenant_id, kind, resource]), { code: "23P01" });
  }
  // Raw fixture withdrawal only, not a release command/outbox/rematch implementation.
  await owner(`UPDATE resource_commitment c SET during='empty'::tstzrange FROM supply_offer_leg l
    WHERE l.tenant_id=$1 AND l.offer_id=$2 AND c.tenant_id=l.tenant_id AND c.commitment_id IN(l.driver_commitment_id,l.vehicle_commitment_id)`, [f.tenant_id, ids.offer[0]]);
  await owner("UPDATE supply_offer SET status='withdrawn',withdrawn_at='2026-10-17T18:00Z' WHERE tenant_id=$1 AND offer_id=$2", [f.tenant_id, ids.offer[0]]);
  assert.deepEqual(await inWard(0, tx => reader.yesOffersForMatching(scope, tx)), { ok: true, snapshot: { scope, yesOffers: [] } });
  assert.equal((await owner("SELECT 1 FROM supply_offer_leg WHERE tenant_id=$1 AND offer_id=$2", [f.tenant_id, ids.offer[0]])).length, 2, "history/FK leg rows retained");
});

test("actual foreign-ward query and WITHCHECK deny; global owner visibility grants no foreign offers", async () => {
  // what_bug_this_catches: explicit foreign parameters bypassing tenant RLS or physical owner visibility becoming access to foreign ward data.
  assert.deepEqual(await inWard(0, tx => tx.query(YES_SUPPLY_SQL, [f.other_tenant_id, ids.occurrence[1]])), []);
  for (const table of ["supply_vehicle", "supply_offer", "supply_offer_leg", "supply_ride_along"]) {
    assert.deepEqual(await inWard(0, tx => tx.query(`SELECT 1 FROM ${table} WHERE tenant_id=$1`, [f.other_tenant_id])), []);
  }
  assert.equal((await inWard(0, tx => tx.query("SELECT 1 FROM supply_physical_vehicle WHERE vehicle_id=$1", [ids.unlinked[0]]))).length, 1, "own global car readable without a ward link");
  assert.deepEqual(await inWard(0, tx => tx.query("SELECT 1 FROM supply_physical_vehicle WHERE vehicle_id=ANY($1::uuid[])", [[ids.vehicle[1], ids.unlinked[1]]])), []);
  assert.deepEqual(await withTransaction(app, tx => tx.query("SELECT 1 FROM supply_offer")), [], "no context reveals no supply");
  await assert.rejects(() => inWard(0, tx => tx.query(`INSERT INTO supply_vehicle (tenant_id,vehicle_id,household_id,declared_by,label,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'foreign fixture',$5,$5)`, [f.other_tenant_id, ids.unlinked[1], ids.household[1], f.other_actor_id, ANSWERED])), { code: "42501" });
  await assert.rejects(() => inWard(0, tx => tx.query("UPDATE supply_physical_vehicle SET seat_count=6 WHERE vehicle_id=$1", [ids.vehicle[0]])), { code: "42501" });
});

test("real composite FKs and named-seat uniqueness reject cross-ward relationships", async () => {
  // what_bug_this_catches: household/occurrence identity linked by global UUID alone or duplicate named ridealongs becoming spare capacity.
  await assert.rejects(() => owner(`INSERT INTO supply_vehicle (tenant_id,vehicle_id,household_id,declared_by,label,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'bad household',$5,$5)`, [f.tenant_id, ids.unlinked[0], ids.household[1], f.actor_id, ANSWERED]), { code: "23503" });
  await assert.rejects(() => owner(`INSERT INTO supply_offer (tenant_id,offer_id,occurrence_id,sunday,driver_person_id,vehicle_id,status,source,household_revision,vehicle_revision,answered_at)
    VALUES ($1,gen_random_uuid(),$2,$3,$4,$5,'confirmed','friday_yes',2,3,$6)`, [f.tenant_id, ids.occurrence[1], SUNDAY, f.actor_id, ids.vehicle[0], ANSWERED]), { code: "23503" });
  await assert.rejects(() => owner("INSERT INTO supply_ride_along (tenant_id,offer_id,position,person_id) VALUES ($1,$2,2,$3)", [f.tenant_id, ids.offer[0], ids.along[0]]), { code: "23505" });
  await assert.rejects(() => owner("INSERT INTO supply_ride_along (tenant_id,offer_id,position,person_id) VALUES ($1,$2,2,$3)", [f.tenant_id, ids.offer[0], ids.along[1]]), { code: "23503" });
});
