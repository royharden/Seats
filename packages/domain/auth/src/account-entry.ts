/** Explicit entry decisions over stored identity. OTP/session activation is the integration step's
 * flow-aware external adapter; phone control never grants domain membership.
 */
import { randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
export type AccountEntryFlow = "signup" | "signin";
export interface AccountEntryIntent {
  challengeId: string; flow: AccountEntryFlow; phone: string; existingUserId: string | null;
  requestOtp: boolean; allowAccountCreation: boolean;
}
/** Dispatch after commit. Unknown signin returns neutral challenge but no send/create.
 * the integration step must persist challenge->flow and enforce it at verification. Calling generic
 * auto-signUpOnVerification would violate this contract. No person/link/consent writes.
 */
export async function prepareAccountEntry(tx: Tx, input: { flow: AccountEntryFlow; phone: string }): Promise<AccountEntryIntent | null> {
  if (!input || (input.flow !== "signup" && input.flow !== "signin") || !/^\+[1-9][0-9]{7,14}$/.test(input.phone)) return null;
  const flow = input.flow, phone = input.phone;
  const rows = await tx.query<{ id: string }>(`SELECT id::text FROM identity_user WHERE phone_number = $1 AND phone_number_verified = true`, [phone]);
  const existingUserId = rows[0]?.id ?? null;
  return { challengeId: randomUUID(), flow, phone, existingUserId, requestOtp: flow === "signup" || existingUserId !== null,
    allowAccountCreation: flow === "signup" && existingUserId === null };
}
/** Constant public shape; the internal intent is never serialized to a browser. */
export function accountEntryResponse(intent: AccountEntryIntent): { status: "code-requested"; challengeId: string } {
  return { status: "code-requested", challengeId: intent.challengeId };
}
