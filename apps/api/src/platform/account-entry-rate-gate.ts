/** SCRATCH PROPOSAL: ROOT must bind the new canonical cookie resolver, not current SDK getSession.
 * Structural AuthContext.session + D43.consume signatures below preserve their stable contracts.
 * A null session must mean verified anonymous absence; resolver uncertainty must reject. */
import { isIP } from "node:net";
import type { FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { withTransaction, type Tx } from "../../../../packages/db/src/tx.ts";
import { createAccountEntryRateLimiter, type EntryRateRoute, type EntryRouteBudgets, type EntryRateOptions, type TrustedEntryCaller } from "./account-entry-rate-limit.ts";

interface SessionIdentity { readonly userId: string; readonly sessionId: string }
export interface CanonicalEntrySessionSource {
  session(request: FastifyRequest): Promise<SessionIdentity | null>;
}
export type EntryGateInput = Readonly<{ request: FastifyRequest; currentSession: SessionIdentity | null }
  & ({ kind: "begin"; flow: "signin" | "signup"; phone: string } | { kind: "verify"; challengeId: string })>;
export interface EntryRateGateOptions {
  readonly pool: Pool;
  readonly auth: CanonicalEntrySessionSource;
  readonly secret: Uint8Array;
  /** Existing component requires all four explicit route configs. Adapter only selects phone routes;
   * no email endpoint/default policy is created here. ROOT supplies every value. */
  readonly budgets: EntryRateOptions<TrustedEntryCaller>["budgets"];
}
interface Binding { readonly id: string; readonly phone: string; readonly flow: "signin" | "signup" }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PHONE = /^\+[1-9][0-9]{7,14}$/;
const LOCK = "SELECT public.seats_lock_entry_challenges() AS locked";
const READ = `/* rate-gate:binding */ SELECT challenge_id::text,normalized_phone,flow
  FROM account_entry_challenge WHERE challenge_id=$1::uuid FOR UPDATE`;
const CURRENT = `/* rate-gate:current */ SELECT challenge_id::text FROM account_entry_challenge
  WHERE challenge_id=$1::uuid AND normalized_phone=$2 AND flow=$3 AND state='sent'
    AND request_otp=true AND attempts<max_attempts AND expires_at>clock_timestamp()`;
async function current(tx: Tx, b: Binding): Promise<boolean> {
  const rows = await tx.query<{ challenge_id: string }>(CURRENT, [b.id, b.phone, b.flow]);
  return rows.length === 1 && rows[0]?.challenge_id === b.id;
}
async function readBinding(tx: Tx, id: string): Promise<Binding | null> {
  const locked = await tx.query<{ locked: boolean }>(LOCK);
  if (locked.length !== 1 || locked[0]?.locked !== true) throw new Error("Entry gate unavailable.");
  const rows = await tx.query<{ challenge_id: string; normalized_phone: string; flow: string }>(READ, [id]);
  const row = rows[0];
  if (rows.length !== 1 || !row || row.challenge_id !== id || !PHONE.test(row.normalized_phone)
    || (row.flow !== "signin" && row.flow !== "signup")) return null;
  const b = Object.freeze({ id, phone: row.normalized_phone, flow: row.flow });
  // Separate DB-clock read after any row-lock wait; a pre-lock expiry predicate is insufficient.
  return await current(tx, b) ? b : null;
}
function sessionSnapshot(value: SessionIdentity | null): SessionIdentity | null {
  if (value === null) return null;
  if (!value || typeof value.userId !== "string" || !UUID.test(value.userId)
    || typeof value.sessionId !== "string" || !UUID.test(value.sessionId)) throw new Error("Entry gate unavailable.");
  return Object.freeze({ userId: value.userId.toLowerCase(), sessionId: value.sessionId.toLowerCase() });
}
function sameSession(a: SessionIdentity | null, b: SessionIdentity | null) {
  return a === null ? b === null : b !== null && a.userId === b.userId && a.sessionId === b.sessionId;
}

export function createAccountEntryRateGate(options: EntryRateGateOptions): { consume(input: EntryGateInput): Promise<"allow" | "deny"> } {
  if (!options || !options.pool || typeof options.pool.connect !== "function" || typeof options.auth?.session !== "function"
    || !(options.secret instanceof Uint8Array) || options.secret.byteLength < 32) throw new Error("Entry gate configuration required.");
  const pool = options.pool, resolveSession = options.auth.session.bind(options.auth), secret = new Uint8Array(options.secret);
  const cloneRoute = (route: EntryRateRoute): EntryRouteBudgets => {
    const record = options.budgets?.[route];
    if (!record) throw new Error("Explicit entry gate budgets required.");
    const clone = (kind: "contact" | "origin" | "principal") => {
      const b = record[kind];
      if (!b || ![b.maximum, b.windowMs].every(n => Number.isInteger(n) && n > 0 && n <= 2_147_483_647)) throw new Error("Invalid entry gate budget.");
      return Object.freeze({ maximum: b.maximum, windowMs: b.windowMs });
    };
    return Object.freeze({ contact: clone("contact"), origin: clone("origin"), principal: clone("principal") });
  };
  const budgets = Object.freeze({ "phone-start": cloneRoute("phone-start"), "phone-verify": cloneRoute("phone-verify"),
    "email-start": cloneRoute("email-start"), "email-verify": cloneRoute("email-verify") });
  return { async consume(input) {
    try {
      // Capture only facade-validated intent and actual socket identity before the first await.
      const intent = input.kind === "begin" ? { kind: "begin" as const, flow: input.flow, phone: input.phone }
        : input.kind === "verify" ? { kind: "verify" as const, id: input.challengeId.toLowerCase() } : null;
      if (!intent || (intent.kind === "begin" ? !["signin", "signup"].includes(intent.flow) || !PHONE.test(intent.phone) : !UUID.test(intent.id))) return "deny";
      const request = input.request, address = request.raw?.socket?.remoteAddress;
      if (typeof address !== "string" || !isIP(address)) return "deny";
      const supplied = sessionSnapshot(input.currentSession);
      // Never authorize the principal using currentSession/UUID syntax alone. Re-resolve via the
      // REQUIRED server canonical cookie-session source; failure is not anonymous fallback.
      const actual = sessionSnapshot(await resolveSession(request));
      if (!sameSession(supplied, actual)) return "deny";
      const caller = Object.freeze({ address, session: actual });
      const binding = intent.kind === "verify" ? await withTransaction(pool, tx => readBinding(tx, intent.id)) : null;
      const phone = intent.kind === "begin" ? intent.phone : binding?.phone;
      let currentAfterSpend = intent.kind === "begin";
      const limiter = createAccountEntryRateLimiter<TrustedEntryCaller>({ secret, budgets,
        normalizeContact: (channel, token) => channel === "phone" && typeof token === "string" && PHONE.test(token) ? token : null,
        trustedCaller: async trusted => trusted,
        runRateTransaction: work => withTransaction(pool, async tx => {
          if (binding) {
            const fresh = await readBinding(tx, binding.id);
            if (!fresh || fresh.phone !== binding.phone || fresh.flow !== binding.flow) throw new Error("Entry gate unavailable.");
          }
          const result = await work(tx);
          // Do not roll back spent quotas on a mere expiry after rate-lock wait. Commit both limited
          // and allowed reservations, but deny verify if binding/DB-clock is no longer current.
          if (binding) currentAfterSpend = await current(tx, binding);
          return result;
        }),
      });
      if (intent.kind === "verify" && !binding) {
        // Spend origin/principal in an independent confirmed transaction even for
        // unknown or expired challenge IDs. Outcome stays neutral denial.
        await limiter.originOnly("phone-verify",caller);
        return "deny";
      }
      const result = await limiter(intent.kind === "begin" ? "phone-start" : "phone-verify", phone, caller);
      return result.status === "allowed" && currentAfterSpend ? "allow" : "deny";
    } catch { return "deny"; }
  } };
}
