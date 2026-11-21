// what_bug_this_catches: receipt replay/conflict must bind the original plan
// without a second publication/receipt/outbox record or producer-stage replay.
// Existing return families are historical coverage; new exact recording witnesses.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { publishSundayPlan } from "../src/sunday-publication.ts";
import type { PublicationReceipt } from "../src/sunday-publication.ts";
import { doubleOccupants, publicationFixture } from "./publication-validator.fixture.ts";

const PREVALIDATION = ["transaction", "authorize", "lock-occurrence", "authorize", "receipt-read",
  "lock-inputs", "proposal", "state", "demand", "supply", "context", "lock-resources", "state",
  "authorize", "demand", "supply", "context", "clock"];

// Descend into added/removed object rows to witness every field leaf.
// This structural diff does not reproduce any production validator predicate.
function changedLeaves(before: unknown, after: unknown, prefix = ""): string[] {
  if (Object.is(before, after)) return [];
  if ((before !== null && typeof before === "object") || (after !== null && typeof after === "object")) {
    const a = (before !== null && typeof before === "object" ? before : {}) as Record<string, unknown>;
    const b = (after !== null && typeof after === "object" ? after : {}) as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
      .flatMap(key => changedLeaves(a[key], b[key], prefix ? `${prefix}.${key}` : key));
  }
  return [prefix];
}

const FIRST_TRACE = [...PREVALIDATION, "resource-windows", "state", "authorize", "write", "clock"];
const RECEIPT_TRACE = ["transaction", "authorize", "lock-occurrence", "authorize", "receipt-read"];
// Literal canonical fixture payloads, derived from the source operation namespace
// and fixed revision order. These witness digest binding, not a validator clone.
const FIRST_PAYLOAD = '["dispatch.publishSundayPlan.v1","synthetic-ward","synthetic-sunday","synthetic-leader","proposal-1","1","1","0","v2","1","1","0"]';
const CHANGED_PAYLOAD = '["dispatch.publishSundayPlan.v1","synthetic-ward","synthetic-sunday","synthetic-leader","other-synthetic-proposal","1","1","0","v2","1","1","0"]';
for (const conflict of [false, true]) test(`actual publication receipt: ${conflict ? "one proposal leaf conflicts" : "identical command replays"}`, async t => {
  const f = publicationFixture();
  const { matrix, now, ...facts } = f.input;
  const beforeFacts = structuredClone(facts), beforeProposal = structuredClone(f.proposal), beforeCommand = structuredClone(f.command);
  const beforeCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(beforeCensus, []);
  const expectedDigest = createHash("sha256").update(FIRST_PAYLOAD).digest("hex");
  const secondPayload = conflict ? CHANGED_PAYLOAD : FIRST_PAYLOAD;
  const secondDigest = createHash("sha256").update(secondPayload).digest("hex");
  assert.equal(secondDigest === expectedDigest, !conflict);
  const originalRead = f.repo.readReceipt.bind(f.repo), originalWrite = f.repo.writePublication.bind(f.repo);
  const receiptReads: { originalCallbackCompleted: boolean; scope: unknown; receipt: PublicationReceipt | null; events: string[] }[] = [];
  const originals: { receipt: PublicationReceipt; snapshot: PublicationReceipt }[] = [];
  const writes: { digest: string; planId: string }[] = [];
  let writeInvocations = 0;
  const readReceipt: typeof f.repo.readReceipt = async (...args) => {
    const receipt = await originalRead(...args); // original scoped/token/transaction guard FIRST
    const events = f.counters().events;
    assert.deepEqual(events, receiptReads.length === 0 ? RECEIPT_TRACE : [...FIRST_TRACE, ...RECEIPT_TRACE]);
    if (receipt) originals.push({ receipt, snapshot: structuredClone(receipt) });
    receiptReads.push({ originalCallbackCompleted: true, scope: structuredClone(args[1]), receipt: structuredClone(receipt), events });
    return receipt; // original receipt object returned untouched
  };
  const writePublication: typeof f.repo.writePublication = async (...args) => {
    writeInvocations++;
    const written = await originalWrite(...args);
    writes.push({ digest: args[2], planId: written.planId });
    return written;
  };
  const repo = new Proxy(f.repo, { get(target, property, receiver) {
    if (property === "readReceipt") return readReceipt;
    if (property === "writePublication") return writePublication;
    return Reflect.get(target, property, receiver); // unknown-callback and all original guards retained
  } });
  const first = await publishSundayPlan(repo, f.command), afterFirst = f.counters();
  assert.deepEqual(first, { family: "committed", planId: "synthetic-plan" });
  assert.deepEqual(afterFirst.events, FIRST_TRACE);
  assert.equal(afterFirst.transactionCompleted, 1); assert.equal(afterFirst.rollback, 0);
  assert.equal(afterFirst.publicationWrites, 1); assert.equal(afterFirst.receiptWrites, 1); assert.equal(afterFirst.syntheticOutbox, 1);
  assert.deepEqual(writes, [{ digest: expectedDigest, planId: "synthetic-plan" }]);
  assert.equal(writeInvocations, 1);
  const firstStoredWrite = structuredClone(f.writes);
  assert.deepEqual(firstStoredWrite[0]!.result, beforeProposal.result);
  const secondCommand = structuredClone(f.command);
  if (conflict) secondCommand.proposalId = "other-synthetic-proposal";
  const changedCommandLeaves = changedLeaves(beforeCommand, secondCommand);
  assert.deepEqual(changedCommandLeaves, conflict ? ["proposalId"] : []);
  assert.equal(secondCommand.commandId, beforeCommand.commandId);
  const secondBefore = structuredClone(secondCommand);
  const second = await publishSundayPlan(repo, secondCommand), counters = f.counters();
  assert.deepEqual(second, conflict ? { family: "idempotency_conflict" } : { family: "already_applied", planId: "synthetic-plan" });
  assert.deepEqual(counters.events, [...FIRST_TRACE, ...RECEIPT_TRACE]);
  assert.equal(receiptReads.length, 2); assert.equal(receiptReads[0]!.receipt, null);
  const boundReceipt = { digest: expectedDigest, planId: "synthetic-plan" };
  assert.deepEqual(receiptReads[1]!.receipt, boundReceipt);
  assert.deepEqual(receiptReads[0]!.scope, { ...beforeCommand, mode: "weekly_automatic" });
  assert.deepEqual(receiptReads[1]!.scope, { ...secondBefore, mode: "weekly_automatic" });
  assert.equal(originals.length, 1); assert.deepEqual(originals[0]!.receipt, originals[0]!.snapshot);
  assert.deepEqual(originals[0]!.snapshot, boundReceipt);
  assert.equal(writeInvocations, 1); assert.equal(writes.length, 1);
  assert.equal(counters.transactionCompleted, 2); assert.equal(counters.rollback, 0);
  assert.equal(counters.publicationWrites, 1); assert.equal(counters.receiptWrites, 1); assert.equal(counters.syntheticOutbox, 1);
  assert.equal(counters.demand, 2); assert.equal(counters.supply, 2); assert.equal(counters.context, 2);
  assert.equal(counters.resourceLocks, 1); assert.equal(counters.resourceWindows, 1); assert.equal(counters.clock, 2);
  assert.deepEqual(f.writes, firstStoredWrite);
  assert.deepEqual(counters.unsafeWrittenOccupants, []);
  const { matrix: afterMatrix, now: afterNow, ...afterFacts } = f.input;
  assert.deepEqual(afterFacts, beforeFacts); assert.equal(afterMatrix, matrix); assert.equal(afterNow, now);
  assert.deepEqual(f.command, beforeCommand); assert.deepEqual(secondCommand, secondBefore); assert.deepEqual(f.proposal, beforeProposal);
  const afterCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(afterCensus, []); assert.deepEqual(doubleOccupants(f.input, f.writes[0]!.result.assignments), []);
  t.diagnostic(JSON.stringify({ case: conflict ? "one proposal leaf conflicts" : "identical command replays", nativeRuntime: process.version,
    first, second, changedCommandLeaves, firstCommand: beforeCommand, secondCommand, canonicalFirstPayload: FIRST_PAYLOAD,
    canonicalSecondPayload: secondPayload, expectedDigest, secondDigest, writes, writeInvocations, receiptReads,
    originalReceiptUnchanged: true, afterFirst, counters, beforeCensus, afterCensus, inputUnchanged: true,
    originalCommandUnchanged: true, secondCommandUnchanged: true, proposalUnchanged: true, actualSyntheticWrites: f.writes }));
});
