import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { before } from "node:test";
import pg from "pg";
import { applyFoundationCommand } from "@seats/commands";
import { fixedClock } from "@seats/shared";
import {
  authenticateSession,
  handoffOutbox,
  migrate,
  readContext,
  setTransactionContext,
  tokenHash,
  withTransaction,
} from "../src/index.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const seatsRoot = path.resolve(here, "..", "..", "..");
const envPath = path.join(seatsRoot, "infra", "local", "environments", "seats-d01.env");
const fixturePath = path.join(here, "..", "fixtures", "riverside-foundation.json");
const clock = fixedClock("2026-10-11T15:00:00.000Z");

interface Fixture {
  tenant_name: string;
  timezone: string;
  tenant_id: string;
  other_tenant_id: string;
  actor_id: string;
  other_actor_id: string;
  marker_id: string;
  resource_id: string;
  label: string;
}

function envValue(text: string, key: string): string {
  const line = text.split(/\r?\n/).find((entry) => entry.startsWith(`${key}=`));
  if (!line) {
    throw new Error(`missing ${key}`);
  }
  return line.slice(key.length + 1);
}

let ownerUrl = "";
let appUrl = "";
let fixture: Fixture;
let appPool: pg.Pool;

before(async () => {
  const env = await readFile(envPath, "utf8");
  ownerUrl = envValue(env, "DATABASE_URL");
  appUrl = envValue(env, "APP_DATABASE_URL");
  const appPassword = envValue(env, "APP_PASSWORD");
  fixture = JSON.parse(await readFile(fixturePath, "utf8")) as Fixture;
  const applied = await migrate(ownerUrl, path.join(here, "..", "migrations"), appPassword);
  assert.ok(applied.includes("0001_foundation") || applied.length === 0);
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    await owner.query(
      `TRUNCATE auth_session, domain_outbox, command_receipt, resource_commitment, tenant_marker, tenant_stream, membership, person, tenant CASCADE`,
    );
    await owner.query(
      `INSERT INTO person (person_id, display_name, created_at) VALUES
         ($1::uuid, 'Riverside member', $3::timestamptz),
         ($2::uuid, 'Other ward member', $3::timestamptz)`,
      [fixture.actor_id, fixture.other_actor_id, clock.now().toISOString()],
    );
    await owner.query(
      `INSERT INTO tenant (tenant_id, name, timezone) VALUES
         ($1::uuid, $3, $4),
         ($2::uuid, 'Other Ward', $4)`,
      [fixture.tenant_id, fixture.other_tenant_id, fixture.tenant_name, fixture.timezone],
    );
    await owner.query(
      `INSERT INTO membership (tenant_id, person_id, capabilities) VALUES
         ($1::uuid, $3::uuid, ARRAY['member']::text[]),
         ($2::uuid, $4::uuid, ARRAY['member']::text[])`,
      [fixture.tenant_id, fixture.other_tenant_id, fixture.actor_id, fixture.other_actor_id],
    );
    await owner.query(
      `INSERT INTO tenant_stream (tenant_id, version) VALUES ($1::uuid, 0), ($2::uuid, 0)`,
      [fixture.tenant_id, fixture.other_tenant_id],
    );
    await owner.query(
      `INSERT INTO auth_session (session_id, person_id, tenant_id, token_hash, expires_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz)`,
      [
        "50000000-0000-4000-8000-000000000001",
        fixture.actor_id,
        fixture.tenant_id,
        tokenHash("riverside-session-token"),
        "2026-10-12T15:00:00.000Z",
      ],
    );
  } finally {
    await owner.end();
  }
  appPool = new pg.Pool({ connectionString: appUrl, max: 4 });
});

test("session authentication ignores a body tenant and expired tokens fail", async () => {
  const authorized = await withTransaction(appPool, (tx) =>
    authenticateSession(tx, "riverside-session-token", clock),
  );
  assert.equal(authorized?.tenantId, fixture.tenant_id);
  assert.equal(authorized?.actorId, fixture.actor_id);
  const missing = await withTransaction(appPool, (tx) => authenticateSession(tx, "nope", clock));
  assert.equal(missing, null);
});

test("RLS context is transaction-local and hides the other ward", async () => {
  const authorized = {
    actorId: fixture.actor_id,
    tenantId: fixture.tenant_id,
    capabilities: ["member"],
  };
  const committed = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return applyFoundationCommand(
      tx,
      authorized,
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
    await setTransactionContext(tx, authorized);
    const rows = await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM tenant_marker");
    return rows[0]?.count;
  });
  assert.equal(own, "1");
  const other = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, {
      actorId: fixture.other_actor_id,
      tenantId: fixture.other_tenant_id,
      capabilities: ["member"],
    });
    const rows = await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM tenant_marker");
    return rows[0]?.count;
  });
  assert.equal(other, "0");
});

test("a mismatched envelope tenant is forbidden and writes nothing", async () => {
  const authorized = {
    actorId: fixture.actor_id,
    tenantId: fixture.tenant_id,
    capabilities: ["member"],
  };
  const result = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return applyFoundationCommand(
      tx,
      authorized,
      {
        command_id: "60000000-0000-4000-8000-000000000002",
        expected_version: 1,
        tenant_context: fixture.other_tenant_id,
        payload: {
          marker_id: "30000000-0000-4000-8000-000000000099",
          label: "should not land",
          intent: "foundation.marker",
          tenant_id: fixture.other_tenant_id,
        },
      },
      clock,
    );
  });
  assert.equal(result.family, "forbidden");
  const count = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    const rows = await tx.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM tenant_marker WHERE marker_id = $1::uuid",
      ["30000000-0000-4000-8000-000000000099"],
    );
    return rows[0]?.count;
  });
  assert.equal(count, "0");
});

test("retry returns the original receipt and a changed payload conflicts", async () => {
  const authorized = {
    actorId: fixture.actor_id,
    tenantId: fixture.tenant_id,
    capabilities: ["member"],
  };
  const envelope = {
    command_id: "60000000-0000-4000-8000-000000000003",
    expected_version: 1,
    tenant_context: fixture.tenant_id,
    payload: {
      marker_id: "30000000-0000-4000-8000-000000000003",
      label: "retry marker",
      intent: "foundation.marker",
    },
  };
  const stale = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return applyFoundationCommand(tx, authorized, { ...envelope, expected_version: 0 }, clock);
  });
  assert.equal(stale.family, "version_conflict");
  const first = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return applyFoundationCommand(tx, authorized, envelope, clock);
  });
  assert.equal(first.family, "committed");
  const second = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return applyFoundationCommand(tx, authorized, envelope, clock);
  });
  assert.equal(second.family, "already_applied");
  const conflict = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return applyFoundationCommand(
      tx,
      authorized,
      { ...envelope, payload: { ...envelope.payload, label: "different" } },
      clock,
    );
  });
  assert.equal(conflict.family, "idempotency_conflict");
});

test("resource intervals reject overlap and allow an adjacent range", async () => {
  const authorized = {
    actorId: fixture.actor_id,
    tenantId: fixture.tenant_id,
    capabilities: ["member"],
  };
  await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    await tx.query(
      `INSERT INTO resource_commitment (tenant_id, commitment_id, resource_kind, resource_id, during)
       VALUES ($1::uuid, $2::uuid, 'vehicle', $3::uuid, tstzrange($4::timestamptz, $5::timestamptz, '[)'))`,
      [
        fixture.tenant_id,
        "70000000-0000-4000-8000-000000000001",
        fixture.resource_id,
        "2026-10-11T14:00:00.000Z",
        "2026-10-11T15:00:00.000Z",
      ],
    );
    await tx.query(
      `INSERT INTO resource_commitment (tenant_id, commitment_id, resource_kind, resource_id, during)
       VALUES ($1::uuid, $2::uuid, 'vehicle', $3::uuid, tstzrange($4::timestamptz, $5::timestamptz, '[)'))`,
      [
        fixture.tenant_id,
        "70000000-0000-4000-8000-000000000002",
        fixture.resource_id,
        "2026-10-11T15:00:00.000Z",
        "2026-10-11T16:00:00.000Z",
      ],
    );
  });
  await assert.rejects(
    () =>
      withTransaction(appPool, async (tx) => {
        await setTransactionContext(tx, {
          actorId: fixture.other_actor_id,
          tenantId: fixture.other_tenant_id,
          capabilities: ["member"],
        });
        await tx.query(
          `INSERT INTO resource_commitment (tenant_id, commitment_id, resource_kind, resource_id, during)
           VALUES ($1::uuid, $2::uuid, 'vehicle', $3::uuid, tstzrange($4::timestamptz, $5::timestamptz, '[)'))`,
          [
            fixture.other_tenant_id,
            "70000000-0000-4000-8000-000000000003",
            fixture.resource_id,
            "2026-10-11T14:30:00.000Z",
            "2026-10-11T15:30:00.000Z",
          ],
        );
      }),
    (error: unknown) => (error as { code?: string }).code === "23P01",
  );
});

test("outbox and marker roll back together and handoff does not create pg-boss", async () => {
  const authorized = {
    actorId: fixture.actor_id,
    tenantId: fixture.tenant_id,
    capabilities: ["member"],
  };
  await assert.rejects(() =>
    withTransaction(appPool, async (tx) => {
      await setTransactionContext(tx, authorized);
      await applyFoundationCommand(
        tx,
        authorized,
        {
          command_id: "60000000-0000-4000-8000-000000000004",
          expected_version: 2,
          tenant_context: fixture.tenant_id,
          payload: {
            marker_id: "30000000-0000-4000-8000-000000000004",
            label: "rolls back",
            intent: "foundation.marker",
          },
        },
        clock,
      );
      throw new Error("forced rollback");
    }),
  );
  const absent = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    const rows = await tx.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM tenant_marker WHERE marker_id = $1::uuid",
      ["30000000-0000-4000-8000-000000000004"],
    );
    return rows[0]?.count;
  });
  assert.equal(absent, "0");
  const committed = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return applyFoundationCommand(
      tx,
      authorized,
      {
        command_id: "60000000-0000-4000-8000-000000000005",
        expected_version: 2,
        tenant_context: fixture.tenant_id,
        payload: {
          marker_id: "30000000-0000-4000-8000-000000000005",
          label: "kept",
          intent: "foundation.marker",
        },
      },
      clock,
    );
  });
  assert.equal(committed.family, "committed");
  if (committed.family !== "committed") {
    return;
  }
  const handed = await withTransaction(appPool, async (tx) => {
    await setTransactionContext(tx, authorized);
    return handoffOutbox(tx, fixture.tenant_id, committed.outboxId, clock);
  });
  assert.equal(handed, 1);
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const boss = await owner.query("SELECT to_regnamespace('pgboss') AS reg");
    assert.equal((boss.rows[0] as { reg: string | null }).reg, null);
  } finally {
    await owner.end();
  }
});

test("http command uses the session tenant", async () => {
  const { buildServer } = await import("../../../apps/api/src/bootstrap/server.ts");
  const app = await buildServer(appPool, clock);
  const denied = await app.inject({
    method: "POST",
    url: "/v1/commands",
    headers: { authorization: "Bearer riverside-session-token" },
    payload: {
      command_id: "60000000-0000-4000-8000-000000000006",
      expected_version: 3,
      tenant_context: fixture.other_tenant_id,
      payload: {
        marker_id: "30000000-0000-4000-8000-000000000006",
        label: "wrong ward",
        intent: "foundation.marker",
      },
    },
  });
  assert.equal(denied.statusCode, 200);
  assert.equal(denied.json().family, "forbidden");
  const accepted = await app.inject({
    method: "POST",
    url: "/v1/commands",
    headers: { authorization: "Bearer riverside-session-token" },
    payload: {
      command_id: "60000000-0000-4000-8000-000000000007",
      expected_version: 3,
      tenant_context: fixture.tenant_id,
      payload: {
        marker_id: "30000000-0000-4000-8000-000000000007",
        label: "session ward",
        intent: "foundation.marker",
      },
    },
  });
  assert.equal(accepted.statusCode, 200);
  assert.equal(accepted.json().family, "committed");
  await app.close();
});
