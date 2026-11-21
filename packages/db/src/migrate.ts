import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { PgBoss } from "pg-boss";
import { OUTBOX_QUEUES, PGBOSS_SCHEMA } from "./queues.ts";

export interface RolePasswords {
  app: string;
  worker: string;
}

// Apply every packages/db/migrations/*.sql not yet recorded, each in its own transaction, then set
// the local role passwords. Migrations are the schema authority; nothing else creates tables.
// `only` limits the run to the named versions (used to build a prior-schema database in tests).
export async function migrate(
  connectionString: string,
  migrationsDirectory: string,
  passwords: RolePasswords,
  only?: readonly string[],
): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const applied: string[] = [];
  try {
    const names = (await readdir(migrationsDirectory)).filter((name) => name.endsWith(".sql")).sort();
    for (const name of names) {
      const version = name.replace(/\.sql$/, "");
      if (only && !only.includes(version)) {
        continue;
      }
      const existing = await client.query("SELECT to_regclass('public.schema_migrations') AS reg");
      const table = (existing.rows[0] as { reg: string | null }).reg;
      if (table) {
        const seen = await client.query("SELECT 1 FROM schema_migrations WHERE version = $1", [version]);
        if (seen.rowCount) {
          continue;
        }
      }
      const sql = await readFile(path.join(migrationsDirectory, name), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      applied.push(version);
    }
    await client.query(`ALTER ROLE seats_app PASSWORD ${pg.escapeLiteral(passwords.app)}`);
    const worker = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'seats_worker'");
    if (worker.rowCount) {
      await client.query(`ALTER ROLE seats_worker PASSWORD ${pg.escapeLiteral(passwords.worker)}`);
    }
    return applied;
  } finally {
    await client.end();
  }
}

/** Name of the NOLOGIN marker role read by public.seats_local_mock_delivery_admitted() (0061). */
export const LOCAL_MOCK_DELIVERY_MARKER = "seats_local_mock_delivery";

// Admit local/test mock delivery of publication notices in this database cluster by creating the
// marker role. Any other environment value (including an absent one) creates nothing, so the 0061
// finalizer and the 0062 dispatch functions keep refusing with SQLSTATE 55000. This never removes
// a marker: a database once admitted as local must not be promoted to production.
export async function admitLocalMockDelivery(connectionString: string, environment: string | undefined): Promise<boolean> {
  if (environment !== "local" && environment !== "test") return false;
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const existing = await client.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [LOCAL_MOCK_DELIVERY_MARKER]);
    if (!existing.rowCount) {
      await client.query(`CREATE ROLE ${LOCAL_MOCK_DELIVERY_MARKER} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`);
    }
    return true;
  } finally {
    await client.end();
  }
}

// Install or upgrade pg-boss's private schema as seats_worker (its owner) and create the outbox
// queues. Runs at migration time only; the running worker starts with migrate: false.
export async function installJobQueue(
  workerConnectionString: string,
): Promise<{ schemaVersion: number | null; queues: string[] }> {
  const boss = new PgBoss({
    connectionString: workerConnectionString,
    schema: PGBOSS_SCHEMA,
    createSchema: false,
    migrate: true,
    supervise: false,
    schedule: false,
    max: 2,
  });
  boss.on("error", (error) => {
    process.stderr.write(`pg-boss install error: ${String(error)}\n`);
  });
  let primary: unknown;
  let failed = false;
  try {
    await boss.start();
    for (const queue of OUTBOX_QUEUES) {
      if (!(await boss.getQueue(queue))) {
        await boss.createQueue(queue);
      }
    }
    return { schemaVersion: await boss.schemaVersion(), queues: [...OUTBOX_QUEUES] };
  } catch (error) {
    primary = error;
    failed = true;
    throw error;
  } finally {
    try {
      await boss.stop({ graceful: false });
    } catch (cleanup) {
      if (failed) {
        throw new AggregateError([primary, cleanup], "pg-boss installation failed and cleanup is uncertain", { cause: primary });
      }
      throw cleanup;
    }
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  const connectionString = process.env.DATABASE_URL;
  const workerConnectionString = process.env.WORKER_DATABASE_URL;
  const app = process.env.APP_PASSWORD;
  const worker = process.env.WORKER_PASSWORD;
  if (!connectionString || !workerConnectionString || !app || !worker) {
    throw new Error("DATABASE_URL, WORKER_DATABASE_URL, APP_PASSWORD and WORKER_PASSWORD are required");
  }
  const directory = path.resolve(path.dirname(entry), "..", "migrations");
  const versions = await migrate(connectionString, directory, { app, worker });
  const queue = await installJobQueue(workerConnectionString);
  const localMockDelivery = await admitLocalMockDelivery(connectionString, process.env.SEATS_ENV);
  process.stdout.write(`${JSON.stringify({ applied: versions, pgboss: queue, localMockDelivery })}\n`);
}
