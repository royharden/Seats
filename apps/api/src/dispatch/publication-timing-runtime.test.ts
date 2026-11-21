/** Actual policy+normalizer composition over scripted PostgreSQL rows. Numeric
 * values are explicit fictional unit data, never a selected community policy. */
import assert from "node:assert/strict";
import test from "node:test";
import { createTransactionAssignmentTiming } from "./publication-timing-runtime.ts";
import { PUBLICATION_TIMING_POLICY_SQL, PUBLICATION_TIMING_POLICY_CLOCK_SQL } from "./publication-timing-policy.ts";
import { ASSIGNMENT_TIMING_SOURCE_SQL } from "./assignment-timing.ts";
import { CURRENT_DATABASE_CLOCK_SQL } from "./current-database-clock.ts";
import { recordedMatrixDigest, planningConfigRevision } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import type { PublicationTx, PersistedAssignment } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { PlanWrite } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
type Row = Record<string, unknown>;
function fixture() {
  const tenantId = id(1), occurrenceId = id(2), actorId = id(3), proposalId = id(4), planId = id(5), driverId = id(6), requestId = id(7), personId = id(8);
  const matrix = { matrixRevision: "unit-edition", venuePlaceId: "venue", venuePlaceRevision: 1, matrixProfile: "drive",
    matrixProvenance: "synthetic_external_estimate" as const, matrixEntries: [{ from: { placeId: "origin", revision: 1 }, to: { placeId: "venue", revision: 1 },
      profile: "drive", departureBucket: "2026-10-18T14", result: { provider: "geoapify" as const, profile: "drive", product_version: "fictional",
        coordinate_revision: 1, departure_bucket: "2026-10-18T14", generated_at: "2026-10-15T10:00:00Z", freshness_expires_at: "2026-10-20T00:00:00Z",
        storage_policy_id: "unit-only", persistence_allowed: true, attribution: "Fictional unit estimate", result: { seconds: 600, measured: false } } }] };
  const config = planningConfigRevision("raw-config", matrix), digest = recordedMatrixDigest(matrix);
  const assignment: PersistedAssignment = { assignmentId: id(10), routeId: id(20), requestId, direction: "outbound", driverId, personIds: [personId] };
  const plan: PlanWrite = { tenantId, occurrenceId, actorId, proposalId, commandId: id(9), seed: 3,
    revisions: { tenant: "8", input: "7", progress: "0", occurrence: "2", plan: "0", policy: "a".repeat(64), config },
    result: { inputVersion: "7", assignments: [], coveredLegIds: [], unmet: [], requests: [], objective: [],
      truncation: { enumerated: 0, budget: 5, truncated: false, omittedLegSets: 0, cut: null }, timedOut: false, budgetExhausted: null,
      stats: { candidates: 0, feasible: 0, localSearchMoves: 0, evaluations: 0, evaluationBudgetSpent: false, elapsedMs: 0 } }, resources: [],
    routes: [{ candidateId: assignment.routeId, offerId: "offer:outbound", driverId, direction: "outbound", legIds: [`${requestId}:outbound`],
      status: "feasible", denialDimensions: [], totalMinutes: 10, baselineMinutes: 8, addedMinutes: 2, stopOffsets: [5], timingQuality: "exact" }],
    routeDetails: [{ offerId: "offer:outbound", stops: [{ placeId: "home", revision: 1, offsetMinutes: 5 }, { placeId: "venue", revision: 1, offsetMinutes: 10 }],
      occupants: [], legs: [{ requestId, direction: "outbound", personIds: [personId] }] }] };
  const policy = { tenantId, occurrenceId, policyRevision: "unit-timing", sourceRef: "unit-window", authorityRef: "unit-authority",
    qualification: "synthetic-fixture" as const, configSourceRevision: "raw-config", configAuthorityRef: "unit-config", matrixRevision: matrix.matrixRevision, matrixAuthorityRef: "unit-matrix" };
  const source = { fixtureRef: "unit-fixture", authorityRef: "unit-source-authority", sourceRevision: 1 };
  const auth = { context_tenant: tenantId, context_actor: actorId, isolation: "read committed", actor_role: "seats_app", login_role: "seats_app" };
  const row: Row = { ...auth, tenant_id: tenantId, occurrence_id: occurrenceId, source_input_version: "1", config_revision: "raw-config", config_authority_ref: policy.configAuthorityRef,
    policy_digest: plan.revisions.policy, held: false, context_seed: 3, matrix_revision: matrix.matrixRevision, matrix_authority_ref: policy.matrixAuthorityRef, matrix_digest: digest,
    venue_place_id: "venue", venue_place_revision: 1, matrix_profile: "drive", matrix_entries: matrix.matrixEntries, matrix_provenance: matrix.matrixProvenance,
    timing_policy_revision: policy.policyRevision, timing_policy_source_ref: policy.sourceRef, timing_policy_authority_ref: policy.authorityRef, timing_policy_qualification: "synthetic-fixture",
    timing_ready_before_ms: "60000", timing_ready_after_ms: "60000", timing_validity_grace_ms: "123000", timing_effective_from: "2026-10-15T00:00:00Z", timing_effective_to: "2026-10-20T00:00:00Z",
    status: "scheduled", occurrence_revision: "2", input_version: "7", progress_version: "0", publication_revision: "1", tenant_version: "9", plan_id: planId, plan_revision: "1", published_by: actorId, proposal_id: proposalId,
    proposal_tenant_version: "8", proposal_input_version: "7", proposal_progress_version: "0", proposal_occurrence_revision: "2", previous_plan_revision: "0", proposal_policy_revision: plan.revisions.policy,
    proposal_config_revision: config, proposal_seed: 3, database_now: "2026-10-15T12:00:00Z" };
  const timing: Row = { ...auth, request_id: requestId, direction: "outbound", route_id: assignment.routeId, driver_person_id: driverId, vehicle_id: id(30), offer_id: "offer", person_ids: [personId],
    place_id: "home", place_revision: 1, offset_minutes: 5, fact_id: id(31), source_revision: 1, fixture_ref: source.fixtureRef, authority_ref: source.authorityRef,
    provenance_kind: "synthetic_fixture", provenance_ref: "explicit unit fact", persistence_allowed: true, departure_at: "2026-10-18T14:00:00Z", reservation_from: "2026-10-18T13:45:00Z",
    reservation_to: "2026-10-18T14:30:00Z", return_minutes: 5, buffer_minutes: 5, generated_at: "2026-10-15T10:00:00Z", freshness_expires_at: "2026-10-20T00:00:00Z",
    source_input_version: 1, occurrence_revision: 2, config_revision: "raw-config", effective_config_revision: config, matrix_revision: matrix.matrixRevision, matrix_digest: digest, stored_matrix_digest: digest,
    matrix_entries: matrix.matrixEntries, matrix_profile: "drive", matrix_provenance: matrix.matrixProvenance, venue_place_id: "venue", venue_place_revision: 1, actual_config_revision: "raw-config",
    timezone: "America/New_York", database_now: row.database_now, input_version: 7, publication_revision: 1 };
  let reads = 0, onRead = () => {};
  const tx: PublicationTx = { async query<T extends Row>(sql: string) {
    reads++; onRead();
    if (sql === PUBLICATION_TIMING_POLICY_SQL) return [structuredClone(row)] as T[];
    if (sql === PUBLICATION_TIMING_POLICY_CLOCK_SQL) return [{ ...auth, database_now: row.database_now }] as unknown as T[];
    if (sql === CURRENT_DATABASE_CLOCK_SQL) return [{ current_database_time: row.database_now }] as unknown as T[];
    assert.equal(sql, ASSIGNMENT_TIMING_SOURCE_SQL); return [structuredClone(timing)] as T[];
  } };
  return { tx, plan, planId, assignment, row, timing, source, policy, get reads() { return reads; }, set onRead(value: () => void) { onRead = value; } };
}
const run = (read: ReturnType<typeof createTransactionAssignmentTiming>, h: ReturnType<typeof fixture>) => read(h.tx, h.plan, h.planId, [h.assignment]);

test("real stored provider and normalizer compose a qualified same-Tx promise", async () => {
  const h = fixture(), read = createTransactionAssignmentTiming({ source: h.source, policy: h.policy });
  const result = await run(read, h); assert.equal(result?.length, 1);
  assert.equal(result![0]!.readyFromAt, "2026-10-18T14:04:00.000Z"); assert.equal(result![0]!.policySourceRef, "unit-window");
});
// what_bug_this_catches: rebuilding a provider each time loses its bound original query and clock history.
test("repeated calls retain the original reader pair after query replacement", async () => {
  const h = fixture(), read = createTransactionAssignmentTiming({ source: h.source, policy: h.policy });
  assert.equal((await run(read, h))?.length, 1);
  h.tx.query = async () => { throw new Error("replacement query must not be called"); };
  assert.equal((await run(read, h))?.length, 1);
});
test("backward database clock across separate calls refuses instead of resetting provider history", async () => {
  const h = fixture(), read = createTransactionAssignmentTiming({ source: h.source, policy: h.policy });
  assert.equal((await run(read, h))?.length, 1); h.row.database_now = h.timing.database_now = "2026-10-15T11:59:59Z";
  assert.equal(await run(read, h), null);
});
test("different original transactions retain independent readers and histories", async () => {
  const first = fixture(), second = fixture(), read = createTransactionAssignmentTiming({ source: first.source, policy: first.policy });
  assert.equal((await run(read, first))?.length, 1); second.row.database_now = second.timing.database_now = "2026-10-15T11:59:59Z";
  assert.equal((await run(read, second))?.length, 1); assert.equal((await run(read, first))?.length, 1);
});
test("caller option mutation during the first awaited policy read cannot repin selection", async () => {
  const h = fixture(), read = createTransactionAssignmentTiming({ source: h.source, policy: h.policy });
  h.onRead = () => { h.policy.sourceRef = "caller substitution"; h.source.fixtureRef = "caller fixture"; };
  assert.equal((await run(read, h))?.length, 1);
});
test("another scope is rejected before SQL and absent explicit configuration cannot gain defaults", async () => {
  const h = fixture(), read = createTransactionAssignmentTiming({ source: h.source, policy: h.policy }); h.plan.occurrenceId = id(90);
  assert.equal(await run(read, h), null); assert.equal(h.reads, 0);
  assert.throws(() => createTransactionAssignmentTiming({ source: { ...h.source, sourceRevision: 0 }, policy: h.policy }));
  assert.throws(() => createTransactionAssignmentTiming({ source: h.source, policy: { ...h.policy, authorityRef: "" } }));
});


// RV9 F2: one original transaction must retain ALL component observations,
// including its previous normalizer final clock and policy->source ordering.
test("composed clock regression: source cannot precede its just-read policy", async () => {
  const f = fixture(); f.timing.database_now = "2026-10-15T11:59:59Z";
  const timing = createTransactionAssignmentTiming({ source: f.source, policy: f.policy });
  assert.equal(await run(timing, f), null);
});
test("composed clock regression: prior final is a lower bound for the next call", async () => {
  const f = fixture(), wire = f.tx.query; let final = "2026-10-15T12:00:02Z";
  f.tx.query = async function<T extends Row>(sql: string, params?: readonly unknown[]) {
    return sql === CURRENT_DATABASE_CLOCK_SQL
      ? [{ current_database_time: final }] as unknown as T[] : wire<T>(sql, params);
  };
  const timing = createTransactionAssignmentTiming({ source: f.source, policy: f.policy });
  assert.equal((await run(timing, f))?.length, 1);
  final = f.row.database_now = f.timing.database_now = "2026-10-15T12:00:01Z";
  assert.equal(await run(timing, f), null);
});
test("composed clock regression: repeated genuinely forward components remain usable", async () => {
  const f = fixture(), wire = f.tx.query; let final = "2026-10-15T12:00:02Z";
  f.tx.query = async function<T extends Row>(sql: string, params?: readonly unknown[]) {
    return sql === CURRENT_DATABASE_CLOCK_SQL
      ? [{ current_database_time: final }] as unknown as T[] : wire<T>(sql, params);
  };
  const timing = createTransactionAssignmentTiming({ source: f.source, policy: f.policy });
  assert.equal((await run(timing, f))?.length, 1);
  final = f.row.database_now = f.timing.database_now = "2026-10-15T12:00:03Z";
  assert.equal((await run(timing, f))?.length, 1);
});
import {databaseClockHistoryFailed,observeDatabaseClockBatch} from "./current-database-clock.ts";


// what_bug_this_catches: typeof tx.query executed a getter/Proxy trap at initial
// or cached runtime entry, before either component's safe custody inspection.
for(const cached of [false,true])for(const mode of ["accessor","inherited","proxy-query","proxy-tx","missing","nonfunction"] as const){
 test(`runtime ${cached?"cached":"initial"} entry safely denies ${mode} without SQL`,async()=>{
  const h=fixture(),read=createTransactionAssignmentTiming({source:h.source,policy:h.policy});
  if(cached)assert.equal((await run(read,h))?.length,1);
  const before=h.reads,original=h.tx.query;let effects=0;let actual=h.tx;
  if(mode==="accessor")Object.defineProperty(h.tx,"query",{configurable:true,get(){effects++;return original;}});
  if(mode==="inherited"){delete (h.tx as Partial<PublicationTx>).query;Object.setPrototypeOf(h.tx,{query:original});}
  if(mode==="proxy-query")h.tx.query=new Proxy(original,{get(target,key,receiver){effects++;return Reflect.get(target,key,receiver);},apply(){effects++;return Promise.resolve([]);}});
  if(mode==="proxy-tx")actual=new Proxy(h.tx,{get(target,key,receiver){effects++;return Reflect.get(target,key,receiver);},getOwnPropertyDescriptor(target,key){effects++;return Reflect.getOwnPropertyDescriptor(target,key);}});
  if(mode==="missing")delete (h.tx as Partial<PublicationTx>).query;
  if(mode==="nonfunction")Object.defineProperty(h.tx,"query",{value:42,configurable:true});
  assert.equal(await read(actual,h.plan,h.planId,[h.assignment]),null);
  assert.equal(effects,0);assert.equal(h.reads,before);assert.equal(databaseClockHistoryFailed(actual),true);
  Object.setPrototypeOf(h.tx,Object.prototype);Object.defineProperty(h.tx,"query",{value:original,writable:true,configurable:true});
  assert.equal(await read(actual,h.plan,h.planId,[h.assignment]),null);
  assert.equal(effects,0);assert.equal(h.reads,before);
  const independent=fixture();assert.equal((await run(read,independent))?.length,1);
 });
}

// what_bug_this_catches: composition used the raw method's .bind property even
// though the normalizer itself avoided it; preserve original receiver/capture.
test("runtime composition avoids hostile function properties and retains original after replacement",async()=>{
 const h=fixture(),wire=h.tx.query;let effects=0,calls=0,replacements=0;
 const original:PublicationTx["query"]=function<T extends Row>(this:PublicationTx,sql:string,args?:readonly unknown[]){
  assert.equal(this,h.tx);calls++;return Reflect.apply(wire,this,[sql,args]) as Promise<T[]>;
 };
 for(const key of ["bind","call","apply"])Object.defineProperty(original,key,{get(){effects++;throw Error(`hostile ${key}`);}});
 h.tx.query=original;const read=createTransactionAssignmentTiming({source:h.source,policy:h.policy});
 assert.equal((await run(read,h))?.length,1);
 h.tx.query=async()=>{replacements++;throw Error("replacement must not run");};
 assert.equal((await run(read,h))?.length,1);
 assert.equal(calls,16);assert.equal(effects,0);assert.equal(replacements,0);
});

// what_bug_this_catches: cached readers performed a policy query before shared
// poison was observed; runtime entry must not reinitialize failed Tx history.
test("runtime shared-history failure prevents SQL on the cached pair",async()=>{
 const h=fixture(),read=createTransactionAssignmentTiming({source:h.source,policy:h.policy});
 assert.equal((await run(read,h))?.length,1);const before=h.reads;
 observeDatabaseClockBatch(h.tx,[]);
 assert.equal(await run(read,h),null);assert.equal(h.reads,before);
});
