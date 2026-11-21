/** Scripted transaction only: checks which stored values are selected and that anything missing or
 * ambiguous yields nothing. NOT PostgreSQL, RLS, or the stored tables themselves. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { CURRENT_FIRST_SUNDAY_COVERAGE_SQL } from "./first-sunday-coverage-resolver.ts";
import { LOCAL_COMPOSE_PERSON_SOURCE_SQL, LOCAL_COMPOSE_POLICY_CONFIGURATION_SQL, LOCAL_COMPOSE_REQUEST_SOURCE_SQL,
  readLocalComposeSundayFacts } from "./local-compose-sunday-source.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ward = id(1), occurrence = id(2);
const source = { tenantId: ward, fixtureRef: "local-compose-stack-v1", authorityRef: "local-compose-stack-authority-v1", sourceRevision: 1 };
const coverage = { coverage_id: id(10), input_version: "4", request_id: id(11), offer_id: id(12), rider_id: id(13), driver_id: id(14) };
const stored = { config_revision: "config-1", config_authority_ref: "config-authority", matrix_revision: "matrix-1",
  matrix_authority_ref: "matrix-authority", timing_policy_revision: "timing-1", timing_policy_source_ref: "timing-source",
  timing_policy_authority_ref: "timing-authority", timing_policy_qualification: "synthetic-fixture",
  configuration_revision: "producer-1", configuration_config_revision: "config-1", configuration_config_authority_ref: "config-authority",
  configuration_matrix_revision: "matrix-1", qualification: "synthetic-fixture", contact_policy_digest: "a".repeat(64),
  contact_policy_version: 1, contact_accepted_by: id(20), contact_accepted_at: "2026-11-21T12:00:00.000Z",
  contact_acceptance_authority_ref: "contact-authority" };
const request = { operation_source_ref: "operation-source", operation_revision: "3", operation_qualification: "synthetic-fixture",
  place_source_ref: "place-source", place_revision: "5", place_qualification: "synthetic-fixture", product_version: "geo-1",
  storage_policy_id: "storage-1", coordinate_revision: 2 };
const person = { source_ref: "person-source", revision: "7" };

function script(overrides: Partial<Record<"coverage" | "stored" | "request" | "person", readonly Record<string, unknown>[] | Error>> = {}) {
  const rows = { coverage: [coverage], stored: [stored], request: [request], person: [person], ...overrides };
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const answer = (value: readonly Record<string, unknown>[] | Error) => { if (value instanceof Error) throw value; return value.map(row => ({ ...row })); };
  const tx = { async query(sql: string, params: readonly unknown[] = []) {
    calls.push({ sql, params });
    if (sql === CURRENT_FIRST_SUNDAY_COVERAGE_SQL) return answer(rows.coverage);
    if (sql === LOCAL_COMPOSE_POLICY_CONFIGURATION_SQL) return answer(rows.stored);
    if (sql === LOCAL_COMPOSE_REQUEST_SOURCE_SQL) return answer(rows.request);
    if (sql === LOCAL_COMPOSE_PERSON_SOURCE_SQL) return answer(rows.person);
    throw new Error("unexpected statement");
  } } as unknown as PublicationTx;
  return { tx, calls };
}
const read = (tx: PublicationTx, key = { tenantId: ward, occurrenceId: occurrence }) =>
  readLocalComposeSundayFacts(tx, key, source, "http://127.0.0.1:20940");

test("stored coverage, policy, configuration and source bindings are selected for the ward's occurrence", async () => {
  const f = script();
  const facts = await read(f.tx);
  assert.ok(facts);
  assert.deepEqual(facts.coverage, { coverageId: id(10), inputVersion: "4", requestId: id(11), offerId: id(12), riderId: id(13), driverId: id(14) });
  assert.deepEqual(facts.policy, { tenantId: ward, occurrenceId: occurrence, policyRevision: "timing-1", sourceRef: "timing-source",
    authorityRef: "timing-authority", qualification: "synthetic-fixture", configSourceRevision: "config-1",
    configAuthorityRef: "config-authority", matrixRevision: "matrix-1", matrixAuthorityRef: "matrix-authority" });
  assert.deepEqual(facts.configuration, { ...source, occurrenceId: occurrence,
    configurationRevision: "producer-1", configSourceRevision: "config-1", configAuthorityRef: "config-authority",
    matrixRevision: "matrix-1", matrixAuthorityRef: "matrix-authority", qualification: "synthetic-fixture",
    contactPolicy: { digest: "a".repeat(64), version: 1, acceptedBy: id(20), acceptedAt: "2026-11-21T12:00:00.000Z", authorityRef: "contact-authority" } });
  assert.deepEqual([...facts.demand.personSources], [[id(13), { sourceRef: "person-source", revision: "7" }]]);
  assert.deepEqual([...facts.demand.requestSources], [[id(11), {
    operation: { sourceRef: "operation-source", revision: "3", qualification: "synthetic-fixture" },
    place: { sourceRef: "place-source", revision: "5", qualification: "synthetic-fixture", productVersion: "geo-1",
      storagePolicyId: "storage-1", coordinateRevision: 2 } }]]);
  assert.equal(facts.publicBaseUrl, "http://127.0.0.1:20940");
  // Every read is keyed by the ward and occurrence, and the later ones by the stored coverage ids.
  assert.deepEqual(f.calls.map(call => call.params), [
    [ward, occurrence, source.fixtureRef, source.authorityRef, 1], [ward, occurrence, source.fixtureRef, source.authorityRef, 1],
    [ward, occurrence, id(11)], [ward, id(13)]]);
});

test("a missing, ambiguous, unqualified or inconsistent stored row yields no facts", async () => {
  for (const overrides of [
    { coverage: [] }, { coverage: [coverage, { ...coverage, coverage_id: id(30) }] },
    { stored: [] }, { stored: [stored, stored] }, { stored: [{ ...stored, timing_policy_revision: null }] },
    { stored: [{ ...stored, timing_policy_qualification: "accepted-configuration" }] },
    { stored: [{ ...stored, configuration_config_revision: "config-2" }] }, { stored: [{ ...stored, configuration_matrix_revision: "matrix-2" }] },
    { stored: [{ ...stored, contact_policy_digest: "not-a-digest" }] }, { stored: [{ ...stored, contact_policy_version: "1" }] },
    { request: [] }, { request: [request, request] }, { request: [{ ...request, place_qualification: "accepted-configuration" }] },
    { request: [{ ...request, coordinate_revision: "2" }] }, { request: [{ ...request, product_version: " " }] },
    { person: [] }, { person: [person, person] }, { person: [{ ...person, revision: null }] },
    { person: new Error('relation "matching_person_travel_fact" does not exist') },
  ]) assert.equal(await read(script(overrides).tx), null, JSON.stringify(Object.keys(overrides)));
});

test("another ward's source scope is refused before any read", async () => {
  const f = script();
  assert.equal(await read(f.tx, { tenantId: id(99), occurrenceId: occurrence }), null);
  assert.equal(f.calls.length, 0);
});
