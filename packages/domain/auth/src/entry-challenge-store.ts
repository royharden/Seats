/** SQL repository/composition for the integration step's enqueue/verify ports. NOT installed.
 * Only constructor-supplied trusted OTP/identity/session adapters may prove or
 * activate. Every transaction must commit before its Promise resolves; provider
 * calls run outside transactions. Public routes must use constant response shape.
 */
import { randomUUID } from "node:crypto";
import type { AccountEntryIntent, AccountEntryFlow } from "./account-entry.ts";
export interface EntryChallengeTx {
  query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
}
export interface EntryChallengeConfig { expiresAt: Date; maxAttempts: number; claimTtlMs: number }
export interface EntryBinding extends AccountEntryIntent { expiresAt: string }
export type EntryProof = { kind: "invalid" | "uncertain" } | {
  kind: "verified"; challengeId: string; flow: AccountEntryFlow; phone: string; existingUserId: string | null;
};
export interface EntryActivation {
  challengeId: string; flow: AccountEntryFlow; phone: string; userId: string;
  /** Branch selector only; actual sealed consumption must be re-read below. */
  consumedInIdentityTransaction?: true;
}
export interface EntryChallengePorts {
  transaction<T>(work: (tx: EntryChallengeTx) => Promise<T>): Promise<T>;
  sendOtp(binding: Readonly<EntryBinding>): Promise<"sent" | "failed" | "uncertain">;
  verifyOtp(binding: Readonly<EntryBinding>, code: string): Promise<EntryProof>;
  /** REQUIRED trusted adapter: atomically recheck exact activation-claimed row,
   * claimId, DB clock and original identity binding in its own canonical locked
   * identity/session transaction immediately before side effects. The prior
   * repository check is not authority across an awaited external call. No generic
   * OTP auto-signup; allowAccountCreation comes only from this stored binding.
   * Cookie handoff uncertainty must not invoke activation a second time.
   */
  activateVerifiedAccount(binding: Readonly<EntryBinding>, claim: Readonly<{ claimId: string }>): Promise<EntryActivation | null>;
}
interface Row extends Record<string, unknown> {
  challenge_id: string; flow: AccountEntryFlow; normalized_phone: string; existing_user_id: string | null;
  request_otp: boolean; allow_account_creation: boolean; expires_at: string;
  max_attempts: number; claim_ttl_ms: number; attempts: number; state: string;
}
interface Claim { id: string; binding: Readonly<EntryBinding> }
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const phone = (v: unknown): v is string => typeof v === "string" && /^\+[1-9][0-9]{7,14}$/.test(v);
export class EntryChallengeStorageUnavailableError extends Error {
  constructor() { super("Account entry storage unavailable; transaction rollback required."); }
}
async function lock(tx: EntryChallengeTx) {
  // Same canonical mutex BEFORE any challenge/identity row locks. No session needed
  // to attempt entry; this app-role synchronization confers no account authority.
  const rows = await tx.query<{ locked: boolean }>("SELECT public.seats_lock_entry_challenges() AS locked");
  if (rows.length !== 1 || rows[0]?.locked !== true) throw new EntryChallengeStorageUnavailableError();
}
async function identity(tx: EntryChallengeTx, contact: string): Promise<string | null> {
  const rows = await tx.query<{ id: string }>("SELECT id::text FROM identity_user WHERE phone_number=$1 AND phone_number_verified=true", [contact]);
  if (rows.length > 1 || rows.length === 1 && !uuid(rows[0]?.id)) throw new EntryChallengeStorageUnavailableError();
  return rows[0]?.id ?? null;
}
function binding(row: Row): Readonly<EntryBinding> | null {
  if (!uuid(row.challenge_id) || !phone(row.normalized_phone) || !["signup", "signin"].includes(row.flow)
    || row.existing_user_id !== null && !uuid(row.existing_user_id)
    || row.request_otp !== (row.flow === "signup" || row.existing_user_id !== null)
    || row.allow_account_creation !== (row.flow === "signup" && row.existing_user_id === null)) return null;
  return Object.freeze({ challengeId: row.challenge_id, flow: row.flow, phone: row.normalized_phone,
    existingUserId: row.existing_user_id, requestOtp: row.request_otp, allowAccountCreation: row.allow_account_creation, expiresAt: row.expires_at });
}
/** Each factory is internal bootstrap composition; no exported arbitrary proof
 * finalizer or claim DTO can be supplied by HTTP. Claim IDs stay in closures.
 */
export function createEntryChallengeStore(ports: EntryChallengePorts) {
  async function transaction<T>(work: (tx: EntryChallengeTx) => Promise<T>): Promise<T> {
    try { return await ports.transaction(async tx => { await lock(tx); return work(tx); }); }
    catch { throw new EntryChallengeStorageUnavailableError(); }
  }
  async function claimVerification(challengeId: string): Promise<Claim | null> {
    return transaction(async tx => {
      const rows = await tx.query<Row>(`/* entry:read */ SELECT *,expires_at::text FROM account_entry_challenge
        WHERE challenge_id=$1::uuid AND expires_at>clock_timestamp() FOR UPDATE`, [challengeId]);
      const row = rows[0]; if (rows.length !== 1 || !row || row.state !== "sent" || !row.request_otp || row.attempts >= row.max_attempts) return null;
      const original = binding(row); if (!original || await identity(tx, original.phone) !== original.existingUserId) return null;
      const id = randomUUID();
      const claimed = await tx.query(`/* entry:verify-claim */ UPDATE account_entry_challenge
        SET state='verification-claimed',claim_id=$2::uuid,attempts=attempts+1,
          claim_until=LEAST(expires_at,clock_timestamp()+claim_ttl_ms*interval '1 millisecond')
        WHERE challenge_id=$1::uuid AND state='sent' AND request_otp AND attempts<max_attempts
          AND expires_at>clock_timestamp() RETURNING challenge_id`, [challengeId, id]);
      return claimed.length === 1 ? { id, binding: original } : null;
    });
  }
  async function settle(claim: Claim, from: string, state: string, consumedUserId: string | null = null) {
    return transaction(async tx => {
      // Final current identity and consumption share this canonical locked Tx;
      // do not leave a check->consume race between separate transactions.
      if (consumedUserId !== null && await identity(tx, claim.binding.phone) !== consumedUserId) return false;
      const rows = await tx.query(`/* entry:settle */ UPDATE account_entry_challenge
        SET state=$4,consumed_user_id=$5::uuid,claim_id=NULL,claim_until=NULL
        WHERE challenge_id=$1::uuid AND claim_id=$2::uuid AND state=$3
          AND claim_until>clock_timestamp() AND expires_at>clock_timestamp() RETURNING challenge_id`,
      [claim.binding.challengeId, claim.id, from, state, consumedUserId]);
      return rows.length === 1;
    });
  }
  return {
    async enqueue(intent: AccountEntryIntent, config: EntryChallengeConfig): Promise<"stored" | "unavailable" | "uncertain"> {
      if (!intent || !uuid(intent.challengeId) || !phone(intent.phone) || !["signup", "signin"].includes(intent.flow)
        || intent.existingUserId !== null && !uuid(intent.existingUserId)
        || intent.requestOtp !== (intent.flow === "signup" || intent.existingUserId !== null)
        || intent.allowAccountCreation !== (intent.flow === "signup" && intent.existingUserId === null)
        || !config || !(config.expiresAt instanceof Date) || !Number.isFinite(config.expiresAt.getTime())
        || !Number.isSafeInteger(config.maxAttempts) || config.maxAttempts < 1 || config.maxAttempts > 2147483647
        || !Number.isSafeInteger(config.claimTtlMs) || config.claimTtlMs < 1 || config.claimTtlMs > 2147483647) return "unavailable";
      const original = Object.freeze({ ...intent, expiresAt: config.expiresAt.toISOString() });
      const delivery = await transaction(async tx => {
        if (await identity(tx, original.phone) !== original.existingUserId) return null;
        const rows = await tx.query(`/* entry:persist */ INSERT INTO account_entry_challenge
          (challenge_id,flow,normalized_phone,existing_user_id,request_otp,allow_account_creation,expires_at,max_attempts,claim_ttl_ms,state)
          SELECT $1::uuid,$2,$3,$4::uuid,$5,$6,$7::timestamptz,$8,$9,CASE WHEN $5 THEN 'prepared' ELSE 'no-send' END
          WHERE $7::timestamptz>clock_timestamp() ON CONFLICT(challenge_id) DO NOTHING RETURNING challenge_id`,
        [original.challengeId, original.flow, original.phone, original.existingUserId, original.requestOtp, original.allowAccountCreation,
          original.expiresAt, config.maxAttempts, config.claimTtlMs]);
        if (rows.length !== 1) return null;
        if (!original.requestOtp) return { suppressed: true as const };
        const id = randomUUID();
        const claimed = await tx.query(`/* entry:delivery-claim */ UPDATE account_entry_challenge
          SET state='delivery-claimed',claim_id=$2::uuid,
            claim_until=LEAST(expires_at,clock_timestamp()+claim_ttl_ms*interval '1 millisecond')
          WHERE challenge_id=$1::uuid AND state='prepared' AND expires_at>clock_timestamp() RETURNING challenge_id`, [original.challengeId, id]);
        // Failure MUST roll back insert, not commit a prepared retryable record.
        if (claimed.length !== 1) throw new EntryChallengeStorageUnavailableError();
        return { suppressed: false as const, claim: { id, binding: original } };
      });
      if (!delivery) return "unavailable";
      if (delivery.suppressed) return "stored";
      let result: "sent" | "failed" | "uncertain";
      try { result = await ports.sendOtp(delivery.claim.binding); } catch { result = "uncertain"; }
      const next = result === "sent" ? "sent" : result === "failed" ? "delivery-failed" : "delivery-uncertain";
      const recorded = await settle(delivery.claim, "delivery-claimed", next);
      return !recorded || next === "delivery-uncertain" ? "uncertain" : "stored";
    },
    async verify(input: { challengeId: string; code: string }): Promise<"verified" | "unavailable" | "uncertain"> {
      if (!input || !uuid(input.challengeId) || typeof input.code !== "string" || input.code.length === 0) return "unavailable";
      const claim = await claimVerification(input.challengeId); if (!claim) return "unavailable";
      let proof: EntryProof;
      try { proof = await ports.verifyOtp(claim.binding, input.code); } catch { proof = { kind: "uncertain" }; }
      if (proof?.kind === "invalid") return await settle(claim, "verification-claimed", "sent") ? "unavailable" : "uncertain";
      if (proof?.kind !== "verified" || proof.challengeId !== claim.binding.challengeId || proof.flow !== claim.binding.flow
        || proof.phone !== claim.binding.phone || proof.existingUserId !== claim.binding.existingUserId) {
        await settle(claim, "verification-claimed", "verification-uncertain"); return "uncertain";
      }
      // Trusted proof is present. Recheck binding/DB clock before activation;
      // commit single-use activation claim before calling identity/cookie adapter.
      const permitted = await transaction(async tx => {
        if (await identity(tx, claim.binding.phone) !== claim.binding.existingUserId) return false;
        const rows = await tx.query(`/* entry:activation-claim */ UPDATE account_entry_challenge SET state='activation-claimed'
          WHERE challenge_id=$1::uuid AND claim_id=$2::uuid AND state='verification-claimed'
            AND claim_until>clock_timestamp() AND expires_at>clock_timestamp() RETURNING challenge_id`, [claim.binding.challengeId, claim.id]);
        return rows.length === 1;
      });
      if (!permitted) { await settle(claim, "verification-claimed", "verification-uncertain"); return "unavailable"; }
      let activated: EntryActivation | null;
      try { activated = await ports.activateVerifiedAccount(claim.binding, Object.freeze({ claimId: claim.id })); } catch { activated = null; }
      if (!activated || activated.challengeId !== claim.binding.challengeId || activated.flow !== claim.binding.flow
        || activated.phone !== claim.binding.phone || !uuid(activated.userId)
        || claim.binding.existingUserId !== null && activated.userId !== claim.binding.existingUserId) {
        await settle(claim, "activation-claimed", "activation-uncertain"); return "uncertain";
      }
      // Actual SDK adapter consumed in its identity/session transaction, retaining
      // the original private claim ID/deadline on the sealed terminal row. The
      // callback flag alone confers no authority and cannot use standalone settle.
      if (activated.consumedInIdentityTransaction === true) {
        const acknowledged = await transaction(async tx => {
          const rows = await tx.query(`/* entry:activation-ack */ SELECT challenge_id FROM account_entry_challenge
            WHERE challenge_id=$1::uuid AND state='consumed' AND consumed_user_id=$2::uuid
              AND claim_id=$9::uuid AND claim_until>clock_timestamp() AND expires_at>clock_timestamp()
              AND flow=$3 AND normalized_phone=$4 AND existing_user_id IS NOT DISTINCT FROM $5::uuid
              AND request_otp=$6 AND allow_account_creation=$7 AND expires_at=$8::timestamptz FOR UPDATE`,
          [claim.binding.challengeId,activated.userId,claim.binding.flow,claim.binding.phone,
            claim.binding.existingUserId,claim.binding.requestOtp,claim.binding.allowAccountCreation,claim.binding.expiresAt,claim.id]);
          return rows.length === 1 && await identity(tx,claim.binding.phone) === activated.userId;
        });
        return acknowledged ? "verified" : "uncertain";
      }
      // Success means trusted adapter AND current persisted verified identity in
      // the SAME finalization Tx. Lost/expired claims never permit reactivation.
      if (await settle(claim, "activation-claimed", "consumed", activated.userId)) return "verified";
      await settle(claim, "activation-claimed", "activation-uncertain"); return "uncertain";
    },
    async markLostClaim(challengeId: string): Promise<void> {
      if (!uuid(challengeId)) return;
      await transaction(async tx => { await tx.query(`/* entry:lost */ UPDATE account_entry_challenge
        SET state=CASE state WHEN 'delivery-claimed' THEN 'delivery-uncertain'
          WHEN 'verification-claimed' THEN 'verification-uncertain' ELSE 'activation-uncertain' END,
          claim_id=NULL,claim_until=NULL
        WHERE challenge_id=$1::uuid AND claim_until<=clock_timestamp()
          AND state IN ('delivery-claimed','verification-claimed','activation-claimed')`, [challengeId]); });
    },
  };
}
