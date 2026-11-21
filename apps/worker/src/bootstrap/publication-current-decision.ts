/** Version2 exact byte contract only, with no signer or allow DTO.
 * The genuine private root may mint only after full current route/contact/SMS
 * canonical decisions and the genuine journal gate on its original transaction.
 * Existing version1 SMS-only proofs cannot stand in for this statement.
 */
export const PUBLICATION_CURRENT_ALGORITHM="canonical-route-contact-sms-v2";
export const PUBLICATION_CURRENT_DECISION="current-source/route-contact/sms-receiving/v2";
export const PUBLICATION_CURRENT_PROOF_FIELDS=Object.freeze([
 "keyVersion","keyId","targetId","databaseOid","serverStartedMicros","backendPid","transactionId",
 "tenantId","sourceOutboxId","leaseId","leaseRevision","attemptId","originFingerprint","recipientFingerprint",
 "algorithmVersion","decision","expiresMicros","leaseTokenBinding","noticePurpose","currentSafetyFingerprint",
]as const);

/** Existing distinct decision-key material is retained; the statement has a new
 * purpose domain and twenty closed uint32BE-length-prefixed UTF8 fields. The
 * complete raw wire fingerprint is taken before bounded canonical decoding.
 * Caller values are bytes, never proof of actual source or policy acceptance.
 */
export function publicationCurrentDecisionFrame(fields:readonly string[]):Buffer{
 if(fields.length!==20||Object.keys(fields).length!==20
  ||Array.from({length:20},(_,i)=>i).some(i=>!Object.hasOwn(fields,i))
  ||fields.some(value=>typeof value!=="string"||value.length===0||Buffer.byteLength(value,"utf8")>1000))
  throw new Error("Publication current proof framing unavailable.");
 const parts=[Buffer.from("Seats/publication/current-decision/v2\0","utf8")];
 for(const value of fields){const bytes=Buffer.from(value,"utf8"),length=Buffer.alloc(4);length.writeUInt32BE(bytes.length);parts.push(length,bytes);}
 return Buffer.concat(parts);
}
