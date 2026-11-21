// Synthetic recording repository derived from the immutable A2357-005 fixture.
// No old .test.ts import/test registration, private-validator extraction or real backend.
import assert from "node:assert/strict";
import { buildCandidate, objectiveVector } from "../../../matching/src/index.ts";
import type { MatchInput, MatchResult } from "../../../matching/src/types.ts";
import { baseInput, driver, leg, matrixFrom, offer, person, place, vehicle, VENUE } from "../../../../evals/matching/fixture.ts";
import { type PlanWrite, type PublicationReceipt, type StoredProposal,
  type SundayRepository, type SundayState } from "../src/sunday-publication.ts";

type Assignment = Pick<MatchResult["assignments"][number], "offerId" | "legIds">;
const FIRST = { from: "2026-10-11T16:00:00Z", to: "2026-10-11T16:30:00Z" };
const ADJACENT = { from: FIRST.to, to: "2026-10-11T17:00:00Z" };

// Independent census of actual selected occupants and checked half-open windows.
// It calls no compatible/resourceConflict/solver/exhaustive-objective helper.
export function doubleOccupants(input: MatchInput, assignments: readonly Assignment[]): string[] {
  const chosen = assignments.map(assignment => {
    const selected = input.offers.find(value => value.offerId === assignment.offerId);
    assert.ok(selected?.commitmentWindow);
    const ids = [selected.driver.id, ...selected.rideAlongs.map(value => value.id)];
    for (const id of assignment.legIds) {
      const requested = input.legs.find(value => value.legId === id);
      assert.ok(requested);
      ids.push(...requested.members.map(value => value.id));
    }
    return { vehicle: selected.vehicle.vehicleId, ids: new Set(ids),
      from: Date.parse(selected.commitmentWindow.from), to: Date.parse(selected.commitmentWindow.to) };
  });
  const conflicts: string[] = [];
  for (let i = 0; i < chosen.length; i++) for (let j = i + 1; j < chosen.length; j++) {
    const a = chosen[i]!, b = chosen[j]!;
    if (a.vehicle === b.vehicle || a.from >= b.to || b.from >= a.to) continue;
    for (const id of a.ids) if (b.ids.has(id)) conflicts.push(id);
  }
  return [...new Set(conflicts)].sort();
}

export function publicationFixture() {
  const key = { tenantId: "synthetic-ward", occurrenceId: "synthetic-sunday" };
  const revisions = { tenant: "1", input: "1", progress: "0", policy: "v2", config: "1", occurrence: "1", plan: "0" };
  const secondWindow = ADJACENT;
  const a = driver("adult-a", "male"), b = driver("adult-b", "male");
  const offers = [
    offer("offer-a", a, vehicle("vehicle-a", 2), place("home-a"), { commitmentWindow: FIRST }),
    offer("offer-b", b, vehicle("vehicle-b", 2), place("home-b"), {
      direction: "return", departureBucket: "2026-10-11T16", commitmentWindow: secondWindow,
    }),
  ];
  const legs = [leg("adult-c:outbound", [person("adult-c", "male", 45)], place("pickup-c")),
    leg("requested-adult:return", [person(a.id, "male", 45)], place("dropoff-a"))];
  const cells: [string, string, number][] = [];
  const places = ["home-a", "home-b", "pickup-c", "dropoff-a", VENUE.placeId];
  for (const from of places) for (const to of places) if (from !== to) cells.push([from, to, 1]);
  const input = baseInput(legs, offers, matrixFrom(cells), { inputVersion: "1", maxPartiesPerRoute: 1, now: () => 0 });
  // Seed a pristine valid adjacent proposal from actual route builders.
  // Each new integrity case mutates only one stored result facet; no solver runs.
  const routes = offers.map((value, index) => buildCandidate(input, value, [legs[index]!]));
  assert.deepEqual(routes.map(value => value.status), ["feasible", "feasible"]);
  const result: MatchResult = {
    inputVersion: "1",
    assignments: routes.map(route => ({ offerId: route.offerId, driverId: route.driverId,
      candidateId: route.candidateId, legIds: [...route.legIds], addedMinutes: route.addedMinutes!,
      stops: route.legIds.length, stopOffsets: [...route.stopOffsets], timingQuality: route.timingQuality })),
    coveredLegIds: legs.map(value => value.legId).sort(), unmet: [],
    requests: legs.map(value => ({ requestId: value.requestId, status: "complete" as const })),
    objective: objectiveVector(routes, input, new Map(offers.map(value => [value.offerId, value]))),
    truncation: { enumerated: 2, budget: input.enumerationBudget, truncated: false, omittedLegSets: 0, cut: null },
    timedOut: false, budgetExhausted: null,
    stats: { candidates: 2, feasible: 2, localSearchMoves: 0, evaluations: 0, evaluationBudgetSpent: false, elapsedMs: 0 },
  };
  const state: SundayState = { scope: { ...key, inputVersion: "1" }, revisions,
    automaticPublishBefore: "2026-10-11T15:00:00Z", planningAllowed: true, occurrenceDate: input.occurrenceDate };
  const proposal: StoredProposal = { ...key, proposalId: "proposal-1", revisions,
    seed: input.seed, result, mode: "weekly_automatic" };
  const command = { ...key, actorId: "synthetic-leader", commandId: "command-1", proposalId: "proposal-1", expected: revisions };
  const events: string[] = [];
  const writes: PlanWrite[] = [], syntheticOutbox: string[] = [];
  const receipts = new Map<string, PublicationReceipt>();
  const tx = Object.freeze({ query: () => { throw new Error("SQL is forbidden in this synthetic repository"); } });
  let active = false, rollback = 0, transactionCompleted = 0;
  function step(token: typeof tx, name: string) { assert.equal(token, tx); assert.equal(active, true); events.push(name); }
  function scope(value: { tenantId: string; occurrenceId: string }) {
    assert.equal(value.tenantId, key.tenantId); assert.equal(value.occurrenceId, key.occurrenceId);
  }
  const target: SundayRepository<typeof tx> = {
    async transaction(work, mode) {
      assert.equal(active, false); assert.equal(mode, "publication"); active = true; events.push("transaction");
      const before = { writes: writes.length, outbox: syntheticOutbox.length, receipts: new Map(receipts) };
      try { const answer = await work(tx); transactionCompleted++; return answer; }
      catch (error) {
        rollback++; writes.length = before.writes; syntheticOutbox.length = before.outbox;
        receipts.clear(); for (const [id, receipt] of before.receipts) receipts.set(id, receipt);
        throw error;
      } finally { active = false; }
    },
    async authorized(token, value, actor, purpose) {
      step(token, "authorize"); scope(value); assert.equal(actor, command.actorId); assert.equal(purpose, "publish"); return true;
    },
    async readState(token, value) { step(token, "state"); scope(value); return structuredClone(state); },
    async readDemand(token, value) { step(token, "demand"); scope(value); return { scope: value, confirmedLegs: input.legs }; },
    async readSupply(token, value) { step(token, "supply"); scope(value); return { scope: value, yesOffers: input.offers }; },
    async readContext(token, value) {
      step(token, "context"); scope(value);
      const { legs: _l, offers: _o, inputVersion: _v, ...values } = input; return { scope: value, values };
    },
    async saveProposal() { throw new Error("No preparation/solver stage is allowed in this consumer regression"); },
    async readProposal(token, value, id) {
      step(token, "proposal"); scope(value); assert.equal(id, proposal.proposalId); return structuredClone(proposal);
    },
    async lockOccurrence(token, value) { step(token, "lock-occurrence"); scope(value); },
    async lockInputs(token, value) { step(token, "lock-inputs"); scope(value); },
    async lockResources(token, resources) {
      step(token, "lock-resources");
      // Expected lock keys reflect declared known offers, even a duplicate
      // stored assignment. This is port instrumentation, not selection validation.
      const keys = new Map<string, { kind: "driver" | "vehicle"; id: string }>();
      for (const assignment of proposal.result.assignments) {
        const selected = offers.find(value => value.offerId === assignment.offerId);
        assert.ok(selected, "this finite matrix never substitutes a foreign offer");
        for (const resource of [{ kind: "driver" as const, id: selected.driver.id },
          { kind: "vehicle" as const, id: selected.vehicle.vehicleId }]) keys.set(`${resource.kind}:${resource.id}`, resource);
      }
      assert.deepEqual(resources, [...keys].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => value));
    },
    async databaseNow(token) { step(token, "clock"); return "2026-10-11T14:00:00Z"; },
    async readResourceWindows(token, value, ids) {
      step(token, "resource-windows"); scope(value);
      return ids.map(id => { const selected = offers.find(value => value.offerId === id); assert.ok(selected?.commitmentWindow);
        return { offerId: id, driverCommitmentId: `synthetic-driver-${id}`, vehicleCommitmentId: `synthetic-car-${id}`, ...selected.commitmentWindow }; });
    },
    async readReceipt(token, value) { step(token, "receipt-read"); scope(value); return receipts.get(value.commandId) ?? null; },
    async writePublication(token, plan, digest) {
      step(token, "write"); scope(plan); writes.push(structuredClone(plan));
      // Explicit fake atomic port effects; these are not real outbox or DB rows.
      syntheticOutbox.push(plan.commandId); receipts.set(plan.commandId, { digest, planId: "synthetic-plan" });
      return { planId: "synthetic-plan" };
    },
  };
  const repo = new Proxy(target, { get(object, property, receiver) {
    if (!Object.hasOwn(object, property)) throw new Error(`Unplanned repository callback ${String(property)}`);
    return Reflect.get(object, property, receiver);
  } });
  const counters = () => ({ events: [...events], demand: events.filter(x => x === "demand").length,
    supply: events.filter(x => x === "supply").length, context: events.filter(x => x === "context").length,
    resourceLocks: events.filter(x => x === "lock-resources").length,
    clock: events.filter(x => x === "clock").length, resourceWindows: events.filter(x => x === "resource-windows").length,
    publicationWrites: writes.length, receiptWrites: receipts.size, syntheticOutbox: syntheticOutbox.length,
    transactionCompleted, rollback, unsafeWrittenOccupants: writes.flatMap(plan => doubleOccupants(input, plan.result.assignments)) });
  return { input, proposal, repo, command, writes, counters };
}
