import assert from "node:assert/strict";
import test from "node:test";
import { applyClose } from "../src/answers.ts";
import { CloseConsumerTx, ids } from "./standing-close-consumer.fixture.ts";

const committed = { family: "committed", changedRequests: [] };
const ordinary = ["occurrenceLock", "clock", "requestIds"];
function preserved(tx: CloseConsumerTx): void {
  assert.deepEqual(tx.existingRequests, [{ requestId: ids.request, version: 7, phase: "received" }]);
  assert.deepEqual(tx.existingBookings, [{ requestId: ids.request, outcome: "booked", occurrenceId: ids.occurrence }]);
  assert.equal(Object.getOwnPropertyDescriptor(tx, "query")?.value, tx.query);
}

test("current ordinary-close default: before close skips standing callback after locked empty recomputation", async () => {
  const tx = new CloseConsumerTx({ now: ids.before });
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), committed);
  assert.deepEqual(tx.events, ordinary);
  assert.equal(tx.clockReads, 1); assert.deepEqual(tx.factsReads, []);
  assert.deepEqual(tx.fakeLeaderItems, []); assert.deepEqual(tx.declaredFakeStatusEffects, []);
  preserved(tx);
});

test("current ordinary-close equality invokes standing callback even with no changed requests and discards standing IDs", async () => {
  const tx = new CloseConsumerTx({ now: ids.close, standingBatches: [[{ participant_id: ids.person }]] });
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), committed);
  assert.deepEqual(tx.events, [...ordinary, "standingUpdate", "leaderInsert"]);
  assert.deepEqual(tx.calls.map(call => call.statement), ["occurrenceLock", "requestIds", "standingUpdate", "leaderInsert"]);
  assert.deepEqual(tx.calls[2]!.params, [ids.tenant, ids.occurrence]);
  assert.equal(tx.fakeLeaderItems.length, 1);
  assert.deepEqual(tx.calls[3]!.params, [ids.tenant, tx.fakeLeaderItems[0]!.itemId, ids.occurrence, ids.person, ids.close]);
  assert.deepEqual(tx.fakeLeaderItems[0], { itemId: tx.calls[3]!.params[1], personId: ids.person, reason: "standing_change_unconfirmed", createdAt: ids.close });
  assert.deepEqual(tx.declaredFakeStatusEffects, [{ personId: ids.person, status: "not_confirmed" }]);
  assert.equal(tx.clockReads, 1); assert.deepEqual(tx.factsReads, []); preserved(tx);
});

test("current ordinary-close default: after close invokes UPDATE with no standing rows and no call insert", async () => {
  const tx = new CloseConsumerTx({ now: ids.after, standingBatches: [[]] });
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), committed);
  assert.deepEqual(tx.events, [...ordinary, "standingUpdate"]);
  assert.deepEqual(tx.calls.at(-1)!.params, [ids.tenant, ids.occurrence]);
  assert.deepEqual(tx.fakeLeaderItems, []); assert.deepEqual(tx.declaredFakeStatusEffects, []);
  assert.equal(tx.clockReads, 1); assert.deepEqual(tx.factsReads, []); preserved(tx);
});

test("missing weekly_close capability returns forbidden without query clock facts or standing calls", async () => {
  const tx = new CloseConsumerTx({ now: ids.close, capability: false });
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), { family: "forbidden" });
  assert.deepEqual(tx.events, []); assert.deepEqual(tx.calls, []); assert.equal(tx.clockReads, 0);
  assert.deepEqual(tx.factsReads, []); assert.deepEqual(tx.fakeLeaderItems, []); preserved(tx);
});

test("missing occurrence returns forbidden after exact lock query with no later callbacks", async () => {
  const tx = new CloseConsumerTx({ now: ids.close, occurrenceMissing: true });
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), { family: "forbidden" });
  assert.deepEqual(tx.events, ["occurrenceLock"]);
  assert.deepEqual(tx.calls[0]!.params, [ids.tenant, ids.occurrence]); assert.equal(tx.clockReads, 0);
  assert.deepEqual(tx.factsReads, []); assert.deepEqual(tx.fakeLeaderItems, []); preserved(tx);
});

test("explicit missing rider facts stop after ordered locked reads before any standing or business write", async () => {
  const tx = new CloseConsumerTx({ now: ids.close, missingFacts: true });
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), { family: "missing_fact", fact: "member_facts" });
  assert.deepEqual(tx.events, [...ordinary, "requestLock", "requestRow", "riders", "answers", "legs", "facts"]);
  assert.deepEqual(tx.factsReads, [{ tenant: ids.tenant, people: [ids.person], on: "2026-11-15" }]);
  assert.equal(tx.clockReads, 1); assert.deepEqual(tx.fakeLeaderItems, []); assert.deepEqual(tx.declaredFakeStatusEffects, []);
  assert.ok(tx.calls.every(call => !["standingUpdate", "leaderInsert"].includes(call.statement)));
  preserved(tx);
});

test("scripted repeat close re-locks and re-samples then returns committed twice with only one fake leader item", async () => {
  const tx = new CloseConsumerTx({ now: ids.close, standingBatches: [[{ participant_id: ids.person }], []] });
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), committed);
  const firstItem = structuredClone(tx.fakeLeaderItems);
  assert.deepEqual(await applyClose(tx, tx.authorized, ids.occurrence, tx.clock, tx.deps), committed);
  assert.deepEqual(tx.events, [...ordinary, "standingUpdate", "leaderInsert", ...ordinary, "standingUpdate"]);
  assert.equal(tx.clockReads, 2); assert.equal(firstItem.length, 1); assert.deepEqual(tx.fakeLeaderItems, firstItem);
  assert.deepEqual(tx.declaredFakeStatusEffects, [{ personId: ids.person, status: "not_confirmed" }]);
  assert.deepEqual(tx.factsReads, []); preserved(tx);
});
