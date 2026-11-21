/** Scripted stored rows, actual matrix/policy composition. No PG or real map provider proof. */
import test from "node:test";
import assert from "node:assert/strict";
import { createStoredPlanningPorts, PLANNING_SQL, type CurrentPlanningFacts } from "../src/planning-sql.ts";
import { POLICY_V1, POLICY_V2, policyDigest } from "../../../policy/src/version.ts";
import { recordedMatrixDigest, planningConfigRevision, type RecordedMatrixSource } from "../src/recorded-matrix-source.ts";
import type { MatrixEntry } from "../../../geo/src/index.ts";
import type { PublicationTx } from "../src/publication-sql.ts";
const scope = { tenantId: "synthetic-ward", occurrenceId: "synthetic-sunday", inputVersion: "4" };
function matrixSource(row: Record<string, unknown>): RecordedMatrixSource {
  return { matrixRevision: row.matrix_revision as string, venuePlaceId: row.venue_place_id as string,
    venuePlaceRevision: row.venue_place_revision as number, matrixProfile: row.matrix_profile as string,
    matrixEntries: row.matrix_entries as MatrixEntry[], matrixProvenance: row.matrix_provenance as RecordedMatrixSource["matrixProvenance"] };
}
function sealMatrix(row: Record<string, unknown>) { row.matrix_digest = recordedMatrixDigest(matrixSource(row)); }
function setup(options: { borrowRows?: boolean } = {}) {
  // SQL0013 context stores a source provenance epoch. Ordinary demand/supply
  // edits have advanced aggregate input without rewriting the immutable matrix.
  const row: Record<string, unknown> = { tenant_id: scope.tenantId, occurrence_id: scope.occurrenceId, input_version: 4, source_input_version: 2,
    occurrence_date: "2026-10-18", status: "scheduled", kind: "sunday", policy_digest: policyDigest(POLICY_V2), policy_content: structuredClone(POLICY_V2),
    accepted_by: "synthetic-operator", accepted_at: "2026-10-15T12:00:00Z", acceptance_authority_ref: "synthetic-operator-action", config_authority_ref: "synthetic-config",
    config_revision: "cfg2", held: false, publish_before: "2026-10-18T12:30:00Z", venue_place_id: "synthetic-venue", venue_place_revision: 1,
    detour_threshold_minutes: 35, max_parties_per_route: 2, enumeration_budget: 30, compute_budget_ms: 200, seed: 7,
    matrix_revision: "matrix2", matrix_source_authority_ref: "synthetic-matrix-source", matrix_profile: "drive", matrix_provenance: "synthetic_external_estimate", matrix_entries: [{
      from: { placeId: "synthetic-origin", revision: 1 }, to: { placeId: "synthetic-venue", revision: 1 }, profile: "drive", departureBucket: "2026-10-18T14",
      result: { provider: "geoapify", profile: "drive", product_version: "synthetic", coordinate_revision: 1, departure_bucket: "2026-10-18T14",
        generated_at: "2026-10-15T12:00:00Z", freshness_expires_at: "2026-10-18T10:00:00Z", storage_policy_id: "synthetic-fixture-only", persistence_allowed: true,
        attribution: "Fictional external estimate; not live provider", result: { seconds: 300, measured: false } } }], database_now: "2026-10-15T14:00:00Z" };
  sealMatrix(row);
  let reads = 0, rowCount = 1, relationshipsAvailable = true, notifiedAvailable = true;
  let onFacts: () => void | Promise<void> = () => {}, onNotified: () => void | Promise<void> = () => {};
  const tx: PublicationTx = { async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
    assert.equal(sql, PLANNING_SQL); assert.deepEqual(params, [scope.tenantId, scope.occurrenceId]); reads++;
    const rows = Array.from({ length: rowCount }, () => row); return (options.borrowRows ? rows : structuredClone(rows)) as T[];
  } };
  const facts: CurrentPlanningFacts = { relationships: async (actual, key) => { assert.equal(actual, tx); assert.deepEqual(key, scope); await onFacts(); return relationshipsAvailable ? { guardianLinks: [], spouses: [], blocks: [] } : null; },
    notified: async (actual, key) => { assert.equal(actual, tx); assert.deepEqual(key, scope); await onNotified(); return notifiedAvailable ? [] : null; } };
  const ports = createStoredPlanningPorts(facts);
  return { ports, row, tx, facts, get reads() { return reads; }, set rowCount(v: number) { rowCount = v; },
    set missingRelationships(v: boolean) { relationshipsAvailable = !v; }, set missingNotified(v: boolean) { notifiedAvailable = !v; },
    set onFacts(v: () => void | Promise<void>) { onFacts = v; }, set onNotified(v: () => void | Promise<void>) { onNotified = v; } };
}
test("planning SQL uses SQL0013 context provenance and its tenant-scoped immutable matrix join", () => {
  assert.match(PLANNING_SQL, /c\.source_input_version/);
  assert.match(PLANNING_SQL, /JOIN dispatch_recorded_matrix mx ON mx\.tenant_id=c\.tenant_id AND mx\.matrix_revision=c\.matrix_revision/);
  for (const column of ["venue_place_id", "venue_place_revision", "matrix_revision", "matrix_digest", "matrix_profile", "matrix_entries", "matrix_provenance"]) assert.match(PLANNING_SQL, new RegExp(`mx\\.${column}\\b`));
  assert.match(PLANNING_SQL, /mx\.source_authority_ref AS matrix_source_authority_ref/);
  assert.doesNotMatch(PLANNING_SQL, /\bc\.(?:input_version|venue_place_id|venue_place_revision|matrix_profile|matrix_entries|matrix_provenance)\b/);
  assert.match(PLANNING_SQL, /clock_timestamp\(\)/);
  assert.match(PLANNING_SQL, /interval '150 minutes'/);
  assert.match(PLANNING_SQL, /ELSE c\.event_publish_before::text END AS publish_before/);
});
test("stored actual policy acceptance/config and explicit matrix compose same-Tx planning", async () => {
  const f = setup(); const controls = await f.ports.controls(f.tx, scope); assert.equal(controls?.publishBefore, f.row.publish_before);
  assert.equal(controls?.configRevision, planningConfigRevision(f.row.config_revision as string, matrixSource(f.row)));
  assert.notEqual(controls?.configRevision, f.row.config_revision);
  const context = await f.ports.context(f.tx, scope); assert.equal(context.values.policy?.acceptance?.actor, "synthetic-operator");
  assert.equal(context.values.matrix.lookup({ placeId: "synthetic-origin", revision: 1 }, context.values.venue, "2026-10-18T14").minutes, 5);
  assert.equal(context.values.matrix.lookup({ placeId: "unknown", revision: 1 }, context.values.venue, "2026-10-18T14").minutes, null);
  assert.equal(f.reads, 3); assert.equal(context.values.policy?.digest, policyDigest(POLICY_V2));
});
test("missing canonical relationships/notified never defaults to an unblocked unnotified world", async () => {
  for (const field of ["missingRelationships", "missingNotified"] as const) { const f = setup(); f[field] = true; await assert.rejects(f.ports.context(f.tx, scope)); }
});
test("unaccepted, changed digest, future acceptance, malformed provenance or cross-scope rows hold", async () => {
  for (const [field, value] of [["accepted_by", ""], ["accepted_at", "2027-01-01T00:00:00Z"], ["acceptance_authority_ref", " "], ["config_authority_ref", " "],
    ["policy_digest", "old-policy"], ["source_input_version", 5], ["source_input_version", -1], ["source_input_version", "2"],
    ["matrix_source_authority_ref", " "], ["matrix_revision", " "], ["matrix_digest", "0".repeat(64)], ["matrix_provenance", "unqualified"],
    ["config_revision", " "], ["tenant_id", "foreign"], ["occurrence_id", "foreign"]] as const) {
    const f = setup(); f.row[field] = value; await assert.rejects(f.ports.controls(f.tx, scope));
  }
});
test("missing/duplicate SQL rows and unknown policy acceptance cannot authorize controls", async () => {
  for (const count of [0, 2]) { const f = setup(); f.rowCount = count; await assert.rejects(f.ports.controls(f.tx, scope)); }
  const f = setup(); f.row.policy_content = POLICY_V1; f.row.policy_digest = policyDigest(POLICY_V1);
  await assert.rejects(f.ports.controls(f.tx, scope));
  const g = setup(); g.row.policy_content = { ...POLICY_V2, minimum_driver_age: 17 };
  await assert.rejects(g.ports.controls(g.tx, scope));
});
test("aggregate input may advance beyond source epoch while stale caller input still refuses", async () => {
  const f = setup(); f.row.source_input_version = 0;
  assert.equal((await f.ports.controls(f.tx, scope))?.planningAllowed, true);
  await f.ports.context(f.tx, scope);
  f.row.input_version = 5; await assert.rejects(f.ports.context(f.tx, scope));
});
test("holds/cancellation deny planning and one-off needs its explicit stored deadline", async () => {
  for (const [field, value] of [["held", true], ["status", "cancelled"]] as const) {
    const f = setup(); f.row[field] = value; assert.equal((await f.ports.controls(f.tx, scope))?.planningAllowed, false);
    await assert.rejects(f.ports.context(f.tx, scope));
  }
  const f = setup(); f.row.kind = "one_off"; assert.equal((await f.ports.controls(f.tx, scope))?.mode, "leader_event");
  f.row.publish_before = null; await assert.rejects(f.ports.controls(f.tx, scope));
});
test("cancel/hold/stale after current-fact awaits blocks context, not fake empty success", async () => {
  for (const [field, value] of [["held", true], ["status", "cancelled"], ["config_revision", "cfg3"], ["input_version", 5]] as const) {
    const f = setup(); f.onFacts = () => { f.row[field] = value; }; await assert.rejects(f.ports.context(f.tx, scope));
  }
});
test("changed source/config/acceptance bytes during either fact await cannot hide behind unchanged revisions", async () => {
  const changes: Array<(row: Record<string, unknown>) => void> = [
    row => { row.source_input_version = 3; }, row => { row.config_authority_ref = "other-config-authority"; },
    row => { row.matrix_source_authority_ref = "other-matrix-authority"; }, row => { row.accepted_by = "other-operator"; },
    row => { row.accepted_at = "2026-10-15T13:00:00Z"; }, row => { row.acceptance_authority_ref = "other-acceptance-action"; },
    row => { row.detour_threshold_minutes = 34; }, row => { row.max_parties_per_route = 3; },
    row => { row.enumeration_budget = 31; }, row => { row.compute_budget_ms = 201; }, row => { row.seed = 8; },
    row => { row.publish_before = "2026-10-18T12:31:00Z"; }, row => { row.occurrence_date = "2026-10-19"; },
    row => { row.matrix_revision = "matrix3"; sealMatrix(row); },
    row => { (row.matrix_entries as MatrixEntry[])[0]!.result.result.seconds = 360; sealMatrix(row); },
    row => { row.venue_place_revision = 2; sealMatrix(row); },
  ];
  for (const phase of ["onFacts", "onNotified"] as const) for (const change of changes) {
    const f = setup(); f[phase] = () => change(f.row); await assert.rejects(f.ports.context(f.tx, scope));
  }
});
test("borrowed nested SQL row bytes are snapshotted before an outstanding fact await", async () => {
  const f = setup({ borrowRows: true });
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resumed = new Promise<void>(resolve => { release = resolve; });
  f.onFacts = async () => { entered(); await resumed; };
  const pending = f.ports.context(f.tx, scope); await started;
  (f.row.matrix_entries as MatrixEntry[])[0]!.result.result.seconds = 360; sealMatrix(f.row);
  release(); await assert.rejects(pending);
});
test("required facts are retained before awaits and cannot be replaced by an empty adapter", async () => {
  for (const missing of [{ relationships: async () => null }, { notified: async () => null }]) {
    assert.throws(() => createStoredPlanningPorts(missing as unknown as CurrentPlanningFacts));
  }
  const f = setup(); f.missingNotified = true;
  f.onFacts = () => { f.facts.notified = async () => []; };
  await assert.rejects(f.ports.context(f.tx, scope));
});
test("Google/nonpersistable/placeholder timing cannot enter persisted context", async () => {
  for (const change of ["google", "storage", "zero"] as const) {
    const f = setup(); const entries = f.row.matrix_entries as Array<{ result: { provider: string; persistence_allowed: boolean; result: { seconds: number } } }>;
    if (change === "google") entries[0]!.result.provider = "google";
    if (change === "storage") entries[0]!.result.persistence_allowed = false;
    if (change === "zero") entries[0]!.result.result.seconds = 0;
    await assert.rejects(f.ports.context(f.tx, scope));
  }
});
test("future recorded evidence and invalid freshness provenance hold even with a matching digest", async () => {
  const f = setup(); (f.row.matrix_entries as MatrixEntry[])[0]!.result.generated_at = "2026-10-17T12:00:00Z"; sealMatrix(f.row);
  await assert.rejects(f.ports.controls(f.tx, scope));
  const g = setup(); (g.row.matrix_entries as MatrixEntry[])[0]!.result.generated_at = "2026-10-18T10:00:00Z";
  await assert.rejects(g.ports.context(g.tx, scope));
});
test("matrix freshness uses wall clock after current-fact waits", async () => {
  const f = setup(); f.onFacts = () => { f.row.database_now = "2026-10-18T10:00:00Z"; };
  const context = await f.ports.context(f.tx, scope);
  assert.equal(context.values.matrix.lookup({ placeId: "synthetic-origin", revision: 1 }, context.values.venue, "2026-10-18T14").quality, "stale");
});

// what_bug_this_catches: a backward post-await clock must not renew source freshness.
test("backward final database clock refuses a context even when source identity is unchanged", async () => {
  const f = setup(); f.onFacts = () => { f.row.database_now = "2026-10-15T13:59:59Z"; };
  await assert.rejects(f.ports.context(f.tx, scope));
});


// what_bug_this_catches: RV9 F1 demonstrated PostgreSQL observations inside one
// JS millisecond can be reordered or put acceptance in the future. Parent-owned
// regressions reproduce that schedule without changing the accepted snapshot.
for (const scenario of ["backward after facts", "future acceptance"] as const) {
  test(`precision regression: ${scenario} within the same millisecond holds`, async () => {
    const f = setup(); f.row.database_now = "2026-10-15 14:00:00.000100+00";
    if (scenario === "future acceptance") {
      f.row.accepted_at = "2026-10-15 14:00:00.000900+00";
      await assert.rejects(f.ports.controls(f.tx, scope));
    } else {
      f.row.database_now = "2026-10-15 14:00:00.000900+00";
      f.onNotified = () => { f.row.database_now = "2026-10-15 14:00:00.000100+00"; };
      await assert.rejects(f.ports.context(f.tx, scope));
    }
  });
}
test("precision regression: forward PostgreSQL microseconds keep a genuine context usable", async () => {
  const f = setup(); f.row.database_now = "2026-10-15 14:00:00.000100+00";
  f.onNotified = () => { f.row.database_now = "2026-10-15 14:00:00.000900+00"; };
  assert.ok(await f.ports.context(f.tx, scope));
});
