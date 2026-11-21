/** Internal durable external-attempt journal. Canonical challenge storage still
 * owns attempts, identity activation, consumption and session COMMIT. */
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { withTransaction, type Tx } from "../../../../packages/db/src/tx.ts";
import type { EntryBinding } from "../../../../packages/domain/auth/src/entry-challenge-store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE = /^\+[1-9][0-9]{7,14}$/;
export function captureVerifyBinding(value: Readonly<EntryBinding>): Readonly<EntryBinding> | null {
  if (!value) return null;
  const b = { challengeId: value.challengeId, flow: value.flow, phone: value.phone, existingUserId: value.existingUserId,
    requestOtp: value.requestOtp, allowAccountCreation: value.allowAccountCreation, expiresAt: value.expiresAt };
  if (typeof b.challengeId !== "string" || !UUID.test(b.challengeId) || !["signup", "signin"].includes(b.flow)
    || typeof b.phone !== "string" || !PHONE.test(b.phone) || b.existingUserId !== null && (typeof b.existingUserId !== "string" || !UUID.test(b.existingUserId))
    || b.requestOtp !== (b.flow === "signup" || b.existingUserId !== null)
    || b.allowAccountCreation !== (b.flow === "signup" && b.existingUserId === null)
    || typeof b.expiresAt !== "string" || !/(Z|[+-]\d{2}(?::?\d{2})?)$/.test(b.expiresAt)
    || !Number.isFinite(Date.parse(b.expiresAt))) return null;
  return Object.freeze({ ...b, challengeId: b.challengeId.toLowerCase(), existingUserId: b.existingUserId?.toLowerCase() ?? null,
    expiresAt: new Date(b.expiresAt).toISOString() });
}
const fingerprint = (b: Readonly<EntryBinding>) => createHash("sha256").update(JSON.stringify([
  b.challengeId, b.flow, b.phone, b.existingUserId, b.requestOtp, b.allowAccountCreation, b.expiresAt,
])).digest("hex");
const unavailable = () => new Error("Verification binding storage unavailable.");
interface ClaimRow extends Record<string, unknown> {
  challenge_id: string; flow: "signup" | "signin"; normalized_phone: string; existing_user_id: string | null;
  request_otp: boolean; allow_account_creation: boolean; expires_at: string; claim_id: string;
}
interface Attempt { readonly binding: Readonly<EntryBinding>; readonly digest: string; readonly claim: string; readonly verificationSid: string | null }
async function fence(tx: Tx) {
  const role = await tx.query<{ actor: string; login: string; isolation: string }>("/* verify-provider:role */ SELECT current_user AS actor,session_user AS login,current_setting('transaction_isolation') AS isolation");
  if (role.length !== 1 || role[0]?.actor !== "seats_app" || role[0].login !== "seats_app" || role[0].isolation !== "read committed") throw unavailable();
  const locked = await tx.query<{ locked: boolean }>("SELECT public.seats_lock_entry_challenges() AS locked");
  if (locked.length !== 1 || locked[0]?.locked !== true) throw unavailable();
}
async function current(tx: Tx, input: Readonly<EntryBinding>, state: "delivery-claimed" | "verification-claimed", expectedClaim?: string) {
  const rows = await tx.query<ClaimRow>(`/* verify-provider:current */ SELECT challenge_id::text,flow,normalized_phone,existing_user_id::text,
    request_otp,allow_account_creation,expires_at::text,claim_id::text FROM public.account_entry_challenge
    WHERE challenge_id=$1::uuid AND state=$2 AND request_otp AND expires_at>clock_timestamp()
      AND claim_until>clock_timestamp() AND ($3::uuid IS NULL OR claim_id=$3::uuid) FOR UPDATE`, [input.challengeId, state, expectedClaim ?? null]);
  const row = rows[0];
  if (rows.length !== 1 || !row || !UUID.test(row.claim_id)) return null;
  const binding = captureVerifyBinding({ challengeId: row.challenge_id, flow: row.flow, phone: row.normalized_phone,
    existingUserId: row.existing_user_id, requestOtp: row.request_otp, allowAccountCreation: row.allow_account_creation, expiresAt: row.expires_at });
  if (!binding || !binding.requestOtp || fingerprint(binding) !== fingerprint(input)) return null;
  const identity = await tx.query<{ id: string }>("/* verify-provider:identity */ SELECT id::text FROM public.identity_user WHERE phone_number=$1 AND phone_number_verified=true", [binding.phone]);
  if (identity.length > 1 || (identity[0]?.id ?? null) !== binding.existingUserId) return null;
  return { binding, digest: fingerprint(binding), claim: row.claim_id.toLowerCase() };
}

export function createTwilioVerifyBindingStore(pool: Pool, config: Readonly<{ accountSid: string; serviceSid: string }>) {
  if (!pool || typeof pool.connect !== "function" || !/^AC[0-9a-f]{32}$/.test(config.accountSid) || !/^VA[0-9a-f]{32}$/.test(config.serviceSid)) throw unavailable();
  const account = config.accountSid, service = config.serviceSid;
  async function transaction<T>(fn: (tx: Tx) => Promise<T>) {
    return withTransaction(pool, async tx => { await fence(tx); return fn(tx); });
  }
  return Object.freeze({
    async reserveSend(binding: Readonly<EntryBinding>): Promise<Attempt | null> {
      return transaction(async tx => {
        const claim = await current(tx, binding, "delivery-claimed"); if (!claim) return null;
        const rows = await tx.query(`/* verify-provider:reserve-send */ INSERT INTO public.entry_verify_provider_binding
          (challenge_id,binding_sha256,account_sid,service_sid,expires_at,delivery_claim_id,delivery_state,check_state)
          SELECT $1::uuid,$2,$3,$4,$5::timestamptz,$6::uuid,'pending','idle'
          WHERE EXISTS(SELECT 1 FROM public.account_entry_challenge WHERE challenge_id=$1::uuid AND claim_id=$6::uuid
            AND state='delivery-claimed' AND claim_until>clock_timestamp() AND expires_at>clock_timestamp())
          ON CONFLICT(challenge_id) DO NOTHING RETURNING challenge_id`, [binding.challengeId, claim.digest, account, service, binding.expiresAt, claim.claim]);
        return rows.length === 1 ? Object.freeze({ ...claim, verificationSid: null }) : null;
      }); // Confirm reserve COMMIT/release before sending any provider request.
    },
    async finishSend(attempt: Attempt, result: Readonly<{ kind: "sent"; verificationSid: string } | { kind: "failed" | "uncertain" }>): Promise<boolean> {
      return transaction(async tx => {
        const claim = await current(tx, attempt.binding, "delivery-claimed", attempt.claim); if (!claim || claim.digest !== attempt.digest) return false;
        const sid = result.kind === "sent" ? result.verificationSid : null;
        if (sid !== null && !/^VE[0-9a-f]{32}$/.test(sid)) return false;
        const rows = await tx.query(`/* verify-provider:finish-send */ UPDATE public.entry_verify_provider_binding
          SET delivery_state=$7,verification_sid=$8
          WHERE challenge_id=$1::uuid AND binding_sha256=$2 AND account_sid=$3 AND service_sid=$4 AND expires_at=$5::timestamptz
            AND delivery_claim_id=$6::uuid AND delivery_state='pending' AND verification_sid IS NULL
            AND EXISTS(SELECT 1 FROM public.account_entry_challenge WHERE challenge_id=$1::uuid AND claim_id=$6::uuid
              AND state='delivery-claimed' AND claim_until>clock_timestamp() AND expires_at>clock_timestamp()) RETURNING challenge_id`,
        [attempt.binding.challengeId, attempt.digest, account, service, attempt.binding.expiresAt, attempt.claim, result.kind, sid]);
        return rows.length === 1;
      }); // Duplicate provider SID/COMMIT/release uncertainty never reports sent.
    },
    async reserveCheck(binding: Readonly<EntryBinding>): Promise<Attempt | null> {
      return transaction(async tx => {
        const claim = await current(tx, binding, "verification-claimed"); if (!claim) return null;
        const rows = await tx.query<{ verification_sid: string }>(`/* verify-provider:reserve-check */ UPDATE public.entry_verify_provider_binding
          SET check_state='pending',last_check_claim_id=$6::uuid
          WHERE challenge_id=$1::uuid AND binding_sha256=$2 AND account_sid=$3 AND service_sid=$4 AND expires_at=$5::timestamptz
            AND delivery_state='sent' AND check_state='idle' AND verification_sid IS NOT NULL
            AND (last_check_claim_id IS NULL OR last_check_claim_id<>$6::uuid)
            AND EXISTS(SELECT 1 FROM public.account_entry_challenge WHERE challenge_id=$1::uuid AND claim_id=$6::uuid
              AND state='verification-claimed' AND claim_until>clock_timestamp() AND expires_at>clock_timestamp()) RETURNING verification_sid`,
        [binding.challengeId, claim.digest, account, service, binding.expiresAt, claim.claim]);
        const sid = rows[0]?.verification_sid;
        if (rows.length !== 1 || typeof sid !== "string" || !/^VE[0-9a-f]{32}$/.test(sid)) return null;
        return Object.freeze({ ...claim, verificationSid: sid });
      });
    },
    async finishCheck(attempt: Attempt, result: "approved" | "invalid" | "uncertain"): Promise<boolean> {
      return transaction(async tx => {
        const claim = await current(tx, attempt.binding, "verification-claimed", attempt.claim); if (!claim || claim.digest !== attempt.digest) return false;
        const rows = await tx.query(`/* verify-provider:finish-check */ UPDATE public.entry_verify_provider_binding SET check_state=$8
          WHERE challenge_id=$1::uuid AND binding_sha256=$2 AND account_sid=$3 AND service_sid=$4 AND expires_at=$5::timestamptz
            AND last_check_claim_id=$6::uuid AND verification_sid=$7 AND delivery_state='sent' AND check_state='pending'
            AND EXISTS(SELECT 1 FROM public.account_entry_challenge WHERE challenge_id=$1::uuid AND claim_id=$6::uuid
              AND state='verification-claimed' AND claim_until>clock_timestamp() AND expires_at>clock_timestamp()) RETURNING challenge_id`,
        [attempt.binding.challengeId, attempt.digest, account, service, attempt.binding.expiresAt, attempt.claim, attempt.verificationSid, result === "invalid" ? "idle" : result]);
        return rows.length === 1;
      });
    },
  });
}
