// what_bug_this_catches: an otherwise coherent stored proposal cannot publish
// after one selected-result integrity facet is corrupted. Genuine public path,
// nine fixed cases, synthetic ports only; no copied private validator.
import assert from "node:assert/strict";
import test from "node:test";
import { publishSundayPlan } from "../src/sunday-publication.ts";
import type { MatchResult } from "../../../matching/src/types.ts";
import { doubleOccupants, publicationFixture } from "./publication-validator.fixture.ts";

const BEFORE_VALIDATION = ["transaction", "authorize", "lock-occurrence", "authorize", "receipt-read",
  "lock-inputs", "proposal", "state", "demand", "supply", "context", "lock-resources", "state",
  "authorize", "demand", "supply", "context", "clock"];

// Independent metadata witness: compare leaves to the pristine valid fixture,
// proving exactly one intended result facet changed. This is not a replica of
// private validation or an oracle that accepts any returned error.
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
  { name: "valid adjacent proposal", leaf: null, mutate: () => {} },
  { name: "duplicate selected offer", leaf: "assignments.1.offerId", mutate: result => {
    result.assignments[1]!.offerId = result.assignments[0]!.offerId;
  } },
  { name: "requested leg absent from current demand", leaf: "assignments.0.legIds.0", mutate: result => {
    result.assignments[0]!.legIds = ["not-in-current-demand"];
  } },
  { name: "duplicate requested leg", leaf: "assignments.0.legIds.1", mutate: result => {
    result.assignments[0]!.legIds = [result.assignments[0]!.legIds[0]!, result.assignments[0]!.legIds[0]!];
  } },
  { name: "wrong selected driver", leaf: "assignments.0.driverId", mutate: result => {
    result.assignments[0]!.driverId = "adult-c";
  } },
  { name: "wrong candidate identity", leaf: "assignments.0.candidateId", mutate: result => {
    result.assignments[0]!.candidateId = "not-the-current-built-route";
  } },
  { name: "wrong result input version", leaf: "inputVersion", mutate: result => { result.inputVersion = "2"; } },
  { name: "wrong covered-leg declaration", leaf: "coveredLegIds.1", mutate: result => { result.coveredLegIds.pop(); } },
  { name: "wrong objective minutes", leaf: "objective.2", mutate: result => { result.objective[2]! += 1; } },
];

for (const item of cases) test(`actual public validator integrity: ${item.name}`, async t => {
  const f = publicationFixture();
  const pristine = structuredClone(f.proposal.result);
  // Fixture-only independent selected-person and literal metadata controls.
  assert.deepEqual(doubleOccupants(f.input, pristine.assignments), []);
  assert.deepEqual(pristine.assignments.map(row => [row.offerId, row.driverId, row.candidateId, row.legIds]), [
    ["offer-a", "adult-a", "offer-a|adult-c:outbound", ["adult-c:outbound"]],
    ["offer-b", "adult-b", "offer-b|requested-adult:return", ["requested-adult:return"]],
  ]);
  assert.equal(pristine.inputVersion, "1");
  assert.deepEqual(pristine.coveredLegIds, ["adult-c:outbound", "requested-adult:return"]);
  assert.deepEqual(pristine.unmet, []);
  assert.deepEqual(pristine.objective, [2, 0, -2, 0, 0, 0, 0, 0, 0, 0]);
  item.mutate(f.proposal.result);
  const changed = changedLeaves(pristine, f.proposal.result);
  assert.deepEqual(changed, item.leaf === null ? [] : [item.leaf]);
  const answer = await publishSundayPlan(f.repo, f.command), counters = f.counters();
  t.diagnostic(JSON.stringify({ case: item.name, changed, nativeRuntime: process.version, answer, counters }));
  assert.equal(counters.demand, 2); assert.equal(counters.supply, 2); assert.equal(counters.context, 2);
  assert.equal(counters.resourceLocks, 1);
  assert.equal(counters.transactionCompleted, 1); assert.equal(counters.rollback, 0);
  assert.deepEqual(counters.unsafeWrittenOccupants, []);
  if (item.leaf === null) {
    assert.deepEqual(answer, { family: "committed", planId: "synthetic-plan" });
    assert.deepEqual(counters.events, [...BEFORE_VALIDATION, "resource-windows", "state", "authorize", "write", "clock"]);
    assert.equal(counters.clock, 2); assert.equal(counters.resourceWindows, 1);
    assert.equal(counters.publicationWrites, 1); assert.equal(counters.receiptWrites, 1); assert.equal(counters.syntheticOutbox, 1);
    assert.deepEqual(f.writes[0]!.result, pristine);
    assert.deepEqual(doubleOccupants(f.input, f.writes[0]!.result.assignments), []);
  } else {
    assert.deepEqual(answer, { family: "pairing_unavailable" }, "exact validator refusal, never unrelated early error");
    assert.deepEqual(counters.events, BEFORE_VALIDATION);
    assert.equal(counters.clock, 1); assert.equal(counters.resourceWindows, 0);
    assert.equal(counters.publicationWrites, 0); assert.equal(counters.receiptWrites, 0); assert.equal(counters.syntheticOutbox, 0);
    // The source returns refusal normally; no separate refusal-receipt port is
    // required. Transaction completion above is not a publication commit.
  }
});
