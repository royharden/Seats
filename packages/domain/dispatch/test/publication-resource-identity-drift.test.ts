// what_bug_this_catches: a selected vehicle changed during resource-lock wait
// must not publish under the old locked resource IDs, even without revision drift.
// Two fixed actual public-function supplied-port cases, no real lock/storage.
import assert from "node:assert/strict";
import test from "node:test";
import { publishSundayPlan } from "../src/sunday-publication.ts";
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

const OLD_KEYS = ["driver:adult-a", "driver:adult-b", "vehicle:vehicle-a", "vehicle:vehicle-b"];
const NEW_ID = "synthetic-unlocked-vehicle";
for (const drift of [false, true]) test(`actual publication resource identity: ${drift ? "postlock vehicle drifts" : "pristine control"}`, async t => {
  const f = publicationFixture();
  const facts = () => { const { matrix: _m, now: _n, ...value } = f.input; return structuredClone(value); };
  const beforeFacts = facts(), beforeProposal = structuredClone(f.proposal), beforeCommand = structuredClone(f.command);
  const matrixBefore = f.input.matrix, nowBefore = f.input.now;
  const beforeCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(beforeCensus, []);
  assert.deepEqual(f.proposal.result.assignments.map(row => row.offerId), ["offer-a", "offer-b"]);
  const selectedKeys = () => f.input.offers.flatMap(offer => [`driver:${offer.driver.id}`, `vehicle:${offer.vehicle.vehicleId}`]).sort();
  assert.deepEqual(selectedKeys(), OLD_KEYS);
  const originalLock = f.repo.lockResources.bind(f.repo), originalSupply = f.repo.readSupply.bind(f.repo);
  const originalWrite = f.repo.writePublication.bind(f.repo);
  let afterOriginalLock = false, writeInvocations = 0;
  const supplyReads: { originalCallbackCompleted: boolean; afterOriginalLock: boolean; scope: unknown;
    offerIds: string[]; vehicleIds: string[]; driverIds: string[]; events: string[] }[] = [];
  const lockWitnesses: { originalCallbackCompleted: boolean; lockedKeys: string[]; freshKeys: string[];
    missingLockedKeys: string[]; changed: string[]; beforeCensus: string[]; afterCensus: string[] }[] = [];
  const lockResources: typeof f.repo.lockResources = async (...args) => {
    await originalLock(...args); // original token/active/exact resource-key guard FIRST
    assert.deepEqual(f.counters().events, PREVALIDATION.slice(0, 12));
    assert.equal(f.counters().resourceLocks, 1); assert.equal(supplyReads.length, 1);
    assert.equal(afterOriginalLock, false);
    const lockedKeys = args[1].map(row => `${row.kind}:${row.id}`);
    assert.deepEqual(lockedKeys, OLD_KEYS); assert.deepEqual(selectedKeys(), OLD_KEYS);
    const lockFacts = facts(), census = doubleOccupants(f.input, f.proposal.result.assignments);
    afterOriginalLock = true;
    if (drift) f.input.offers[1]!.vehicle.vehicleId = NEW_ID;
    const changed = changedLeaves(lockFacts, facts()), freshKeys = selectedKeys();
    assert.deepEqual(changed, drift ? ["offers.1.vehicle.vehicleId"] : []);
    assert.deepEqual(freshKeys, drift ? ["driver:adult-a", "driver:adult-b", "vehicle:synthetic-unlocked-vehicle", "vehicle:vehicle-a"] : OLD_KEYS);
    const missingLockedKeys = freshKeys.filter(key => !lockedKeys.includes(key));
    assert.deepEqual(missingLockedKeys, drift ? ["vehicle:synthetic-unlocked-vehicle"] : []);
    lockWitnesses.push({ originalCallbackCompleted: true, lockedKeys, freshKeys, missingLockedKeys, changed,
      beforeCensus: census, afterCensus: doubleOccupants(f.input, f.proposal.result.assignments) });
  };
  const readSupply: typeof f.repo.readSupply = async (...args) => {
    const actual = await originalSupply(...args); // original scoped callback FIRST, return untouched
    assert.ok(actual);
    const events = f.counters().events;
    assert.deepEqual(events, afterOriginalLock ? PREVALIDATION.slice(0, 16) : PREVALIDATION.slice(0, 10));
    supplyReads.push({ originalCallbackCompleted: true, afterOriginalLock, scope: structuredClone(actual.scope),
      offerIds: actual.yesOffers.map(row => row.offerId), vehicleIds: actual.yesOffers.map(row => row.vehicle.vehicleId),
      driverIds: actual.yesOffers.map(row => row.driver.id), events });
    return actual;
  };
  const writePublication: typeof f.repo.writePublication = async (...args) => {
    writeInvocations++; return await originalWrite(...args);
  };
  const repo = new Proxy(f.repo, { get(target, property, receiver) {
    if (property === "lockResources") return lockResources;
    if (property === "readSupply") return readSupply;
    if (property === "writePublication") return writePublication;
    return Reflect.get(target, property, receiver); // unknown callback guard remains active
  } });
  const answer = await publishSundayPlan(repo, f.command), counters = f.counters();
  assert.equal(lockWitnesses.length, 1); assert.equal(supplyReads.length, 2);
  assert.deepEqual(supplyReads.map(row => row.afterOriginalLock), [false, true]);
  assert.deepEqual(supplyReads.map(row => row.vehicleIds), [["vehicle-a", "vehicle-b"], ["vehicle-a", drift ? NEW_ID : "vehicle-b"]]);
  for (const row of supplyReads) {
    assert.deepEqual(row.offerIds, ["offer-a", "offer-b"]); assert.deepEqual(row.driverIds, ["adult-a", "adult-b"]);
    assert.deepEqual(row.scope, { tenantId: "synthetic-ward", occurrenceId: "synthetic-sunday", inputVersion: "1" });
  }
  assert.deepEqual(changedLeaves(beforeFacts, facts()), drift ? ["offers.1.vehicle.vehicleId"] : []);
  assert.equal(f.input.matrix, matrixBefore); assert.equal(f.input.now, nowBefore);
  assert.deepEqual(f.proposal, beforeProposal); assert.deepEqual(f.command, beforeCommand);
  const afterCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(afterCensus, []);
  assert.deepEqual(lockWitnesses[0]!.beforeCensus, []); assert.deepEqual(lockWitnesses[0]!.afterCensus, []);
  assert.equal(counters.demand, 2); assert.equal(counters.supply, 2); assert.equal(counters.context, 2);
  assert.equal(counters.resourceLocks, 1); assert.equal(counters.transactionCompleted, 1); assert.equal(counters.rollback, 0);
  assert.deepEqual(counters.unsafeWrittenOccupants, []);
  if (drift) {
    assert.deepEqual(answer, { family: "pairing_unavailable" });
    assert.deepEqual(counters.events, PREVALIDATION.slice(0, -1));
    assert.equal(counters.clock, 0); assert.equal(counters.resourceWindows, 0); assert.equal(writeInvocations, 0);
    assert.equal(counters.publicationWrites, 0); assert.equal(counters.receiptWrites, 0); assert.equal(counters.syntheticOutbox, 0);
    assert.deepEqual(f.writes, []);
  } else {
    assert.deepEqual(answer, { family: "committed", planId: "synthetic-plan" });
    assert.deepEqual(counters.events, [...PREVALIDATION, "resource-windows", "state", "authorize", "write", "clock"]);
    assert.equal(counters.clock, 2); assert.equal(counters.resourceWindows, 1); assert.equal(writeInvocations, 1);
    assert.equal(counters.publicationWrites, 1); assert.equal(counters.receiptWrites, 1); assert.equal(counters.syntheticOutbox, 1);
    assert.deepEqual(f.writes[0]!.result, beforeProposal.result);
    assert.deepEqual(doubleOccupants(f.input, f.writes[0]!.result.assignments), []);
  }
  t.diagnostic(JSON.stringify({ case: drift ? "postlock vehicle drifts" : "pristine control", nativeRuntime: process.version,
    answer, supplyReads, lockWitnesses, writeInvocations, beforeCensus, afterCensus,
    changedInputLeaves: changedLeaves(beforeFacts, facts()), proposalUnchanged: true, commandUnchanged: true,
    matrixNowUnchanged: true, counters, actualSyntheticWrites: f.writes }));
});
