import assert from "node:assert/strict";
import test from "node:test";
import { withConfirmedLateTransaction, type LatePool, type LateSql } from "../../late/src/postgres.ts";
import { appendDriverCardAddressAccess, DriverCardAuditUnavailable, type DriverCardAddressAccess } from "../src/address-read-audit.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const selected: DriverCardAddressAccess = { tenantId: id(1), occurrenceId: id(2), assignmentId: id(3), routeId: id(4), planId: id(5),
  planRevision: 2, requestId: id(6), requestVersion: 3, direction: "outbound", pickupSnapshotId: id(7), driverPersonId: id(8) };
// Only the external SQL transport/storage below is scripted. The actual
// confirmed transaction owner/realm and audit sink execute. This is NOT an
// AuthContext/contact grant or real PostgreSQL/DDL/ACL/RLS/FK assertion.
function transport() {
  let audit: Record<string, unknown>[] = [], snapshot: Record<string, unknown>[] = [], committed = false;
  let change: ((row: Record<string, unknown>) => Record<string, unknown>[]) | null = null;
  let barrier: (() => Promise<void>) | null = null;
  const state = { failInsert: false, loseCommit: false, released: 0, commits: 0, rollbacks: 0, discarded: 0 };
  const calls: { sql: string; args: readonly unknown[] }[] = [];
  const pool: LatePool = { async connect() { return {
    release(destroy?: boolean) { state.released++; if (destroy) state.discarded++; },
    async query<T extends Record<string, unknown>>(sql: string, args: readonly unknown[] = []) {
      calls.push({ sql, args }); let rows: Record<string, unknown>[] = [];
      if (/^BEGIN(?:\s|$)/i.test(sql)) { snapshot = structuredClone(audit); committed = false; }
      if (sql === "COMMIT") { committed = true; state.commits++; if (state.loseCommit) throw Error("synthetic lost commit response"); }
      if (sql === "ROLLBACK") { state.rollbacks++; if (!committed) audit = snapshot; }
      if (sql.includes("driver-card:address-access-audit")) {
        await barrier?.(); if (state.failInsert) throw Error("synthetic sensitive sentinel +15555550101 42 Example Road");
        const row: Record<string, unknown> = { access_id: id(9), tenant_id: args[0], occurrence_id: args[1], assignment_id: args[2], route_id: args[3],
          plan_id: args[4], plan_revision: args[5], request_id: args[6], request_version: args[7], direction: args[8], pickup_snapshot_id: args[9], actor_id: args[10],
          event_kind: "driver-card-address-release", recorded_at: "2026-10-18 13:05:00.123456+00", context_tenant: args[0], context_actor: args[10],
          actor_role: "seats_app", login_role: "seats_app", isolation: "read committed" };
        rows = change ? change(row) : [row]; audit.push(...rows);
      }
      // External SQL wire row cast only; never a transaction/identity/grant cast.
      return { rows: structuredClone(rows) as T[] };
    },
  }; } };
  return { pool, state, calls, audit: () => audit,
    change: (fn: typeof change) => { change = fn; }, barrier: (fn: typeof barrier) => { barrier = fn; } };
}
test("actual owned transaction records exact data tuple and preserves database timestamp precision", async () => {
  const f = transport(); const result = await withConfirmedLateTransaction(f.pool, db => appendDriverCardAddressAccess(db, selected));
  assert.deepEqual(result, { accessId: id(9), recordedAt: "2026-10-18 13:05:00.123456+00" });
  assert.equal(f.state.commits, 1); assert.equal(f.audit().length, 1);
  assert.deepEqual(f.calls.find(c => c.sql.includes("driver-card:address-access-audit"))?.args,
    [id(1), id(2), id(3), id(4), id(5), 2, id(6), 3, "outbound", id(7), id(8)]);
  assert.deepEqual(Object.keys(result), ["accessId", "recordedAt"]); // not an authority object or sensitive response
});
test("input mutation during awaited insert cannot replace captured actor/object/version", async () => {
  const f = transport(), key = { ...selected }; let release!: () => void;
  const pending = new Promise<void>(r => { release = r; }); f.barrier(() => pending);
  const work = withConfirmedLateTransaction(f.pool, async db => {
    const request = appendDriverCardAddressAccess(db, key); key.driverPersonId = id(10); key.pickupSnapshotId = id(11); key.planRevision = 99;
    release(); return request;
  });
  await work; assert.equal(f.audit()[0]?.actor_id, id(8)); assert.equal(f.audit()[0]?.pickup_snapshot_id, id(7)); assert.equal(f.audit()[0]?.plan_revision, 2);
});
test("raw or copied SQL facades cannot become the genuine owner realm", async () => {
  const f = transport(); const raw = await f.pool.connect(); await assert.rejects(appendDriverCardAddressAccess(raw, selected), DriverCardAuditUnavailable);
  await withConfirmedLateTransaction(f.pool, async db => {
    const copied: LateSql = { query: db.query }; await assert.rejects(appendDriverCardAddressAccess(copied, selected), DriverCardAuditUnavailable);
  });
  assert.equal(f.audit().length, 0);
});
test("retained genuine facade is unusable after commit, before any audit SQL", async () => {
  const f = transport(); let retained!: LateSql; await withConfirmedLateTransaction(f.pool, async db => { retained = db; });
  const calls = f.calls.length; await assert.rejects(appendDriverCardAddressAccess(retained, selected), DriverCardAuditUnavailable); assert.equal(f.calls.length, calls);
});
test("malformed/extra sensitive input is refused before any SQL operation", async () => {
  for (const key of [{ ...selected, tenantId: "foreign" }, { ...selected, planRevision: 0 }, { ...selected, requestVersion: 2147483647 },
    { ...selected, direction: "home" }, { ...selected, address: "synthetic must not be stored" }, { ...selected, [Symbol("extra")]: true }]) {
    const f = transport(); await assert.rejects(withConfirmedLateTransaction(f.pool, db => appendDriverCardAddressAccess(db, key as DriverCardAddressAccess)), DriverCardAuditUnavailable);
    assert.ok(!f.calls.some(c => c.sql.includes("driver-card:address-access-audit"))); assert.equal(f.state.commits, 0);
  }
});
for (const field of ["tenant_id", "occurrence_id", "assignment_id", "route_id", "plan_id", "request_id", "pickup_snapshot_id", "actor_id", "context_tenant", "context_actor"])
  test(`foreign ${field} cannot pass as the exact inserted receipt`, async () => {
    const f = transport(); f.change(row => [{ ...row, [field]: id(20) }]);
    await assert.rejects(withConfirmedLateTransaction(f.pool, db => appendDriverCardAddressAccess(db, selected)), DriverCardAuditUnavailable);
    assert.equal(f.audit().length, 0); assert.equal(f.state.commits, 0); assert.equal(f.state.rollbacks, 1);
  });
for (const [field, value] of [["plan_revision", 99], ["request_version", 99], ["direction", "return"], ["actor_role", "seats_worker"],
  ["login_role", "owner"], ["isolation", "repeatable read"], ["event_kind", "free form sensitive text"], ["recorded_at", "not a timestamp"], ["access_id", "not uuid"]] as const)
  test(`invalid ${field} fails closed and rolls back instead of releasing a receipt`, async () => {
    const f = transport(); f.change(row => [{ ...row, [field]: value }]);
    await assert.rejects(withConfirmedLateTransaction(f.pool, db => appendDriverCardAddressAccess(db, selected)), DriverCardAuditUnavailable);
    assert.equal(f.audit().length, 0); assert.equal(f.state.commits, 0);
  });
test("zero/duplicate SQL receipts and private storage errors have neutral failures", async () => {
  for (const mode of ["zero", "duplicate", "storage"] as const) {
    const f = transport(); if (mode === "storage") f.state.failInsert = true; else f.change(row => mode === "zero" ? [] : [row, row]);
    await assert.rejects(withConfirmedLateTransaction(f.pool, db => appendDriverCardAddressAccess(db, selected)), error => {
      assert.ok(error instanceof DriverCardAuditUnavailable); assert.equal(error.message, "Address access audit is unavailable."); return true;
    }); assert.equal(f.audit().length, 0); assert.equal(f.state.commits, 0);
  }
});
test("late genuine consumer denial rolls back audit; commit-response loss never releases a successful view", async () => {
  const f = transport(); await assert.rejects(withConfirmedLateTransaction(f.pool, async db => {
    await appendDriverCardAddressAccess(db, selected); throw Error("synthetic final current-session or source denial");
  })); assert.equal(f.audit().length, 0); assert.equal(f.state.commits, 0);
  const g = transport(); g.state.loseCommit = true; await assert.rejects(withConfirmedLateTransaction(g.pool, db => appendDriverCardAddressAccess(db, selected)));
  assert.equal(g.audit().length, 1, "lost response does not prove rollback; stored audit is a release attempt, never viewed evidence");
  assert.ok(g.state.discarded > 0);
});

// what_bug_this_catches: a late denial in a subsequent transaction must preserve
// the prior committed audit instead of accidentally keeping its pending insert.
test("late denial preserves an earlier committed audit across actual BEGIN isolation SQL", async () => {
  const f = transport();
  await withConfirmedLateTransaction(f.pool, db => appendDriverCardAddressAccess(db, selected));
  const prior = structuredClone(f.audit());
  await assert.rejects(withConfirmedLateTransaction(f.pool, async db => {
    await appendDriverCardAddressAccess(db, selected); throw Error("synthetic late current-source denial");
  }), /synthetic late current-source denial/);
  assert.deepEqual(f.audit(), prior); assert.equal(f.audit().length, 1);
  assert.ok(f.calls.some(call => /^BEGIN ISOLATION LEVEL READ COMMITTED$/i.test(call.sql)));
  assert.equal(f.state.commits, 1); assert.equal(f.state.rollbacks, 1);
});
