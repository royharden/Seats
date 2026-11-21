/** Current worker lease and canonical recipient read, no member fallback.
 * Requires reviewed INT4 narrow seats_require_messaging_purpose SQL function over
 * D33's actual job-origin lease. Missing storage/epochs hold; these are not installed.
 */
import type { Tx } from "@seats/db";
import { wardToday } from "@seats/people";
import type { Clock } from "@seats/shared";
import { planNotices } from "./text-consent.ts";
export interface MessagingPurposeInput {
  leaseId: string; leaseToken: string; holderId: string; tenantId: string;
  occurrenceId: string; purpose: "messaging.dispatch"; personId: string; expectedRevocationRevision: string;
  sourceOutboxId: string;
}
export interface MessagingPurposeGrant {
  tenantId: string; occurrenceId: string; revocationRevision: string; permittedPersonIds: readonly string[];
  jobId: string; sourceOutboxId: string; recipientAudience: "driver" | "requester";
  permittedAboutPersonIds: readonly string[];
}
const bindings = new WeakMap<object, { tx: Tx; input: MessagingPurposeInput }>();
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const revision=(v:unknown):v is string=>typeof v==="string"&&/^[1-9][0-9]*$/.test(v);
const validIds=(v:unknown):v is string[]=>Array.isArray(v)&&v.length>0&&v.every(id=>typeof id==="string"&&UUID.test(id))&&new Set(v).size===v.length;
const sameIds=(a:readonly string[],b:readonly string[])=>a.length===b.length&&[...a].sort().every((id,i)=>id===[...b].sort()[i]);
export class MessagingAuthorityUnavailableError extends Error {
  constructor(){super("Current messaging authority storage unavailable; transaction rollback required.");}
}

/** SQL function must restrict actual worker DB role, validate canonical job origin,
 * acquire same canonical authority/recipient mutex BEFORE lease/fact row locks,
 * lock current lease, compare token/holder/scope/revision, enforce DBclock<leaseUntil,
 * and establish current tenant context. Never expose this as a member HTTP endpoint.
 */
export async function requireMessagingPurpose(tx: Tx, input: MessagingPurposeInput): Promise<Readonly<MessagingPurposeGrant> | null> {
  if(!input||input.purpose!=="messaging.dispatch"||![input.leaseId,input.tenantId,input.occurrenceId,input.personId,input.sourceOutboxId].every(x=>typeof x==="string"&&UUID.test(x))
    ||typeof input.leaseToken!=="string"||input.leaseToken.length<16||input.leaseToken.length>256
    ||typeof input.holderId!=="string"||input.holderId.length===0||!revision(input.expectedRevocationRevision))return null;
  const scoped=Object.freeze({...input});
  let rows:Array<{tenant_id:string;occurrence_id:string;revocation_revision:string;permitted_person_ids:string[];
    job_id:string;recipient_audience:string;about_person_ids:string[]}>;
  try{rows=await tx.query(`SELECT tenant_id::text, occurrence_id::text, revocation_revision::text, permitted_person_ids,
    job_id::text, recipient_audience, about_person_ids
    FROM seats_require_messaging_purpose($1::uuid,$2,$3,$4::uuid,$5::uuid,$6,$7::uuid,$8::bigint)`,
    [scoped.leaseId,scoped.leaseToken,scoped.holderId,scoped.tenantId,scoped.occurrenceId,scoped.purpose,scoped.personId,scoped.expectedRevocationRevision]);}
  catch{throw new MessagingAuthorityUnavailableError();}
  const row=rows[0];
  if(rows.length!==1||!row||row.tenant_id!==scoped.tenantId||row.occurrence_id!==scoped.occurrenceId
    ||row.revocation_revision!==scoped.expectedRevocationRevision||!Array.isArray(row.permitted_person_ids)
    ||!sameIds(row.permitted_person_ids,[scoped.personId])||row.job_id!==scoped.sourceOutboxId
    ||(row.recipient_audience!=="driver"&&row.recipient_audience!=="requester")||!validIds(row.about_person_ids))return null;
  const grant=Object.freeze({tenantId:row.tenant_id,occurrenceId:row.occurrence_id,revocationRevision:row.revocation_revision,
    permittedPersonIds:Object.freeze([...row.permitted_person_ids]),jobId:row.job_id,sourceOutboxId:row.job_id,
    recipientAudience:row.recipient_audience,permittedAboutPersonIds:Object.freeze([...row.about_person_ids])});
  bindings.set(grant,{tx,input:scoped});return grant;
}

/** Current canonical planNotices drives eligibility; STOP/guardian expiry is not
 * reinvented. Do not use returned phone outside actual final dispatch transaction.
 */
export async function readCurrentMessagingRecipient(tx:Tx,grant:Readonly<MessagingPurposeGrant>,
 input:{personId:string;aboutPersonIds:readonly string[]}, clock:Clock) {
 const bound=bindings.get(grant);
 if(!bound||bound.tx!==tx||input.personId!==bound.input.personId||!Array.isArray(input.aboutPersonIds)
   ||!validIds(input.aboutPersonIds)||!sameIds(input.aboutPersonIds,grant.permittedAboutPersonIds))return null;
 const ids=[...input.aboutPersonIds];
 const today=await wardToday(tx,grant.tenantId,clock.now());
 // Driver disclosure is separately proven from every stored source assignment by SQL.
 // Its consent is the driver's own; household consent never grants driver disclosure.
 const consentSubjects=grant.recipientAudience==="driver"?[input.personId]:ids;
 const plan=await planNotices(tx,consentSubjects,today);
 const current=plan.filter(p=>p.personId===input.personId&&p.status==="receiving"&&p.phone&&p.language);
 if(current.length===0||!sameIds([...new Set(current.map(p=>p.about))],consentSubjects)
   ||current.some(p=>p.phone!==current[0]!.phone||p.language!==current[0]!.language))return null;
 const epochs=await tx.query<{contact_revision:string|null;consent_revision:string|null;membership_revision:string|null}>(
   `SELECT to_jsonb(c)->>'revision' AS contact_revision, to_jsonb(t)->>'revision' AS consent_revision,
      to_jsonb(m)->>'revision' AS membership_revision FROM contact_point c
    JOIN text_consent t ON t.tenant_id=c.tenant_id AND t.person_id=c.person_id AND t.phone=c.value AND t.state='given'
    JOIN membership m ON m.tenant_id=c.tenant_id AND m.person_id=c.person_id AND 'member'=ANY(m.capabilities)
    WHERE c.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid AND c.person_id=$1::uuid
      AND c.kind='phone' AND c.value=$2 AND c.state IN ('verified','unverified')`,[input.personId,current[0]!.phone]);
 if(epochs.length!==1||!revision(epochs[0]!.contact_revision)||!revision(epochs[0]!.consent_revision)||!revision(epochs[0]!.membership_revision))return null;
 const refreshed=await requireMessagingPurpose(tx,bound.input);
 if(!refreshed||refreshed.jobId!==grant.jobId||refreshed.recipientAudience!==grant.recipientAudience
   ||!sameIds(refreshed.permittedAboutPersonIds,ids))return null;
 return {personId:input.personId,phone:current[0]!.phone!,locale:current[0]!.language!,
   eligibleAboutPersonIds:ids,contactRevision:epochs[0]!.contact_revision!,
   consentRevision:epochs[0]!.consent_revision!,recipientAuthorityRevision:epochs[0]!.membership_revision!,
   workerRevocationRevision:grant.revocationRevision};
}
