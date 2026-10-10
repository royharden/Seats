/**
 * Test harness for WP-02 against the D14 lead database (Compose project seats-d02).
 * It refuses any database other than seats_d02 on 127.0.0.1:5502, rebuilds the schema from
 * packages/db/migrations plus the PLACEHOLDER seats-d02-schema file, and seeds fictional wards.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, setTransactionContext, withTransaction, type Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";

const here = path.dirname(fileURLToPath(import.meta.url));
const seatsRoot = path.resolve(here, "..", "..", "..", "..");
export const ENV_FILE = path.join(seatsRoot, "infra", "local", "environments", "seats-d02.env");
export const FOUNDATION_MIGRATIONS = path.join(seatsRoot, "packages", "db", "migrations");
export const PROPOSED_SCHEMA = path.join(here, "..", "sql", "proposed-people.sql");

export const RIVERSIDE = "10000000-0000-4000-8000-000000000001";
export const OTHER_WARD = "10000000-0000-4000-8000-000000000002";

const EXPECTED = { project: "seats-d02", host: "127.0.0.1", port: "5502", database: "seats_d02" } as const;

function envValue(text: string, key: string): string {
  const line = text.split(/\r?\n/).find((entry) => entry.startsWith(`${key}=`));
  if (!line) throw new Error(`missing ${key} in ${ENV_FILE}`);
  return line.slice(key.length + 1);
}

export interface Harness {
  ownerUrl: string;
  appPool: pg.Pool;
  close(): Promise<void>;
}

/** Fails closed unless every identity field names the D14 disposable database. */
export function assertD14Target(text: string, ownerUrl: string, appUrl: string): void {
  if (envValue(text, "COMPOSE_PROJECT_NAME") !== EXPECTED.project) throw new Error("not the seats-d02 project");
  for (const url of [ownerUrl, appUrl]) {
    const parsed = new URL(url);
    if (parsed.hostname !== EXPECTED.host || parsed.port !== EXPECTED.port || parsed.pathname !== `/${EXPECTED.database}`) {
      throw new Error(`refusing database target ${parsed.hostname}:${parsed.port}${parsed.pathname}`);
    }
  }
}

export async function openHarness(): Promise<Harness> {
  const text = await readFile(ENV_FILE, "utf8");
  const ownerUrl = envValue(text, "DATABASE_URL");
  const appUrl = envValue(text, "APP_DATABASE_URL");
  assertD14Target(text, ownerUrl, appUrl);
  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  try {
    const identity = await owner.query("SELECT current_database() AS db, inet_server_port() AS port");
    const row = identity.rows[0] as { db: string; port: number } | undefined;
    if (row?.db !== EXPECTED.database) throw new Error(`connected to ${row?.db}, not ${EXPECTED.database}`);
    await owner.query("DROP SCHEMA public CASCADE");
    await owner.query("CREATE SCHEMA public");
  } finally {
    await owner.end();
  }
  await migrate(ownerUrl, FOUNDATION_MIGRATIONS, envValue(text, "APP_PASSWORD"));
  const proposed = await readFile(PROPOSED_SCHEMA, "utf8");
  const apply = new pg.Client({ connectionString: ownerUrl });
  await apply.connect();
  try {
    await apply.query("BEGIN");
    await apply.query(proposed);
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
  const appPool = new pg.Pool({ connectionString: appUrl, max: 6 });
  return {
    ownerUrl,
    appPool,
    close: () => appPool.end(),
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
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
  return { tenantId, actorId: personId, capabilities };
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
