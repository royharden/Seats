/** PROPOSAL ONLY. Internal bootstrap closure, never an HTTP proof/token endpoint.
 * Real Drizzle outer transaction owns all challenge + BetterAuth writes. The
 * factory must be canonical createAuth with the small factory-extension.patch.
 * This proposal requires the separate D29 consumption-ack delta before mounting.
 */
import { timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { Pool, PoolClient } from "pg";
import type { createAuth, EntryActivationFactoryOptions } from "./auth.ts";
import type { EntryBinding, EntryProof, EntryActivation } from "../../../../packages/domain/auth/src/entry-challenge-store.ts";
import { identitySchema } from "../platform/identity-schema.ts";

type Auth = ReturnType<typeof createAuth>;
export interface ActivationPorts {
  pool: Pool;
  // Closure over ONE canonical createAuth configuration, not a second configuration.
  makeAuth(input: EntryActivationFactoryOptions): Auth;
  // Selected trusted verifier; external call happens before the identity transaction.
  // No HTTP-supplied verified flag or public cache-insertion API exists.
  verifyProof(binding: Readonly<EntryBinding>, code: string): Promise<EntryProof>;
}
type CommittedActivation = EntryActivation & { consumedInIdentityTransaction: true };
const uuid = (value: unknown): value is string => typeof value === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const equalSecret = (a: string, b: string) => {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};
const sameBinding = (a: Readonly<EntryBinding>, b: Readonly<EntryBinding>) =>
  a.challengeId === b.challengeId && a.flow === b.flow && a.phone === b.phone
  && a.existingUserId === b.existingUserId && a.requestOtp === b.requestOtp
  && a.allowAccountCreation === b.allowAccountCreation && a.expiresAt === b.expiresAt;
class ActivationUnavailable extends Error {
  constructor() { super("Account activation unavailable; no cookie handoff."); }
}

export function createTransactionalEntryActivation(ports: ActivationPorts) {
  const proofs = new Map<string, { binding: Readonly<EntryBinding>; code: string }>();
  const cookies = new Map<string, readonly string[]>();
  return {
    async verifyOtp(binding: Readonly<EntryBinding>, code: string): Promise<EntryProof> {
      proofs.delete(binding.challengeId);
      cookies.delete(binding.challengeId);
      const original = Object.freeze({ ...binding });
      let proof: EntryProof;
      try { proof = await ports.verifyProof(original, code); }
      catch { return { kind: "uncertain" }; }
      if (proof.kind !== "verified") return proof;
      if (proof.challengeId !== original.challengeId || proof.flow !== original.flow
        || proof.phone !== original.phone || proof.existingUserId !== original.existingUserId) return { kind: "uncertain" };
      proofs.set(original.challengeId, { binding: original, code }); // transient only; delete before first activation attempt
      return Object.freeze({ ...proof });
    },
    async activateVerifiedAccount(binding: Readonly<EntryBinding>, claim: Readonly<{ claimId: string }>): Promise<CommittedActivation | null> {
      const held = proofs.get(binding.challengeId);
      proofs.delete(binding.challengeId); // never automatically retry a possibly committed activation
      cookies.delete(binding.challengeId);
      const original = Object.freeze({ ...binding });
      if (!held || !sameBinding(held.binding, original) || !uuid(original.challengeId) || !uuid(claim.claimId)
        || !original.requestOtp || !["signin", "signup"].includes(original.flow)
        || original.existingUserId !== null && !uuid(original.existingUserId)
        || original.allowAccountCreation !== (original.flow === "signup" && original.existingUserId === null)
        || original.flow === "signin" && original.existingUserId === null) return null;
      const claimId = claim.claimId; // snapshot before await
      let client: PoolClient | undefined;
      let committed: { userId: string; libraryCookies: readonly string[] } | undefined;
      let transactionCommitted = false, released = false;
      try {
        // Own acquisition through teardown. Drizzle receives a checked-out client,
        // so its supported transaction/savepoint code never owns pool release.
        client = await ports.pool.connect();
        const database = drizzle(client, { schema: identitySchema, logger: false });
        committed = await database.transaction(async tx => {
          const lock = await tx.execute<{ locked: boolean }>(sql`SELECT public.seats_lock_entry_challenges() AS locked`);
          if (lock.rows.length !== 1 || lock.rows[0]?.locked !== true) throw new ActivationUnavailable();
          async function guardOriginal() {
            // Predicate is evaluated with CURRENT DB clock after any lock wait.
            const row = await tx.execute(sql`/* activation:guard */ SELECT challenge_id FROM account_entry_challenge
              WHERE challenge_id=${original.challengeId}::uuid AND claim_id=${claimId}::uuid
                AND state='activation-claimed' AND claim_until>clock_timestamp() AND expires_at>clock_timestamp()
                AND flow=${original.flow} AND normalized_phone=${original.phone}
                AND existing_user_id IS NOT DISTINCT FROM ${original.existingUserId}::uuid
                AND request_otp=true AND allow_account_creation=${original.allowAccountCreation}
                AND expires_at=${original.expiresAt}::timestamptz FOR UPDATE`);
            if (row.rows.length !== 1) throw new ActivationUnavailable();
            // Check ALL phone rows, including unverified collisions; never take over a different row.
            const people = await tx.execute<{ id: string; verified: boolean }>(sql`/* activation:original-identity */
              SELECT id::text,phone_number_verified AS verified FROM identity_user
              WHERE phone_number=${original.phone} FOR UPDATE`);
            if (original.existingUserId === null ? people.rows.length !== 0
              : people.rows.length !== 1 || people.rows[0]?.id !== original.existingUserId || people.rows[0]?.verified !== true)
              throw new ActivationUnavailable();
          }
          await guardOriginal();
          let verifiedOnce = false;
          const auth = ports.makeAuth({
            database: drizzleAdapter(tx, { provider: "pg", schema: identitySchema, transaction: true }),
            allowAccountCreation: original.allowAccountCreation,
            verifyOTP: async ({ phoneNumber, code }) => {
              if (verifiedOnce || phoneNumber !== original.phone || !equalSecret(code, held.code)) return false;
              await guardOriginal(); // immediately before the SDK's first verification/identity effects
              verifiedOnce = true;
              return true;
            },
          });
          // No caller request/body/headers: updatePhoneNumber/additional user fields cannot reach this call.
          const response = await auth.api.verifyPhoneNumber({
            body: { phoneNumber: original.phone, code: held.code, disableSession: false, updatePhoneNumber: false },
            asResponse: true,
          });
          if (!verifiedOnce || !response.ok) throw new ActivationUnavailable();
          const body: unknown = await response.json();
          if (!body || typeof body !== "object") throw new ActivationUnavailable();
          const result = body as { status?: unknown; user?: { id?: unknown }; token?: unknown };
          const userId = result.user?.id;
          if (result.status !== true || !uuid(userId) || typeof result.token !== "string" || !result.token
            || original.existingUserId !== null && userId !== original.existingUserId) throw new ActivationUnavailable();
          const session = await tx.execute(sql`/* activation:result */ SELECT u.id FROM identity_user u
            JOIN identity_session s ON s.user_id=u.id
            WHERE u.id=${userId}::uuid AND u.phone_number=${original.phone} AND u.phone_number_verified=true
              AND s.token=${result.token} AND s.expires_at>clock_timestamp() FOR UPDATE OF u,s`);
          if (session.rows.length !== 1) throw new ActivationUnavailable();
          const libraryCookies = response.headers.getSetCookie();
          if (!libraryCookies.length) throw new ActivationUnavailable();
          // CAS finalization shares the actual identity/session transaction. Replayed claim cannot create another session.
          const consumed = await tx.execute(sql`/* activation:consume */ UPDATE account_entry_challenge
            SET state='consumed',consumed_user_id=${userId}::uuid
            WHERE challenge_id=${original.challengeId}::uuid AND claim_id=${claimId}::uuid
              AND state='activation-claimed' AND claim_until>clock_timestamp() AND expires_at>clock_timestamp()
              AND flow=${original.flow} AND normalized_phone=${original.phone}
              AND existing_user_id IS NOT DISTINCT FROM ${original.existingUserId}::uuid
              AND request_otp=true AND allow_account_creation=${original.allowAccountCreation}
              AND expires_at=${original.expiresAt}::timestamptz RETURNING challenge_id`);
          if (consumed.rows.length !== 1) throw new ActivationUnavailable();
          return { userId, libraryCookies: Object.freeze([...libraryCookies]) };
        }); // Drizzle resolves only after COMMIT; exceptions/commit loss do not expose buffered cookies.
        transactionCommitted = true;
      } catch {
        // A failed BEGIN/SDK/COMMIT/ROLLBACK is not safe for reuse. In particular,
        // a later successful ROLLBACK cannot prove a lost COMMIT did not commit.
      } finally {
        if (client) {
          try {
            client.release(transactionCommitted ? undefined : new Error("Discard uncertain account activation client"));
            released = true;
          } catch {
            // Never release twice or emit cookies after failed teardown.
          }
        }
      }
      if (!transactionCommitted || !released || !committed) return null;
      cookies.set(original.challengeId, committed.libraryCookies);
      return { challengeId: original.challengeId, flow: original.flow, phone: original.phone,
        userId: committed.userId, consumedInIdentityTransaction: true };
    },
    /** Root ONLY: call once after store.verify === 'verified' and its persisted-consumption ACK.
     * On any unavailable/uncertain path call discardCookies; never pass SDK body to HTTP.
     */
    takeCommittedCookies(challengeId: string): readonly string[] {
      const value = cookies.get(challengeId) ?? [];
      cookies.delete(challengeId);
      return value;
    },
    discardCookies(challengeId: string): void { cookies.delete(challengeId); proofs.delete(challengeId); },
  };
}
