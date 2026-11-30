// what_bug_this_catches: actual transaction BEGIN/work errors must retain the
// correct error/release order without retry, auth readers or real SQL effects.
// Two main-discovered cases only; existing rollback tests register separately.
import assert from "node:assert/strict";
import test from "node:test";
import { createSqlPublicationRepository } from "../src/publication-sql.ts";
import type { PublicationSqlDependencies, PublicationClient } from "../src/publication-sql.ts";

type Step = { sql: string; params: unknown[]; fail?: Error; rows?: Record<string, unknown>[] };
function strictFixture(steps: Step[]) {
  const events: string[] = [], unexpectedPorts: string[] = [], releases: unknown[][] = [];
  let cursor = 0, connections = 0;
  const forbidden = (name: string): never => { unexpectedPorts.push(name); throw new Error(`Unexpected integration port ${name}`); };
  const client: PublicationClient = {
    async query(sql, params = []) {
      assert.equal(this, client, "source retains the original client method receiver");
      const step = steps[cursor++]; assert.ok(step, `Unplanned query ${sql}`);
      assert.equal(sql, step.sql); assert.deepEqual(params, step.params);
      events.push(`query:${sql}`);
      if (step.fail) throw step.fail;
      return { rows: structuredClone(step.rows ?? []) };
    },
    release(...args) {
      assert.equal(this, client); events.push("release"); releases.push([...args]);
      assert.deepEqual(args, [], "these two confirmed-cleanup paths release without discard");
    },
  };
  const deps: PublicationSqlDependencies = {
    // Config flag (not a port), as composed by apps/api request-publication.
    recheckProposalSource: true,
    pool: { async connect() { connections++; assert.equal(connections, 1, "these errors are never retryable"); events.push("connect"); return client; } },
    candidateFingerprint: "unreachable-transaction-only",
    assignmentTiming: async () => forbidden("assignmentTiming"),
    currentPurpose: async () => forbidden("currentPurpose"),
    controls: async () => forbidden("controls"),
    readers: { demand: { confirmedLegsForMatching: async () => forbidden("demand") },
      supply: { yesOffersForMatching: async () => forbidden("supply") } },
    context: async () => forbidden("context"),
    recipientEffects: async () => forbidden("recipientEffects"),
    supersedeAssignmentNotices: async () => forbidden("supersedeAssignmentNotices"),
    lockPublicationAuthority: async () => forbidden("lockPublicationAuthority"),
    lockPreparationAuthority: async () => forbidden("lockPreparationAuthority"),
    heldSupply: { yesOffersForHeldPublication: async () => forbidden("heldSupply") },
    preparationSupply: { yesOffersForHeldPreparation: async () => forbidden("preparationSupply") },
  };
  const repo = createSqlPublicationRepository(new Proxy(deps, { get(target, key, receiver) {
    if (!Object.hasOwn(target, key)) return forbidden(`unplanned dependency ${String(key)}`);
    return Reflect.get(target, key, receiver);
  } }));
  return { repo, events, releases, unexpectedPorts, finish() {
    assert.equal(cursor, steps.length); assert.equal(connections, 1);
    assert.deepEqual(releases, [[]]); assert.deepEqual(unexpectedPorts, []);
  } };
}
const BEGIN = "BEGIN ISOLATION LEVEL READ COMMITTED";
test("actual SQL repository: BEGIN failure cleans up once and never calls work", async t => {
  const failure = new Error("scripted BEGIN transport error");
  const f = strictFixture([{ sql: BEGIN, params: [], fail: failure }, { sql: "ROLLBACK", params: [] }]);
  let works = 0, caught: unknown;
  try { await f.repo.transaction(async () => { works++; throw new Error("work must remain unreachable"); }); }
  catch (error) { caught = error; }
  assert.equal(caught, failure); assert.equal(works, 0); f.finish();
  assert.deepEqual(f.events, ["connect", `query:${BEGIN}`, "query:ROLLBACK", "release"]);
  t.diagnostic(JSON.stringify({ case: "BEGIN failure", nativeRuntime: process.version, sameOriginalError: caught === failure,
    works, events: f.events, releases: f.releases, unexpectedPorts: f.unexpectedPorts, realSQL: false }));
});
test("actual SQL repository: generic callback failure rolls back before one ordinary release", async t => {
  const failure = new Error("scripted unmapped callback error"), marker = "SELECT 11 AS scripted_transaction_marker";
  const params = Object.freeze([11]);
  const f = strictFixture([{ sql: BEGIN, params: [] }, { sql: marker, params: [11], rows: [{ value: 11 }] }, { sql: "ROLLBACK", params: [] }]);
  let works = 0, caught: unknown;
  try { await f.repo.transaction(async tx => {
    works++; f.events.push("work-enter");
    assert.deepEqual(await tx.query(marker, params), [{ value: 11 }]);
    f.events.push("work-throw"); throw failure;
  }); } catch (error) { caught = error; }
  assert.equal(caught, failure); assert.equal(works, 1); assert.deepEqual(params, [11]); f.finish();
  assert.deepEqual(f.events, ["connect", `query:${BEGIN}`, "work-enter", `query:${marker}`, "work-throw", "query:ROLLBACK", "release"]);
  t.diagnostic(JSON.stringify({ case: "callback failure", nativeRuntime: process.version, sameOriginalError: caught === failure,
    works, events: f.events, releases: f.releases, unexpectedPorts: f.unexpectedPorts, realSQL: false }));
});
