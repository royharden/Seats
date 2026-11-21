import { createHmac } from "node:crypto";
import { isIP } from "node:net";

export const ENTRY_RATE_ROUTES = ["phone-start", "phone-verify", "email-start", "email-verify"] as const;
export type EntryRateRoute = typeof ENTRY_RATE_ROUTES[number];
export interface EntryRateBudget { readonly maximum: number; readonly windowMs: number }
export interface EntryRouteBudgets {
  readonly contact: EntryRateBudget; readonly origin: EntryRateBudget; readonly principal: EntryRateBudget;
}
export interface EntryRateTx {
  query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[]): Promise<T[]>;
}
export interface TrustedEntryCaller {
  /** Resolve the socket/trusted-proxy address on the server, never a body/header fallback. */
  readonly address: string;
  /** Current cookie-session identity, or null; never an asserted user ID from the DTO. */
  readonly session: { readonly userId: string; readonly sessionId: string } | null;
}
export interface EntryRateOptions<Request> {
  readonly secret: Uint8Array;
  readonly budgets: Readonly<Record<EntryRateRoute, EntryRouteBudgets>>;
  /** Must commit this dedicated rate transaction before returning; no joining the entry transaction.
   * Rollback/COMMIT uncertainty must reject, discard unsafe clients, and must not retry. */
  readonly runRateTransaction: <T>(work: (tx: EntryRateTx) => Promise<T>) => Promise<T>;
  readonly trustedCaller: (request: Request) => Promise<TrustedEntryCaller | null>;
  /** Bind the actual entry adapter's contact normalization. It must not look up account existence. */
  readonly normalizeContact: (channel: "phone" | "email", contact: unknown) => string | null;
}
export type EntryRateResult = { readonly status: "allowed" | "limited" | "unavailable" };
const unavailable = (): EntryRateResult => ({ status: "unavailable" });
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const integer = (v: unknown): v is number => Number.isInteger(v) && Number(v) > 0 && Number(v) <= 2_147_483_647;
const SPEND = "SELECT public.seats_spend_entry_rate($1::text[],$2::integer[],$3::integer[]) AS allowed";

/** Construction only until ROOT installs the reviewed helper and binds real transactions/origin/session.
 * No account reads, authentication writes, local counter, provider calls, logs or session revocations. */
export function createAccountEntryRateLimiter<Request>(options: EntryRateOptions<Request>) {
  if (!options || !(options.secret instanceof Uint8Array) || options.secret.byteLength < 32
    || typeof options.runRateTransaction !== "function" || typeof options.trustedCaller !== "function"
    || typeof options.normalizeContact !== "function") throw new Error("Entry rate dependencies required.");
  const secret = Buffer.from(options.secret);
  const budgets = Object.fromEntries(ENTRY_RATE_ROUTES.map(route => {
    const source = options.budgets?.[route];
    if (!source) throw new Error("Explicit entry rate budgets required.");
    const copy = Object.fromEntries((["contact", "origin", "principal"] as const).map(kind => {
      const b = source[kind];
      // SQL integer range is an engineering representation boundary, not a chosen rate policy.
      if (!b || !integer(b.maximum) || !integer(b.windowMs)) throw new Error("Invalid entry rate budget.");
      return [kind, Object.freeze({ maximum: b.maximum, windowMs: b.windowMs })];
    })) as unknown as EntryRouteBudgets;
    return [route, Object.freeze(copy)];
  })) as Record<EntryRateRoute, EntryRouteBudgets>;
  const run = options.runRateTransaction, caller = options.trustedCaller, normalize = options.normalizeContact;
  const opaque = (route: EntryRateRoute, kind: string, value: string) =>
    createHmac("sha256", secret).update(JSON.stringify(["seats-entry-rate-v1", route, kind, value])).digest("hex");
  async function reserve(route: EntryRateRoute, contact: unknown, request: Request, originOnly = false): Promise<EntryRateResult> {
    if (!ENTRY_RATE_ROUTES.includes(route)) return unavailable();
    try {
      // Capture normalized contact/config before any await, regardless of known/unknown account.
      const token = originOnly ? null : normalize(route.startsWith("phone-") ? "phone" : "email", contact);
      if (!originOnly && (typeof token !== "string" || !token.trim())) return unavailable();
      const bucket = budgets[route];
      const keys = originOnly ? [] : [opaque(route, "contact", token!)];
      const maxima = originOnly ? [] : [bucket.contact.maximum], windows = originOnly ? [] : [bucket.contact.windowMs];
      const resolved = await caller(request);
      if (!resolved || typeof resolved.address !== "string" || !isIP(resolved.address)) return unavailable();
      const address = isIP(resolved.address) === 6 ? new URL(`http://[${resolved.address}]/`).hostname.toLowerCase() : resolved.address;
      const session = resolved.session === null ? null : { userId: resolved.session?.userId, sessionId: resolved.session?.sessionId };
      if (session && (!UUID.test(session.userId ?? "") || !UUID.test(session.sessionId ?? ""))) return unavailable();
      keys.push(opaque(route, "origin", address)); maxima.push(bucket.origin.maximum); windows.push(bucket.origin.windowMs);
      if (session) {
        keys.push(opaque(route, "principal", session.userId!.toLowerCase()));
        maxima.push(bucket.principal.maximum); windows.push(bucket.principal.windowMs);
      }
      const args = [Object.freeze(keys), Object.freeze(maxima), Object.freeze(windows)] as const;
      return await run(async tx => {
        if (!tx || typeof tx.query !== "function") throw new Error("Entry rate storage unavailable.");
        const rows = await tx.query<{ allowed: boolean }>(SPEND, args);
        if (rows.length !== 1 || typeof rows[0]?.allowed !== "boolean") throw new Error("Entry rate storage unavailable.");
        return { status: rows[0].allowed ? "allowed" : "limited" } as EntryRateResult;
      });
    } catch { return unavailable(); }
  };
  return Object.assign((route: EntryRateRoute, contact: unknown, request: Request) => reserve(route,contact,request), {
    // A missing/expired challenge still spends the SAME origin/principal namespace.
    // Never fabricate a contact or let a public DTO select this server-only path.
    originOnly: (route: EntryRateRoute, request: Request) => reserve(route,undefined,request,true),
  });
}
