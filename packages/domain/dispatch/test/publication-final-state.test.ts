// what_bug_this_catches: publication must stop on fresh final-state revision
// drift or planning denial after resource-window validation and before writes.
// Three fixed actual public-function supplied-port cases; no real auth/backend.
import assert from "node:assert/strict";
import test from "node:test";
import { publishSundayPlan } from "../src/sunday-publication.ts";
import type { SundayState } from "../src/sunday-publication.ts";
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

const FINAL_READ_TRACE = [...PREVALIDATION, "resource-windows", "state"];
const cases = ["pristine control", "third state input revision changes", "third state planning denied"] as const;

for (const name of cases) test(`actual publication final state: ${name}`, async t => {
  const f = publicationFixture();
  const { matrix, now, ...facts } = f.input;
  const beforeFacts = structuredClone(facts), beforeProposal = structuredClone(f.proposal);
  const beforeCommand = structuredClone(f.command);
  const beforeCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(beforeCensus, []);
  const originalRead = f.repo.readState.bind(f.repo);
  const originalWrite = f.repo.writePublication.bind(f.repo);
  const originalObjects: { value: SundayState; snapshot: SundayState }[] = [];
  const stateReads: { ordinal: number; originalCallbackCompleted: boolean; original: SundayState;
    returned: SundayState; changed: string[]; eventsAfterOriginal: string[] }[] = [];
  let writeInvocations = 0;
  const writePublication: typeof f.repo.writePublication = async (...args) => {
    writeInvocations++; // External invocation witness survives any fake rollback.
    return await originalWrite(...args); // preserve original active/scope/effect guards
  };
  const readState: typeof f.repo.readState = async (...args) => {
    const value = await originalRead(...args); // original token/scope/active guard FIRST
    const ordinal = stateReads.length + 1;
    assert.ok(ordinal >= 1 && ordinal <= 3);
    assert.equal(writeInvocations, 0);
    const eventsAfterOriginal = f.counters().events;
    assert.deepEqual(eventsAfterOriginal, ordinal === 1 ? PREVALIDATION.slice(0, 8)
      : ordinal === 2 ? PREVALIDATION.slice(0, 13) : FINAL_READ_TRACE);
    assert.equal(value.revisions.input, "1"); assert.equal(value.planningAllowed, true);
    assert.deepEqual(value.scope, { tenantId: "synthetic-ward", occurrenceId: "synthetic-sunday", inputVersion: "1" });
    const snapshot = structuredClone(value), returned = structuredClone(value);
    originalObjects.push({ value, snapshot });
    if (ordinal === 3 && name === "third state input revision changes") returned.revisions.input = "2";
    if (ordinal === 3 && name === "third state planning denied") returned.planningAllowed = false;
    const changed = changedLeaves(snapshot, returned);
    const expected = ordinal !== 3 || name === "pristine control" ? []
      : name === "third state input revision changes" ? ["revisions.input"] : ["planningAllowed"];
    assert.deepEqual(changed, expected);
    assert.deepEqual(value, snapshot, "original guarded state object is not mutated");
    stateReads.push({ ordinal, originalCallbackCompleted: true, original: snapshot,
      returned: structuredClone(returned), changed, eventsAfterOriginal });
    return returned;
  };
  const repo = new Proxy(f.repo, { get(target, property, receiver) {
    if (property === "readState") return readState;
    if (property === "writePublication") return writePublication;
    return Reflect.get(target, property, receiver); // existing unknown-callback guard stays active
  } });
  const answer = await publishSundayPlan(repo, f.command), counters = f.counters();
  assert.equal(stateReads.length, 3);
  for (const { value, snapshot } of originalObjects) assert.deepEqual(value, snapshot);
  assert.deepEqual(stateReads.map(row => row.original), Array.from({ length: 3 }, () => stateReads[0]!.original));
  const { matrix: afterMatrix, now: afterNow, ...afterFacts } = f.input;
  assert.deepEqual(afterFacts, beforeFacts); assert.equal(afterMatrix, matrix); assert.equal(afterNow, now);
  assert.deepEqual(f.proposal, beforeProposal); assert.deepEqual(f.command, beforeCommand);
  const afterCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(afterCensus, []);
  assert.equal(counters.demand, 2); assert.equal(counters.supply, 2); assert.equal(counters.context, 2);
  assert.equal(counters.resourceLocks, 1); assert.equal(counters.resourceWindows, 1);
  assert.equal(counters.transactionCompleted, 1); assert.equal(counters.rollback, 0);
  assert.deepEqual(counters.unsafeWrittenOccupants, []);
  if (name === "pristine control") {
    assert.deepEqual(answer, { family: "committed", planId: "synthetic-plan" });
    assert.deepEqual(counters.events, [...FINAL_READ_TRACE, "authorize", "write", "clock"]);
    assert.equal(counters.clock, 2); assert.equal(writeInvocations, 1);
    assert.equal(counters.publicationWrites, 1); assert.equal(counters.receiptWrites, 1); assert.equal(counters.syntheticOutbox, 1);
    assert.deepEqual(f.writes[0]!.result, beforeProposal.result);
    assert.deepEqual(doubleOccupants(f.input, f.writes[0]!.result.assignments), []);
  } else {
    assert.deepEqual(answer, { family: name === "third state input revision changes" ? "version_conflict" : "forbidden" });
    assert.deepEqual(counters.events, FINAL_READ_TRACE);
    assert.equal(counters.clock, 1); assert.equal(writeInvocations, 0);
    assert.equal(counters.publicationWrites, 0); assert.equal(counters.receiptWrites, 0); assert.equal(counters.syntheticOutbox, 0);
    assert.deepEqual(f.writes, []);
  }
  t.diagnostic(JSON.stringify({ case: name, nativeRuntime: process.version, answer, stateReads,
    writeInvocations, beforeCensus, afterCensus, originalStatesUnchanged: true, inputUnchanged: true,
    commandUnchanged: true, proposalUnchanged: true, counters, actualSyntheticWrites: f.writes }));
});
