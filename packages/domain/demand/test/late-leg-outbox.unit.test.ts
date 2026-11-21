import assert from "node:assert/strict";
import test from "node:test";
import { applyClose } from "../src/answers.ts";
import { occurrenceClocks, clockInstant, zonedToUtc } from "../../calendar/src/index.ts";
import { LateLegTx, ids, times, occurrence, expectedPayload } from "./late-leg-outbox.fixture.ts";

const readEvents = ["occurrenceLock", "clock", "requestIds", "requestLock", "requestRow", "riders", "answers", "legs", "facts"];
function assertFixedClockBoundary(now: string): void {
  const source = occurrence();
  const clocks = occurrenceClocks(source, new Date(now));
  assert.equal(clockInstant(clocks, "rider_ask").toISOString(), "2026-11-14T14:00:00.000Z");
  assert.equal(clockInstant(clocks, "ordinary_close").toISOString(), "2026-11-14T21:00:00.000Z");
  assert.equal(clockInstant(clocks, "resolve_cutoff").toISOString(), times.requiredFrom);
  assert.equal(zonedToUtc({ ...source.localDate, ...source.start }, source.timeZone), times.meeting);
  assert.ok(Date.parse(times.answer) < Date.parse(times.requiredFrom), "existing own YES predates the new requirement/cutoff");
  assert.equal(Date.parse(times.meeting) - Date.parse(times.beforeMeeting), 1);
}
function assertCommonReads(tx: LateLegTx): void {
  assert.equal(Object.getOwnPropertyDescriptor(tx, "query")?.value, tx.query);
  assert.equal(tx.clockReads, 1);
  assert.deepEqual(tx.factsReads, [{ tenant: ids.tenant, people: [ids.person], on: "2026-11-15" }]);
  assert.deepEqual(tx.booking, { requestId: ids.request, occurrenceId: ids.occurrence, outcome: "booked", changeStatus: "confirmed" });
  assert.equal(tx.calls.filter(call => call.statement === "standingUpdate").length, 1);
}

test("actual applyClose at meeting start hands cutoff-required late_pending return to leaders with exact outbox and version changes", async () => {
  assertFixedClockBoundary(times.meeting);
  const tx = new LateLegTx(times.meeting);
  assert.deepEqual([tx.returnState, tx.requestVersion, tx.occurrenceInputVersion, tx.outbox.length], ["late_pending", 7, 3, 0]);
  const result = await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps);
  assert.deepEqual(result, { family: "committed", changedRequests: [ids.request] });
  assert.deepEqual(tx.events, [...readEvents, "leaderInsert", "outboxInsert", "legUpdate", "requestVersion", "standingUpdate", "occurrenceVersion"]);
  assert.equal(tx.events.length, 15); assert.equal(tx.calls.length, 13);
  assert.deepEqual(tx.fakeWrites.map(call => call.statement), ["leaderInsert", "outboxInsert", "legUpdate", "requestVersion", "occurrenceVersion"]);
  assert.deepEqual([tx.returnState, tx.requestVersion, tx.occurrenceInputVersion], ["unmet", 8, 4]);
  assert.equal(tx.fakeLeaderItems.length, 1); assert.equal(tx.outbox.length, 1, "exactly one handoff outbox event");
  const item = tx.fakeLeaderItems[0]!, event = tx.outbox[0]!;
  assert.deepEqual(item, { itemId: item.itemId, personId: ids.person, reason: "late_leg_required", createdAt: times.meeting });
  assert.deepEqual(tx.calls.find(call => call.statement === "leaderInsert")!.params, [ids.tenant, item.itemId, ids.occurrence, ids.person, times.meeting]);
  assert.deepEqual(event, { outboxId: event.outboxId, commandId: event.commandId, intent: "demand.late_leg_handoff", payload: expectedPayload, createdAt: times.meeting });
  assert.deepEqual(tx.calls.find(call => call.statement === "outboxInsert")!.params, [ids.tenant, event.outboxId, event.commandId, "demand.late_leg_handoff", JSON.stringify(expectedPayload), times.meeting]);
  assert.deepEqual(tx.generatedIds, [item.itemId, event.outboxId, event.commandId]);
  assert.equal(new Set(tx.generatedIds).size, 3, "three distinct native random UUID roles; no fabricated return identity");
  assert.deepEqual(tx.calls.find(call => call.statement === "legUpdate")!.params, [ids.tenant, ids.request, "return", "unmet", null]);
  assert.deepEqual(tx.calls.find(call => call.statement === "requestVersion")!.params, [ids.tenant, ids.request, 7]);
  assert.deepEqual(tx.calls.find(call => call.statement === "occurrenceVersion")!.params, [ids.tenant, ids.occurrence, 3]);
  assertCommonReads(tx);
});

test("actual applyClose one millisecond before meeting keeps the same cutoff-required return late_pending with no handoff or version change", async () => {
  assertFixedClockBoundary(times.beforeMeeting);
  const tx = new LateLegTx(times.beforeMeeting);
  assert.deepEqual([tx.returnState, tx.requestVersion, tx.occurrenceInputVersion, tx.outbox.length], ["late_pending", 7, 3, 0]);
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), { family: "committed", changedRequests: [] });
  assert.deepEqual(tx.events, [...readEvents, "standingUpdate"]);
  assert.equal(tx.events.length, 10); assert.equal(tx.calls.length, 8);
  assert.deepEqual([tx.returnState, tx.requestVersion, tx.occurrenceInputVersion], ["late_pending", 7, 3]);
  assert.deepEqual(tx.fakeWrites, []); assert.deepEqual(tx.fakeLeaderItems, []); assert.deepEqual(tx.outbox, []); assert.deepEqual(tx.generatedIds, []);
  assert.equal(tx.calls.filter(call => ["leaderInsert", "outboxInsert", "legUpdate", "requestVersion", "occurrenceVersion"].includes(call.statement)).length, 0);
  assertCommonReads(tx);
});
