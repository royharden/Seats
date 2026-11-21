/** Trusted server-only adapter. Durable journal approval is an external phone
 * proof; canonical challenge/identity/session transactions remain authoritative. */
import type { Pool } from "pg";
import type { EntryBinding, EntryProof } from "../../../../packages/domain/auth/src/entry-challenge-store.ts";
import { createTwilioVerifyHTTP, type TwilioVerifyHTTPOptions } from "./twilio-verify-http.ts";
import { captureVerifyBinding, createTwilioVerifyBindingStore } from "./twilio-verify-binding-store.ts";
export interface TwilioVerifyEntryOptions extends TwilioVerifyHTTPOptions { readonly pool: Pool }
export function createTwilioVerifyEntryProvider(options: TwilioVerifyEntryOptions) {
  const http = createTwilioVerifyHTTP(options);
  const codeLength = options.codeLength;
  const store = createTwilioVerifyBindingStore(options.pool, {
    accountSid: "AC" + options.accountSid.slice(2).toLowerCase(), serviceSid: "VA" + options.serviceSid.slice(2).toLowerCase(),
  });
  return Object.freeze({
    async sendOtp(input: Readonly<EntryBinding>): Promise<"sent" | "failed" | "uncertain"> {
      const binding = captureVerifyBinding(input); if (!binding?.requestOtp) return "failed";
      try {
        const attempt = await store.reserveSend(binding); if (!attempt) return "uncertain";
        const result = await http.start(binding.phone);
        return await store.finishSend(attempt, result) ? result.kind : "uncertain";
      } catch { return "uncertain"; } // Durable reservation remains sealed; never resend.
    },
    async verifyProof(input: Readonly<EntryBinding>, code: string): Promise<EntryProof> {
      const binding = captureVerifyBinding(input);
      if (!binding?.requestOtp || typeof code !== "string" || !new RegExp("^[0-9]{" + codeLength + "}$").test(code)) return { kind: "invalid" };
      try {
        const attempt = await store.reserveCheck(binding); if (!attempt?.verificationSid) return { kind: "uncertain" };
        const result = await http.check(binding.phone, attempt.verificationSid, code);
        if (!await store.finishCheck(attempt, result.kind)) return { kind: "uncertain" };
        return result.kind === "approved" ? Object.freeze({ kind: "verified", challengeId: binding.challengeId,
          flow: binding.flow, phone: binding.phone, existingUserId: binding.existingUserId })
          : { kind: result.kind };
      } catch { return { kind: "uncertain" }; }
    },
  });
}
