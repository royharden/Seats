import assert from "node:assert/strict";
import test from "node:test";
import { createDriverAckStore, type DriverAckCommand } from "../src/driver-ack.ts";
import { pgLatePool, withConfirmedLateTransaction, lateTransaction } from "../../late/src/postgres.ts";
import { ackFixture, ids, scope } from "../../../../apps/api/src/bootstrap/driver-ack-runtime.fixture.ts";
test("ack core requires a genuine active same-owner late Tx, not a query-shaped DTO", async t => {
  const f = ackFixture(); t.after(() => f.app.close()); const identity = await f.resolver.resolve(new Headers({ cookie: "seats=original" })); assert.ok(identity);
  assert.throws(() => lateTransaction({ query: async () => ({ rows: [] }) }), /not active/);
  const store = createDriverAckStore(identity);
  await withConfirmedLateTransaction(pgLatePool(f.pool), async db => {
    const current = await store.read(db, scope, { assignmentId: ids.assignment, direction: "outbound" }); assert.equal(current?.acknowledged, false);
  });
  assert.equal(f.inserts(), 0);
});
test("ack core captures exact selectors/versions before awaited authority; caller mutation cannot replace command", async t => {
  const f = ackFixture(); t.after(() => f.app.close()); const identity = await f.resolver.resolve(new Headers({ cookie: "seats=original" })); assert.ok(identity);
  const input: DriverAckCommand = { commandId: ids.command, assignmentId: ids.assignment, direction: "outbound", expectedTenantVersion: 19,
    expectedOccurrenceRevision: 4, expectedInputVersion: 7, expectedPlanRevision: 1 };
  await withConfirmedLateTransaction(pgLatePool(f.pool), async db => {
    const promise = createDriverAckStore(identity).record(db, scope, input); input.commandId = ids.otherRequest; input.expectedTenantVersion = 99;
    const result = await promise; assert.equal(result.code, "acknowledged"); if (result.code === "acknowledged") assert.equal(result.commandId, ids.command);
  });
  assert.equal(f.inserts(), 1);
});
