/** Local compose profile mount: scripted PostgreSQL identity probes only. NOT a proof against a
 * real database, login, RLS or a running stack. */
import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { bindLocalPublicationRuntime, bindLocalPublicationWrites, createLocalComposePublicationRuntime,
  createLocalPublicationRuntime } from "./publication-runtime.ts";
import type { AuthContext } from "../platform/session.ts";
import { PublicationUnavailable } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";

const database = "seats_omni21_dl3";
const databaseURL = `postgres://seats_app:fixture@postgres:5432/${database}`;
const ownerDatabaseURL = `postgres://${database}:fixture@postgres:5432/${database}`;
const appRow = { database, oid: "16389", login: "seats_app", effective: "seats_app", address: "172.20.0.2", port: 5432,
  superuser: false, bypass: false, now_ms: "1000" };
const ownerRow = { ...appRow, login: database, effective: database, superuser: true, bypass: true, system_identifier: "7697015834803978278" };

function pools(owner: Record<string, unknown> = ownerRow, application: Record<string, unknown> = appRow) {
  const state = { ownerConnects: 0, appConnects: 0, released: 0, ownerSQL: [] as string[] };
  const client = (row: Record<string, unknown>, record?: string[]) => ({
    async query(sql: string) { record?.push(sql); return { rows: [{ ...row }] }; },
    release() { state.released++; },
  });
  const pool = { async connect() { state.appConnects++; return client(application); } } as unknown as Pool;
  const ownerPool = { async connect() { state.ownerConnects++; return client(owner, state.ownerSQL); } } as unknown as Pool;
  return { state, pool, ownerPool };
}

test("compose profile mounts own-supply for its own pool with no selection, ward, occurrence or coverage", async () => {
  const f = pools();
  const mount = await createLocalComposePublicationRuntime({ pool: f.pool, ownerPool: f.ownerPool, environment: "local", databaseURL, ownerDatabaseURL });
  assert.equal(typeof bindLocalPublicationRuntime(mount, f.pool), "function");
  assert.deepEqual([f.state.ownerConnects, f.state.appConnects, f.state.released], [1, 1, 2]);
  // The owner connection ran exactly one read-only identity statement.
  assert.equal(f.state.ownerSQL.length, 1);
  assert.match(f.state.ownerSQL[0]!, /^SELECT current_database\(\)/);
  assert.throws(() => bindLocalPublicationRuntime(mount, pools().pool), /unavailable/);
  assert.throws(() => bindLocalPublicationRuntime({ ...mount }, f.pool), /unavailable/);
  // Publication writes are not part of this mount: the read routes stay the only dispatch routes.
  assert.equal(await bindLocalPublicationWrites(mount, f.pool, {} as AuthContext), undefined);
});

test("compose profile refuses production and unknown environments before opening any probe", async () => {
  for (const environment of ["production", "staging", ""]) {
    const f = pools();
    await assert.rejects(createLocalComposePublicationRuntime({ pool: f.pool, ownerPool: f.ownerPool, environment, databaseURL, ownerDatabaseURL }), /unavailable/);
    assert.deepEqual([f.state.ownerConnects, f.state.appConnects], [0, 0]);
  }
});

test("compose profile refuses a non-superuser owner, a foreign endpoint and a privileged application login", async () => {
  const run = (f: ReturnType<typeof pools>, urls: { databaseURL?: string; ownerDatabaseURL?: string } = {}) =>
    createLocalComposePublicationRuntime({ pool: f.pool, ownerPool: f.ownerPool, environment: "test", databaseURL, ownerDatabaseURL, ...urls });
  await assert.rejects(run(pools({ ...ownerRow, superuser: false })), /unavailable/);
  await assert.rejects(run(pools(ownerRow, { ...appRow, superuser: true })), /unavailable/);
  await assert.rejects(run(pools(ownerRow, { ...appRow, oid: "1" })), /unavailable/);
  await assert.rejects(run(pools(), { databaseURL: `postgres://seats_app:fixture@db.example.com:5432/${database}` }), /unavailable/);
  await assert.rejects(run(pools(), { ownerDatabaseURL: `postgres://seats_app:fixture@postgres:5432/${database}` }), /unavailable/);
});

test("a request without a canonical ward or occurrence id is unavailable before any source read", async () => {
  const f = pools();
  const mount = await createLocalComposePublicationRuntime({ pool: f.pool, ownerPool: f.ownerPool, environment: "test", databaseURL, ownerDatabaseURL });
  const supply = bindLocalPublicationRuntime(mount, f.pool);
  const context = (tenantId: string, occurrenceId: string | undefined) => ({ tx: { async query() { throw new Error("no source read expected"); } },
    purpose: { occurrenceId }, session: { userId: "u", sessionId: "s" }, actor: { tenantId, actorId: "a", capabilities: [] } }) as unknown as Parameters<typeof supply>[0];
  await assert.rejects(async () => supply(context("not-a-ward", "10000000-0000-4000-8000-000000000002")), /unavailable/);
  await assert.rejects(async () => supply(context("10000000-0000-4000-8000-000000000001", undefined)), /unavailable/);
});

test("the pre-selected profile still refuses the compose endpoint and stack database", async () => {
  const f = pools();
  const selectionJSON = JSON.stringify({ schema: "seats.local-publication-source.v2", ownerProfile: "controls-t8-owner-v1",
    target: { database, databaseOid: "16389", systemIdentifier: "7697015834803978278", login: "seats_app" },
    scope: { tenantId: "10000000-0000-4000-8000-000000000001", fixtureRef: "f", authorityRef: "a", sourceRevision: 1 },
    occurrenceId: "10000000-0000-4000-8000-000000000002", validFrom: "1970-01-01T00:00:00.500Z", validUntil: "1970-01-01T00:00:02.000Z" });
  await assert.rejects(createLocalPublicationRuntime({ pool: f.pool, ownerPool: f.ownerPool, environment: "test", databaseURL, ownerDatabaseURL, selectionJSON }), /unavailable/);
  assert.deepEqual([f.state.ownerConnects, f.state.appConnects], [0, 0]);
});

test("with a public origin, publication writes mount unbound and an unresolved coverage is unavailable per request", async () => {
  const f = pools();
  const mount = await createLocalComposePublicationRuntime({ pool: f.pool, ownerPool: f.ownerPool, environment: "local", databaseURL, ownerDatabaseURL,
    publicBaseUrl: "http://127.0.0.1:20940" });
  const publicationForRequest = await bindLocalPublicationWrites(mount, f.pool, {} as AuthContext);
  assert.equal(typeof publicationForRequest, "function");
  const context = (tenantId: string) => ({ request: {}, key: { tenantId, occurrenceId: "10000000-0000-4000-8000-000000000002" },
    actorId: "10000000-0000-4000-8000-000000000003", mode: "weekly_automatic", action: "publish" }) as unknown as Parameters<NonNullable<typeof publicationForRequest>>[0];
  // The scripted database holds no coverage row for this ward and occurrence.
  await assert.rejects(async () => publicationForRequest!(context("10000000-0000-4000-8000-000000000001")), PublicationUnavailable);
  await assert.rejects(async () => publicationForRequest!(context("not-a-ward")), PublicationUnavailable);
  await assert.rejects(bindLocalPublicationWrites(mount, pools().pool, {} as AuthContext), /unavailable/);
});
