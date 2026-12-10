/** R1: delivery status without a status callback. For each text a real provider accepted that
 * has no final status yet, re-read that one message from the provider (the adapter's fetchKnown,
 * which checks the stored witness) and hand a final status to the same stored function the status
 * webhook uses (seats_twilio_delivery_status: forward only, a final row never changes again).
 * No answer, or a text still on its way, changes nothing. Never sends or resends anything. */
import type pg from "pg";
import type { ProviderSubmissionWitness, SmsProvider } from "../../../../packages/domain/messaging/src/support.ts";

type Log = (event: Record<string, unknown>) => void;
interface AcceptedText { sid: string; client_ref: string; witness: ProviderSubmissionWitness }

export async function refreshDeliveryStatus(pool: pg.Pool, provider: Pick<SmsProvider, "fetchKnown">, limit = 50): Promise<{ checked: number; updated: number }> {
  if (!provider.fetchKnown) return { checked: 0, updated: 0 };
  const pending = await pool.query<AcceptedText>("SELECT sid, client_ref, witness FROM public.seats_twilio_accepted_texts($1)", [limit]);
  let updated = 0;
  for (const row of pending.rows) {
    let status: string | null = null;
    try {
      const receipt = await provider.fetchKnown({ sid: row.sid, clientRef: row.client_ref, witness: row.witness });
      if (receipt && (receipt.status === "delivered" || receipt.status === "failed" || receipt.status === "undelivered")) status = receipt.status;
    } catch { /* one unreadable text does not stop the batch */ }
    if (status === null) continue;
    const moved = await pool.query<{ moved: boolean }>("SELECT public.seats_twilio_delivery_status($1, $2) AS moved", [row.sid, status]);
    if (moved.rows[0]?.moved === true) updated++;
  }
  return { checked: pending.rows.length, updated };
}

/** About once a minute. One batch in flight per worker. */
export function startDeliveryStatusRefresh(pool: pg.Pool, provider: Pick<SmsProvider, "fetchKnown">,
  options: { log?: Log; intervalMs?: number } = {}): { stop(): void } {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const result = await refreshDeliveryStatus(pool, provider);
      if (result.updated > 0) options.log?.({ event: "delivery-status-refresh", ...result });
    } catch {
      options.log?.({ event: "delivery-status-refresh-error" });
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => void tick(), options.intervalMs ?? 60_000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
