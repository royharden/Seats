/** Exact authenticated-clock wire bytes only. No signer, proof issuance,
 * qualification, permission or fallback to an earlier statement is exported. */
import { PUBLICATION_CURRENT_PROOF_FIELDS } from "./publication-current-decision.ts";

export const PUBLICATION_V3_ALGORITHM="canonical-route-contact-sms-v3";
export const PUBLICATION_V3_DECISION="current-source/route-contact/sms-receiving/v3";
export const PUBLICATION_V3_PROOF_FIELDS=Object.freeze([...PUBLICATION_CURRENT_PROOF_FIELDS,"priorObservedMicros"]as const);

export function publicationAuthenticatedCurrentDecisionFrame(fields:readonly string[]):Buffer{
 if(fields.length!==21||Object.keys(fields).length!==21
  ||Array.from({length:21},(_,i)=>i).some(i=>!Object.hasOwn(fields,i))
  ||fields.some(v=>typeof v!=="string"||v.length===0||Buffer.byteLength(v,"utf8")>1000))
  throw new Error("Publication authenticated current proof framing unavailable.");
 const parts=[Buffer.from("Seats/publication/current-decision/v3\0","utf8")];
 for(const value of fields){const bytes=Buffer.from(value,"utf8"),length=Buffer.alloc(4);length.writeUInt32BE(bytes.length);parts.push(length,bytes);}
 return Buffer.concat(parts);
}
