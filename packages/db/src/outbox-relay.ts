import type { Pool } from "pg";
import type { PgBoss } from "pg-boss";
import { OUTBOX_QUEUES } from "./queues.ts";

export interface RelayResult {
  handed: string[];
  // Pending outbox rows whose intent has no queue. They are reported, never locked or batched, so
  // they cannot starve routable intents (review F8).
  unknownIntents: string[];
}

interface OutboxRow {
  tenant_id: string;
  outbox_id: string;
  command_id: string;
  intent: string;
  payload: unknown;
}

// Move committed outbox intents into pg-boss. The job insert (job id = outbox_id) and the handoff
// mark commit in one transaction through pg-boss's `db` option, so a crash between them cannot
// lose or duplicate an intent. A rolled-back domain command never wrote an outbox row, so it can
// never produce a job. `afterSend` is a test seam for a failure inside the relay transaction.
export async function relayOutbox(
  pool: Pool,
  boss: PgBoss,
  options: { limit?: number; afterSend?: (outboxId: string) => Promise<void> } = {},
): Promise<RelayResult> {
  const client = await pool.connect();
  const result: RelayResult = { handed: [], unknownIntents: [] };
  try {
    await client.query("BEGIN");
    const rows = await client.query<OutboxRow>(
      `SELECT tenant_id::text, outbox_id::text, command_id::text, intent, payload
       FROM domain_outbox
       WHERE handed_off_at IS NULL AND intent = ANY ($2::text[])
       ORDER BY created_at, outbox_id
       FOR UPDATE SKIP LOCKED
       LIMIT $1`,
      [options.limit ?? 50, [...OUTBOX_QUEUES]],
    );
    const unknown = await client.query<{ outbox_id: string }>(
      `SELECT outbox_id::text FROM domain_outbox
       WHERE handed_off_at IS NULL AND NOT (intent = ANY ($2::text[]))
       ORDER BY created_at, outbox_id
       LIMIT $1`,
      [options.limit ?? 50, [...OUTBOX_QUEUES]],
    );
    result.unknownIntents = unknown.rows.map((row) => row.outbox_id);
    const db = {
      executeSql: async (text: string, values?: unknown[]) => {
        const response = await client.query(text, values);
        return { rows: response.rows };
      },
    };
    for (const row of rows.rows) {
      await boss.send(
        row.intent,
        { tenant_id: row.tenant_id, outbox_id: row.outbox_id, command_id: row.command_id, payload: row.payload },
        // The native publication worker requires an initial attempt only.
        // Its uncertain business COMMIT must go to reconciliation, never an
        // automatic pg-boss retry. Keep unrelated queue policies unchanged.
        { id: row.outbox_id, db, ...(row.intent === "messaging.dispatch" ? { retryLimit: 0 } : {}) },
      );
      await options.afterSend?.(row.outbox_id);
      await client.query(
        `UPDATE domain_outbox SET handed_off_at = clock_timestamp()
         WHERE tenant_id = $1::uuid AND outbox_id = $2::uuid AND handed_off_at IS NULL`,
        [row.tenant_id, row.outbox_id],
      );
      result.handed.push(row.outbox_id);
    }
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The original error is the one the caller must see.
    }
    throw error;
  } finally {
    client.release();
  }
}
