import assert from "node:assert/strict";
import test from "node:test";
import { baseInput, driver, leg, matrixFrom, offer, person, place, vehicle } from "../../../../evals/matching/fixture.ts";
import { canonicalInputVersion, prepareSundayPlan, publishSundayPlan, PublicationResourceConflict, type SundayRepository, type SundayState, type StoredProposal, type PublicationCommand, type PlanWrite, type PublicationReceipt } from "../src/sunday-publication.ts";
import { bindSundayProducers } from "../src/producer-bindings.ts";

function fixture() {
  const key = { tenantId: "riverside-fictional", occurrenceId: "sunday-fictional" };
  const revisions = { tenant: "19", input: "1", progress: "0", policy: "v2", config: "c1", occurrence: "1", plan: "0" };
  const input = baseInput([
    leg("party:outbound", [person("rider", "male", 30)], place("home")),
    leg("party:return", [person("rider", "male", 30)], place("home")),
  ], [
    offer("yes-out", driver("daniel", "male"), vehicle("car", 5), place("origin")),
    offer("yes-return", driver("daniel", "male"), vehicle("car", 5), place("origin"), { direction: "return" }),
  ], matrixFrom([
    ["origin", "home", 4], ["home", "riverside-chapel", 5], ["origin", "riverside-chapel", 7],
    ["riverside-chapel", "home", 5], ["home", "origin", 4], ["riverside-chapel", "origin", 7],
  ]), { inputVersion: "1", now: () => 0 });
  let state: SundayState = { scope: { ...key, inputVersion: "1" }, revisions, automaticPublishBefore: "2026-10-11T12:30:00Z", planningAllowed: true };
  let permitted = true;
  let published: PlanWrite[] = [];
  let receipts = new Map<string, PublicationReceipt>();
  const proposals = new Map<string, StoredProposal>();
  const events: string[] = [];
  let active = false;
  let clockValues: (string | null)[] = ["2026-10-11T12:29:59Z"];
  let fault: "none" | "resource" | "outbox" = "none";
  const repo: SundayRepository<object> = {
    async transaction(work) {
      assert.equal(active, false); active = true;
      const beforePlans = structuredClone(published); const beforeReceipts = new Map(receipts);
      const tx = {};
      try { return await work(tx); }
      catch (e) { published = beforePlans; receipts = beforeReceipts; events.push("rollback"); throw e; }
      finally { active = false; }
    },
    async authorized() { events.push("authorize"); return permitted; },
    async readState() { events.push("state"); return structuredClone(state); },
    async readDemand(tx, scope) { assert.ok(active); events.push("demand"); return { scope, confirmedLegs: input.legs }; },
    async readSupply(tx, scope) { assert.ok(active); events.push("supply"); return { scope, yesOffers: input.offers }; },
    async readContext(tx, scope) {
      assert.ok(active); events.push("context");
      const { legs: _l, offers: _o, inputVersion: _v, ...values } = input;
      return { scope, values };
    },
    async saveProposal(tx, proposal) { proposals.set(proposal.proposalId, structuredClone(proposal)); },
    async readProposal(tx, scope, id) { return proposals.get(id) ?? null; },
    async lockOccurrence() { events.push("lock-occurrence"); },
    async lockInputs() { events.push("lock-inputs"); },
    async lockResources(tx, resources) {
      events.push("lock-resources");
      assert.deepEqual(resources, [{ kind: "driver", id: "daniel" }, { kind: "vehicle", id: "car" }]);
    },
    async databaseNow() { events.push("clock"); return clockValues.length > 1 ? clockValues.shift()! : clockValues[0]!; },
    async readResourceWindows(tx, scope, ids) { return ids.map((id) => ({ offerId: id, driverCommitmentId: `driver-${id}`, vehicleCommitmentId: `car-${id}`, from: id === "yes-out" ? "2026-10-11T14:00:00Z" : "2026-10-11T16:00:00Z", to: id === "yes-out" ? "2026-10-11T15:00:00Z" : "2026-10-11T17:00:00Z" })); },
    async readReceipt(tx, command) { return receipts.get(`${command.actorId}/${command.commandId}`) ?? null; },
    async writePublication(tx, plan, digest) {
      events.push("write"); published.push(structuredClone(plan));
      if (fault === "resource") throw new PublicationResourceConflict("other ward private reservation");
      if (fault === "outbox") throw new Error("synthetic outbox unavailable");
      receipts.set(`${plan.actorId}/${plan.commandId}`, { digest, planId: "plan-1" });
      return { planId: "plan-1" };
    },
  };
  const command: PublicationCommand = { ...key, actorId: "leader", commandId: "command-1", proposalId: "proposal-1", expected: { ...revisions } };
  return { repo, input, key, command, events, proposals, get transactionActive(){return active;}, get plans() { return published; }, get state() { return state; }, set state(v) { state = v; }, set permitted(v: boolean) { permitted = v; }, set clock(v: (string | null)[]) { clockValues = v; }, set fault(v: typeof fault) { fault = v; }, async prepare() { return prepareSundayPlan(repo, key, "leader", "proposal-1"); } };
}

test("same-Tx snapshot solves outside locks; current validation publishes independent legs and commitments", async () => {
  // what_bug_this_catches: solving under publication locks, missing either leg, duplicate resource adoption.
  const f = fixture();
  const originalLookup = f.input.matrix.lookup;
  f.input.matrix.lookup = (...args) => { assert.equal(f.transactionActive, false,"solver must run after coherent read transaction releases its guards"); return originalLookup(...args); };
  assert.ok(await f.prepare());
  f.input.matrix.lookup = originalLookup;
  f.events.length = 0;
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "committed", planId: "plan-1" });
  assert.deepEqual(f.plans[0]!.result.coveredLegIds, ["party:outbound", "party:return"]);
  assert.equal(f.plans[0]!.resources.length, 4);
  assert.ok(f.plans[0]!.resources.every((r) => r.commitmentId));
  assert.ok(f.events.indexOf("lock-occurrence") < f.events.indexOf("lock-inputs"));
  assert.ok(f.events.indexOf("lock-inputs") < f.events.indexOf("lock-resources"));
  assert.ok(f.events.indexOf("lock-resources") < f.events.indexOf("clock"));
  assert.equal(f.events.at(-1), "clock");
});

for (const revision of ["tenant", "input", "progress", "policy", "config", "occurrence", "plan"] as const) {
  test(`stale ${revision} refuses without any plan`, async () => {
    // what_bug_this_catches: proposal accepted against a changed policy/progress/config/input revision.
    const f = fixture(); await f.prepare();
    f.state.revisions[revision] = revision === "input" ? "2" : "changed";
    assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "version_conflict" });
    assert.equal(f.plans.length, 0);
  });
}

for (const now of ["2026-10-11T12:30:00Z", "2026-10-11T12:30:01Z", null, "invalid"]) {
  test(`post-lock database clock ${now} fails closed`, async () => {
    // what_bug_this_catches: request-arrival clock bypasses strict cutoff or missing DB time.
    const f = fixture(); await f.prepare(); f.clock = [now];
    assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: now === null || now === "invalid" ? "time_unverified" : "cutoff_closed" });
    assert.equal(f.plans.length, 0);
  });
}

test("crossing cutoff after durable writes throws and rolls back plan AND receipt", async () => {
  // what_bug_this_catches: returning cutoff_closed commits partial plan/outbox writes.
  const f = fixture(); await f.prepare(); f.clock = ["2026-10-11T12:29:59Z", "2026-10-11T12:30:00Z"];
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "cutoff_closed" });
  assert.ok(f.events.includes("write")); assert.ok(f.events.includes("rollback")); assert.equal(f.plans.length, 0);
  f.clock = ["2026-10-11T12:29:59Z"];
  assert.equal((await publishSundayPlan(f.repo, f.command)).family, "committed");
});

test("retry replays one receipt; payload reuse conflicts; authority still required", async () => {
  // what_bug_this_catches: retries duplicate effects, changed proposal reuses command, revoked reader sees receipt.
  const f = fixture(); await f.prepare(); await publishSundayPlan(f.repo, f.command);
  f.clock = ["2026-10-11T13:00:00Z"];
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "already_applied", planId: "plan-1" });
  assert.deepEqual(await publishSundayPlan(f.repo, { ...f.command, proposalId: "other" }), { family: "idempotency_conflict" });
  f.permitted = false;
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "forbidden" });
  assert.equal(f.plans.length, 1);
});

test("changed occurrence under one command conflicts while exact retry preserves the original plan", async () => {
  // what_bug_this_catches: receipt PK is tenant/actor/command, so another Sunday's
  // payload must not replay the first Sunday's plan even with identical proposal/revisions.
  const f = fixture(); await f.prepare();
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "committed", planId: "plan-1" });
  assert.deepEqual(await publishSundayPlan(f.repo, { ...f.command, occurrenceId: "another-sunday" }), { family: "idempotency_conflict" });
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "already_applied", planId: "plan-1" });
  assert.equal(f.plans.length, 1);
  assert.equal(f.plans[0]!.occurrenceId, f.command.occurrenceId);
  assert.equal(f.events.filter((e) => e === "write").length, 1);
});

test("async command mutation cannot separate digest scope from the authorized persisted Sunday", async () => {
  // what_bug_this_catches: caller mutation after an await changes scope/revisions
  // while an earlier digest still authenticates the original payload.
  const f = fixture(); await f.prepare();
  const original = { ...f.command, expected: { ...f.command.expected } };
  f.repo.lockOccurrence = async () => {
    f.command.tenantId = "changed-tenant";
    f.command.occurrenceId = "changed-sunday";
    f.command.actorId = "changed-actor";
    f.command.proposalId = "changed-proposal";
    f.command.expected.input = "2";
  };
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "committed", planId: "plan-1" });
  assert.equal(f.plans[0]!.tenantId, original.tenantId);
  assert.equal(f.plans[0]!.occurrenceId, original.occurrenceId);
  assert.equal(f.plans[0]!.actorId, original.actorId);
  assert.equal(f.plans[0]!.revisions.input, original.expected.input);
  assert.deepEqual(await publishSundayPlan(f.repo, original), { family: "already_applied", planId: "plan-1" });
  assert.equal(f.plans.length, 1);
});

test("resource conflicts are neutral and rollback all writes", async () => {
  // what_bug_this_catches: other ward identity leaked or failed reservation leaves a plan.
  const f = fixture(); await f.prepare(); f.fault = "resource";
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "pairing_unavailable" });
  assert.equal(f.plans.length, 0);
});

test("outbox failure propagates and rolls back the partial plan", async () => {
  // what_bug_this_catches: plan survives a failed intent write, producing an unnotifiable promise.
  const f = fixture(); await f.prepare(); f.fault = "outbox";
  await assert.rejects(publishSundayPlan(f.repo, f.command), /synthetic outbox unavailable/);
  assert.equal(f.plans.length, 0);
});

for (const missing of ["fact", "route", "policy"] as const) {
  test(`current missing ${missing} invalidates an already computed assignment`, async () => {
    // what_bug_this_catches: publication trusts a formerly feasible candidate instead of actual current facts.
    const f = fixture(); await f.prepare();
    if (missing === "fact") f.input.offers = f.input.offers.map((o) => ({ ...o, driver: { ...o.driver, birthDate: null } }));
    if (missing === "route") f.input.matrix = matrixFrom([]);
    if (missing === "policy") f.input.policy = null;
    const result = await publishSundayPlan(f.repo, f.command);
    assert.ok(result.family === "pairing_unavailable" || result.family === "temporarily_unavailable");
    assert.equal(f.plans.length, 0);
  });
}

test("outbound-only supply keeps return explicitly unmet and request partial", async () => {
  // what_bug_this_catches: outbound commitment silently marks return covered.
  const f = fixture(); f.input.offers = [f.input.offers[0]!]; await f.prepare();
  assert.equal((await publishSundayPlan(f.repo, f.command)).family, "committed");
  assert.deepEqual(f.plans[0]!.result.coveredLegIds, ["party:outbound"]);
  assert.equal(f.plans[0]!.result.unmet[0]!.legId, "party:return");
  assert.equal(f.plans[0]!.result.requests[0]!.status, "partial");
});

test("foreign proposal, changed coverage and dishonest complete status refuse", async () => {
  // what_bug_this_catches: unscoped/corrupted stored proposal creates forged assignments/status.
  for (const mutate of [
    (p: StoredProposal) => { p.tenantId = "foreign"; },
    (p: StoredProposal) => { p.result.coveredLegIds = []; },
    (p: StoredProposal) => { p.result.assignments[0]!.driverId = "someone-else"; },
    (p: StoredProposal) => { p.result.requests[0]!.status = "uncovered"; },
  ]) {
    const f = fixture(); await f.prepare(); mutate(f.proposals.get("proposal-1")!);
    assert.notEqual((await publishSundayPlan(f.repo, f.command)).family, "committed"); assert.equal(f.plans.length, 0);
  }
});

test("lock-wait revocation and stopped planning prevent writes", async () => {
  // what_bug_this_catches: authorization before lock is treated as permanent.
  const f = fixture(); await f.prepare();
  f.repo.lockOccurrence = async () => { f.permitted = false; };
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "forbidden" });
  f.permitted = true; f.repo.lockOccurrence = async () => {}; f.state.planningAllowed = false;
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "temporarily_unavailable" });
  assert.equal(f.plans.length, 0);
});

test("facts changed during resource lock wait are re-read even without a revision bump", async () => {
  // what_bug_this_catches: only revalidating pre-resource-lock facts or trusting an upstream's missing revision bump.
  const f = fixture(); await f.prepare();
  f.repo.lockResources = async () => {
    f.input.offers = f.input.offers.map((o) => ({ ...o, driver: { ...o.driver, licenseAttested: false } }));
  };
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "pairing_unavailable" });
  assert.equal(f.plans.length, 0);
});

test("resource identity switched during locks cannot publish using unlocked vehicle", async () => {
  // what_bug_this_catches: validating a new car while only the original car is locked.
  const f = fixture(); await f.prepare();
  f.repo.lockResources = async () => {
    f.input.offers = f.input.offers.map((o) => ({ ...o, vehicle: { ...o.vehicle, vehicleId: "unlocked-car" } }));
  };
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "pairing_unavailable" });
  assert.equal(f.plans.length, 0);
});

test("state change during resource wait refuses before any persistence", async () => {
  // what_bug_this_catches: changed progress/revision after resource wait ignored.
  const f = fixture(); await f.prepare();
  f.repo.lockResources = async () => { f.state.revisions.progress = "1"; };
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "version_conflict" });
  assert.equal(f.plans.length, 0);
});

test("event mode changed during lock wait cannot use a different publication deadline", async () => {
  // what_bug_this_catches: switching a Sunday command to an event deadline without advancing source revisions.
  const f=fixture();await f.prepare();
  f.repo.lockResources=async()=>{f.state.mode="leader_event";f.state.eventPublishBefore="2026-10-12T12:00:00Z";};
  assert.deepEqual(await publishSundayPlan(f.repo,f.command),{family:"version_conflict"});assert.equal(f.plans.length,0);
});

test("integer revision conversion rejects coercion, unknowns and noncanonical proposal input", async () => {
  // what_bug_this_catches: '01', NaN or unsafe integer stamps mask stale producer snapshots.
  assert.equal(canonicalInputVersion(0), "0"); assert.equal(canonicalInputVersion(19), "19");
  for (const bad of [null, undefined, "1", -1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.equal(canonicalInputVersion(bad), null);
  const f = fixture(); await f.prepare(); f.command.expected.input = "01";
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "version_conflict" });
});

test("real-producer signatures receive identical transaction and holds never become empty success", async () => {
  // what_bug_this_catches: calling a producer outside the publication Tx or treating authorization/unknown hold as no demand.
  const f = fixture(); const tx = {}; const scope = f.state.scope;
  const seen: object[] = [];
  const readers = bindSundayProducers({
    demand: { async confirmedLegsForMatching(s, t: object) { seen.push(t); assert.deepEqual(s, scope); return { ok: true, snapshot: { scope: s, confirmedLegs: f.input.legs } }; } },
    supply: { async yesOffersForMatching(s, t: object) { seen.push(t); assert.deepEqual(s, scope); return { ok: false, reason: "accepted_receipt_unknown" }; } },
  });
  assert.equal((await readers.readDemand(tx, scope))!.confirmedLegs, f.input.legs);
  assert.equal(await readers.readSupply(tx, scope), null);
  assert.equal(seen[0], tx); assert.equal(seen[1], tx);
  f.repo.readSupply = readers.readSupply;
  assert.equal(await f.prepare(), null); assert.equal(f.proposals.size, 0);
});

test("member preparation permission cannot act as publication permission", async () => {
  // what_bug_this_catches: silently promoting member facts into a bulk matching/leader publication capability.
  const f = fixture();
  f.repo.authorized = async (_tx, _key, _actor, purpose) => purpose === "prepare";
  assert.ok(await f.prepare());
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "forbidden" });
  assert.equal(f.plans.length, 0);
});

test("mixed snapshot revisions during preparation store no proposal", async () => {
  // what_bug_this_catches: demand/supply joined across occurrence changes during the same read batch.
  const f = fixture(); const original = f.repo.readContext;
  f.repo.readContext = async (tx, scope) => {
    const values = await original(tx, scope); f.state.revisions.input = "2"; return values;
  };
  assert.equal(await f.prepare(), null); assert.equal(f.proposals.size, 0);
});

test("missing or inverted authoritative resource windows never reserve guessed time", async () => {
  // what_bug_this_catches: adopting an unbounded/empty commitment or manufacturing buffers for unknown timing.
  for (const invalid of ["missing", "inverted", "unidentified"] as const) {
    const f = fixture(); await f.prepare(); const original = f.repo.readResourceWindows;
    f.repo.readResourceWindows = async (tx, scope, ids) => {
      const rows = await original(tx, scope, ids);
      if (invalid === "missing") return [];
      return rows.map((r) => invalid === "inverted" ? { ...r, to: r.from } : { ...r, driverCommitmentId: "" });
    };
    assert.notEqual((await publishSundayPlan(f.repo, f.command)).family, "committed");
    assert.equal(f.plans.length, 0);
  }
});

test("publication accepts the final microsecond before the cutoff and refuses the boundary", async () => {
  const f = fixture();
  f.state = { ...f.state, automaticPublishBefore: "2026-10-11T12:30:00.000002Z" };
  await f.prepare();
  f.clock = ["2026-10-11 12:30:00.000002+00"];
  assert.deepEqual(await publishSundayPlan(f.repo, f.command), { family: "cutoff_closed" });
  f.clock = ["2026-10-11 12:30:00.000001+00"];
  assert.equal((await publishSundayPlan(f.repo, f.command)).family, "committed");
});
