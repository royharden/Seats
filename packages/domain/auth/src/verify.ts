/**
 * PLACEHOLDER seats-d02-verify-adapter
 * Stands in for the selected Better Auth phone-OTP adapter with Twilio Verify (build contract 04).
 * Codes are generated here, only their hash is stored, and delivery goes to a VerifyPort after the
 * transaction commits. The local port is a fake sink: it texts nobody and is labelled mock delivery.
 */
import { createHash, randomInt } from "node:crypto";

export interface CodeDelivery {
  purpose: "sign-in" | "sign-up" | "number-change";
  kind: "phone" | "email";
  to: string;
  code: string;
}

export interface VerifyPort {
  deliver(delivery: CodeDelivery): Promise<void>;
}

export const PLACEHOLDER_VERIFY_ADAPTER = "seats-d02-verify-adapter";

/** Mock delivery: records codes in memory so tests can read them. Never contacts a provider. */
export class FakeVerifySink implements VerifyPort {
  readonly placeholderId = PLACEHOLDER_VERIFY_ADAPTER;
  readonly label = "mock delivery";
  readonly delivered: CodeDelivery[] = [];

  async deliver(delivery: CodeDelivery): Promise<void> {
    this.delivered.push({ ...delivery });
  }

  to(value: string): CodeDelivery[] {
    return this.delivered.filter((delivery) => delivery.to === value);
  }

  lastCode(value: string): string | null {
    const found = this.to(value);
    return found.length ? (found[found.length - 1]?.code ?? null) : null;
  }
}

export function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function codeHash(challengeId: string, code: string): string {
  return createHash("sha256").update(`${challengeId}:${code}`).digest("hex");
}

export const CODE_TTL = "10 minutes";
export const CODE_LIMIT = 5;
export const CODE_WINDOW = "1 hour";
