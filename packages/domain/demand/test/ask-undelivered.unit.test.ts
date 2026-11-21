import assert from "node:assert/strict";
import test from "node:test";
import { recordAskUndelivered } from "../src/answers.ts";
import { AskUndeliveredTx, ids } from "./ask-undelivered.fixture.ts";

test("actual recordAskUndelivered inserts one native-ID leader item and returns created true without lookup or other writes", async () => {
  const tx = new AskUndeliveredTx("insert");
  const occurrenceBefore = structuredClone(tx.occurrenceRow);
  assert.equal(Object.getOwnPropertyDescriptor(tx, "query")?.value, tx.query);
  assert.deepEqual(tx.items, []);
  const result = await recordAskUndelivered(tx, tx.authorized, tx.envelope, tx.clock);
  assert.equal(tx.insertCandidates.length, 1);
  const candidate = tx.insertCandidates[0]!;
  assert.deepEqual(result, { family: "committed", itemId: candidate, created: true });
  assert.deepEqual(tx.events, ["occurrenceLock", "clock", "leaderInsert"]);
  assert.equal(tx.events.length, 3); assert.equal(tx.calls.length, 2); assert.equal(tx.clockReads, 1);
  assert.deepEqual(tx.calls.map(call => call.statement), ["occurrenceLock", "leaderInsert"]);
  assert.deepEqual(tx.calls[0]!.params, [ids.tenant, ids.occurrence]);
  assert.deepEqual(tx.calls[1]!.params, [ids.tenant, candidate, ids.occurrence, ids.person, ids.now]);
  assert.deepEqual(tx.fakeWrites, [tx.calls[1]]);
  assert.deepEqual(tx.items, [{ tenantId: ids.tenant, itemId: candidate, occurrenceId: ids.occurrence, personId: ids.person, reason: "ask_undelivered", createdAt: ids.now }]);
  assert.deepEqual(tx.occurrenceRow, occurrenceBefore, "occurrence clocks/versions are not changed");
});

test("actual recordAskUndelivered conflict looks up and returns the existing item with created false and no fake write", async () => {
  const tx = new AskUndeliveredTx("conflict");
  const itemsBefore = structuredClone(tx.items), occurrenceBefore = structuredClone(tx.occurrenceRow);
  assert.equal(Object.getOwnPropertyDescriptor(tx, "query")?.value, tx.query);
  assert.deepEqual(await recordAskUndelivered(tx, tx.authorized, tx.envelope, tx.clock), { family: "committed", itemId: ids.existingItem, created: false });
  assert.equal(tx.insertCandidates.length, 1); assert.notEqual(tx.insertCandidates[0], ids.existingItem, "losing generated candidate is not the returned identity");
  assert.deepEqual(tx.events, ["occurrenceLock", "clock", "leaderInsert", "leaderLookup"]);
  assert.equal(tx.events.length, 4); assert.equal(tx.calls.length, 3); assert.equal(tx.clockReads, 1);
  assert.deepEqual(tx.calls.map(call => call.statement), ["occurrenceLock", "leaderInsert", "leaderLookup"]);
  assert.deepEqual(tx.calls[0]!.params, [ids.tenant, ids.occurrence]);
  assert.deepEqual(tx.calls[1]!.params, [ids.tenant, tx.insertCandidates[0], ids.occurrence, ids.person, ids.now]);
  assert.deepEqual(tx.calls[2]!.params, [ids.tenant, ids.occurrence, ids.person]);
  assert.deepEqual(tx.fakeWrites, []); assert.deepEqual(tx.items, itemsBefore); assert.deepEqual(tx.occurrenceRow, occurrenceBefore);
});

test("actual recordAskUndelivered tenant mismatch refuses before invalid payload parsing Tx clock or native-ID insertion", async () => {
  const tx = new AskUndeliveredTx("tenant_refusal");
  const occurrenceBefore = structuredClone(tx.occurrenceRow);
  assert.deepEqual(tx.authorized.capabilities, ["messaging_worker"], "synthetic capability is present so tenant mismatch is the isolated refusal");
  assert.notEqual(tx.envelope.tenant_context, tx.authorized.tenantId); assert.equal(tx.envelope.payload, null);
  assert.deepEqual(await recordAskUndelivered(tx, tx.authorized, tx.envelope, tx.clock), { family: "forbidden" });
  assert.deepEqual(tx.events, []); assert.deepEqual(tx.calls, []); assert.equal(tx.clockReads, 0);
  assert.deepEqual(tx.fakeWrites, []); assert.deepEqual(tx.items, []); assert.deepEqual(tx.insertCandidates, []);
  assert.deepEqual(tx.occurrenceRow, occurrenceBefore);
});
