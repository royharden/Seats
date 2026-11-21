// what_bug_this_catches: stored selected-route timing metadata cannot disagree
// with actual route facts and still publish. Five fixed supplied-port cases.
import assert from "node:assert/strict";
import test from "node:test";
import { publishSundayPlan } from "../src/sunday-publication.ts";
import { buildCandidate } from "../../../matching/src/index.ts";
import type { MatchResult } from "../../../matching/src/types.ts";
import { doubleOccupants, publicationFixture } from "./publication-validator.fixture.ts";

const PREVALIDATION = ["transaction", "authorize", "lock-occurrence", "authorize", "receipt-read",
  "lock-inputs", "proposal", "state", "demand", "supply", "context", "lock-resources", "state",
  "authorize", "demand", "supply", "context", "clock"];

// An inserted array element is one changed leaf; the exact inserted value is
// separately witnessed. No private validator predicate is copied here.
function changedLeaves(before: unknown, after: unknown, prefix = ""): string[] {
  if (Object.is(before, after)) return [];
  if (before !== null && after !== null && typeof before === "object" && typeof after === "object") {
    const a = before as Record<string, unknown>, b = after as Record<string, unknown>;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
      .flatMap(key => changedLeaves(a[key], b[key], prefix ? `${prefix}.${key}` : key));
  }
  return [prefix];
}

const cases: { name: string; leaf: string | null; mutate: (result: MatchResult) => void }[] = [
  { name: "pristine valid control", leaf: null, mutate: () => {} },
  { name: "addedMinutes differs", leaf: "assignments.0.addedMinutes", mutate: r => { r.assignments[0]!.addedMinutes += 1; } },
  { name: "stops differs", leaf: "assignments.0.stops", mutate: r => { r.assignments[0]!.stops += 1; } },
  { name: "timingQuality differs", leaf: "assignments.0.timingQuality", mutate: r => {
    r.assignments[0]!.timingQuality = r.assignments[0]!.timingQuality === "unknown" ? "exact" : "unknown";
  } },
  { name: "stopOffsets differs", leaf: "assignments.0.stopOffsets.0", mutate: r => {
    const row = r.assignments[0]!, offsets = [...row.stopOffsets];
    assert.ok(offsets.length > 0); assert.equal(typeof offsets[0], "number");
    offsets[0] = offsets[0]! + 1; row.stopOffsets = offsets;
  } },
];

for (const item of cases) test(`actual public timing envelope: ${item.name}`, async t => {
  const f = publicationFixture(), pristine = structuredClone(f.proposal.result);
  const { matrix, now, ...facts } = f.input;
  const inputBefore = structuredClone(facts), commandBefore = structuredClone(f.command);
  const metadata = (row: MatchResult["assignments"][number]) => ({ addedMinutes: row.addedMinutes,
    stops: row.stops, timingQuality: row.timingQuality, stopOffsets: [...row.stopOffsets] });
  // Actual public builder supplies route facts; leaf/census witnesses below are
  // separate from production selection validation. No solver or oracle runs.
  const rebuilt = pristine.assignments.map(row => {
    const offer = f.input.offers.find(o => o.offerId === row.offerId)!;
    const route = buildCandidate(f.input, offer, row.legIds.map(id => f.input.legs.find(l => l.legId === id)!));
    assert.equal(route.status, "feasible");
    assert.equal(route.candidateId, row.candidateId);
    return { addedMinutes: route.addedMinutes, stops: route.legIds.length,
      timingQuality: route.timingQuality, stopOffsets: [...route.stopOffsets] };
  });
  assert.deepEqual(pristine.assignments.map(metadata), rebuilt);
  const beforeCensus = doubleOccupants(f.input, pristine.assignments);
  assert.deepEqual(beforeCensus, []);
  item.mutate(f.proposal.result);
  const submitted = structuredClone(f.proposal), changed = changedLeaves(pristine, submitted.result);
  assert.deepEqual(changed, item.leaf === null ? [] : [item.leaf]);
  const afterCensus = doubleOccupants(f.input, submitted.result.assignments);
  assert.deepEqual(afterCensus, []);
  const answer = await publishSundayPlan(f.repo, f.command), counters = f.counters();
  const { matrix: afterMatrix, now: afterNow, ...afterFacts } = f.input;
  assert.deepEqual(afterFacts, inputBefore); assert.equal(afterMatrix, matrix); assert.equal(afterNow, now);
  assert.deepEqual(f.command, commandBefore); assert.deepEqual(f.proposal, submitted);
  t.diagnostic(JSON.stringify({ case: item.name, changed, nativeRuntime: process.version,
    rebuilt, submittedMetadata: submitted.result.assignments.map(metadata), beforeCensus, afterCensus,
    inputUnchanged: true, commandUnchanged: true, proposalUnchangedByPublication: true, answer, counters }));
  assert.equal(counters.demand, 2); assert.equal(counters.supply, 2); assert.equal(counters.context, 2);
  assert.equal(counters.resourceLocks, 1); assert.equal(counters.transactionCompleted, 1); assert.equal(counters.rollback, 0);
  assert.deepEqual(counters.unsafeWrittenOccupants, []);
  if (item.leaf === null) {
    assert.deepEqual(answer, { family: "committed", planId: "synthetic-plan" });
    assert.deepEqual(counters.events, [...PREVALIDATION, "resource-windows", "state", "authorize", "write", "clock"]);
    assert.equal(counters.resourceWindows, 1); assert.equal(counters.clock, 2);
    assert.equal(counters.publicationWrites, 1); assert.equal(counters.receiptWrites, 1); assert.equal(counters.syntheticOutbox, 1);
    assert.deepEqual(f.writes[0]!.result, pristine);
    assert.deepEqual(doubleOccupants(f.input, f.writes[0]!.result.assignments), []);
  } else {
    assert.deepEqual(answer, { family: "pairing_unavailable" }, "exact source-supported timing metadata refusal");
    assert.deepEqual(counters.events, PREVALIDATION);
    assert.equal(counters.resourceWindows, 0); assert.equal(counters.clock, 1);
    assert.equal(counters.publicationWrites, 0); assert.equal(counters.receiptWrites, 0); assert.equal(counters.syntheticOutbox, 0);
    // Returned refusal completes the fake transaction with no publication or
    // separate refusal receipt. Source protocol has no such receipt callback.
  }
});
