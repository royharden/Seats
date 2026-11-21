/** Public wire/framing contract only. There is deliberately no signing method.
 * The actual private root mints a proof only after its genuine same-Tx planner.
 */
export const PUBLICATION_RECIPIENT_ALGORITHM = "facts004-notice-planner-v1";
export const PUBLICATION_RECIPIENT_DECISION = "selected-recipient/receiving/all-about/v1";
export interface PublicationDecisionKey {
  readonly keyId: string;
  readonly targetId: string;
  readonly version: "v1";
  readonly material: Uint8Array;
}
export interface PublicationDecisionContext {
  readonly targetId: string;
  readonly keyId: string;
  readonly keyVersion: "v1";
  readonly databaseOid: string;
  readonly serverStartedMicros: string;
  readonly backendPid: string;
  readonly transactionId: string;
  readonly leaseTokenBinding: string;
  readonly algorithmVersion: typeof PUBLICATION_RECIPIENT_ALGORITHM;
  readonly decision: typeof PUBLICATION_RECIPIENT_DECISION;
  readonly expiresMicros: string;
  readonly databaseNowMicros: string;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Pure bytes, not a permit or signer. Order is SQL20's closed eighteen fields.
 * Every field is UTF8 preceded by a uint32 big-endian byte length.
 */
export function publicationDecisionFrame(fields: readonly string[]): Buffer {
  if (fields.length !== 18 || Object.keys(fields).length !== 18
    || Array.from({length:18},(_,i)=>i).some(i=>!Object.hasOwn(fields,i))
    || fields.some(value => typeof value !== "string" || value.length === 0 || Buffer.byteLength(value,"utf8") > 1000))
    throw new Error("Publication proof framing unavailable.");
  return Buffer.concat([Buffer.from("Seats/publication/recipient-decision/v1\0","utf8"), ...fields.flatMap(value => {
    const bytes = Buffer.from(value,"utf8"), size = Buffer.alloc(4); size.writeUInt32BE(bytes.byteLength); return [size,bytes];
  })]);
}

/** Explicit root configuration; absent configuration holds publication jobs.
 * Partial/malformed configuration throws without reflecting a secret value.
 * No default, key generation, file read, network or provisioning occurs here.
 */
export function configuredPublicationDecisionKey(env: Readonly<Record<string,string|undefined>>): PublicationDecisionKey | null {
  const values = [env.PUBLICATION_DECISION_KEY_ID,env.PUBLICATION_DECISION_TARGET_ID,env.PUBLICATION_DECISION_KEY_VERSION,env.PUBLICATION_DECISION_KEY_BASE64];
  if (values.every(value => value === undefined)) return null;
  const [keyId,targetId,version,encoded] = values;
  if (!keyId || !targetId || !uuid.test(keyId) || !uuid.test(targetId) || version !== "v1" || !encoded)
    throw new Error("Publication signing configuration unavailable.");
  const material = Buffer.from(encoded,"base64");
  if (material.byteLength !== 32 || material.toString("base64") !== encoded)
    throw new Error("Publication signing configuration unavailable.");
  return Object.freeze({keyId,targetId,version,material});
}
