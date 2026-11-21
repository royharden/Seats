import assert from "node:assert/strict";
import test from "node:test";
import { ackFixture, ids } from "./driver-ack-runtime.fixture.ts";

// Actual private-session/AuthContext/current-purpose/domain/confirmed Tx/API.
// The SQL wire source reflects factual changes made by request/supply writers;
// no synchronous assignment invalidation is fabricated. No actual PG claim.
const cases: [string, (f: ReturnType<typeof ackFixture>) => void][] = [
  ["withdrawn request with assignment still active", f => { f.state.legState = "cancelled"; f.state.currentRequestVersion++; f.state.inputVersion++; f.state.currentPeople = []; }],
  ["explicitly declined leg", f => { f.state.legIntent = "declined"; f.state.legState = ""; }],
  ["request awaiting new confirmation", f => { f.state.legState = "awaiting_confirmation"; }],
  ["newer current request version", f => { f.state.currentRequestVersion++; }],
  ["changed booked pickup", f => { f.state.currentPickupSnapshotId = ids.command; }],
  ["removed current rider", f => { f.state.currentPeople = []; }],
  ["new unassigned current rider", f => { f.state.currentPeople.push(ids.otherAssignment); }],
  ["inactive assigned person", f => { f.state.inactiveAssignedPeople = 1; }],
  ["withdrawn driver offer", f => { f.state.offerStatus = "withdrawn"; }],
  ["offer driver no longer matches stored route", f => { f.state.offerDriver = ids.otherRequest; }],
  ["offer vehicle no longer matches stored route", f => { f.state.offerVehicle = ids.otherAssignment; }],
  ["changed supply driver commitment", f => { f.state.offerDriverCommitment = ids.otherAssignment; }],
  ["changed supply vehicle commitment", f => { f.state.offerVehicleCommitment = ids.otherAssignment; }],
];
for (const [name, change] of cases) test(`current source refuses ${name} without an assignment invalidator`, async t => {
  const f = ackFixture(); t.after(() => f.app.close());
  // what_bug_this_catches: an unrelated authorization refusal must not pass a current-facts case.
  const baseline = await f.get(); assert.equal(baseline.statusCode, 200, baseline.body);
  assert.ok(f.calls.some(c => c.sql.includes("/* driver-ack:source */")));
  f.calls.length = 0; change(f); assert.equal(f.state.active, true);
  const read = await f.get(); assert.equal(read.statusCode, 403, read.body); assert.ok(!read.body.includes("context"));
  assert.ok(f.calls.some(c => c.sql.includes("/* driver-ack:source */")), "changed read must reach current ACK source");
  f.calls.length = 0;
  const body = f.body(); body.payload.input_version = f.state.inputVersion;
  const post = await f.post(body); assert.equal(post.statusCode, 403, post.body);
  assert.ok(f.calls.some(c => c.sql.includes("/* driver-ack:source */")), "changed POST must reach current ACK source");
  assert.equal(f.inserts(), 0); assert.equal(f.version(), 19); assert.equal(Object.keys(f.receipts()).length, 0);
});
for (const moment of ["driver-ack:receipt-write", "driver-ack:receipt"] as const)
test(`late current request withdrawal at ${moment} cannot release a new or replayed ACK`, async t => {
  const f = ackFixture(); t.after(() => f.app.close());
  const baseline = await f.get(); assert.equal(baseline.statusCode, 200, baseline.body);
  if (moment === "driver-ack:receipt") assert.equal((await f.post()).statusCode, 201);
  f.calls.length = 0; let reached = false;
  f.hook(sql => { if (sql.includes(moment)) { reached = true; f.state.legState = "cancelled"; f.state.currentPeople = []; } });
  const response = await f.post(); assert.ok([403, 503].includes(response.statusCode), response.body);
  assert.equal(reached, true, `must reach ${moment} mutation`);
  const mutationIndex = f.calls.findIndex(c => c.sql.includes(`/* ${moment} */`));
  assert.ok(mutationIndex >= 0 && f.calls.slice(mutationIndex + 1).some(c => c.sql.includes("/* driver-ack:source */")),
    "must re-read current source after the named mutation");
  if (moment === "driver-ack:receipt-write") {
    assert.equal(f.inserts(), 0); assert.equal(f.version(), 19); assert.equal(Object.keys(f.receipts()).length, 0);
  } else { assert.equal(f.inserts(), 1); assert.equal(f.version(), 20); }
  assert.ok(!response.body.includes("acknowledgedAt"));
});
