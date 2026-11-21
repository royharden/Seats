// what_bug_this_catches: a stored result cannot invent an unmet selected leg or
// misreport a complete request as partial while publishing the genuine routes.
// Three fixed actual-public-function cases; immutable synthetic fixture only.
import assert from "node:assert/strict";
import test from "node:test";
import { publishSundayPlan } from "../src/sunday-publication.ts";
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
  { name: "invented unmet declaration for an actually selected leg", leaf: "unmet.0", mutate: result => {
    result.unmet.push({ legId: "adult-c:outbound", reason: "no_seat", owner: "automatic" });
  } },
  { name: "complete request falsely declared partial", leaf: "requests.0.status", mutate: result => {
    result.requests[0]!.status = "partial";
  } },
];

for (const item of cases) test(`actual public unmet/summary validation: ${item.name}`, async t => {
  const f = publicationFixture(), pristine = structuredClone(f.proposal.result);
  assert.deepEqual(pristine.coveredLegIds, ["adult-c:outbound", "requested-adult:return"]);
  assert.deepEqual(pristine.unmet, []);
  assert.deepEqual(pristine.requests, [{ requestId: "req-adult-c", status: "complete" },
    { requestId: "req-requested-adult", status: "complete" }]);
  assert.deepEqual(doubleOccupants(f.input, pristine.assignments), []);
  item.mutate(f.proposal.result);
  const changed = changedLeaves(pristine, f.proposal.result);
  assert.deepEqual(changed, item.leaf === null ? [] : [item.leaf]);
  if (item.leaf === "unmet.0") {
    assert.ok(f.proposal.result.assignments.some(row => row.legIds.includes("adult-c:outbound")));
    assert.deepEqual(f.proposal.result.unmet, [{ legId: "adult-c:outbound", reason: "no_seat", owner: "automatic" }]);
  }
  if (item.leaf === "requests.0.status") {
    assert.equal(f.proposal.result.requests[0]!.status, "partial");
    assert.ok(f.input.legs.filter(row => row.requestId === "req-adult-c")
      .every(row => pristine.coveredLegIds.includes(row.legId)));
  }
  const answer = await publishSundayPlan(f.repo, f.command), counters = f.counters();
  t.diagnostic(JSON.stringify({ case: item.name, changed, nativeRuntime: process.version,
    declaredUnmet: f.proposal.result.unmet, declaredRequests: f.proposal.result.requests, answer, counters }));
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
    assert.deepEqual(answer, { family: "pairing_unavailable" }, "exact envelope refusal, not another error family");
    assert.deepEqual(counters.events, PREVALIDATION);
    assert.equal(counters.resourceWindows, 0); assert.equal(counters.clock, 1);
    assert.equal(counters.publicationWrites, 0); assert.equal(counters.receiptWrites, 0); assert.equal(counters.syntheticOutbox, 0);
    // Returned refusal completes the fake transaction with no publication or
    // separate refusal receipt. Source protocol has no such receipt callback.
  }
});
