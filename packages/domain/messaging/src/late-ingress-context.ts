/** D35 pre-RLS context bootstrap from an actual server-held ingress lease. Requested scope is
 * compared, never used as authority. The late current validator still owns command permission.
 */
import type { Tx } from "@seats/db";
import { requireWorkerLease,type WorkerLease,type WorkerAuthoritySynchronization } from "./worker-lease.ts";
interface LateSql {
  query<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]):Promise<{rows:T[]}>;
}
export function createLateIngressContext(input:WorkerLease,synchronize:WorkerAuthoritySynchronization) {
  const lease=Object.freeze({...input,permittedPersonIds:Object.freeze([...input.permittedPersonIds])});
  return {async establish(db:LateSql,requested:{tenantId:string;occurrenceId:string},inboundId:string) {
    if(lease.purpose!=="messaging.ingress" || lease.tenantId!==requested.tenantId || lease.occurrenceId!==requested.occurrenceId)return null;
    const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]) {
      return (await db.query<T>(sql,params)).rows;
    }};
    await requireWorkerLease(tx,lease,synchronize); // canonical sync BEFORE actual lease/fact locks
    await tx.query("SELECT set_config('seats.tenant_id',$1,true)",[lease.tenantId]);
    const rows=await tx.query<{sender_person_id:string;receiver_id:string;receiver_key:string}>(
      `SELECT i.sender_person_id::text,i.receiver_id::text,r.receiver_key FROM messaging_ingress i
       JOIN messaging_receiver r USING(tenant_id,receiver_id)
       WHERE i.tenant_id=$1::uuid AND i.inbound_id=$2::uuid AND r.enabled
         AND i.adapter_kind='synthetic-hmac-v1' AND i.classification='yes' AND i.outcome IN ('pending','processed')`,
      [lease.tenantId,inboundId]);
    const row=rows[0];if(rows.length!==1||!row?.sender_person_id)return null;
    const receiver=await tx.query<{receiver_id:string}>("SELECT receiver_id::text FROM seats_lock_messaging_receiver($1::uuid,$2)",[lease.tenantId,row.receiver_key]);
    if(receiver.length!==1||receiver[0]!.receiver_id!==row.receiver_id)return null;
    await requireWorkerLease(tx,lease,synchronize,row.sender_person_id); // recheck after actual receiving lock wait
    return {tenantId:lease.tenantId,actorId:row.sender_person_id,receiverId:row.receiver_id};
  }};
}
