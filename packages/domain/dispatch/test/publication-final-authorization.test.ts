// what_bug_this_catches: a final authorization denial after pristine current
// state/window validation must stop before any publication write attempt.
// Two fixed public-function supplied-port cases; no actual principal adapter.
import assert from "node:assert/strict";
import test from "node:test";
import { publishSundayPlan } from "../src/sunday-publication.ts";
import type { ResourceWindow, SundayState } from "../src/sunday-publication.ts";
import { doubleOccupants, publicationFixture } from "./publication-validator.fixture.ts";

const PREVALIDATION = ["transaction", "authorize", "lock-occurrence", "authorize", "receipt-read",
  "lock-inputs", "proposal", "state", "demand", "supply", "context", "lock-resources", "state",
  "authorize", "demand", "supply", "context", "clock"];

const FINAL_AUTH_TRACE = [...PREVALIDATION, "resource-windows", "state", "authorize"];
for (const denyFinal of [false, true]) test(`actual publication final authorization: ${denyFinal ? "fourth return denies" : "pristine control"}`, async t => {
  const f = publicationFixture();
  const { matrix, now, ...facts } = f.input;
  const beforeFacts = structuredClone(facts), beforeProposal = structuredClone(f.proposal);
  const beforeCommand = structuredClone(f.command), normalized = { ...beforeCommand, mode: "weekly_automatic" };
  const beforeCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(beforeCensus, []);
  const originalAuth = f.repo.authorized.bind(f.repo), originalState = f.repo.readState.bind(f.repo);
  const originalWindows = f.repo.readResourceWindows.bind(f.repo), originalWrite = f.repo.writePublication.bind(f.repo);
  const stateReads: { original: SundayState; snapshot: SundayState }[] = [];
  const windowReads: { original: readonly ResourceWindow[]; snapshot: ResourceWindow[] }[] = [];
  const authReads: { ordinal: number; originalCallbackCompleted: boolean; scope: unknown; actor: string;
    purpose: string; mode: string | undefined; original: boolean; returned: boolean; eventsAfterOriginal: string[];
    stateReads: number; windowReads: number }[] = [];
  let writeInvocations = 0;
  const readState: typeof f.repo.readState = async (...args) => {
    const original = await originalState(...args);
    stateReads.push({ original, snapshot: structuredClone(original) });
    return original;
  };
  const readResourceWindows: typeof f.repo.readResourceWindows = async (...args) => {
    const original = await originalWindows(...args);
    assert.deepEqual(args[2], ["offer-a", "offer-b"]);
    windowReads.push({ original, snapshot: structuredClone([...original]) });
    return original;
  };
  const writePublication: typeof f.repo.writePublication = async (...args) => {
    writeInvocations++; // external invocation witness independent of effect arrays
    return await originalWrite(...args);
  };
  const authorized: typeof f.repo.authorized = async (...args) => {
    const original = await originalAuth(...args); // guarded token/scope/actor/purpose FIRST
    const ordinal = authReads.length + 1;
    assert.ok(ordinal >= 1 && ordinal <= 4); assert.equal(original, true);
    assert.deepEqual(args[1], normalized); assert.equal(args[2], "synthetic-leader");
    assert.equal(args[3], "publish"); assert.equal(args[4], "weekly_automatic");
    assert.equal(writeInvocations, 0);
    const eventsAfterOriginal = f.counters().events;
    assert.deepEqual(eventsAfterOriginal, FINAL_AUTH_TRACE.slice(0, [2, 4, 14, 21][ordinal - 1]!));
    assert.equal(stateReads.length, [0, 0, 2, 3][ordinal - 1]);
    assert.equal(windowReads.length, ordinal === 4 ? 1 : 0);
    const returned = denyFinal && ordinal === 4 ? false : original;
    authReads.push({ ordinal, originalCallbackCompleted: true, scope: structuredClone(args[1]), actor: args[2],
      purpose: args[3], mode: args[4], original, returned, eventsAfterOriginal,
      stateReads: stateReads.length, windowReads: windowReads.length });
    return returned;
  };
  const repo = new Proxy(f.repo, { get(target, property, receiver) {
    if (property === "authorized") return authorized;
    if (property === "readState") return readState;
    if (property === "readResourceWindows") return readResourceWindows;
    if (property === "writePublication") return writePublication;
    return Reflect.get(target, property, receiver); // existing unknown-callback guard remains
  } });
  const answer = await publishSundayPlan(repo, f.command), counters = f.counters();
  assert.equal(authReads.length, 4);
  assert.deepEqual(authReads.map(row => row.original), [true, true, true, true]);
  assert.deepEqual(authReads.map(row => row.returned), [true, true, true, !denyFinal]);
  const changedReturnPaths = authReads.flatMap((row, i) => row.original === row.returned ? [] : [`authorizationReturns.${i}`]);
  assert.deepEqual(changedReturnPaths, denyFinal ? ["authorizationReturns.3"] : []);
  assert.equal(stateReads.length, 3); assert.equal(windowReads.length, 1);
  const expectedState = { scope: { tenantId: "synthetic-ward", occurrenceId: "synthetic-sunday", inputVersion: "1" },
    revisions: beforeCommand.expected, automaticPublishBefore: "2026-10-11T15:00:00Z", planningAllowed: true,
    occurrenceDate: f.input.occurrenceDate };
  for (const { original, snapshot } of stateReads) {
    assert.deepEqual(snapshot, expectedState); assert.deepEqual(original, snapshot);
  }
  const expectedWindows = [
    { offerId: "offer-a", driverCommitmentId: "synthetic-driver-offer-a", vehicleCommitmentId: "synthetic-car-offer-a",
      from: "2026-10-11T16:00:00Z", to: "2026-10-11T16:30:00Z" },
    { offerId: "offer-b", driverCommitmentId: "synthetic-driver-offer-b", vehicleCommitmentId: "synthetic-car-offer-b",
      from: "2026-10-11T16:30:00Z", to: "2026-10-11T17:00:00Z" },
  ];
  assert.deepEqual(windowReads[0]!.snapshot, expectedWindows);
  assert.deepEqual(windowReads[0]!.original, windowReads[0]!.snapshot);
  const { matrix: afterMatrix, now: afterNow, ...afterFacts } = f.input;
  assert.deepEqual(afterFacts, beforeFacts); assert.equal(afterMatrix, matrix); assert.equal(afterNow, now);
  assert.deepEqual(f.command, beforeCommand); assert.deepEqual(f.proposal, beforeProposal);
  const afterCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(afterCensus, []);
  assert.equal(counters.demand, 2); assert.equal(counters.supply, 2); assert.equal(counters.context, 2);
  assert.equal(counters.resourceLocks, 1); assert.equal(counters.resourceWindows, 1);
  assert.equal(counters.transactionCompleted, 1); assert.equal(counters.rollback, 0);
  assert.deepEqual(counters.unsafeWrittenOccupants, []);
  if (denyFinal) {
    assert.deepEqual(answer, { family: "forbidden" });
    assert.deepEqual(counters.events, FINAL_AUTH_TRACE); assert.equal(counters.clock, 1);
    assert.equal(writeInvocations, 0);
    assert.equal(counters.publicationWrites, 0); assert.equal(counters.receiptWrites, 0); assert.equal(counters.syntheticOutbox, 0);
    assert.deepEqual(f.writes, []);
  } else {
    assert.deepEqual(answer, { family: "committed", planId: "synthetic-plan" });
    assert.deepEqual(counters.events, [...FINAL_AUTH_TRACE, "write", "clock"]); assert.equal(counters.clock, 2);
    assert.equal(writeInvocations, 1);
    assert.equal(counters.publicationWrites, 1); assert.equal(counters.receiptWrites, 1); assert.equal(counters.syntheticOutbox, 1);
    assert.deepEqual(f.writes[0]!.result, beforeProposal.result);
    assert.deepEqual(doubleOccupants(f.input, f.writes[0]!.result.assignments), []);
  }
  t.diagnostic(JSON.stringify({ case: denyFinal ? "fourth return denies" : "pristine control", nativeRuntime: process.version,
    answer, authReads, changedReturnPaths, stateSnapshots: stateReads.map(row => row.snapshot),
    windowSnapshots: windowReads.map(row => row.snapshot), writeInvocations, beforeCensus, afterCensus,
    originalStateWindowsUnchanged: true, inputUnchanged: true, commandUnchanged: true, proposalUnchanged: true,
    counters, actualSyntheticWrites: f.writes }));
});
