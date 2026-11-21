import assert from "node:assert/strict";
import test from "node:test";
import { applyClose } from "../src/answers.ts";
import { ChangedCloseTx, ids } from "./standing-close-changed.fixture.ts";

const firstEvents = ["occurrenceLock", "clock", "requestIds", "requestLock", "requestRow", "riders", "answers", "legs", "facts", "legUpdate", "requestVersion", "standingUpdate", "leaderInsert", "occurrenceVersion"];
const repeatEvents = ["occurrenceLock", "clock", "requestIds", "requestLock", "requestRow", "riders", "answers", "legs", "facts", "standingUpdate"];

test("actual close changes silent required outbound, returns request ID rather than standing person, and advances both source versions", async () => {
  const tx = new ChangedCloseTx();
  assert.equal(Object.getOwnPropertyDescriptor(tx, "query")?.value, tx.query);
  assert.deepEqual([tx.outboundState, tx.requestVersion, tx.occurrenceInputVersion, tx.standingStatus], ["awaiting_confirmation", 7, 3, "awaiting_contact"]);
  const result = await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps);
  assert.deepEqual(result, { family: "committed", changedRequests: [ids.request] });
  assert.notEqual(ids.request, ids.person);
  assert.deepEqual(tx.events, firstEvents); assert.equal(tx.calls.length, 12);
  assert.deepEqual([tx.outboundState, tx.requestVersion, tx.occurrenceInputVersion, tx.standingStatus], ["excluded_no_reply", 8, 4, "not_confirmed"]);
  assert.deepEqual(tx.fakeWrites.map(call => call.statement), ["legUpdate", "requestVersion", "standingUpdate", "leaderInsert", "occurrenceVersion"]);
  assert.deepEqual(tx.calls.find(call => call.statement === "legUpdate")!.params, [ids.tenant, ids.request, "outbound", "excluded_no_reply", null]);
  assert.deepEqual(tx.calls.find(call => call.statement === "requestVersion")!.params, [ids.tenant, ids.request, 7]);
  assert.deepEqual(tx.calls.find(call => call.statement === "occurrenceVersion")!.params, [ids.tenant, ids.occurrence, 3]);
  assert.equal(tx.fakeLeaderItems.length, 1);
  assert.deepEqual(tx.calls.find(call => call.statement === "leaderInsert")!.params, [ids.tenant, tx.fakeLeaderItems[0]!.itemId, ids.occurrence, ids.person, ids.now]);
  assert.deepEqual(tx.fakeLeaderItems[0], { itemId: tx.fakeLeaderItems[0]!.itemId, personId: ids.person, reason: "standing_change_unconfirmed", createdAt: ids.now });
  assert.equal(tx.clockReads, 1);
  assert.deepEqual(tx.factsReads, [{ tenant: ids.tenant, people: [ids.person], on: "2026-11-15" }]);
  assert.deepEqual(tx.outbox, []);
  assert.deepEqual(tx.booking, { requestId: ids.request, outcome: "booked", occurrenceId: ids.occurrence });
});

test("repeat actual close re-reads faithful updated state and makes no additional change or version advance", async () => {
  const tx = new ChangedCloseTx();
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), { family: "committed", changedRequests: [ids.request] });
  const writesAfterFirst = structuredClone(tx.fakeWrites);
  const itemsAfterFirst = structuredClone(tx.fakeLeaderItems);
  assert.deepEqual([tx.outboundState, tx.requestVersion, tx.occurrenceInputVersion, tx.standingStatus], ["excluded_no_reply", 8, 4, "not_confirmed"]);
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), { family: "committed", changedRequests: [] });
  assert.deepEqual(tx.events, [...firstEvents, ...repeatEvents]); assert.equal(tx.calls.length, 20);
  assert.deepEqual(tx.fakeWrites, writesAfterFirst); assert.equal(writesAfterFirst.length, 5);
  assert.deepEqual(tx.fakeLeaderItems, itemsAfterFirst); assert.equal(itemsAfterFirst.length, 1);
  assert.deepEqual([tx.outboundState, tx.requestVersion, tx.occurrenceInputVersion, tx.standingStatus], ["excluded_no_reply", 8, 4, "not_confirmed"]);
  assert.equal(tx.clockReads, 2);
  assert.deepEqual(tx.factsReads, [{ tenant: ids.tenant, people: [ids.person], on: "2026-11-15" }, { tenant: ids.tenant, people: [ids.person], on: "2026-11-15" }]);
  assert.equal(tx.calls.filter(call => call.statement === "legUpdate").length, 1);
  assert.equal(tx.calls.filter(call => call.statement === "requestVersion").length, 1);
  assert.equal(tx.calls.filter(call => call.statement === "occurrenceVersion").length, 1);
  assert.equal(tx.calls.filter(call => call.statement === "standingUpdate").length, 2);
  assert.deepEqual(tx.outbox, []);
  assert.deepEqual(tx.booking, { requestId: ids.request, outcome: "booked", occurrenceId: ids.occurrence });
});
