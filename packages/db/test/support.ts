// Test databases live beside the stack's own database on the same assigned Postgres (seats-d01,
// 127.0.0.1:5501), each created fresh and dropped afterwards. Tests never truncate or migrate the
// stack's live database, and they refuse any Postgres port other than the one in the env file.
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));
export const seatsBts = path.resolve(here, "..", "..", "..");
export const migrationsDir = path.join(here, "..", "migrations");
// Every migration version this checkout ships, in apply order. Tests that mean "the whole chain"
// read it from the directory, so adding a migration does not make them stale.
export const ALL_MIGRATION_VERSIONS: readonly string[] = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .map((name) => name.replace(/\.sql$/, ""))
  .sort();
// SEATS_STACK is an env-file stem in this checkout (default seats-d01) or a path to an env file.
const stackSetting = process.env.SEATS_STACK ?? "seats-d01";
const envPath = /[\\/]|\.env$/.test(stackSetting)
  ? path.resolve(stackSetting)
  : path.join(seatsBts, "infra", "local", "environments", `${stackSetting}.env`);

export interface StackEnv {
  ownerUrl: URL;
  appPassword: string;
  workerPassword: string;
  postgresPort: number;
}

export async function readStackEnv(): Promise<StackEnv> {
  const values: Record<string, string> = {};
  for (const line of (await readFile(envPath, "utf8")).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#")) {
      const eq = trimmed.indexOf("=");
      values[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
  }
  const ownerUrl = new URL(values.DATABASE_URL ?? "");
  const postgresPort = Number(values.POSTGRES_PORT);
  if (ownerUrl.hostname !== "127.0.0.1" || Number(ownerUrl.port) !== postgresPort) {
    throw new Error(`test database must be this stack's loopback Postgres (${postgresPort})`);
  }
  if ([5433].includes(postgresPort)) {
    throw new Error("tests never run against the integrator database");
  }
  return {
    ownerUrl,
    appPassword: values.APP_PASSWORD ?? "",
    workerPassword: values.WORKER_PASSWORD ?? "",
    postgresPort,
  };
}

export interface ScratchDatabase {
  name: string;
  ownerUrl: string;
  appUrl: string;
  workerUrl: string;
  drop(): Promise<void>;
}

function withDatabase(base: URL, database: string, user?: string, password?: string): string {
  const url = new URL(base.href);
  url.pathname = `/${database}`;
  if (user !== undefined) {
    url.username = user;
    url.password = password ?? "";
  }
  return url.href;
}

export async function createScratchDatabase(suffix: string): Promise<ScratchDatabase> {
  const env = await readStackEnv();
  if (!/^[a-z0-9_]+$/.test(suffix)) {
    throw new Error("scratch suffix must be a plain identifier");
  }
  const name = `${env.ownerUrl.pathname.slice(1)}_scratch_${suffix}`;
  const admin = new pg.Client({ connectionString: withDatabase(env.ownerUrl, "postgres") });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  return {
    name,
    ownerUrl: withDatabase(env.ownerUrl, name),
    appUrl: withDatabase(env.ownerUrl, name, "seats_app", env.appPassword),
    workerUrl: withDatabase(env.ownerUrl, name, "seats_worker", env.workerPassword),
    async drop() {
      const client = new pg.Client({ connectionString: withDatabase(env.ownerUrl, "postgres") });
      await client.connect();
      try {
        await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await client.end();
      }
    },
  };
}

export async function passwords(): Promise<{ app: string; worker: string }> {
  const env = await readStackEnv();
  return { app: env.appPassword, worker: env.workerPassword };
}

export async function ownerQuery<T extends pg.QueryResultRow>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

export interface RetainedSnapshot {
  /** The column names each table had when the snapshot was taken. */
  columns: Record<string, string[]>;
  /** Each table's rows as JSON text, sorted, holding only `columns`. */
  rows: Record<string, string[]>;
}

/**
 * Rows of `tables` for a before/after comparison across an upgrade. Taken with no `columns` it
 * records every column a table has now. Taken again after the upgrade with the first snapshot's
 * `columns`, it reads only those, so a column a later migration adds does not change the result
 * while a changed, lost or dropped retained value does.
 */
export async function snapshotRetained(url: string, tables: readonly string[], columns?: Record<string, string[]>): Promise<RetainedSnapshot> {
  const snapshot: RetainedSnapshot = { columns: {}, rows: {} };
  for (const table of tables) {
    const names = columns?.[table] ?? (await ownerQuery<{ column_name: string }>(url,
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY column_name`, [table])).map((row) => row.column_name);
    snapshot.columns[table] = names;
    const rows = await ownerQuery<{ row: string }>(url,
      `SELECT (SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(to_jsonb(t)) AS e WHERE e.key = ANY($1::text[]))::text AS row
         FROM ${table} t ORDER BY 1`, [names]);
    snapshot.rows[table] = rows.map((row) => row.row);
  }
  return snapshot;
}

export interface Fixture {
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

export async function readFixture(): Promise<Fixture> {
  return JSON.parse(await readFile(path.join(here, "..", "fixtures", "riverside-foundation.json"), "utf8")) as Fixture;
}

// Synthetic Riverside Ward / Other Ward people and memberships, written as the owner.
export async function seedWards(url: string, fixture: Fixture, createdAt: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO person (person_id, display_name, created_at) VALUES
         ($1::uuid, 'Riverside member', $3::timestamptz),
         ($2::uuid, 'Other ward member', $3::timestamptz)`,
      [fixture.actor_id, fixture.other_actor_id, createdAt],
    );
    await client.query(
      `INSERT INTO tenant (tenant_id, name, timezone) VALUES ($1::uuid, $3, $4), ($2::uuid, 'Other Ward', $4)`,
      [fixture.tenant_id, fixture.other_tenant_id, fixture.tenant_name, fixture.timezone],
    );
    await client.query(
      `INSERT INTO membership (tenant_id, person_id, capabilities) VALUES
         ($1::uuid, $3::uuid, ARRAY['member']::text[]),
         ($2::uuid, $4::uuid, ARRAY['member']::text[])`,
      [fixture.tenant_id, fixture.other_tenant_id, fixture.actor_id, fixture.other_actor_id],
    );
    await client.query(`INSERT INTO tenant_stream (tenant_id, version) VALUES ($1::uuid, 0), ($2::uuid, 0)`, [
      fixture.tenant_id,
      fixture.other_tenant_id,
    ]);
  } finally {
    await client.end();
  }
}
