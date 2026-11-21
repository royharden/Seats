import assert from "node:assert/strict";
import test from "node:test";
import { readSupplyPublicationCustody } from "../src/supply-custody.ts";
import type { PublicationTx } from "../src/publication-sql.ts";
const key = { tenantId: "ward", occurrenceId: "sunday", offerId: "offer", driverCommitmentId: "driver-reservation", vehicleCommitmentId: "car-reservation" };
test("custody binds both exact commitments/current active published leg; no mutation", async () => {
  for (const published of [false, true]) {
    const tx: PublicationTx = { async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      assert.deepEqual(params, Object.values(key)); assert.match(sql, /a.active/); assert.match(sql, /a.direction=r.direction/);
      assert.doesNotMatch(sql, /UPDATE|DELETE|INSERT/);
      return [{ driver_commitment_id: key.driverCommitmentId, vehicle_commitment_id: key.vehicleCommitmentId, published }] as unknown as T[];
    } };
    assert.equal(await readSupplyPublicationCustody(tx, key), published ? "published" : "unpublished");
  }
});
test("missing/mismatched custody is unavailable and SQL error escapes for rollback", async () => {
  for (const rows of [[], [{ driver_commitment_id: "foreign", vehicle_commitment_id: key.vehicleCommitmentId, published: false }]]) {
    const tx: PublicationTx = { async query<T extends Record<string, unknown>>() { return rows as unknown as T[]; } };
    assert.equal(await readSupplyPublicationCustody(tx, key), "unavailable");
  }
  await assert.rejects(readSupplyPublicationCustody({ async query() { throw Error("missing table"); } }, key), /rollback required/);
});
