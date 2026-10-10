// WP-01 foundation on real PostgreSQL: fresh migrations, privilege boundaries, forced tenant RLS
// with no-context denial, transaction-local context, conditional optimistic versions under a real
// two-connection race, refusal receipts, overlap constraints, the shared RLS catalog check, and the
// Better Auth + domain authorization journey over HTTP. Runs in a scratch database on the stack's
// own Postgres.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import pg from "pg";
import { applyFoundationCommand } from "@seats/commands";
import { fixedClock, type AuthorizedContext, type CommandEnvelope } from "@seats/shared";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "../../../apps/api/src/bootstrap/auth.ts";
import { buildServer } from "../../../apps/api/src/bootstrap/server.ts";
import {
  asTx,
  assertWritableTablesForceRls,
  auditWritableTablesRls,
  installJobQueue,
  migrate,
  readContext,
  setTransactionContext,
  withTransaction,
} from "../src/index.ts";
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
const ALL_MIGRATIONS = ["0001_foundation", "0002_identity_worker", "0003_tenant_rls_authorize", "0004_people"];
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
  appPool = new pg.Pool({ connectionString: db.appUrl, max: 6 });
});

after(async () => {
  await appPool?.end();
  await db?.drop();
});

const riverside = (): AuthorizedContext => ({ actorId: fixture.actor_id, tenantId: fixture.tenant_id, capabilities: ["member"] });

async function streamVersion(): Promise<number> {
  const rows = await ownerQuery<{ version: number }>(db.ownerUrl, "SELECT version FROM tenant_stream WHERE tenant_id = $1", [fixture.tenant_id]);
  return rows[0]!.version;
}

function marker(commandId: string, markerId: string, version: number, label = "foundation marker"): CommandEnvelope {
  return { command_id: commandId, expected_version: version, tenant_context: fixture.tenant_id, payload: { marker_id: markerId, label, intent: "foundation.marker" } };
}

function run(envelope: CommandEnvelope, who: AuthorizedContext = riverside()) {
  return withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, who);
    return applyFoundationCommand(tx, who, envelope, clock);
  });
}

test("a fresh database takes every migration and the pg-boss install", async () => {
  // what_bug_this_catches: a migration that silently does not apply, or a queue schema owned by the wrong role.
  assert.deepEqual(applied, ALL_MIGRATIONS);
  const versions = await ownerQuery<{ version: string }>(db.ownerUrl, "SELECT version FROM schema_migrations ORDER BY version");
  assert.deepEqual(versions.map((row) => row.version), applied);
  assert.equal(typeof queueInstall.schemaVersion, "number");
  assert.deepEqual(queueInstall.queues, ["foundation.marker"]);
  const owner = await ownerQuery<{ owner: string }>(db.ownerUrl, "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'pgboss'");
  assert.equal(owner[0]?.owner, "seats_worker");
  assert.deepEqual(await migrate(db.ownerUrl, migrationsDir, await passwords()), []);
});

test("Better Auth finds exactly the schema the migrations created", async () => {
  // what_bug_this_catches: identity tables drifting from what the auth library reads and writes.
  const auth = createAuth({ pool: appPool, secret: "foundation-test-secret-0123456789abcdef", publicOrigin: ORIGIN, otp: { sendOtp: async () => {} }, secureCookies: false });
  const plan = await getMigrations(auth.options);
  assert.deepEqual({ create: plan.toBeCreated.map((table) => table.table), add: plan.toBeAdded.map((table) => table.table) }, { create: [], add: [] });
});

test("roles stay inside their boundaries", async () => {
  // what_bug_this_catches: the app or worker role reaching tables outside its job.
  const appDenied = await withTransaction(appPool, (tx) => tx.query("SELECT count(*) FROM pgboss.job")).catch((error: { code?: string }) => error.code);
  assert.equal(appDenied, "42501");
  const linkDenied = await withTransaction(appPool, (tx) => tx.query("SELECT count(*) FROM person_auth_link")).catch((error: { code?: string }) => error.code);
  assert.equal(linkDenied, "42501");
  const worker = new pg.Client({ connectionString: db.workerUrl });
  await worker.connect();
  try {
    for (const table of ["tenant_marker", "membership", "person"]) {
      const denied = await worker.query(`SELECT count(*) FROM ${table}`).catch((error: { code?: string }) => error.code);
      assert.equal(denied, "42501", table);
    }
    const insertDenied = await worker
      .query("INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at) VALUES ($1, gen_random_uuid(), gen_random_uuid(), 'x', '{}', now())", [fixture.tenant_id])
      .catch((error: { code?: string }) => error.code);
    assert.equal(insertDenied, "42501");
  } finally {
    await worker.end();
  }
  const roles = await ownerQuery<{ rolname: string; rolbypassrls: boolean; rolsuper: boolean; rolcanlogin: boolean }>(
    db.ownerUrl,
    "SELECT rolname, rolbypassrls, rolsuper, rolcanlogin FROM pg_roles WHERE rolname IN ('seats_app', 'seats_worker', 'seats_authorizer') ORDER BY rolname",
  );
  assert.deepEqual(roles, [
    { rolname: "seats_app", rolbypassrls: false, rolsuper: false, rolcanlogin: true },
    { rolname: "seats_authorizer", rolbypassrls: false, rolsuper: false, rolcanlogin: false },
    { rolname: "seats_worker", rolbypassrls: false, rolsuper: false, rolcanlogin: true },
  ]);
});

test("with no ward context the app role reads zero membership, person and tenant rows", async () => {
  // what_bug_this_catches: tenant-owned membership (and the people behind it) readable across wards (review F4).
  const counts = await withTransaction(appPool, async (tx) => {
    const out: Record<string, string> = {};
    for (const table of ["membership", "person", "tenant"]) {
      out[table] = (await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`))[0]!.n;
    }
    return out;
  });
  assert.deepEqual(counts, { membership: "0", person: "0", tenant: "0" });
  const own = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, riverside());
    const members = await tx.query<{ person_id: string }>("SELECT person_id::text FROM membership");
    const people = await tx.query<{ person_id: string }>("SELECT person_id::text FROM person");
    return { members: members.map((row) => row.person_id), people: people.map((row) => row.person_id) };
  });
  assert.deepEqual(own, { members: [fixture.actor_id], people: [fixture.actor_id] });
  const totals = await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM membership");
  assert.equal(totals[0]?.n, "2");
});

test("control: with the membership policy switched off the same query sees both wards", async () => {
  // what_bug_this_catches: a zero-row check that would also pass if the table were simply empty.
  const owner = new pg.Client({ connectionString: db.ownerUrl });
  await owner.connect();
  try {
    await owner.query("BEGIN");
    await owner.query("ALTER TABLE membership NO FORCE ROW LEVEL SECURITY");
    await owner.query("ALTER TABLE membership DISABLE ROW LEVEL SECURITY");
    await owner.query("SET LOCAL ROLE seats_app");
    const rows = await owner.query<{ n: string }>("SELECT count(*)::text AS n FROM membership");
    assert.equal(rows.rows[0]?.n, "2");
  } finally {
    await owner.query("ROLLBACK");
    await owner.end();
  }
});

test("seats_authorize answers only for one identity in one ward", async () => {
  // what_bug_this_catches: the authorization function leaking another ward's membership or a list.
  const user = (await ownerQuery<{ id: string }>(
    db.ownerUrl,
    "INSERT INTO identity_user (name, email, email_verified, updated_at) VALUES ('Unlinked phone sign-in', 'authorize-probe@phone.seats.invalid', false, now()) RETURNING id::text",
  ))[0]!.id;
  await ownerQuery(db.ownerUrl, "INSERT INTO person_auth_link (person_id, auth_user_id, linked_at) VALUES ($1, $2, now())", [fixture.actor_id, user]);
  const ask = (tenant: string) =>
    withTransaction(appPool, (tx) => tx.query<{ person_id: string }>("SELECT person_id::text FROM seats_authorize($1::uuid, $2::uuid)", [user, tenant]));
  assert.deepEqual((await ask(fixture.tenant_id)).map((row) => row.person_id), [fixture.actor_id]);
  assert.deepEqual(await ask(fixture.other_tenant_id), []);
  await ownerQuery(db.ownerUrl, "DELETE FROM person_auth_link WHERE auth_user_id = $1", [user]);
  await ownerQuery(db.ownerUrl, "DELETE FROM identity_user WHERE id = $1", [user]);
});

test("every table the app role can write has forced tenant RLS (shared catalog check)", async () => {
  // what_bug_this_catches: a new tenant table shipped without forced RLS; leads call this helper too.
  const audit = await assertWritableTablesForceRls(db.ownerUrl);
  assert.ok(audit.writable.includes("tenant_marker") && audit.writable.includes("command_receipt"));
  assert.deepEqual(audit.allowedGlobal, ["identity_account", "identity_session", "identity_user", "identity_verification"]);
});

test("control: the catalog check names an unprotected, an unforced and a policy-less writable table", async () => {
  // what_bug_this_catches: a catalog check that can never fail.
  const ddl = [
    "CREATE TABLE probe_open (tenant_id uuid)",
    "CREATE TABLE probe_unforced (tenant_id uuid)",
    "ALTER TABLE probe_unforced ENABLE ROW LEVEL SECURITY",
    "CREATE POLICY probe_unforced_isolation ON probe_unforced USING (tenant_id = NULLIF(current_setting('seats.tenant_id', true), '')::uuid)",
    "CREATE TABLE probe_nopolicy (tenant_id uuid)",
    "ALTER TABLE probe_nopolicy ENABLE ROW LEVEL SECURITY",
    "ALTER TABLE probe_nopolicy FORCE ROW LEVEL SECURITY",
    "GRANT INSERT ON probe_open, probe_unforced, probe_nopolicy TO seats_app",
  ];
  for (const statement of ddl) await ownerQuery(db.ownerUrl, statement);
  try {
    const audit = await auditWritableTablesRls(db.ownerUrl);
    assert.deepEqual(audit.findings, [
      { table: "probe_nopolicy", problem: "no_tenant_policy_for_role" },
      { table: "probe_open", problem: "rls_disabled" },
      { table: "probe_unforced", problem: "rls_not_forced" },
    ]);
    await assert.rejects(() => assertWritableTablesForceRls(db.ownerUrl), /probe_open \(rls_disabled\)/);
  } finally {
    await ownerQuery(db.ownerUrl, "DROP TABLE probe_open, probe_unforced, probe_nopolicy");
  }
});

test("RLS context is transaction-local and hides the other ward", async () => {
  // what_bug_this_catches: a pooled connection leaking ward context into the next transaction.
  const version = await streamVersion();
  assert.equal((await run(marker("60000000-0000-4000-8000-000000000001", fixture.marker_id, version, fixture.label))).family, "committed");
  const leaked = await withTransaction(appPool, async (tx) => {
    const context = await readContext(tx);
    const rows = await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM tenant_marker");
    return { context, count: rows[0]?.count };
  });
  assert.equal(leaked.context.tenantId, "");
  assert.equal(leaked.count, "0");
  const other = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, { actorId: fixture.other_actor_id, tenantId: fixture.other_tenant_id, capabilities: ["member"] });
    return (await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM tenant_marker"))[0]?.count;
  });
  assert.equal(other, "0");
});

test("a mismatched envelope tenant is refused, keeps a refusal receipt and writes nothing else", async () => {
  // what_bug_this_catches: a body tenant acting as authority, or a refusal that a retry re-evaluates.
  const version = await streamVersion();
  const envelope = { ...marker("60000000-0000-4000-8000-000000000002", "30000000-0000-4000-8000-000000000099", version, "should not land"), tenant_context: fixture.other_tenant_id };
  assert.deepEqual(await run(envelope), { family: "forbidden" });
  assert.deepEqual(await run(envelope), { family: "forbidden" });
  const markers = await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM tenant_marker WHERE marker_id = '30000000-0000-4000-8000-000000000099'");
  assert.equal(markers[0]?.n, "0");
  const receipt = await ownerQuery<{ family: string; committed_version: number | null }>(
    db.ownerUrl,
    "SELECT result->>'family' AS family, committed_version FROM command_receipt WHERE command_id = '60000000-0000-4000-8000-000000000002'",
  );
  assert.deepEqual(receipt, [{ family: "forbidden", committed_version: null }]);
  assert.equal(await streamVersion(), version);
});

test("a refused command replays its refusal; a fresh command id with the current version commits", async () => {
  // what_bug_this_catches: a retry silently re-running a refused command (ruling T2-004 item 2).
  const version = await streamVersion();
  const stale = marker("60000000-0000-4000-8000-000000000003", "30000000-0000-4000-8000-000000000003", version - 1, "retry marker");
  assert.deepEqual(await run(stale), { family: "version_conflict", currentVersion: version });
  assert.deepEqual(await run({ ...stale, expected_version: version }), { family: "version_conflict", currentVersion: version });
  const fresh = marker("60000000-0000-4000-8000-000000000004", "30000000-0000-4000-8000-000000000003", version, "retry marker");
  const committed = await run(fresh);
  assert.equal(committed.family, "committed");
  assert.equal(await streamVersion(), version + 1);
  assert.deepEqual(await run(fresh), { family: "already_applied", commandId: fresh.command_id, committedVersion: version + 1 });
  assert.deepEqual(await run({ ...fresh, payload: { ...(fresh.payload as object), label: "different" } }), { family: "idempotency_conflict" });
});

// Run two commands that expect the same version on two connections, forcing the second to wait on
// the first's row lock before the first commits.
async function race(
  first: CommandEnvelope,
  second: CommandEnvelope,
  apply: typeof applyFoundationCommand,
): Promise<[Awaited<ReturnType<typeof applyFoundationCommand>>, Awaited<ReturnType<typeof applyFoundationCommand>>]> {
  const a = await appPool.connect();
  const b = await appPool.connect();
  try {
    const [txA, txB] = [asTx(a), asTx(b)];
    await a.query("BEGIN");
    await b.query("BEGIN");
    await setTransactionContext(txA, riverside());
    await setTransactionContext(txB, riverside());
    const resultA = await apply(txA, riverside(), first, clock);
    const pidB = (await b.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    const pendingB = apply(txB, riverside(), second, clock);
    for (let attempt = 0; ; attempt += 1) {
      const waiting = await ownerQuery<{ wait: string | null }>(db.ownerUrl, "SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = $1", [pidB]);
      if (waiting[0]?.wait === "Lock") break;
      if (attempt > 200) throw new Error("second command never blocked on the first's row lock");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await a.query("COMMIT");
    const resultB = await pendingB;
    await b.query("COMMIT");
    return [resultA, resultB];
  } catch (error) {
    await a.query("ROLLBACK").catch(() => {});
    await b.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    a.release();
    b.release();
  }
}

test("two connections racing for one version: one commits, the other gets version_conflict and only a refusal receipt", async () => {
  // what_bug_this_catches: read-then-write versioning where both racers commit version N+1 (review F1).
  const version = await streamVersion();
  const winner = marker("60000000-0000-4000-8000-000000000005", "30000000-0000-4000-8000-000000000005", version, "race winner");
  const loser = marker("60000000-0000-4000-8000-000000000006", "30000000-0000-4000-8000-000000000006", version, "race loser");
  const [resultA, resultB] = await race(winner, loser, applyFoundationCommand);
  assert.equal(resultA.family, "committed");
  assert.deepEqual(resultB, { family: "version_conflict", currentVersion: version + 1 });
  assert.equal(await streamVersion(), version + 1);
  const markers = await ownerQuery<{ label: string }>(db.ownerUrl, "SELECT label FROM tenant_marker WHERE label LIKE 'race %' ORDER BY label");
  assert.deepEqual(markers.map((row) => row.label), ["race winner"]);
  const outbox = await ownerQuery<{ command_id: string }>(db.ownerUrl, "SELECT command_id::text FROM domain_outbox WHERE command_id IN ($1, $2)", [winner.command_id, loser.command_id]);
  assert.deepEqual(outbox.map((row) => row.command_id), [winner.command_id]);
  const receipts = await ownerQuery<{ command_id: string; family: string; committed_version: number | null }>(
    db.ownerUrl,
    "SELECT command_id::text, result->>'family' AS family, committed_version FROM command_receipt WHERE command_id IN ($1, $2) ORDER BY command_id",
    [winner.command_id, loser.command_id],
  );
  assert.deepEqual(receipts, [
    { command_id: winner.command_id, family: "committed", committed_version: version + 1 },
    { command_id: loser.command_id, family: "version_conflict", committed_version: null },
  ]);
  // The loser's retry replays the conflict; a fresh id with the fresh version commits.
  assert.deepEqual(await run({ ...loser, expected_version: version + 1 }), { family: "version_conflict", currentVersion: version + 1 });
  const again = await run(marker("60000000-0000-4000-8000-000000000007", "30000000-0000-4000-8000-000000000006", version + 1, "race loser retried"));
  assert.equal(again.family, "committed");
});

test("control: the race harness catches an unconditional version update", async () => {
  // what_bug_this_catches: a race harness that never actually interleaves, so it could not see F1.
  const version = await streamVersion();
  const unconditional: typeof applyFoundationCommand = async (tx, authorized, envelope) => {
    const current = (await tx.query<{ version: number }>("SELECT version FROM tenant_stream WHERE tenant_id = $1::uuid", [authorized.tenantId]))[0]!.version;
    if (current !== envelope.expected_version) return { family: "version_conflict", currentVersion: current };
    await tx.query("UPDATE tenant_stream SET version = $2 WHERE tenant_id = $1::uuid", [authorized.tenantId, current + 1]);
    return { family: "committed", commandId: envelope.command_id, committedVersion: current + 1, outboxId: "control" };
  };
  const [first, second] = await race(
    marker("60000000-0000-4000-8000-000000000008", "30000000-0000-4000-8000-000000000008", version, "control"),
    marker("60000000-0000-4000-8000-000000000009", "30000000-0000-4000-8000-000000000009", version, "control"),
    unconditional,
  );
  assert.deepEqual([first.family, second.family], ["committed", "committed"]);
});

test("resource intervals reject a cross-ward overlap and allow an adjacent range", async () => {
  // what_bug_this_catches: one driver or car promised twice across wards.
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

test("health is liveness without the database; ready checks the database and migrations", async () => {
  // what_bug_this_catches: a liveness probe that crash-loops on the database, or ready while a migration is missing.
  const auth = createAuth({ pool: appPool, secret: "foundation-test-secret-0123456789abcdef", publicOrigin: ORIGIN, otp: { sendOtp: async () => {} }, secureCookies: false });
  const ready = await buildServer({ pool: appPool, clock, auth, publicOrigin: ORIGIN, requiredMigrations: ALL_MIGRATIONS });
  const behind = await buildServer({ pool: appPool, clock, auth, publicOrigin: ORIGIN, requiredMigrations: [...ALL_MIGRATIONS, "0099_future"] });
  const deadPool = new pg.Pool({ connectionString: "postgres://seats_app:x@127.0.0.1:1/none", connectionTimeoutMillis: 500 });
  const offline = await buildServer({ pool: deadPool, clock, auth, publicOrigin: ORIGIN, requiredMigrations: ALL_MIGRATIONS });
  try {
    assert.deepEqual((await ready.inject({ method: "GET", url: "/v1/ready" })).json(), { ready: true, service: "api", database: "ok" });
    const missing = await behind.inject({ method: "GET", url: "/v1/ready" });
    assert.equal(missing.statusCode, 503);
    assert.deepEqual(missing.json(), { ready: false, service: "api", database: "ok", missing_migrations: ["0099_future"] });
    const down = await offline.inject({ method: "GET", url: "/v1/ready" });
    assert.equal(down.statusCode, 503);
    const alive = await offline.inject({ method: "GET", url: "/v1/health" });
    assert.deepEqual([alive.statusCode, alive.json()], [200, { ok: true, service: "api" }]);
  } finally {
    await ready.close();
    await behind.close();
    await offline.close();
    await deadPool.end();
  }
});

test("phone sign-in authenticates, and only a person link plus membership authorizes", async () => {
  // what_bug_this_catches: a session alone acting in a ward, or a ward chosen by the request body.
  const codes = new Map<string, string>();
  const auth = createAuth({ pool: appPool, secret: "foundation-test-secret-0123456789abcdef", publicOrigin: ORIGIN, otp: { sendOtp: async (to, code) => void codes.set(to, code) }, secureCookies: false });
  const app = await buildServer({ pool: appPool, clock, auth, publicOrigin: ORIGIN, requiredMigrations: ALL_MIGRATIONS });
  const phone = "+15555550101";
  const headers = { origin: ORIGIN, "content-type": "application/json" };
  try {
    assert.equal((await app.inject({ method: "POST", url: "/v1/commands", headers, payload: {} })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/phone-number/send-otp", headers, payload: { phoneNumber: "555-0101" } })).statusCode, 400);
    const sent = await app.inject({ method: "POST", url: "/v1/auth/phone-number/send-otp", headers, payload: { phoneNumber: phone } });
    assert.equal(sent.statusCode, 200, sent.body);
    const code = codes.get(phone);
    assert.match(code ?? "", /^[0-9]{6}$/);
    const rejected = await app.inject({ method: "POST", url: "/v1/auth/phone-number/verify", headers, payload: { phoneNumber: phone, code: code === "000000" ? "111111" : "000000" } });
    assert.notEqual(rejected.statusCode, 200);
    assert.equal(rejected.headers["set-cookie"], undefined);
    const verified = await app.inject({ method: "POST", url: "/v1/auth/phone-number/verify", headers, payload: { phoneNumber: phone, code } });
    assert.equal(verified.statusCode, 200, verified.body);
    const setCookie = verified.headers["set-cookie"];
    const cookie = (Array.isArray(setCookie) ? setCookie : [setCookie ?? ""]).map((value) => value.split(";")[0]).join("; ");
    assert.match(cookie, /seats\.session_token=/);
    const userId = ((await app.inject({ method: "GET", url: "/v1/auth/get-session", headers: { origin: ORIGIN, cookie } })).json() as { user: { id: string } }).user.id;
    const post = (payload: object) => app.inject({ method: "POST", url: "/v1/commands", headers: { ...headers, cookie }, payload });
    const command = (commandId: string, version: number, tenant: string, markerId: string) => ({ command_id: commandId, expected_version: version, tenant_context: tenant, payload: { marker_id: markerId, label: "http marker", intent: "foundation.marker" } });

    const version = await streamVersion();
    assert.deepEqual((await post(command("60000000-0000-4000-8000-000000000010", version, fixture.tenant_id, "30000000-0000-4000-8000-000000000010"))).json(), { family: "forbidden" });
    await ownerQuery(db.ownerUrl, "INSERT INTO person_auth_link (person_id, auth_user_id, linked_at) VALUES ($1, $2, $3)", [fixture.actor_id, userId, clock.now().toISOString()]);
    assert.deepEqual((await post(command("60000000-0000-4000-8000-000000000011", 0, fixture.other_tenant_id, "30000000-0000-4000-8000-000000000011"))).json(), { family: "forbidden" });
    assert.equal(((await post(command("60000000-0000-4000-8000-000000000012", version, fixture.tenant_id, "30000000-0000-4000-8000-000000000012"))).json() as { family: string }).family, "committed");
    await ownerQuery(db.ownerUrl, "UPDATE person_auth_link SET revoked_at = $2 WHERE person_id = $1", [fixture.actor_id, clock.now().toISOString()]);
    assert.deepEqual((await post(command("60000000-0000-4000-8000-000000000013", version + 1, fixture.tenant_id, "30000000-0000-4000-8000-000000000013"))).json(), { family: "forbidden" });
    const landed = await ownerQuery<{ marker_id: string }>(db.ownerUrl, "SELECT marker_id::text FROM tenant_marker WHERE label = 'http marker' ORDER BY marker_id");
    assert.deepEqual(landed.map((row) => row.marker_id), ["30000000-0000-4000-8000-000000000012"]);
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/sign-out", headers: { ...headers, cookie }, payload: {} })).statusCode, 200);
    assert.equal((await post(command("60000000-0000-4000-8000-000000000014", version + 1, fixture.tenant_id, "30000000-0000-4000-8000-000000000014"))).statusCode, 401);
  } finally {
    await app.close();
  }
});
