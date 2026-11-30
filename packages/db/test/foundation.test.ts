// CONSTRUCTION ONLY / NOT RUN: preserve raw phone/get-session assertions below; denied raw routes require a new reviewed entry harness, not a fake resolver or restored forwarding.
// WP-01 foundation on real PostgreSQL: fresh migrations, privilege boundaries, forced tenant RLS
// with no-context denial, transaction-local context, conditional optimistic versions under a real
// two-connection race, refusal receipts, overlap constraints, the shared RLS catalog check, and the
// Better Auth + domain authorization journey over HTTP. Runs in a scratch database on the stack's
// own Postgres.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import pg from "pg";
import { applyFoundationCommand } from "@seats/commands";
import { fixedClock, type AuthorizedContext, type CommandEnvelope, type CommandResult } from "@seats/shared";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "../../../apps/api/src/bootstrap/auth.ts";
import { createSessionServices } from "../../../apps/api/src/bootstrap/session-services.ts";
import { buildApp } from "../../../apps/api/src/bootstrap/routes.ts";
import { buildServer } from "../../../apps/api/src/bootstrap/server.ts";
import { cookieHeader, createTestEntry } from "../../../apps/api/src/bootstrap/test-entry.ts";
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
  ALL_MIGRATION_VERSIONS,
} from "./support.ts";

const clock = fixedClock("2026-10-11T15:00:00.000Z");
const ORIGIN = "http://127.0.0.1:3200";
const PRIOR_IDENTITY_MIGRATIONS = ["0001_foundation", "0002_identity_worker", "0003_tenant_rls_authorize", "0004_people"];
const ALL_MIGRATIONS = [...ALL_MIGRATION_VERSIONS];
const IDENTITY_TABLES = ["identity_account", "identity_session", "identity_user", "identity_verification"];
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

function marker(commandId: string, version: number, label = "foundation marker"): CommandEnvelope {
  return { command_id: commandId, expected_version: version, tenant_context: fixture.tenant_id, payload: { label, intent: "foundation.marker" } };
}

// Bind the generated marker to the exact command/outbox, never a client-selected UUID.
async function committedMarker(command: CommandEnvelope, result: CommandResult) {
  assert.equal(result.family, "committed");
  if (result.family !== "committed") assert.fail("expected a committed marker command");
  const rows = await ownerQuery<{ marker_id: string; outbox_id: string; command_id: string; label: string }>(
    db.ownerUrl,
    `SELECT m.marker_id::text, o.outbox_id::text, o.command_id::text, m.label
     FROM domain_outbox o JOIN tenant_marker m
       ON m.tenant_id = o.tenant_id AND m.marker_id = (o.payload->>'marker_id')::uuid
     WHERE o.tenant_id = $1::uuid AND o.command_id = $2::uuid`,
    [fixture.tenant_id, command.command_id],
  );
  assert.equal(rows.length, 1, "one marker/outbox effect for this command");
  const row = rows[0]!;
  assert.match(row.marker_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.notEqual(row.marker_id, command.command_id);
  assert.equal(row.command_id, command.command_id);
  assert.equal(row.outbox_id, result.outboxId);
  assert.equal(row.label, (command.payload as { label: string }).label);
  return row;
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
  assert.deepEqual(queueInstall.queues, ["foundation.marker", "messaging.dispatch"]);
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
    for (const table of ["tenant_marker", "membership", "person", ...IDENTITY_TABLES]) {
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

async function assertIdentityProtection(ownerUrl: string, edition: "0005" | "current") {
  const flags = await ownerQuery<{ table_name: string; enabled: boolean; forced: boolean; worker_access: boolean }>(ownerUrl,
    `SELECT c.relname AS table_name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
            has_table_privilege('seats_worker', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS worker_access
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) ORDER BY c.relname`, [IDENTITY_TABLES]);
  assert.deepEqual(flags, IDENTITY_TABLES.map((table_name) => ({ table_name, enabled: true, forced: true, worker_access: false })));
  const policies = await ownerQuery(ownerUrl,
    `SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies
     WHERE schemaname = 'public' AND tablename = ANY($1::text[]) ORDER BY tablename, policyname`, [IDENTITY_TABLES]);
  const expectedPolicies = IDENTITY_TABLES.flatMap((tablename) => {
    const service = { tablename, policyname: "identity_auth_service", permissive: "PERMISSIVE",
      roles: "{seats_app}", cmd: "ALL", qual: "true", with_check: "true" };
    if (edition === "current" && tablename === "identity_session") {
      return [service, { tablename, policyname: "identity_session_authorizer_lookup", permissive: "PERMISSIVE",
        roles: "{seats_authorizer}", cmd: "SELECT", qual: "true", with_check: null }];
    }
    return [service];
  });
  assert.deepEqual(policies, expectedPolicies);
  const publicGrants = await ownerQuery(ownerUrl,
    `SELECT c.relname, a.privilege_type FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
     WHERE n.nspname = 'public' AND c.relname = ANY($1::text[]) AND a.grantee = 0`, [IDENTITY_TABLES]);
  assert.deepEqual(publicGrants, [], "no PUBLIC identity-table privileges");
}

test("every table the app role can write has forced tenant RLS (shared catalog check)", async () => {
  // what_bug_this_catches: a new tenant table shipped without forced RLS; leads call this helper too.
  const audit = await assertWritableTablesForceRls(db.ownerUrl);
  assert.ok(audit.writable.includes("tenant_marker") && audit.writable.includes("command_receipt"));
  assert.deepEqual(audit.allowedGlobal, ["account_entry_challenge", "entry_verify_provider_binding", "identity_account", "identity_session", "identity_user", "identity_verification"]);
  await assertIdentityProtection(db.ownerUrl, "current");
});

test("populated 0004 identity rows survive the additive RLS upgrade and repeated migration", async () => {
  // what_bug_this_catches: a fresh-only fix that recreates identity data or cannot upgrade safely.
  // Target grant must include this exact additional scratch suffix before this case runs.
  const prior = await createScratchDatabase("foundation_upgrade");
  try {
    const rolePasswords = await passwords();
    assert.deepEqual(await migrate(prior.ownerUrl, migrationsDir, rolePasswords, PRIOR_IDENTITY_MIGRATIONS), PRIOR_IDENTITY_MIGRATIONS);
    const userId = "90000000-0000-4000-8000-000000000001";
    const stamp = clock.now().toISOString();
    await ownerQuery(prior.ownerUrl,
      `INSERT INTO identity_user (id, name, email, email_verified, updated_at)
       VALUES ($1, 'Synthetic upgrade identity', 'identity-upgrade@seats.invalid', false, $2)`, [userId, stamp]);
    await ownerQuery(prior.ownerUrl,
      `INSERT INTO identity_session (id, expires_at, token, updated_at, user_id)
       VALUES ('90000000-0000-4000-8000-000000000002', '2026-12-31T00:00:00Z', 'synthetic-upgrade-not-a-live-token', $2, $1)`, [userId, stamp]);
    await ownerQuery(prior.ownerUrl,
      `INSERT INTO identity_account (id, account_id, provider_id, user_id, updated_at)
       VALUES ('90000000-0000-4000-8000-000000000003', 'synthetic-account', 'synthetic-provider', $1, $2)`, [userId, stamp]);
    await ownerQuery(prior.ownerUrl,
      `INSERT INTO identity_verification (id, identifier, value, expires_at, updated_at)
       VALUES ('90000000-0000-4000-8000-000000000004', 'synthetic-upgrade', 'synthetic-verification', '2026-12-31T00:00:00Z', $1)`, [stamp]);
    const rows = async () => {
      const snapshot: Record<string, unknown[]> = {};
      for (const table of IDENTITY_TABLES) {
        snapshot[table] = await ownerQuery(prior.ownerUrl, `SELECT row_to_json(t)::text AS row FROM ${table} t ORDER BY id`);
        assert.equal(snapshot[table]!.length, 1, `populated ${table}`);
      }
      return snapshot;
    };
    const beforeRows = await rows();
    assert.deepEqual(await migrate(prior.ownerUrl, migrationsDir, rolePasswords, ["0005_identity_forced_rls"]), ["0005_identity_forced_rls"]);
    assert.deepEqual(await rows(), beforeRows);
    await assertIdentityProtection(prior.ownerUrl, "0005");
    assert.deepEqual(await migrate(prior.ownerUrl, migrationsDir, rolePasswords, ["0005_identity_forced_rls"]), []);
    assert.deepEqual(await rows(), beforeRows);
    await assertIdentityProtection(prior.ownerUrl, "0005");
  } finally {
    await prior.drop();
  }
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
  const first = marker("60000000-0000-4000-8000-000000000001", version, fixture.label);
  await committedMarker(first, await run(first));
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

test("a mismatched envelope tenant is refused before receipt lookup and writes no effects", async () => {
  // what_bug_this_catches: a mismatched body tenant reaching an owned receipt or creating effects.
  const version = await streamVersion();
  const envelope = { ...marker("60000000-0000-4000-8000-000000000002", version, "should not land"), tenant_context: fixture.other_tenant_id };
  assert.deepEqual(await run(envelope), { family: "forbidden" });
  assert.deepEqual(await run(envelope), { family: "forbidden" });
  const markers = await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM tenant_marker WHERE label = 'should not land'");
  assert.equal(markers[0]?.n, "0");
  const receipt = await ownerQuery<{ family: string; committed_version: number | null }>(
    db.ownerUrl,
    "SELECT result->>'family' AS family, committed_version FROM command_receipt WHERE command_id = '60000000-0000-4000-8000-000000000002'",
  );
  assert.deepEqual(receipt, [], "tenant mismatch cannot read or write a command receipt");
  const outbox = await ownerQuery<{ n: string }>(db.ownerUrl, "SELECT count(*)::text AS n FROM domain_outbox WHERE command_id = $1::uuid", [envelope.command_id]);
  assert.equal(outbox[0]?.n, "0");
  assert.equal(await streamVersion(), version);
});

test("a refused command replays its refusal; a fresh command id with the current version commits", async () => {
  // what_bug_this_catches: a retry silently re-running a refused command (design decision T2-004 item 2).
  const version = await streamVersion();
  const stale = marker("60000000-0000-4000-8000-000000000003", version - 1, "retry marker");
  assert.deepEqual(await run(stale), { family: "version_conflict", currentVersion: version });
  assert.deepEqual(await run({ ...stale, expected_version: version }), { family: "version_conflict", currentVersion: version });
  const fresh = marker("60000000-0000-4000-8000-000000000004", version, "retry marker");
  const committed = await run(fresh);
  const generated = await committedMarker(fresh, committed);
  assert.equal(await streamVersion(), version + 1);
  assert.deepEqual(await run(fresh), { family: "already_applied", commandId: fresh.command_id, committedVersion: version + 1 });
  assert.deepEqual(await run({ ...fresh, payload: { ...(fresh.payload as object), label: "different" } }), { family: "idempotency_conflict" });
  assert.deepEqual(await committedMarker(fresh, committed), generated, "retry and conflict create no duplicate effects");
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
  const winner = marker("60000000-0000-4000-8000-000000000005", version, "race winner");
  const loser = marker("60000000-0000-4000-8000-000000000006", version, "race loser");
  const [resultA, resultB] = await race(winner, loser, applyFoundationCommand);
  await committedMarker(winner, resultA);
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
  const again = marker("60000000-0000-4000-8000-000000000007", version + 1, "race loser retried");
  await committedMarker(again, await run(again));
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
    marker("60000000-0000-4000-8000-000000000008", version, "control"),
    marker("60000000-0000-4000-8000-000000000009", version, "control"),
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
  const { auth, sessionResolver } = createSessionServices({ pool: appPool, secret: "foundation-test-secret-0123456789abcdef", publicOrigin: ORIGIN, otp: { sendOtp: async () => {} }, secureCookies: false });
  const ready = await buildServer({ pool: appPool, clock, auth, sessionResolver, publicOrigin: ORIGIN, requiredMigrations: ALL_MIGRATIONS });
  const behind = await buildServer({ pool: appPool, clock, auth, sessionResolver, publicOrigin: ORIGIN, requiredMigrations: [...ALL_MIGRATIONS, "0099_future"] });
  const deadPool = new pg.Pool({ connectionString: "postgres://seats_app:x@127.0.0.1:1/none", connectionTimeoutMillis: 500 });
  const offlineServices = createSessionServices({ pool: deadPool, secret: "foundation-test-secret-0123456789abcdef",
    publicOrigin: ORIGIN, otp: { sendOtp: async () => {} }, secureCookies: false });
  const offline = await buildServer({ pool: deadPool, clock, ...offlineServices, publicOrigin: ORIGIN, requiredMigrations: ALL_MIGRATIONS });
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
  // Sign-in goes through the account-entry routes; the raw library endpoints stay refused.
  const entry = createTestEntry({ pool: appPool, secret: "foundation-test-secret-0123456789abcdef", publicOrigin: ORIGIN });
  const { auth, sessionResolver, codes } = entry;
  const app = await buildApp({ pool: appPool, clock, auth, sessionResolver, entry: entry.entry, publicOrigin: ORIGIN, requiredMigrations: ALL_MIGRATIONS });
  const phone = "+15555550101";
  const headers = { host: new URL(ORIGIN).host, origin: ORIGIN, "content-type": "application/json" };
  try {
    assert.equal((await app.inject({ method: "POST", url: "/v1/commands", headers, payload: {} })).statusCode, 401);
    const unsignedCsrf = await app.inject({ method: "GET", url: "/v1/auth/csrf", headers });
    assert.equal(unsignedCsrf.statusCode, 401);
    assert.equal(unsignedCsrf.headers["cache-control"], "no-store");
    const raw = await app.inject({ method: "POST", url: "/v1/auth/phone-number/send-otp", headers, payload: { phoneNumber: phone } });
    assert.equal(raw.statusCode, 403, "the raw library sign-in endpoint is refused");
    assert.equal((await app.inject({ method: "POST", url: "/v1/account-entry/start", headers, payload: { flow: "signup", phone: "555-0101" } })).statusCode, 422);
    const challengeId = await entry.start(app, phone, "signup");
    const code = codes.get(phone);
    assert.match(code ?? "", /^[0-9]{6}$/);
    const rejected = await app.inject({ method: "POST", url: "/v1/account-entry/verify", headers, payload: { challengeId, code: code === "000000" ? "111111" : "000000" } });
    assert.notEqual(rejected.statusCode, 200);
    assert.equal(rejected.headers["set-cookie"], undefined);
    const verified = await app.inject({ method: "POST", url: "/v1/account-entry/verify", headers, payload: { challengeId, code } });
    assert.equal(verified.statusCode, 200, verified.body);
    const cookie = cookieHeader(verified.headers["set-cookie"]);
    assert.match(cookie, /seats\.session_token=/);
    const sessionResponse = await app.inject({ method: "GET", url: "/v1/auth/get-session", headers: { ...headers, cookie } });
    assert.equal(sessionResponse.statusCode, 403, "raw auth session reads stay closed");
    const identities = await ownerQuery<{ id: string }>(db.ownerUrl,
      "SELECT id FROM identity_user WHERE phone_number=$1 AND phone_number_verified", [phone]);
    assert.equal(identities.length, 1, "the verified sign-in created exactly one identity");
    const userId = identities[0]!.id;
    // Acquire the issued per-session token through the public route, never the helper or SQL.
    const csrfResponse = await app.inject({ method: "GET", url: "/v1/auth/csrf", headers: { ...headers, cookie } });
    assert.equal(csrfResponse.statusCode, 200);
    assert.equal(csrfResponse.headers["cache-control"], "no-store");
    const csrfToken = (csrfResponse.json() as { csrfToken: string }).csrfToken;
    assert.equal(typeof csrfToken, "string");
    assert.notEqual(csrfToken, "");
    const sessionHeaders = { ...headers, cookie, "x-seats-csrf": csrfToken };
    const post = async (payload: CommandEnvelope, overrides: Record<string, string> = {}) => {
      const response = await app.inject({ method: "POST", url: "/v1/commands",
        headers: { ...sessionHeaders, "x-seats-ward": payload.tenant_context, ...overrides }, payload });
      assert.equal(response.headers["cache-control"], "no-store");
      return response;
    };
    const command = (commandId: string, version: number, tenant: string): CommandEnvelope => ({
      command_id: commandId, expected_version: version, tenant_context: tenant,
      payload: { label: "http marker", intent: "foundation.marker" },
    });

    const version = await streamVersion();
    const unlinked = await post(command("60000000-0000-4000-8000-000000000010", version, fixture.tenant_id));
    assert.equal(unlinked.statusCode, 403);
    assert.deepEqual(unlinked.json(), { family: "forbidden" });
    await ownerQuery(db.ownerUrl, "INSERT INTO person_auth_link (person_id, auth_user_id, linked_at) VALUES ($1, $2, $3)", [fixture.actor_id, userId, clock.now().toISOString()]);
    const foreign = await post(command("60000000-0000-4000-8000-000000000011", 0, fixture.other_tenant_id));
    assert.equal(foreign.statusCode, 403);
    assert.deepEqual(foreign.json(), unlinked.json(), "neutral membership/ward refusal");
    const unrecordedLegacy = command("60000000-0000-4000-8000-000000000016", version, fixture.tenant_id);
    unrecordedLegacy.payload = { ...(unrecordedLegacy.payload as object), marker_id: fixture.marker_id };
    const legacyDenied = await post(unrecordedLegacy);
    assert.equal(legacyDenied.statusCode, 200); // A valid replay shape, but no authorized receipt.
    assert.deepEqual(legacyDenied.json(), { family: "forbidden" });
    const legacyEffects = await ownerQuery<{ n: string }>(db.ownerUrl,
      "SELECT count(*)::text AS n FROM domain_outbox WHERE command_id = $1::uuid", [unrecordedLegacy.command_id]);
    assert.equal(legacyEffects[0]?.n, "0", "client marker ID must not become new creation");
    const valid = command("60000000-0000-4000-8000-000000000012", version, fixture.tenant_id);
    const mismatchedWard = await post(valid, { "x-seats-ward": fixture.other_tenant_id });
    assert.equal(mismatchedWard.statusCode, 403);
    assert.deepEqual(mismatchedWard.json(), { family: "forbidden" });
    const badCsrf = await post(valid, { "x-seats-csrf": "wrong" });
    assert.equal(badCsrf.statusCode, 403);
    assert.deepEqual(badCsrf.json(), { family: "forbidden" });
    const wrongHost = await post(valid, { host: "foreign.invalid" });
    assert.equal(wrongHost.statusCode, 403);
    assert.equal(await streamVersion(), version, "denied attempts cannot advance the stream");
    const committedResponse = await post(valid);
    assert.equal(committedResponse.statusCode, 200, committedResponse.body);
    const committed = committedResponse.json() as CommandResult;
    const generated = await committedMarker(valid, committed);
    const repeated = await post(valid); // Reuse the exact command ID and payload after a lost response.
    assert.equal(repeated.statusCode, 200);
    assert.deepEqual(repeated.json(), { family: "already_applied", commandId: valid.command_id, committedVersion: version + 1 });
    assert.deepEqual(await committedMarker(valid, committed), generated);
    assert.equal(await streamVersion(), version + 1);
    await ownerQuery(db.ownerUrl, "UPDATE person_auth_link SET revoked_at = $2 WHERE person_id = $1", [fixture.actor_id, clock.now().toISOString()]);
    const revoked = await post(command("60000000-0000-4000-8000-000000000013", version + 1, fixture.tenant_id));
    assert.equal(revoked.statusCode, 403);
    assert.deepEqual(revoked.json(), { family: "forbidden" });
    const landed = await ownerQuery<{ marker_id: string }>(db.ownerUrl, "SELECT marker_id::text FROM tenant_marker WHERE label = 'http marker' ORDER BY marker_id");
    assert.deepEqual(landed.map((row) => row.marker_id), [generated.marker_id]);
    const deniedSignout = await app.inject({ method: "POST", url: "/v1/auth/sign-out", headers: { ...sessionHeaders, "x-seats-csrf": "wrong" }, payload: {} });
    assert.equal(deniedSignout.statusCode, 403);
    assert.equal(deniedSignout.headers["cache-control"], "no-store");
    const signedOut = await app.inject({ method: "POST", url: "/v1/auth/sign-out", headers: sessionHeaders, payload: {} });
    assert.equal(signedOut.statusCode, 200, signedOut.body);
    assert.equal(signedOut.headers["cache-control"], "no-store, private");
    assert.equal((await post(command("60000000-0000-4000-8000-000000000014", version + 1, fixture.tenant_id))).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/v1/auth/csrf", headers: { ...headers, cookie } })).statusCode, 401);
  } finally {
    await app.close();
  }
});
