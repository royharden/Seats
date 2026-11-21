/** Local external-vendor substitute. Internal ingress/attempt/history lives in SQL, never here.
 * No listener, external request, credential read or activation. Signatures authenticate only this
 * configured synthetic adapter; they are not Twilio signature or real device evidence.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { MockSmsSink } from "../../domain/messaging/src/support.ts";

export interface InboundPayload { eventId: string; receiverKey: string; senderPhone: string; body: string }
export interface CallbackPayload {
  eventId: string; receiverKey: string; sid: string;
  status: "accepted" | "delivered" | "undelivered" | "failed"; providerTime: string;
}
declare const inboundBrand: unique symbol;
export type VerifiedInbound = Readonly<InboundPayload & { adapterKind: "synthetic-hmac-v1"; [inboundBrand]: true }>;
const verified = new WeakSet<object>();
declare const callbackBrand: unique symbol;
export type VerifiedCallback = Readonly<CallbackPayload & { [callbackBrand]: true }>;
const callbacks = new WeakSet<object>();
export function assertVerifiedCallback(value: VerifiedCallback): void {
  if (!callbacks.has(value)) throw new Error("Verified callback adapter required");
}
export function assertVerifiedInbound(value: VerifiedInbound): void {
  if (!verified.has(value)) throw new Error("Verified receiving adapter required");
}

export function createSyntheticVendor(key: Uint8Array) {
  if (key.byteLength < 32) throw new Error("Synthetic adapter key requires32bytes");
  const secret = Buffer.from(key);
  const sink = new MockSmsSink();
  const signature = (input: InboundPayload) => createHmac("sha256",secret)
    .update(JSON.stringify([input.eventId,input.receiverKey,input.senderPhone,input.body])).digest("hex");
  const callbackSignature = (input: CallbackPayload) => createHmac("sha256",secret)
    .update(JSON.stringify(["callback",input.eventId,input.receiverKey,input.sid,input.status,input.providerTime])).digest("hex");
  return {
    label: "synthetic external SMS vendor" as const,
    provider: sink,
    /** External fixture/operator seam. Do not expose this signing helper on a public endpoint. */
    sign: signature,
    signCallback: callbackSignature,
    verifyCallback(input: CallbackPayload, supplied: string): VerifiedCallback | null {
      if (!input.eventId || !input.receiverKey || !input.sid || !["accepted","delivered","undelivered","failed"].includes(input.status)
        || !Number.isFinite(Date.parse(input.providerTime)) || !/^[0-9a-f]{64}$/.test(supplied)) return null;
      const copy = {eventId:input.eventId,receiverKey:input.receiverKey,sid:input.sid,status:input.status,providerTime:input.providerTime};
      if (!timingSafeEqual(Buffer.from(callbackSignature(copy),"hex"),Buffer.from(supplied,"hex"))) return null;
      const result=Object.freeze(copy) as VerifiedCallback;
      callbacks.add(result); return result;
    },
    verify(input: InboundPayload, supplied: string): VerifiedInbound | null {
      if (!input.eventId || !input.receiverKey || !/^\+[1-9]\d{6,14}$/.test(input.senderPhone) || input.body.length > 4096
        || !/^[0-9a-f]{64}$/.test(supplied)) return null;
      const copy = { eventId: input.eventId, receiverKey: input.receiverKey, senderPhone: input.senderPhone, body: input.body };
      if (!timingSafeEqual(Buffer.from(signature(copy),"hex"),Buffer.from(supplied,"hex"))) return null;
      const result = Object.freeze({ ...copy, adapterKind: "synthetic-hmac-v1" as const }) as VerifiedInbound;
      verified.add(result); return result;
    },
    inspect: () => sink.sent.map(message => ({ ...message, delivery: "synthetic" as const })),
  };
}

export function createContactToken(key: Uint8Array): (tenantId: string, phone: string) => string {
  if (key.byteLength < 32) throw new Error("Contact-token key requires32bytes");
  const secret = Buffer.from(key);
  return (tenantId,phone) => createHmac("sha256",secret).update(JSON.stringify([tenantId,phone])).digest("hex");
}
