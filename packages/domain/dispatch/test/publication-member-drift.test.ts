// what_bug_this_catches: current requested-member facts read after the resource
// lock must reach genuine publication validation despite unchanged revision and
// proposal metadata. Two fixed synthetic public-function cases, no solver.
import assert from "node:assert/strict";
import test from "node:test";
import { buildCandidate } from "../../../matching/src/index.ts";
import { publishSundayPlan } from "../src/sunday-publication.ts";
import { doubleOccupants, publicationFixture } from "./publication-validator.fixture.ts";

const PREVALIDATION = ["transaction", "authorize", "lock-occurrence", "authorize", "receipt-read",
  "lock-inputs", "proposal", "state", "demand", "supply", "context", "lock-resources", "state",
  "authorize", "demand", "supply", "context", "clock"];

function changedLeaves(before: unknown, after: unknown, prefix = ""): string[] {
  if (Object.is(before, after)) return [];
  if (before !== null && after !== null && typeof before === "object" && typeof after === "object") {
    const a = before as Record<string, unknown>, b = after as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
      .flatMap(key => changedLeaves(a[key], b[key], prefix ? `${prefix}.${key}` : key));
  }
  return [prefix];
}

for (const drift of [false, true]) test(`actual post-lock requested member: ${drift ? "single member drift refuses" : "unchanged safe control commits"}`, async t => {
  const f = publicationFixture();
  const returning = f.input.legs.find(value => value.legId === "requested-adult:return");
  const returnOffer = f.input.offers.find(value => value.offerId === "offer-b");
  assert.ok(returning && returnOffer);
  // Shared initial supplied facts, BEFORE either public invocation: overlapping
  // cars are safe because adult-d is unrelated to either selected driver.
  returning.members = returning.members.map(value => ({ ...value, id: "adult-d" }));
  returnOffer.commitmentWindow = { from: "2026-10-11T16:15:00Z", to: "2026-10-11T16:45:00Z" };
  assert.deepEqual(doubleOccupants(f.input, f.proposal.result.assignments), []);
  for (const assignment of f.proposal.result.assignments) {
    const offer = f.input.offers.find(value => value.offerId === assignment.offerId);
    assert.ok(offer);
    const ordered = assignment.legIds.map(id => { const value = f.input.legs.find(leg => leg.legId === id); assert.ok(value); return value; });
    const rebuilt = buildCandidate(f.input, offer, ordered);
    assert.equal(rebuilt.status, "feasible");
    assert.equal(rebuilt.candidateId, assignment.candidateId);
    assert.equal(rebuilt.driverId, assignment.driverId);
    assert.deepEqual(rebuilt.stopOffsets, assignment.stopOffsets);
  }
  const storedBefore = structuredClone(f.proposal), commandBefore = structuredClone(f.command);
  const facts = () => {
    const { matrix: _m, now: _n, ...value } = f.input;
    return structuredClone(value);
  };
  const initialFacts = facts();
  const demandReads: { memberIds: string[]; scope: unknown; afterOriginalLock: boolean }[] = [];
  const lockWitnesses: { originalCallbackCompleted: boolean; changed: string[]; before: string[]; after: string[] }[] = [];
  let originalLockCompleted = false;
  const originalLock = f.repo.lockResources.bind(f.repo);
  const originalDemand = f.repo.readDemand.bind(f.repo);
  const lockResources: typeof f.repo.lockResources = async (...args) => {
    // Preserve the original token/active-transaction/resource-key guards BEFORE
    // touching fresh facts. This is a wrapper, not a replacement helper/backend.
    await originalLock(...args);
    assert.equal(f.counters().resourceLocks, 1);
    assert.equal(f.counters().demand, 1);
    originalLockCompleted = true;
    const beforeFacts = facts(), before = doubleOccupants(f.input, f.proposal.result.assignments);
    if (drift) returning.members = returning.members.map(value => ({ ...value, id: "adult-a" }));
    const changed = changedLeaves(beforeFacts, facts());
    assert.deepEqual(changed, drift ? ["legs.1.members.0.id"] : []);
    lockWitnesses.push({ originalCallbackCompleted: true, changed, before,
      after: doubleOccupants(f.input, f.proposal.result.assignments) });
  };
  const readDemand: typeof f.repo.readDemand = async (...args) => {
    const snapshot = await originalDemand(...args);
    assert.ok(snapshot);
    const leg = snapshot.confirmedLegs.find(value => value.legId === returning.legId);
    assert.ok(leg);
    demandReads.push({ memberIds: leg.members.map(value => value.id), scope: structuredClone(snapshot.scope), afterOriginalLock: originalLockCompleted });
    return snapshot;
  };
  const repo = new Proxy(f.repo, { get(target, property, receiver) {
    if (property === "lockResources") return lockResources;
    if (property === "readDemand") return readDemand;
    // Underlying immutable fixture proxy still throws for unplanned callbacks.
    return Reflect.get(target, property, receiver);
  } });
  const answer = await publishSundayPlan(repo, f.command), counters = f.counters();
  t.diagnostic(JSON.stringify({ case: drift ? "member drift" : "unchanged control", nativeRuntime: process.version,
    answer, demandReads, lockWitnesses, currentConflict: doubleOccupants(f.input, f.proposal.result.assignments), counters }));
  assert.equal(lockWitnesses.length, 1);
  assert.equal(lockWitnesses[0]!.originalCallbackCompleted, true);
  assert.deepEqual(lockWitnesses[0]!.before, []);
  assert.deepEqual(lockWitnesses[0]!.after, drift ? ["adult-a"] : []);
  assert.deepEqual(changedLeaves(initialFacts, facts()), drift ? ["legs.1.members.0.id"] : []);
  assert.deepEqual(f.proposal, storedBefore, "stored proposal/revisions/candidate IDs never changed");
  assert.deepEqual(f.command, commandBefore, "command scope/expected revisions never changed");
  assert.deepEqual(demandReads.map(value => [value.memberIds, value.afterOriginalLock]), [
    [["adult-d"], false], [[drift ? "adult-a" : "adult-d"], true],
  ]);
  assert.deepEqual(demandReads[0]!.scope, demandReads[1]!.scope);
  assert.equal(counters.demand, 2); assert.equal(counters.supply, 2); assert.equal(counters.context, 2);
  assert.equal(counters.resourceLocks, 1); assert.equal(counters.transactionCompleted, 1); assert.equal(counters.rollback, 0);
  assert.deepEqual(counters.unsafeWrittenOccupants, []);
  if (drift) {
    assert.deepEqual(answer, { family: "pairing_unavailable" });
    assert.deepEqual(counters.events, PREVALIDATION);
    assert.equal(counters.clock, 1); assert.equal(counters.resourceWindows, 0);
    assert.equal(counters.publicationWrites, 0); assert.equal(counters.receiptWrites, 0); assert.equal(counters.syntheticOutbox, 0);
  } else {
    assert.deepEqual(answer, { family: "committed", planId: "synthetic-plan" });
    assert.deepEqual(counters.events, [...PREVALIDATION, "resource-windows", "state", "authorize", "write", "clock"]);
    assert.equal(counters.clock, 2); assert.equal(counters.resourceWindows, 1);
    assert.equal(counters.publicationWrites, 1); assert.equal(counters.receiptWrites, 1); assert.equal(counters.syntheticOutbox, 1);
    assert.deepEqual(f.writes[0]!.result, storedBefore.result);
    assert.deepEqual(doubleOccupants(f.input, f.writes[0]!.result.assignments), []);
  }
});
