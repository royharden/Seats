// what_bug_this_catches: final-clock refusal after a successful synthetic
// write must unwind recording transaction effects, not complete publication.
// Three fixed actual public-function cases; no real SQL/clock/storage claims.
import assert from "node:assert/strict";
import test from "node:test";
import { publishSundayPlan } from "../src/sunday-publication.ts";
import type { PlanWrite } from "../src/sunday-publication.ts";
import { doubleOccupants, publicationFixture } from "./publication-validator.fixture.ts";

const PREVALIDATION = ["transaction", "authorize", "lock-occurrence", "authorize", "receipt-read",
  "lock-inputs", "proposal", "state", "demand", "supply", "context", "lock-resources", "state",
  "authorize", "demand", "supply", "context", "clock"];

const FULL_TRACE = [...PREVALIDATION, "resource-windows", "state", "authorize", "write", "clock"];
const CUTOFF = "2026-10-11T15:00:00Z";
const cases = ["pristine control", "second clock exactly cutoff", "second clock null"] as const;

for (const name of cases) test(`actual publication final clock: ${name}`, async t => {
  const f = publicationFixture();
  const { matrix, now, ...facts } = f.input;
  const beforeFacts = structuredClone(facts), beforeProposal = structuredClone(f.proposal);
  const beforeCommand = structuredClone(f.command);
  const beforeCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(beforeCensus, []);
  const originalClock = f.repo.databaseNow.bind(f.repo);
  const originalWrite = f.repo.writePublication.bind(f.repo);
  // External witnesses deliberately survive the recording transaction's rollback.
  const witnessOrder: string[] = [];
  const attempts: { plan: PlanWrite; digest: string; returned: { planId: string };
    originalCallbackCompleted: boolean; effectsAfterOriginal: ReturnType<typeof f.counters> }[] = [];
  const clocks: { ordinal: number; original: string | null; returned: string | null;
    originalCallbackCompleted: boolean; effectsAfterOriginal: ReturnType<typeof f.counters> }[] = [];
  const writePublication: typeof f.repo.writePublication = async (...args) => {
    const returned = await originalWrite(...args);
    const effectsAfterOriginal = f.counters();
    assert.deepEqual(effectsAfterOriginal.events, FULL_TRACE.slice(0, -1));
    assert.equal(clocks.length, 1); assert.equal(attempts.length, 0);
    assert.equal(effectsAfterOriginal.publicationWrites, 1);
    assert.equal(effectsAfterOriginal.receiptWrites, 1); assert.equal(effectsAfterOriginal.syntheticOutbox, 1);
    assert.equal(effectsAfterOriginal.rollback, 0); assert.equal(effectsAfterOriginal.transactionCompleted, 0);
    assert.deepEqual(returned, { planId: "synthetic-plan" });
    witnessOrder.push("original write completed");
    attempts.push({ plan: structuredClone(args[1]), digest: args[2], returned: structuredClone(returned),
      originalCallbackCompleted: true, effectsAfterOriginal });
    return returned;
  };
  const databaseNow: typeof f.repo.databaseNow = async (...args) => {
    const original = await originalClock(...args), effectsAfterOriginal = f.counters();
    const ordinal = clocks.length + 1;
    assert.ok(ordinal === 1 || ordinal === 2);
    assert.equal(effectsAfterOriginal.clock, ordinal);
    assert.equal(original, "2026-10-11T14:00:00Z");
    assert.ok(Date.parse(original) < Date.parse(CUTOFF));
    if (ordinal === 1) {
      assert.deepEqual(effectsAfterOriginal.events, PREVALIDATION);
      assert.equal(attempts.length, 0);
      assert.equal(effectsAfterOriginal.publicationWrites, 0);
      assert.equal(effectsAfterOriginal.receiptWrites, 0); assert.equal(effectsAfterOriginal.syntheticOutbox, 0);
    } else {
      assert.deepEqual(effectsAfterOriginal.events, FULL_TRACE);
      assert.equal(attempts.length, 1);
      assert.equal(effectsAfterOriginal.publicationWrites, 1);
      assert.equal(effectsAfterOriginal.receiptWrites, 1); assert.equal(effectsAfterOriginal.syntheticOutbox, 1);
    }
    // Guarded original callback ALWAYS precedes the sole changed return value.
    const returned = ordinal === 2 && name === "second clock exactly cutoff" ? CUTOFF
      : ordinal === 2 && name === "second clock null" ? null : original;
    if (ordinal === 2 && name === "second clock exactly cutoff") assert.equal(Date.parse(returned!), Date.parse(CUTOFF));
    if (ordinal === 2 && name === "second clock null") assert.equal(returned, null);
    witnessOrder.push(`original clock ${ordinal} completed`);
    clocks.push({ ordinal, original, returned, originalCallbackCompleted: true, effectsAfterOriginal });
    return returned;
  };
  const repo = new Proxy(f.repo, { get(target, property, receiver) {
    if (property === "databaseNow") return databaseNow;
    if (property === "writePublication") return writePublication;
    return Reflect.get(target, property, receiver); // immutable unknown-callback guard stays active
  } });
  const answer = await publishSundayPlan(repo, f.command), counters = f.counters();
  assert.deepEqual(witnessOrder, ["original clock 1 completed", "original write completed", "original clock 2 completed"]);
  assert.equal(attempts.length, 1); assert.equal(clocks.length, 2);
  assert.deepEqual(clocks.map(row => row.returned), ["2026-10-11T14:00:00Z",
    name === "second clock exactly cutoff" ? CUTOFF : name === "second clock null" ? null : "2026-10-11T14:00:00Z"]);
  const changedReturnPaths = clocks.flatMap((row, i) => row.original === row.returned ? [] : [`clockReturns.${i}`]);
  assert.deepEqual(changedReturnPaths, name === "pristine control" ? [] : ["clockReturns.1"]);
  assert.deepEqual(attempts[0]!.plan.result, beforeProposal.result);
  assert.match(attempts[0]!.digest, /^[a-f0-9]{64}$/);
  const attemptedCensus = doubleOccupants(f.input, attempts[0]!.plan.result.assignments);
  assert.deepEqual(attemptedCensus, []);
  const { matrix: afterMatrix, now: afterNow, ...afterFacts } = f.input;
  assert.deepEqual(afterFacts, beforeFacts); assert.equal(afterMatrix, matrix); assert.equal(afterNow, now);
  assert.deepEqual(f.proposal, beforeProposal); assert.deepEqual(f.command, beforeCommand);
  assert.deepEqual(counters.events, FULL_TRACE);
  assert.equal(counters.demand, 2); assert.equal(counters.supply, 2); assert.equal(counters.context, 2);
  assert.equal(counters.resourceLocks, 1); assert.equal(counters.resourceWindows, 1); assert.equal(counters.clock, 2);
  assert.deepEqual(counters.unsafeWrittenOccupants, []);
  if (name === "pristine control") {
    assert.deepEqual(answer, { family: "committed", planId: "synthetic-plan" });
    assert.equal(counters.transactionCompleted, 1); assert.equal(counters.rollback, 0);
    assert.equal(counters.publicationWrites, 1); assert.equal(counters.receiptWrites, 1); assert.equal(counters.syntheticOutbox, 1);
    assert.deepEqual(f.writes, [attempts[0]!.plan]);
    assert.deepEqual(doubleOccupants(f.input, f.writes[0]!.result.assignments), []);
  } else {
    assert.deepEqual(answer, { family: name === "second clock exactly cutoff" ? "cutoff_closed" : "time_unverified" });
    assert.equal(counters.transactionCompleted, 0); assert.equal(counters.rollback, 1);
    assert.equal(counters.publicationWrites, 0); assert.equal(counters.receiptWrites, 0); assert.equal(counters.syntheticOutbox, 0);
    assert.deepEqual(f.writes, []);
  }
  t.diagnostic(JSON.stringify({ case: name, nativeRuntime: process.version, answer, witnessOrder, changedReturnPaths,
    clocks, attempts, beforeCensus, attemptedCensus, inputUnchanged: true, proposalUnchanged: true,
    commandUnchanged: true, finalCounters: counters, finalSyntheticWrites: f.writes }));
});
