/**
 * Test harness for the people, consent and auth packages. It needs a real PostgreSQL and a
 * database it may destroy: it drops and rebuilds the public schema from packages/db/migrations and
 * seeds fictional wards.
 *
 * By default it makes its own scratch database, `<stack database>_scratch_people`, on the
 * PostgreSQL of the local stack named in SEATS_STACK (the same rule the packages/db tests follow),
 * so the stack's own database is never touched. To use another disposable database, name it with BOTH
 *   SEATS_TEST_ENV_FILE=<path to its env file>
 *   SEATS_TEST_TARGET=project=<seats-...>;port=<n>;database=<seats_...>
 * and the harness refuses unless the env file, both URLs and the live connection all match that
 * named target, the host is 127.0.0.1, and the port is not 5432 or 5433.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { GLOBAL_IDENTITY_TABLES, assertWritableTablesForceRls, migrate, setTransactionContext, withTransaction, type Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { createScratchDatabase, passwords } from "../../../db/test/support.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const seatsRoot = path.resolve(here, "..", "..", "..", "..");
export const FOUNDATION_MIGRATIONS = path.join(seatsRoot, "packages", "db", "migrations");

export const RIVERSIDE = "10000000-0000-4000-8000-000000000001";
export const OTHER_WARD = "10000000-0000-4000-8000-000000000002";

export interface Target {
  project: string;
  host: "127.0.0.1";
  port: string;
  database: string;
  envFile: string;
}

const RESERVED_PORTS = new Set(["5432", "5433"]);

/** Reads the named target from the environment; null when neither variable is set (stack scratch database). */
export function selectTarget(env: NodeJS.ProcessEnv = process.env): Target | null {
  const file = env.SEATS_TEST_ENV_FILE;
  const spec = env.SEATS_TEST_TARGET;
  if (!file && !spec) return null;
  if (!file || !spec) throw new Error("set both SEATS_TEST_ENV_FILE and SEATS_TEST_TARGET, or neither");
  const fields = new Map(spec.split(";").map((pair) => pair.split("=", 2) as [string, string]));
  const project = fields.get("project") ?? "";
  const port = fields.get("port") ?? "";
  const database = fields.get("database") ?? "";
  if (!/^seats-[a-z0-9-]+$/.test(project)) throw new Error(`refusing project name ${project}`);
  if (!/^\d{4,5}$/.test(port) || RESERVED_PORTS.has(port)) throw new Error(`refusing port ${port}`);
  if (!/^seats_[a-z0-9_]+$/.test(database)) throw new Error(`refusing database name ${database}`);
  return { project, host: "127.0.0.1", port, database, envFile: file };
}

function envValue(text: string, key: string, file: string): string {
  const line = text.split(/\r?\n/).find((entry) => entry.startsWith(`${key}=`));
  if (!line) throw new Error(`missing ${key} in ${file}`);
  return line.slice(key.length + 1);
}

export interface Harness {
  ownerUrl: string;
  appPool: pg.Pool;
  target: Target;
  close(): Promise<void>;
}

/** Fails closed unless the env file and both URLs name exactly the selected disposable database. */
export function assertTarget(target: Target, text: string, ownerUrl: string, appUrl: string): void {
  if (envValue(text, "COMPOSE_PROJECT_NAME", target.envFile) !== target.project) throw new Error(`env file is not project ${target.project}`);
  for (const url of [ownerUrl, appUrl]) {
    const parsed = new URL(url);
    if (parsed.hostname !== target.host || parsed.port !== target.port || parsed.pathname !== `/${target.database}`) {
      throw new Error(`refusing database target ${parsed.hostname}:${parsed.port}${parsed.pathname}`);
    }
  }
}

/** The database to rebuild: the named target, or a scratch database on the SEATS_STACK PostgreSQL. */
async function openTarget(): Promise<{ target: Target; ownerUrl: string; appUrl: string; app: string; worker: string; drop?: () => Promise<void> }> {
  const target = selectTarget();
  if (!target) {
    const scratch = await createScratchDatabase("people");
    const owner = new URL(scratch.ownerUrl);
    return {
      target: { project: process.env.SEATS_STACK ?? "", host: "127.0.0.1", port: owner.port, database: scratch.name, envFile: "" },
      ownerUrl: scratch.ownerUrl,
      appUrl: scratch.appUrl,
      ...(await passwords()),
      drop: () => scratch.drop(),
    };
  }
  const text = await readFile(target.envFile, "utf8");
  const ownerUrl = envValue(text, "DATABASE_URL", target.envFile);
  const appUrl = envValue(text, "APP_DATABASE_URL", target.envFile);
  assertTarget(target, text, ownerUrl, appUrl);
  return { target, ownerUrl, appUrl, app: envValue(text, "APP_PASSWORD", target.envFile), worker: envValue(text, "WORKER_PASSWORD", target.envFile) };
}

export async function openHarness(): Promise<Harness> {
  const { target, ownerUrl, appUrl, app, worker, drop } = await openTarget();
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const identity = await owner.query("SELECT current_database() AS db, inet_server_port() AS port");
    const row = identity.rows[0] as { db: string; port: number } | undefined;
    if (row?.db !== target.database) throw new Error(`connected to ${row?.db}, not ${target.database}`);
    // Migration 0002 creates pg-boss's schema outside public; a rebuild starts without either.
    await owner.query("DROP SCHEMA IF EXISTS pgboss CASCADE");
    await owner.query("DROP SCHEMA public CASCADE");
    await owner.query("CREATE SCHEMA public");
  } finally {
    await owner.end();
  }
  await migrate(ownerUrl, FOUNDATION_MIGRATIONS, { app, worker });
  const apply = new pg.Client({ connectionString: ownerUrl });
  await apply.connect();
  try {
    await apply.query("BEGIN");
    await apply.query(
      `INSERT INTO tenant (tenant_id, name, timezone) VALUES
         ($1::uuid, 'Riverside Ward', 'America/New_York'),
         ($2::uuid, 'Lakeside Ward', 'America/New_York')`,
      [RIVERSIDE, OTHER_WARD],
    );
    await apply.query("COMMIT");
  } catch (error) {
    await apply.query("ROLLBACK");
    throw error;
  } finally {
    await apply.end();
  }
  // The shared catalog check (I-all-integration-001): every table seats_app can write has forced RLS
  // keyed on the ward context; only Better Auth's global identity tables are exempt.
  await assertWritableTablesForceRls(ownerUrl, { allowGlobal: GLOBAL_IDENTITY_TABLES });
  const appPool = new pg.Pool({ connectionString: appUrl, max: 6 });
  return {
    ownerUrl,
    appPool,
    target,
    // A scratch database the harness made is removed again; a named target is left as it is.
    close: async () => {
      await appPool.end();
      await drop?.();
    },
  };
}

/** Runs fn in one seats_app transaction with the authorized context set, as the API will. */
export function asActor<T>(h: Harness, actor: AuthorizedContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withTransaction(h.appPool, async (tx) => {
    await setTransactionContext(tx, actor);
    return fn(tx);
  });
}

/** Runs fn as seats_app with no tenant context at all (sign-in before any session). */
export function anonymous<T>(h: Harness, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withTransaction(h.appPool, fn);
}

export interface SeedPerson {
  givenName: string;
  birthDate: string | null;
  sex?: "female" | "male" | "unspecified";
  phone?: string;
  email?: string;
  capabilities?: string[];
  tenantId?: string;
  messageLanguage?: "en" | "es" | "pt-BR" | null;
}

/**
 * Seeds a claimed member as fixture setup (owner connection, bypassing RLS): person, profile,
 * membership and verified sign-in contacts. Never a domain path; tests then act as this person.
 */
export async function seedMember(h: Harness, input: SeedPerson): Promise<AuthorizedContext> {
  const tenantId = input.tenantId ?? RIVERSIDE;
  const personId = (await ownerRows<{ id: string }>(h, "SELECT gen_random_uuid()::text AS id"))[0]?.id ?? "";
  const capabilities = input.capabilities ?? ["member"];
  const client = new pg.Client({ connectionString: h.ownerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO person (person_id, display_name, created_at) VALUES ($1::uuid, $2, '2026-10-01T12:00:00Z')`, [
      personId,
      input.givenName,
    ]);
    await client.query(
      `INSERT INTO people_profile
         (tenant_id, person_id, given_name, birth_date, sex, car_seat_need, account_state, message_language, created_by, created_at)
       VALUES ($1::uuid, $2::uuid, $3, $4::date, $5, 'none', 'claimed', $6, $2::uuid, '2026-10-01T12:00:00Z')`,
      [tenantId, personId, input.givenName, input.birthDate, input.sex ?? "unspecified", input.messageLanguage ?? null],
    );
    await client.query(`INSERT INTO membership (tenant_id, person_id, capabilities) VALUES ($1::uuid, $2::uuid, $3::text[])`, [
      tenantId,
      personId,
      capabilities,
    ]);
    for (const [kind, value] of [["phone", input.phone], ["email", input.email]] as const) {
      if (!value) continue;
      await client.query(
        `INSERT INTO contact_point (tenant_id, contact_id, person_id, kind, value, state, sign_in, added_by, created_at, verified_at)
         VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3, $4, 'verified', true, $2::uuid, '2026-10-01T12:00:00Z', '2026-10-01T12:00:00Z')`,
        [tenantId, personId, kind, value],
      );
    }
    if (input.phone) {
      // A claimed member with a phone signs in through the foundation: a verified identity and its link.
      const identity = await client.query<{ id: string }>(`SELECT id::text FROM identity_user WHERE phone_number = $1`, [input.phone]);
      const authUserId = identity.rows[0]?.id ?? (await insertIdentity(client, input.phone));
      await client.query(`INSERT INTO person_auth_link (person_id, auth_user_id, linked_at) VALUES ($1::uuid, $2::uuid, '2026-10-01T12:00:00Z')`, [
        personId,
        authUserId,
      ]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
  return { tenantId, actorId: personId, capabilities };
}

async function insertIdentity(client: pg.Client, phone: string): Promise<string> {
  const rows = await client.query<{ id: string }>(
    `INSERT INTO identity_user (id, name, email, email_verified, created_at, updated_at, phone_number, phone_number_verified)
     VALUES (gen_random_uuid(), 'Unlinked phone sign-in', gen_random_uuid()::text || '@phone.seats.invalid', false, now(), now(), $1, true)
     RETURNING id::text`,
    [phone],
  );
  return rows.rows[0]?.id ?? "";
}

/**
 * Fixture setup standing for "has just signed in with this phone through the foundation": a verified
 * Better Auth identity (created if the phone has none) with no ward authority. Test-only; the API tests
 * use the real phone-code flow.
 */
export async function signedInIdentity(h: Harness, phone: string): Promise<{ authUserId: string }> {
  const existing = await ownerRows<{ id: string }>(h, `SELECT id::text FROM identity_user WHERE phone_number = $1`, [phone]);
  if (existing[0]) return { authUserId: existing[0].id };
  const client = new pg.Client({ connectionString: h.ownerUrl });
  await client.connect();
  try {
    return { authUserId: await insertIdentity(client, phone) };
  } finally {
    await client.end();
  }
}

/** Fixture read: the foundation identity linked to a person, if any. */
export async function identityOf(h: Harness, personId: string): Promise<{ authUserId: string } | null> {
  const rows = await ownerRows<{ id: string }>(h, `SELECT auth_user_id::text AS id FROM person_auth_link WHERE person_id = $1::uuid`, [personId]);
  return rows[0] ? { authUserId: rows[0].id } : null;
}

/** Fixture setup: one current household holding these people (owner connection). */
export async function seedHousehold(h: Harness, memberIds: string[], startedOn = "2026-10-01", tenantId = RIVERSIDE): Promise<string> {
  const householdId = (await ownerRows<{ id: string }>(h, "SELECT gen_random_uuid()::text AS id"))[0]?.id ?? "";
  const first = memberIds[0] ?? "";
  await ownerRows(
    h,
    `INSERT INTO household (tenant_id, household_id, started_on, created_by, created_at)
     VALUES ($1::uuid, $2::uuid, $3::date, $4::uuid, '2026-10-01T12:00:00Z')`,
    [tenantId, householdId, startedOn, first],
  );
  for (const personId of memberIds) {
    await ownerRows(
      h,
      `INSERT INTO household_member (tenant_id, household_id, person_id, joined_on, added_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $5::uuid)`,
      [tenantId, householdId, personId, startedOn, first],
    );
  }
  return householdId;
}

/** Fixture setup: a consent fact recorded earlier through the given route (owner connection). */
export async function seedConsent(h: Harness, personId: string, phone: string, route: "web" | "reply-yes" = "web", tenantId = RIVERSIDE): Promise<void> {
  await ownerRows(
    h,
    `INSERT INTO text_consent (tenant_id, person_id, phone, state, route, recorded_by, recorded_at)
     VALUES ($1::uuid, $2::uuid, $3, 'given', $4, $2::uuid, '2026-10-01T12:00:00Z')`,
    [tenantId, personId, phone, route],
  );
}

/** Owner-side read for assertions on stored effects and absences. Never used by domain code. */
export async function ownerRows<T extends Record<string, unknown>>(h: Harness, sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: h.ownerUrl });
  await client.connect();
  try {
    const result = await client.query(sql, params);
    return result.rows as T[];
  } finally {
    await client.end();
  }
}
