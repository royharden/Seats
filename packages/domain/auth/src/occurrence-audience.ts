/** Explicit approved-account audience for newly created events; never fake a
 * request/offer or assume all members can see every occurrence. Proposal storage
 * must be reviewed/applied by the integration step before this repository is operational.
 */
import type {Tx} from "@seats/db";
import {authorizeCurrentPurpose,type ServerSessionIdentity} from "./current-purpose.ts";
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function grantOccurrenceAudience(tx:Tx,identity:ServerSessionIdentity,
 input:{tenantId:string;occurrenceId:string;personIds:readonly string[]}):Promise<boolean>{
 if(!Array.isArray(input.personIds)||input.personIds.length===0||!input.personIds.every(id=>UUID.test(id))
   ||new Set(input.personIds.map(id=>id.toLowerCase())).size!==input.personIds.length)return false;
 const ids=input.personIds.map(id=>id.toLowerCase());
 const authority=await authorizeCurrentPurpose(tx,identity,{tenantId:input.tenantId,purpose:"create-event",occurrenceId:input.occurrenceId});
 if(!authority.ok)return false;
 await tx.query("SAVEPOINT seats_occurrence_audience");
 const rows=await tx.query<{person_id:string}>(`INSERT INTO occurrence_member_grant(tenant_id,occurrence_id,person_id,granted_by,granted_at)
   SELECT $1::uuid,$2::uuid,m.person_id,$3::uuid,clock_timestamp() FROM membership m
   JOIN people_profile p ON p.tenant_id=m.tenant_id AND p.person_id=m.person_id
   WHERE m.tenant_id=$1::uuid AND m.person_id=ANY($4::uuid[]) AND 'member'=ANY(m.capabilities) AND p.account_state='claimed'
   ON CONFLICT(tenant_id,occurrence_id,person_id) DO UPDATE SET granted_by=EXCLUDED.granted_by,
     granted_at=EXCLUDED.granted_at,revoked_at=NULL,revoked_by=NULL RETURNING person_id::text`,
   [authority.actor.tenantId,input.occurrenceId,authority.actor.actorId,ids]);
 if(rows.length!==ids.length||new Set(rows.map(row=>row.person_id)).size!==ids.length||rows.some(row=>!ids.includes(row.person_id))){
   await tx.query("ROLLBACK TO SAVEPOINT seats_occurrence_audience");return false;
 }
 await tx.query("RELEASE SAVEPOINT seats_occurrence_audience");return true;
}

/** Cancellation/removal transaction calls this alongside input-version advance,
 * proposal/grant invalidation and send supersession owned by the dispatch packages. Canonical
 * authority mutex first, occurrence lock second, audience rows last; realSQL proof pending.
 */
export async function revokeOccurrenceAudience(tx:Tx,identity:ServerSessionIdentity,
 input:{tenantId:string;occurrenceId:string;personIds:readonly string[]}):Promise<number|null>{
 if(!Array.isArray(input.personIds)||input.personIds.length===0||!input.personIds.every(id=>UUID.test(id)))return null;
 const current=await authorizeCurrentPurpose(tx,identity,{tenantId:input.tenantId,purpose:"cancel-event",occurrenceId:input.occurrenceId});
 if(!current.ok)return null;
 const rows=await tx.query<{person_id:string}>(`UPDATE occurrence_member_grant SET revoked_at=clock_timestamp(),revoked_by=$3::uuid
   WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND person_id=ANY($4::uuid[]) AND revoked_at IS NULL RETURNING person_id::text`,
   [current.actor.tenantId,input.occurrenceId,current.actor.actorId,[...input.personIds]]);
 return rows.length;
}
