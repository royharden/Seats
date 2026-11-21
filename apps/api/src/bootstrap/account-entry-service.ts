/** Internal composition candidate; ROOT must separately mount neutral routes,
 * CSRF/rate limits, read-only wildcard and synchronized sign-out. Not a listener.
 */
import { randomUUID } from "node:crypto";
import { withTransaction } from "@seats/db";
import { createAuth, type AuthOptions } from "./auth.ts";
import { prepareAccountEntry, type AccountEntryFlow } from "../../../../packages/domain/auth/src/account-entry.ts";
import { createEntryChallengeStore, type EntryBinding, type EntryProof } from "../../../../packages/domain/auth/src/entry-challenge-store.ts";
import { createTransactionalEntryActivation } from "./entry-activation.ts";
import { verifyEntryWithCookies } from "./entry-cookie-handoff.ts";

export interface AccountEntryProvider {
  // Trusted server-selected provider; externally simulated providers must be labelled.
  sendOtp(binding: Readonly<EntryBinding>): Promise<"sent" | "failed" | "uncertain">;
  verifyProof(binding: Readonly<EntryBinding>, code: string): Promise<EntryProof>;
}
export interface EntryLifetime {
  now(): Date; expiresInMs: number; maxAttempts: number; claimTtlMs: number;
}
export function composeAccountEntry(options: AuthOptions, provider: AccountEntryProvider, lifetime: EntryLifetime) {
  // Capture selected configuration/port identities before validation or any await.
  // Keep the real pool/provider state and advancing clock; do not retain caller DTOs.
  const configured = Object.freeze({ ...options });
  const { expiresInMs, maxAttempts, claimTtlMs } = lifetime;
  const selectedNow = lifetime.now, selectedSend = provider.sendOtp, selectedVerify = provider.verifyProof;
  if (![expiresInMs,maxAttempts,claimTtlMs].every(n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647)
    || typeof selectedNow !== "function" || typeof selectedSend !== "function" || typeof selectedVerify !== "function")
    throw new Error("Account entry configuration unavailable.");
  const readNow = selectedNow.bind(lifetime);
  const sendOtp = selectedSend.bind(provider), verifyProof = selectedVerify.bind(provider);
  const activation = createTransactionalEntryActivation({
    pool: configured.pool,
    makeAuth: input => createAuth(configured,input),
    verifyProof: (binding,code)=>verifyProof(binding,code),
  });
  const store = createEntryChallengeStore({
    transaction: work => withTransaction(configured.pool,work),
    sendOtp: binding => sendOtp(binding),
    verifyOtp: (binding,code)=>activation.verifyOtp(binding,code),
    activateVerifiedAccount: (binding,claim)=>activation.activateVerifiedAccount(binding,claim),
  });
  return {
    async begin(input: {flow:AccountEntryFlow;phone:string}):Promise<{status:"code-requested";challengeId:string}|null> {
      if (!input || !["signin","signup"].includes(input.flow) || !/^\+[1-9][0-9]{7,14}$/.test(input.phone)) return null;
      const original=Object.freeze({flow:input.flow,phone:input.phone});
      let challengeId:string=randomUUID();
      try {
        const intent=await withTransaction(configured.pool,async tx=>{
          const locked=await tx.query<{locked:boolean}>("SELECT public.seats_lock_entry_challenges() AS locked");
          if(locked.length!==1||locked[0]?.locked!==true)throw new Error("Entry unavailable.");
          return prepareAccountEntry(tx,original);
        });
        if (intent) {
          challengeId=intent.challengeId;
          const now=readNow();
          if(!(now instanceof Date)||!Number.isFinite(now.getTime()))throw new Error("Entry unavailable.");
          // Rechecks identity under the canonical lock; delivery occurs after commit.
          await store.enqueue(intent,{expiresAt:new Date(now.getTime()+expiresInMs),maxAttempts,claimTtlMs});
        }
      } catch { /* The public result must not disclose phone existence or delivery/storage outcome. */ }
      return {status:"code-requested",challengeId};
    },
    verify: (input:{challengeId:string;code:string})=>verifyEntryWithCookies(store,activation,input),
  };
}
