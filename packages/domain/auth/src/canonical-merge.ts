/** D36 integration bridge: exact existing identity_link, no cloned merge truth.
 * D36 still must bind its real assisted grant on same Tx before this call. This
 * module rechecks current session/member and canonical existing holder/leader
 * permission; unsupported companionship-only merge authority is refused.
 */
import type {Tx} from "@seats/db";
import type {Clock} from "@seats/shared";
import {confirmIdentityLink,wardToday} from "@seats/people";
import {authorizeCurrentPurpose} from "./current-purpose.ts";
export async function mergeCanonicalIdentityLink(tx:Tx,
 scope:{userId:string;sessionId:string;actorId:string;tenantId:string},linkId:string,subjectId:string,accountId:string,clock:Clock):Promise<void>{
 const current=await authorizeCurrentPurpose(tx,{userId:scope.userId,sessionId:scope.sessionId},
   {tenantId:scope.tenantId,purpose:"household-request"});
 if(!current.ok||current.actor.actorId!==scope.actorId)throw Error("Canonical identity merge not available.");
 const rows=await tx.query<{record_person_id:string;account_person_id:string;state:string}>(
   `SELECT record_person_id::text,account_person_id::text,state FROM identity_link
    WHERE tenant_id=$1::uuid AND link_id=$2::uuid FOR UPDATE`,[scope.tenantId,linkId]);
 const row=rows[0];
 if(rows.length!==1||!row||row.record_person_id!==subjectId||row.account_person_id!==accountId||row.state!=="subject-accepted"){
   throw Error("Canonical identity merge not available.");
 }
 const result=await confirmIdentityLink(tx,current.actor,clock,linkId,await wardToday(tx,scope.tenantId,clock.now()));
 if(!result.ok)throw Error("Canonical identity merge not available.");
 // Canonical helper preserves origin IDs/history and never copies consent.
 // Assisted session/grant/deferred-work initialization stays in D36's transaction.
}
