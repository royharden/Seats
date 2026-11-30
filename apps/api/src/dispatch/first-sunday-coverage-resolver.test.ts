/** Scripted transaction only: this checks selection and hand-off to the shared validator, not
 * PostgreSQL, RLS or the stored coverage/graph tables. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { CURRENT_FIRST_SUNDAY_COVERAGE_SQL, resolveFirstSundayCoverage } from "./first-sunday-coverage-resolver.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ward = id(1), occurrence = id(2), leader = id(3);
const source = { tenantId: ward, fixtureRef: "local-compose-stack-v1", authorityRef: "local-compose-stack-authority-v1", sourceRevision: 1 };
const stored = { coverage_id: id(10), input_version: "4", request_id: id(11), offer_id: id(12), rider_id: id(13), driver_id: id(14) };
const validated = { service_date: "2026-11-22", rider_birth: "1980-01-01", driver_birth: "1975-01-01", contact_id: null,
  contact_decision: "withheld", spouses: false, blocked: false };

function script(current: readonly Record<string, unknown>[], validator: readonly Record<string, unknown>[] = [validated]) {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const tx = { async query(sql: string, params: readonly unknown[] = []) {
    calls.push({ sql, params });
    if (sql === CURRENT_FIRST_SUNDAY_COVERAGE_SQL) return current.map(row => ({ ...row }));
    if (sql.includes("pg_advisory_xact_lock_shared")) return [{ locked: true }];
    if (sql.includes("FROM dispatch_first_sunday_coverage c JOIN occurrence o")) return validator.map(row => ({ ...row }));
    throw new Error("unexpected statement");
  } } as unknown as PublicationTx;
  return { tx, calls };
}

test("the one current stored coverage is selected and passed through the shared validator", async () => {
  const f = script([stored]);
  const result = await resolveFirstSundayCoverage(f.tx, { tenantId: ward, occurrenceId: occurrence }, leader, source, 0);
  assert.deepEqual(result?.coverage, { coverageId: id(10), inputVersion: "4", requestId: id(11), offerId: id(12), riderId: id(13), driverId: id(14) });
  assert.deepEqual(result?.relationships, { guardianLinks: [], spouses: [], blocks: [] });
  assert.equal(result?.serviceDate, "2026-11-22");
  assert.deepEqual(f.calls[0]?.params, [ward, occurrence, source.fixtureRef, source.authorityRef, 1]);
  // Same validator, same parameters as the pre-bound path: ids come from the stored record only.
  const check = f.calls.at(-1)!;
  assert.match(check.sql, /NOT EXISTS \(SELECT 1 FROM ride_request x/);
  assert.match(check.sql, /ARRAY\['outbound'\]/);
  assert.deepEqual(check.params, [ward, occurrence, "4", id(10), source.fixtureRef, source.authorityRef, 1, id(11), id(12), id(13), id(14), 0, leader, null, null]);
});

test("no current coverage, several current coverages or a validator refusal resolve nothing", async () => {
  const key = { tenantId: ward, occurrenceId: occurrence };
  const none = script([]);
  assert.equal(await resolveFirstSundayCoverage(none.tx, key, leader, source, 0), null);
  assert.equal(none.calls.length, 1);
  const several = script([stored, { ...stored, coverage_id: id(20) }]);
  assert.equal(await resolveFirstSundayCoverage(several.tx, key, leader, source, 0), null);
  assert.equal(several.calls.length, 1);
  // The validator returns no row when, for example, a second request or a cancelled/unconfirmed offer exists.
  assert.equal(await resolveFirstSundayCoverage(script([stored], []).tx, key, leader, source, 0), null);
});

test("another ward's source, malformed ids and a rider who is the driver are refused before validation", async () => {
  const other = script([stored]);
  assert.equal(await resolveFirstSundayCoverage(other.tx, { tenantId: id(99), occurrenceId: occurrence }, leader, source, 0), null);
  assert.equal(other.calls.length, 0);
  for (const change of [{ offer_id: "offer" }, { input_version: "0" }, { input_version: "2147483648" }, { driver_id: stored.rider_id }, { request_id: null }]) {
    const f = script([{ ...stored, ...change }]);
    assert.equal(await resolveFirstSundayCoverage(f.tx, { tenantId: ward, occurrenceId: occurrence }, leader, source, 0), null);
    assert.equal(f.calls.length, 1);
  }
});
