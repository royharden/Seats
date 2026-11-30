import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrate, setTransactionContext, withTransaction, type Tx } from "@seats/db";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { readFixture, readStackEnv, seedWards } from "../../../db/test/support.ts";

export const TARGET = "seats-d22-323-0156";
export const PORT = 20211; // agent-ports reserved seats/d22-323-0156; not a runtime grant.
export const clock = fixedClock("2026-10-10T16:00:00.000Z");

// Use the named local cluster or the original explicitly identified D22 fixture.
async function messagingTarget() {
  if (process.env.SEATS_STACK && !process.env.D22_PG_EXECUTION_GRANT) {
    const env = await readStackEnv();
    return { base: env.ownerUrl, app: env.appPassword, worker: env.workerPassword, checkClusterName: false };
  }
  if (process.env.D22_PG_EXECUTION_GRANT !== `${TARGET}:${PORT}`) {
    throw new Error("D22 PostgreSQL execution requires the exact isolated-target grant");
  }
  const base = new URL(process.env.D22_PG_OWNER_URL ?? "");
  if (base.protocol !== "postgres:" || base.hostname !== "127.0.0.1" || Number(base.port) !== PORT || base.pathname !== "/seats_d22_323_0156") {
    throw new Error("D22 PostgreSQL target must match its reserved disposable loopback instance");
  }
  return { base, app: "d22_323_app_synthetic_only", worker: "d22_323_worker_synthetic_only", checkClusterName: true };
}

export async function setupMessagingDatabase() {
  const target = await messagingTarget();
  const { base } = target;
  const adminUrl = new URL(base.href);
  adminUrl.pathname = "/postgres";
  const name = `seats_d22_323_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: adminUrl.href });
  await admin.connect();
  let created = false;
  let pool: pg.Pool | undefined;
  try {
    if (target.checkClusterName) {
      const identity = await admin.query<{ cluster: string }>("SELECT current_setting('cluster_name') AS cluster");
      assert.equal(identity.rows[0]?.cluster, TARGET, "refuse a different cluster even if the reserved port was reused");
    }
    await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`);
    created = true;
    const owner = new URL(base.href);
    owner.pathname = `/${name}`;
    const prefix = ["0001_foundation", "0002_identity_worker", "0003_tenant_rls_authorize"];
    const applied = await migrate(owner.href, fileURLToPath(new URL("../../../db/migrations/", import.meta.url)),
      { app: target.app, worker: target.worker }, prefix);
    assert.deepEqual(applied, prefix);
    const fixture = { ...(await readFixture()), timezone: "America/New_York" };
    await seedWards(owner.href, fixture, clock.now().toISOString());
    const ownerClient = new pg.Client({ connectionString: owner.href });
    await ownerClient.connect();
    try {
      await ownerClient.query(await readFile(new URL("../sql/proposed-messaging.sql", import.meta.url), "utf8"));
      // The current intent writer persists these nullable origin pins even for a non-publication
      // intent. Apply the matching schema delta to this otherwise historical placeholder fixture.
      await ownerClient.query(`ALTER TABLE message_intent
        ADD COLUMN source_outbox_id uuid, ADD COLUMN plan_id uuid, ADD COLUMN assignment_id uuid,
        ADD FOREIGN KEY (tenant_id, source_outbox_id) REFERENCES domain_outbox (tenant_id, outbox_id)`);
      // D22 predates publication, late holds and native provider witnesses. Non-publication
      // intents have no originating outbox. Keep the original RLS-protected ward switch
      // authoritative for this fixture, including the current dispatcher's final SQL recheck.
      await ownerClient.query(`CREATE VIEW ward_messaging_policy WITH (security_invoker=true) AS
          SELECT tenant_id,stop_all FROM ward_text_switch_placeholder;
        CREATE TABLE late_notice_hold (tenant_id uuid NOT NULL, outbox_id uuid NOT NULL, PRIMARY KEY(tenant_id,outbox_id));
        ALTER TABLE late_notice_hold ENABLE ROW LEVEL SECURITY;
        ALTER TABLE late_notice_hold FORCE ROW LEVEL SECURITY;
        CREATE POLICY fixture_holds ON late_notice_hold FOR SELECT TO seats_app
          USING (tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid);
        GRANT SELECT ON ward_messaging_policy,late_notice_hold TO seats_app;
        ALTER TABLE provider_event ALTER COLUMN provider_time DROP NOT NULL;
        ALTER TABLE delivery_attempt ADD COLUMN submission_witness_version text,
          ADD COLUMN submission_witness_key_id uuid, ADD COLUMN submission_witness_mac text`);
      await ownerClient.query("UPDATE membership SET capabilities = ARRAY['member', 'messaging_worker', 'chase_seat']::text[]");
      await ownerClient.query(
        `INSERT INTO recipient_placeholder (tenant_id, person_id, phone, status, locale, companionship_routed)
         VALUES ($1, $2, '+15555550122', 'receiving', 'en', false), ($3, $4, '+15555550123', 'receiving', 'en', false)`,
        [fixture.tenant_id, fixture.actor_id, fixture.other_tenant_id, fixture.other_actor_id],
      );
      await ownerClient.query("INSERT INTO ward_text_switch_placeholder (tenant_id, stop_all, changed_at) VALUES ($1, false, $3), ($2, false, $3)",
        [fixture.tenant_id, fixture.other_tenant_id, clock.now().toISOString()]);
    } finally {
      await ownerClient.end();
    }
    const appUrl = new URL(owner.href);
    appUrl.username = "seats_app";
    appUrl.password = target.app;
    pool = new pg.Pool({ connectionString: appUrl.href, max: 6, statement_timeout: 10_000, application_name: "d22_323_regression" });
    const appPool = pool;
    const context: AuthorizedContext = { actorId: fixture.actor_id, tenantId: fixture.tenant_id, capabilities: ["member", "messaging_worker", "chase_seat"] };
    const other: AuthorizedContext = { ...context, actorId: fixture.other_actor_id, tenantId: fixture.other_tenant_id };
    return {
      pool: appPool, context, other, name,
      tx<T>(fn: (tx: Tx) => Promise<T>, who: AuthorizedContext = context): Promise<T> {
        return withTransaction(appPool, async (tx) => { await setTransactionContext(tx, who); return fn(tx); });
      },
      async close() {
        await appPool.end();
        await admin.query(`DROP DATABASE ${pg.escapeIdentifier(name)}`); // only the database this call created; no FORCE.
        await admin.end();
      },
    };
  } catch (error) {
    await pool?.end();
    if (created) await admin.query(`DROP DATABASE ${pg.escapeIdentifier(name)}`);
    await admin.end();
    throw error;
  }
}

export type MessagingDatabase = Awaited<ReturnType<typeof setupMessagingDatabase>>;
