// what_bug_this_catches: missing/duplicate selected-offer resource windows or
// a nonfinite endpoint cannot reach publication after genuine route validation.
// Four fixed actual public-function supplied-port cases; no real backend.
import assert from "node:assert/strict";
import test from "node:test";
import { publishSundayPlan } from "../src/sunday-publication.ts";
import type { ResourceWindow } from "../src/sunday-publication.ts";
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

const WINDOW_KEYS = ["driverCommitmentId", "from", "offerId", "to", "vehicleCommitmentId"];
const cases = ["pristine control", "missing selected window", "duplicate selected window", "nonfinite endpoint"] as const;

for (const name of cases) test(`actual public resource-window envelope: ${name}`, async t => {
  const f = publicationFixture();
  const { matrix, now, ...facts } = f.input;
  const beforeFacts = structuredClone(facts), beforeProposal = structuredClone(f.proposal);
  const beforeCommand = structuredClone(f.command);
  const beforeCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(beforeCensus, []);
  const original = f.repo.readResourceWindows.bind(f.repo);
  const witnesses: { originalCallbackCompleted: boolean; before: ResourceWindow[]; returned: ResourceWindow[];
    changed: string[]; selectedCounts: number[]; finiteEndpoints: boolean[][] }[] = [];
  const readResourceWindows: typeof f.repo.readResourceWindows = async (...args) => {
    // Original scoped-token/active-transaction/selected-offer guards execute first.
    const rows = await original(...args);
    assert.equal(f.counters().resourceWindows, 1);
    assert.deepEqual(f.counters().events, [...PREVALIDATION, "resource-windows"]);
    assert.deepEqual(args[2], ["offer-a", "offer-b"]);
    const before = structuredClone([...rows]);
    assert.deepEqual(before, [
      { offerId: "offer-a", driverCommitmentId: "synthetic-driver-offer-a", vehicleCommitmentId: "synthetic-car-offer-a",
        from: "2026-10-11T16:00:00Z", to: "2026-10-11T16:30:00Z" },
      { offerId: "offer-b", driverCommitmentId: "synthetic-driver-offer-b", vehicleCommitmentId: "synthetic-car-offer-b",
        from: "2026-10-11T16:30:00Z", to: "2026-10-11T17:00:00Z" },
    ]);
    const returned = structuredClone(before);
    if (name === "missing selected window") returned.splice(1, 1);
    if (name === "duplicate selected window") returned.push(structuredClone(returned[0]!));
    if (name === "nonfinite endpoint") returned[0]!.from = "invalid-window-instant";
    const changed = changedLeaves(before, returned);
    const expectedLeaves = name === "missing selected window" ? WINDOW_KEYS.map(key => `1.${key}`)
      : name === "duplicate selected window" ? WINDOW_KEYS.map(key => `2.${key}`)
      : name === "nonfinite endpoint" ? ["0.from"] : [];
    assert.deepEqual(changed, expectedLeaves);
    // Array insertion/deletion changes all five row leaves, one window facet.
    const selectedCounts = ["offer-a", "offer-b"].map(id => returned.filter(row => row.offerId === id).length);
    assert.deepEqual(selectedCounts, name === "missing selected window" ? [1, 0]
      : name === "duplicate selected window" ? [2, 1] : [1, 1]);
    const finiteEndpoints = returned.map(row => [Number.isFinite(Date.parse(row.from)), Number.isFinite(Date.parse(row.to))]);
    assert.deepEqual(finiteEndpoints, returned.map((_, i) => [!(name === "nonfinite endpoint" && i === 0), true]));
    assert.deepEqual(rows, before, "original callback return remains untouched; mutation is confined to returned copy");
    witnesses.push({ originalCallbackCompleted: true, before, returned: structuredClone(returned), changed, selectedCounts, finiteEndpoints });
    return returned;
  };
  const repo = new Proxy(f.repo, { get(target, property, receiver) {
    if (property === "readResourceWindows") return readResourceWindows;
    return Reflect.get(target, property, receiver); // existing unknown-callback guard remains active
  } });
  const answer = await publishSundayPlan(repo, f.command), counters = f.counters();
  const { matrix: afterMatrix, now: afterNow, ...afterFacts } = f.input;
  assert.deepEqual(afterFacts, beforeFacts); assert.equal(afterMatrix, matrix); assert.equal(afterNow, now);
  assert.deepEqual(f.proposal, beforeProposal); assert.deepEqual(f.command, beforeCommand);
  const afterCensus = doubleOccupants(f.input, f.proposal.result.assignments);
  assert.deepEqual(afterCensus, []); assert.equal(witnesses.length, 1);
  assert.equal(counters.demand, 2); assert.equal(counters.supply, 2); assert.equal(counters.context, 2);
  assert.equal(counters.resourceLocks, 1); assert.equal(counters.resourceWindows, 1);
  assert.equal(counters.transactionCompleted, 1); assert.equal(counters.rollback, 0);
  assert.deepEqual(counters.unsafeWrittenOccupants, []);
  if (name === "pristine control") {
    assert.deepEqual(answer, { family: "committed", planId: "synthetic-plan" });
    assert.deepEqual(counters.events, [...PREVALIDATION, "resource-windows", "state", "authorize", "write", "clock"]);
    assert.equal(counters.clock, 2);
    assert.equal(counters.publicationWrites, 1); assert.equal(counters.receiptWrites, 1); assert.equal(counters.syntheticOutbox, 1);
    const written = f.writes[0]!;
    assert.deepEqual(written.result, beforeProposal.result);
    assert.deepEqual(written.resources, witnesses[0]!.before.flatMap(row => {
      const offer = f.input.offers.find(value => value.offerId === row.offerId)!;
      return [{ kind: "driver", id: offer.driver.id, commitmentId: row.driverCommitmentId, from: row.from, to: row.to },
        { kind: "vehicle", id: offer.vehicle.vehicleId, commitmentId: row.vehicleCommitmentId, from: row.from, to: row.to }];
    }));
    assert.deepEqual(doubleOccupants(f.input, written.result.assignments), []);
  } else {
    assert.deepEqual(answer, { family: name === "nonfinite endpoint" ? "time_unverified" : "temporarily_unavailable" });
    assert.deepEqual(counters.events, [...PREVALIDATION, "resource-windows"]);
    assert.equal(counters.clock, 1);
    assert.equal(counters.publicationWrites, 0); assert.equal(counters.receiptWrites, 0); assert.equal(counters.syntheticOutbox, 0);
    assert.deepEqual(f.writes, []);
  }
  t.diagnostic(JSON.stringify({ case: name, nativeRuntime: process.version, answer, witnesses, beforeCensus, afterCensus,
    inputUnchanged: true, commandUnchanged: true, proposalUnchanged: true, counters, actualSyntheticWrites: f.writes }));
});
