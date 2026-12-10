import type pg from "pg";
import { render, type Locale } from "../../../../packages/i18n/src/index.ts";
import type { SmsProvider } from "../../../../packages/domain/messaging/src/support.ts";

type Log = (event: Record<string, unknown>) => void;

/** Each claim commits before provider I/O. An uncertain result remains terminal so a
 * restarted worker cannot send a second reminder for the same event revision and rider.
 * 0081: a claim left by a stopped worker is recovered first; the witness step re-reads consent
 * and blocks a reminder whose rider texted STOP after the claim. Log events carry counts only. */
export async function dispatchLocalEventReminders(pool: pg.Pool, provider: SmsProvider, realDestinations = false, log?: Log): Promise<void> {
  const recovered = (await pool.query<{requeued: number; uncertain: number; abandoned: number}>(
    "SELECT requeued,uncertain,abandoned FROM public.seats_recover_stale_local_event_reminders()")).rows[0];
  if (recovered && (recovered.requeued || recovered.uncertain || recovered.abandoned)) {
    log?.({ event: "local-event-reminder-stale-claims", requeued: recovered.requeued, uncertain: recovered.uncertain, abandoned: recovered.abandoned });
  }
  await pool.query("SELECT public.seats_tick_local_event_reminders()");
  // P8: the claim allows real-format numbers only when the worker's destination policy says so (0079).
  const claimed = await pool.query<{notice: string; destination: string; locale: Locale}>(
    "SELECT notice,destination,locale FROM public.seats_claim_local_event_reminders($1::boolean)", [realDestinations === true]);
  let stopped = 0, notCurrent = 0;
  for (const row of claimed.rows) {
    const message = render("event_reminder", row.locale, {});
    let state = "failed";
    let providerSid: string | null = null; // only a real provider's receipt; the sink's stays unrecorded
    if (message) {
      const submission = { clientRef: row.notice, to: row.destination, body: message.text };
      const witness = provider.prepareSubmission?.(submission);
      if (!witness) throw new Error("Local event reminder witness unavailable");
      const outcome = (await pool.query<{outcome: string}>(
        "SELECT public.seats_witness_local_event_reminder($1,$2,$3,$4) AS outcome", [row.notice, witness.keyId, witness.mac, row.destination])).rows[0]?.outcome;
      // B1: STOP arrived after the claim. The row is already 'suppressed'; nothing is sent.
      if (outcome === "stopped") { stopped++; continue; }
      // The row was recovered or witnessed elsewhere. Never submit without our own stored witness.
      if (outcome !== "stored") { notCurrent++; continue; }
      try {
        const result = await provider.submit({ ...submission, witness });
        // "created" is a real provider's receipt; one it already reports as failed is not sent.
        state = result.kind === "accepted" || (result.kind === "created" && result.status !== "failed" && result.status !== "undelivered")
          ? "sent" : result.kind === "lost_response" ? "uncertain" : "failed";
        if (state === "sent" && result.kind === "created") providerSid = result.sid;
      } catch {
        state = "uncertain";
      }
    }
    const saved = await pool.query<{ok: boolean}>("SELECT public.seats_finish_local_event_reminder($1,$2,$3) AS ok", [row.notice,state,providerSid]);
    // Recovery already closed this row (a slow tick past the lease). Its state stands; keep going.
    if (!saved.rows[0]?.ok) notCurrent++;
  }
  if (stopped) log?.({ event: "local-event-reminder-stopped-after-claim", count: stopped });
  if (notCurrent) log?.({ event: "local-event-reminder-claim-not-current", count: notCurrent });
}

/** A slow provider or database tick may outlive its interval. Keep one tick in flight per worker. */
export function startLocalEventReminderRelease(
  pool: pg.Pool,
  provider: SmsProvider,
  options: {log?: Log; intervalMs?: number; realDestinations?: boolean},
): {stop(): void} {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await dispatchLocalEventReminders(pool, provider, options.realDestinations === true, options.log);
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
