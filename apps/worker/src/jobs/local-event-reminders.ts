import type pg from "pg";
import { render, type Locale } from "../../../../packages/i18n/src/index.ts";
import type { SmsProvider } from "../../../../packages/domain/messaging/src/support.ts";
import { recordProviderOptOut } from "./optout-sync.ts";

/** Each claim commits before provider I/O. An uncertain result remains terminal so a
 * restarted worker cannot send a second reminder for the same event revision and rider. */
export async function dispatchLocalEventReminders(pool: pg.Pool, provider: SmsProvider, realDestinations = false): Promise<void> {
  await pool.query("SELECT public.seats_tick_local_event_reminders()");
  // P8: the claim allows real-format numbers only when the worker's destination policy says so (0079).
  const claimed = await pool.query<{notice: string; destination: string; locale: Locale}>(
    "SELECT notice,destination,locale FROM public.seats_claim_local_event_reminders($1::boolean)", [realDestinations === true]);
  for (const row of claimed.rows) {
    const message = render("event_reminder", row.locale, {});
    let state = "failed";
    let providerSid: string | null = null; // only a real provider's receipt; the sink's stays unrecorded
    if (message) {
      const submission = { clientRef: row.notice, to: row.destination, body: message.text };
      const witness = provider.prepareSubmission?.(submission);
      if (!witness) throw new Error("Local event reminder witness unavailable");
      const stored = await pool.query<{ok: boolean}>(
        "SELECT public.seats_witness_local_event_reminder($1,$2,$3) AS ok", [row.notice, witness.keyId, witness.mac]);
      if (!stored.rows[0]?.ok) throw new Error("Local event reminder witness was not stored");
      try {
        const result = await provider.submit({ ...submission, witness });
        // "created" is a real provider's receipt; one it already reports as failed is not sent.
        state = result.kind === "accepted" || (result.kind === "created" && result.status !== "failed" && result.status !== "undelivered")
          ? "sent" : result.kind === "lost_response" ? "uncertain" : "failed";
        if (state === "sent" && result.kind === "created") providerSid = result.sid;
        // R1: Twilio refused the number as opted out (21610). Record the STOP so the member shows
        // as "texts off"; the reminder itself still ends "failed" below and is never resent.
        if (result.kind === "rejected" && result.reason === "opted_out") {
          await recordProviderOptOut(pool, row.destination).catch(() => false);
        }
      } catch {
        state = "uncertain";
      }
    }
    const saved = await pool.query<{ok: boolean}>("SELECT public.seats_finish_local_event_reminder($1,$2,$3) AS ok", [row.notice,state,providerSid]);
    if (!saved.rows[0]?.ok) throw new Error("Local event reminder claim no longer current");
  }
}

/** A slow provider or database tick may outlive its interval. Keep one tick in flight per worker. */
export function startLocalEventReminderRelease(
  pool: pg.Pool,
  provider: SmsProvider,
  options: {log?: (event: Record<string, unknown>) => void; intervalMs?: number; realDestinations?: boolean},
): {stop(): void} {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await dispatchLocalEventReminders(pool, provider, options.realDestinations === true);
    } catch {
      options.log?.({ event: "local-event-reminder-tick-error" });
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => void tick(), options.intervalMs ?? 2000);
  timer.unref();
  return {stop: () => clearInterval(timer)};
}
