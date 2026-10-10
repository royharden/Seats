// WP-01 foundation on real PostgreSQL: fresh migrations, privilege boundaries, transaction-local
// RLS context, idempotent commands, overlap constraints and the Better Auth + domain
// authorization journey over HTTP. Runs in a scratch database on the stack's own Postgres.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import pg from "pg";
import { applyFoundationCommand } from "@seats/commands";
import { fixedClock } from "@seats/shared";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "../../../apps/api/src/bootstrap/auth.ts";
import { buildServer } from "../../../apps/api/src/bootstrap/server.ts";
import { installJobQueue, migrate, readContext, setTransactionContext, withTransaction } from "../src/index.ts";
import {
  type Fixture,
  type ScratchDatabase,
  createScratchDatabase,
  migrationsDir,
  ownerQuery,
  passwords,
  readFixture,
  seedWards,
} from "./support.ts";

const clock = fixedClock("2026-10-11T15:00:00.000Z");
const ORIGIN = "http://127.0.0.1:3200";
let db: ScratchDatabase;
let fixture: Fixture;
let appPool: pg.Pool;
let applied: string[] = [];
let queueInstall: { schemaVersion: number | null; queues: string[] };

before(async () => {
  db = await createScratchDatabase("foundation");
  fixture = await readFixture();
  applied = await migrate(db.ownerUrl, migrationsDir, await passwords());
  queueInstall = await installJobQueue(db.workerUrl);
  await seedWards(db.ownerUrl, fixture, clock.now().toISOString());
  appPool = new pg.Pool({ connectionString: db.appUrl, max: 4 });
});

after(async () => {
  await appPool?.end();
  await db?.drop();
});

const riverside = () => ({ actorId: fixture.actor_id, tenantId: fixture.tenant_id, capabilities: ["member"] });

test("a fresh database takes every migration and the pg-boss install", async () => {
  assert.deepEqual(applied, ["0001_foundation", "0002_identity_worker"]);
  const versions = await ownerQuery<{ version: string }>(db.ownerUrl, "SELECT version FROM schema_migrations ORDER BY version");
  assert.deepEqual(versions.map((row) => row.version), applied);
  assert.equal(typeof queueInstall.schemaVersion, "number");
  assert.deepEqual(queueInstall.queues, ["foundation.marker"]);
  const owner = await ownerQuery<{ owner: string }>(
    db.ownerUrl,
    "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'pgboss'",
  );
  assert.equal(owner[0]?.owner, "seats_worker");
  const again = await migrate(db.ownerUrl, migrationsDir, await passwords());
  assert.deepEqual(again, []);
});

test("Better Auth finds exactly the schema the migrations created", async () => {
  const auth = createAuth({
    pool: appPool,
    secret: "foundation-test-secret-0123456789abcdef",
    publicOrigin: ORIGIN,
    otp: { sendOtp: async () => {} },
    secureCookies: false,
  });
  const plan = await getMigrations(auth.options);
  assert.deepEqual(
    { create: plan.toBeCreated.map((table) => table.table), add: plan.toBeAdded.map((table) => table.table) },
    { create: [], add: [] },
  );
});

test("roles stay inside their boundaries", async () => {
  const appDenied = await withTransaction(appPool, (tx) => tx.query("SELECT count(*) FROM pgboss.job")).catch(
    (error: { code?: string }) => error.code,
  );
  assert.equal(appDenied, "42501");
  const worker = new pg.Client({ connectionString: db.workerUrl });
  await worker.connect();
  try {
    const markerDenied = await worker.query("SELECT count(*) FROM tenant_marker").catch((error: { code?: string }) => error.code);
    assert.equal(markerDenied, "42501");
    const membershipDenied = await worker.query("SELECT count(*) FROM membership").catch((error: { code?: string }) => error.code);
    assert.equal(membershipDenied, "42501");
    const insertDenied = await worker
      .query("INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at) VALUES ($1, gen_random_uuid(), gen_random_uuid(), 'x', '{}', now())", [fixture.tenant_id])
      .catch((error: { code?: string }) => error.code);
    assert.equal(insertDenied, "42501");
  } finally {
    await worker.end();
  }
  const rolBypass = await ownerQuery<{ rolname: string; rolbypassrls: boolean; rolsuper: boolean }>(
    db.ownerUrl,
    "SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname IN ('seats_app', 'seats_worker') ORDER BY rolname",
  );
  assert.deepEqual(rolBypass, [
    { rolname: "seats_app", rolbypassrls: false, rolsuper: false },
    { rolname: "seats_worker", rolbypassrls: false, rolsuper: false },
  ]);
});

test("RLS context is transaction-local and hides the other ward", async () => {
  const committed = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, riverside());
    return applyFoundationCommand(
      tx,
      riverside(),
      {
        command_id: "60000000-0000-4000-8000-000000000001",
        expected_version: 0,
        tenant_context: fixture.tenant_id,
        payload: { marker_id: fixture.marker_id, label: fixture.label, intent: "foundation.marker" },
      },
      clock,
    );
  });
  assert.equal(committed.family, "committed");
  const leaked = await withTransaction(appPool, async (tx) => {
    const context = await readContext(tx);
    const rows = await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM tenant_marker");
    return { context, count: rows[0]?.count };
  });
  assert.equal(leaked.context.tenantId, "");
  assert.equal(leaked.count, "0");
  const own = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, riverside());
    return (await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM tenant_marker"))[0]?.count;
  });
  assert.equal(own, "1");
  const other = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, { actorId: fixture.other_actor_id, tenantId: fixture.other_tenant_id, capabilities: ["member"] });
    return (await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM tenant_marker"))[0]?.count;
  });
  assert.equal(other, "0");
});

test("a mismatched envelope tenant is forbidden and writes nothing", async () => {
  const result = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, riverside());
    return applyFoundationCommand(
      tx,
      riverside(),
      {
        command_id: "60000000-0000-4000-8000-000000000002",
        expected_version: 1,
        tenant_context: fixture.other_tenant_id,
        payload: { marker_id: "30000000-0000-4000-8000-000000000099", label: "should not land", intent: "foundation.marker" },
      },
      clock,
    );
  });
  assert.equal(result.family, "forbidden");
  const count = await ownerQuery<{ count: string }>(
    db.ownerUrl,
    "SELECT count(*)::text AS count FROM tenant_marker WHERE marker_id = '30000000-0000-4000-8000-000000000099'",
  );
  assert.equal(count[0]?.count, "0");
});

test("retry returns the original receipt and a changed payload conflicts", async () => {
  const envelope = {
    command_id: "60000000-0000-4000-8000-000000000003",
    expected_version: 1,
    tenant_context: fixture.tenant_id,
    payload: { marker_id: "30000000-0000-4000-8000-000000000003", label: "retry marker", intent: "foundation.marker" },
  };
  const run = (value: typeof envelope) =>
    withTransaction(appPool, async (tx) => {
      await setTransactionContext(tx, riverside());
      return applyFoundationCommand(tx, riverside(), value, clock);
    });
  assert.equal((await run({ ...envelope, expected_version: 0 })).family, "version_conflict");
  assert.equal((await run(envelope)).family, "committed");
  assert.equal((await run(envelope)).family, "already_applied");
  assert.equal((await run({ ...envelope, payload: { ...envelope.payload, label: "different" } })).family, "idempotency_conflict");
});

test("resource intervals reject a cross-ward overlap and allow an adjacent range", async () => {
  const insert = (tenantId: string, commitmentId: string, from: string, to: string) => (tx: { query: (sql: string, params?: readonly unknown[]) => Promise<unknown> }) =>
    tx.query(
      `INSERT INTO resource_commitment (tenant_id, commitment_id, resource_kind, resource_id, during)
       VALUES ($1::uuid, $2::uuid, 'vehicle', $3::uuid, tstzrange($4::timestamptz, $5::timestamptz, '[)'))`,
      [tenantId, commitmentId, fixture.resource_id, from, to],
    );
  await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, riverside());
    await insert(fixture.tenant_id, "70000000-0000-4000-8000-000000000001", "2026-10-11T14:00:00Z", "2026-10-11T15:00:00Z")(tx);
    await insert(fixture.tenant_id, "70000000-0000-4000-8000-000000000002", "2026-10-11T15:00:00Z", "2026-10-11T16:00:00Z")(tx);
  });
  await assert.rejects(
    () =>
      withTransaction(appPool, async (tx) => {
        await setTransactionContext(tx, { actorId: fixture.other_actor_id, tenantId: fixture.other_tenant_id, capabilities: ["member"] });
        await insert(fixture.other_tenant_id, "70000000-0000-4000-8000-000000000003", "2026-10-11T14:30:00Z", "2026-10-11T15:30:00Z")(tx);
      }),
    (error: unknown) => (error as { code?: string }).code === "23P01",
  );
});

test("phone sign-in authenticates, and only a person link plus membership authorizes", async () => {
  const codes = new Map<string, string>();
  const auth = createAuth({
    pool: appPool,
    secret: "foundation-test-secret-0123456789abcdef",
    publicOrigin: ORIGIN,
    otp: { sendOtp: async (to, code) => void codes.set(to, code) },
    secureCookies: false,
  });
  const app = await buildServer({ pool: appPool, clock, auth, publicOrigin: ORIGIN });
  const phone = "+15555550101";
  const headers = { origin: ORIGIN, "content-type": "application/json" };
  try {
    const noSession = await app.inject({ method: "POST", url: "/v1/commands", headers, payload: {} });
    assert.equal(noSession.statusCode, 401);

    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/phone-number/send-otp", headers, payload: { phoneNumber: "555-0101" } })).statusCode, 400);
    const sent = await app.inject({ method: "POST", url: "/v1/auth/phone-number/send-otp", headers, payload: { phoneNumber: phone } });
    assert.equal(sent.statusCode, 200, sent.body);
    const code = codes.get(phone);
    assert.match(code ?? "", /^[0-9]{6}$/);
    const wrong = code === "000000" ? "111111" : "000000";
    const rejected = await app.inject({ method: "POST", url: "/v1/auth/phone-number/verify", headers, payload: { phoneNumber: phone, code: wrong } });
    assert.notEqual(rejected.statusCode, 200);
    assert.equal(rejected.headers["set-cookie"], undefined);
    const verified = await app.inject({ method: "POST", url: "/v1/auth/phone-number/verify", headers, payload: { phoneNumber: phone, code } });
    assert.equal(verified.statusCode, 200, verified.body);
    const setCookie = verified.headers["set-cookie"];
    const cookie = (Array.isArray(setCookie) ? setCookie : [setCookie ?? ""]).map((value) => value.split(";")[0]).join("; ");
    assert.match(cookie, /seats\.session_token=/);
    const session = await app.inject({ method: "GET", url: "/v1/auth/get-session", headers: { origin: ORIGIN, cookie } });
    const userId = (session.json() as { user: { id: string } }).user.id;
    assert.match(userId, /^[0-9a-f-]{36}$/);

    const command = (commandId: string, version: number, tenant: string, markerId: string) => ({
      command_id: commandId,
      expected_version: version,
      tenant_context: tenant,
      payload: { marker_id: markerId, label: "http marker", intent: "foundation.marker" },
    });
    const post = (payload: object) => app.inject({ method: "POST", url: "/v1/commands", headers: { ...headers, cookie }, payload });

    const unlinked = await post(command("60000000-0000-4000-8000-000000000010", 2, fixture.tenant_id, "30000000-0000-4000-8000-000000000010"));
    assert.deepEqual(unlinked.json(), { family: "forbidden" });

    await ownerQuery(db.ownerUrl, "INSERT INTO person_auth_link (person_id, auth_user_id, linked_at) VALUES ($1, $2, $3)", [
      fixture.actor_id,
      userId,
      clock.now().toISOString(),
    ]);
    const otherWard = await post(command("60000000-0000-4000-8000-000000000011", 0, fixture.other_tenant_id, "30000000-0000-4000-8000-000000000011"));
    assert.deepEqual(otherWard.json(), { family: "forbidden" });
    const own = await post(command("60000000-0000-4000-8000-000000000012", 2, fixture.tenant_id, "30000000-0000-4000-8000-000000000012"));
    assert.equal((own.json() as { family: string }).family, "committed");

    await ownerQuery(db.ownerUrl, "UPDATE person_auth_link SET revoked_at = $2 WHERE person_id = $1", [fixture.actor_id, clock.now().toISOString()]);
    const revoked = await post(command("60000000-0000-4000-8000-000000000013", 3, fixture.tenant_id, "30000000-0000-4000-8000-000000000013"));
    assert.deepEqual(revoked.json(), { family: "forbidden" });

    const landed = await ownerQuery<{ marker_id: string }>(
      db.ownerUrl,
      "SELECT marker_id::text FROM tenant_marker WHERE label = 'http marker' ORDER BY marker_id",
    );
    assert.deepEqual(landed.map((row) => row.marker_id), ["30000000-0000-4000-8000-000000000012"]);

    const signedOut = await app.inject({ method: "POST", url: "/v1/auth/sign-out", headers: { ...headers, cookie }, payload: {} });
    assert.equal(signedOut.statusCode, 200, signedOut.body);
    const afterSignOut = await post(command("60000000-0000-4000-8000-000000000014", 3, fixture.tenant_id, "30000000-0000-4000-8000-000000000014"));
    assert.equal(afterSignOut.statusCode, 401);
  } finally {
    await app.close();
  }
});
