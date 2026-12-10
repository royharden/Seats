/** R1 opt-out sync: how a local app with no public webhook address learns about STOP.
 *
 * Twilio's Advanced Opt-Out blocks a stopped number inside Twilio at any hour. Seats finds out in
 * two ways, both from Twilio's own records:
 *   - recordProviderOptOut: Twilio refused a send as opted out (error 21610);
 *   - syncInboundReplies: the catch-up reader lists the texts members sent since the last complete
 *     pass and puts each through the same classifier and stored function as the webhook route
 *     (seats_twilio_reply_consent, which writes nothing for a message id it has already seen).
 * This path never sends a reply text: Twilio answers STOP, START and HELP itself. */
import type pg from "pg";
import { replyConsentAction } from "../../../../packages/sms/src/reply-action.ts";
import type { TwilioSmsProvider } from "../../../../packages/sms/src/twilio-provider.ts";

type Log = (event: Record<string, unknown>) => void;
/** The place kept between passes is the newest sent time Twilio itself has listed, so this
 * machine's clock (a home PC can be minutes or hours wrong) never decides what counts as already
 * read. Each pass re-reads this much before that time, because a text can become listable a
 * little after its sent time; a repeat is harmless (the stored function ignores a known id). */
export const INBOUND_OVERLAP_MS = 10 * 60_000;
/** Until Twilio has listed anything at all there is no such time, and the local clock is all
 * there is: read a day back, which outlasts any plausible clock error. It is bounded because
 * replaying an old STOP or START from before Seats was set up could undo a later choice. */
export const INBOUND_FIRST_WINDOW_MS = 24 * 60 * 60_000;

/** Twilio said this number has opted out. Same stored effect as an incoming STOP (0082). Returns
 * whether anything was written; false also when the number was already stopped. */
export async function recordProviderOptOut(pool: pg.Pool, phone: string): Promise<boolean> {
  const result = await pool.query<{ wrote: boolean }>("SELECT public.seats_twilio_refusal_stop($1) AS wrote", [phone]);
  return result.rows[0]?.wrote === true;
}

export interface InboundSyncResult {
  readonly read: number; readonly stops: number; readonly starts: number;
  /** Incoming texts Twilio listed that Seats cannot record against. Always logged as an error. */
  readonly unusable: number;
}

/** One complete pass, or null when Twilio's list could not be read in full (nothing is recorded as
 * seen, so the next pass reads the same span again). */
export async function syncInboundReplies(pool: pg.Pool, provider: Pick<TwilioSmsProvider, "listInbound">,
  now: () => Date = () => new Date()): Promise<InboundSyncResult | null> {
  const seen = (await pool.query<{ seen: Date | null }>("SELECT public.seats_twilio_inbound_seen() AS seen")).rows[0]?.seen ?? null;
  const since = new Date(seen ? seen.getTime() - INBOUND_OVERLAP_MS : now().getTime() - INBOUND_FIRST_WINDOW_MS);
  const listed = await provider.listInbound({ since });
  if (listed === null) return null;
  const { messages, unusable, newestSentAt } = listed;
  let stops = 0, starts = 0;
  for (const message of messages) {
    const action = replyConsentAction(message.body);
    // Each call is its own transaction, in the order the texts were sent: STOP then START ends as on.
    await pool.query("SELECT known FROM public.seats_twilio_reply_consent($1, $2, $3)", [message.from, action, message.sid]);
    if (action === "stop") stops++; else if (action === "start") starts++;
  }
  // Only after every text is stored: a crash before this line repeats the pass, it never skips one.
  // Twilio's time, not ours; with nothing listed there is nothing to move to.
  if (newestSentAt) await pool.query("SELECT public.seats_twilio_inbound_advance($1::timestamptz)", [newestSentAt.toISOString()]);
  return { read: messages.length, stops, starts, unusable };
}

/** One pass with its log lines. Counts and an error class only: never a number, an id or a text. */
async function loggedPass(pool: pg.Pool, provider: Pick<TwilioSmsProvider, "listInbound">, phase: "start" | "tick", log?: Log): Promise<boolean> {
  let result: InboundSyncResult | null;
  try {
    result = await syncInboundReplies(pool, provider);
  } catch {
    log?.({ event: "optout-sync-error", phase, error: "database" });
    return false;
  }
  if (!result) {
    log?.({ event: "optout-sync-error", phase, error: "twilio-list-unreadable" });
    return false;
  }
  if (result.unusable > 0) log?.({ event: "optout-sync-error", phase, error: "unusable-incoming-texts", count: result.unusable });
  if (phase === "start" || result.stops > 0 || result.starts > 0) log?.({ event: "optout-sync", phase, ...result });
  return true;
}

/** The pass that must finish before the worker's first send. A few attempts, then the worker
 * goes on: Twilio itself refuses a stopped number at any time and that refusal is recorded
 * (recordProviderOptOut), so holding every ride text on a list-call fault protects nobody.
 * Returns whether a pass completed. Logs counts only, never a number or a message. */
export async function syncInboundRepliesAtStart(pool: pg.Pool, provider: Pick<TwilioSmsProvider, "listInbound">,
  options: { log?: Log; attempts?: number; retryMs?: number } = {}): Promise<boolean> {
  const attempts = options.attempts ?? 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (await loggedPass(pool, provider, "start", options.log)) return true;
    if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, options.retryMs ?? 3000));
  }
  options.log?.({ event: "optout-sync-start-incomplete", note: "sending starts; Twilio still refuses stopped numbers" });
  return false;
}

/** Start ordering in one place: the start pass finishes (or gives up after its attempts) before
 * `startSenders` runs, so nothing that can send a text exists while the pass is still reading.
 * The once-a-minute pass starts afterwards and keeps trying whatever the start pass did. */
export async function startSendersAfterOptOutSync(pool: pg.Pool, provider: Pick<TwilioSmsProvider, "listInbound">,
  startSenders: () => void, options: { log?: Log; attempts?: number; retryMs?: number; intervalMs?: number } = {}): Promise<{ stop(): void }> {
  await syncInboundRepliesAtStart(pool, provider, options);
  startSenders();
  return startOptOutSync(pool, provider, options);
}

/** Repeats the pass about once a minute. One pass in flight per worker. */
export function startOptOutSync(pool: pg.Pool, provider: Pick<TwilioSmsProvider, "listInbound">,
  options: { log?: Log; intervalMs?: number } = {}): { stop(): void } {
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await loggedPass(pool, provider, "tick", options.log);
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => void tick(), options.intervalMs ?? 60_000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
