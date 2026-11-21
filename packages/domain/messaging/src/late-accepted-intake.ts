/** D35 late receipt family, recorded in SAME Tx after actual winner/event/receipt.
 * No foundation committedVersion/outboxId fields are manufactured.
 */
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { createSqlIngressRepository,type MessagingAccess } from "./ingress-repository.ts";
export interface AcceptedLateTuple {
  actorId:string;inboundId:string;promptId:string;commandId:string;outboxId:string;commandDigest:string;
}
export function createLateAcceptedIntakeWriter(access:MessagingAccess,contactToken:(tenant:string,phone:string)=>string) {
  const ingress=createSqlIngressRepository(access,contactToken);
  return async function recordLateAcceptedIntake(tx:Tx,auth:AuthorizedContext,input:AcceptedLateTuple) {
    await access.require(tx,auth,"messaging.ingress");
    if(!/^[0-9a-f]{64}$/.test(input.commandDigest))throw new Error("Actual normalized command digest unavailable");
    const existing=await tx.query<{command_id:string;outbox_id:string;payload_digest:string;actor_id:string;prompt_id:string}>(
      `SELECT command_id::text,outbox_id::text,payload_digest,actor_id::text,prompt_id::text FROM messaging_accepted_intake
       WHERE tenant_id=$1::uuid AND inbound_id=$2::uuid AND receipt_family='late'`,[auth.tenantId,input.inboundId]);
    if(existing[0]) {
      const old=existing[0];
      if(old.command_id!==input.commandId || old.outbox_id!==input.outboxId || old.payload_digest!==input.commandDigest
        || old.actor_id!==input.actorId || old.prompt_id!==input.promptId)throw new Error("Accepted late identity conflict");
      return;
    }
    const original=await ingress.verifiedIngress(tx,auth,input.inboundId);
    const prompt=original?.contexts.length===1?original.contexts[0]:undefined;
    if(!original || original.senderPersonId!==input.actorId || original.classification!=="yes" || !prompt
      || prompt.kind!=="insertion_offer" || prompt.prompt_id!==input.promptId || !prompt.offer_binding) {
      throw new Error("Original unique own late YES unavailable");
    }
    const revision=Number(prompt.revision),binding=prompt.offer_binding;
    if(!/^[1-9]\d*$/.test(prompt.revision) || !Number.isSafeInteger(revision) || revision>2147483647
      || typeof binding.offerId!=="string" || ![binding.offerVersion,binding.inputVersion,binding.progressVersion]
        .every(n=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0))throw new Error("Late offered context/version mismatch");
    const smsIntake={inboundId:input.inboundId,promptId:prompt.prompt_id,promptRevision:revision,
      receiverId:original.receiverId,bodyDigest:original.bodyDigest,contactRevision:original.contactRevision,
      occurrenceId:prompt.occurrence_id,replyKind:"YES"};
    const rows=await tx.query<{created_at:string}>(
      `SELECT r.created_at::text FROM command_receipt r
       JOIN late_winner w ON w.tenant_id=r.tenant_id AND w.command_id=r.command_id
       JOIN late_offer l ON l.tenant_id=w.tenant_id AND l.offer_id=w.offer_id
       JOIN supply_offer d ON d.tenant_id=l.tenant_id AND d.offer_id=l.supply_offer_id
       JOIN domain_outbox b ON b.tenant_id=r.tenant_id AND b.command_id=r.command_id
       WHERE r.tenant_id=$1::uuid AND r.actor_id=$2::uuid AND r.command_id=$3::uuid AND b.outbox_id=$4::uuid
         AND r.payload_digest=$5 AND r.result->>'code'='committed' AND r.result->>'commandId'=r.command_id::text
         AND r.result->>'requestId'=w.request_id::text AND l.offer_id=$6::uuid AND d.driver_person_id=r.actor_id
         AND l.prompt_id=$7::uuid AND l.prompt_revision=$8 AND l.occurrence_id=$9::uuid
         AND l.version=$10 AND l.input_version=$11 AND l.progress_version=$12
         AND b.intent='late.insertion_accepted' AND b.payload->>'action'='late.accept'
         AND b.payload->>'commandDigest'=r.payload_digest AND b.payload->>'commandId'=r.command_id::text
         AND b.payload->>'actorId'=r.actor_id::text AND b.payload->>'offerId'=l.offer_id::text
         AND b.payload->>'promptId'=l.prompt_id::text AND b.payload->>'requestId'=w.request_id::text
         AND b.payload->>'direction'=w.direction AND b.payload->>'occurrenceId'=w.occurrence_id::text
         AND b.payload->>'assignmentId'=w.assignment_id::text
         AND b.payload->>'occurrenceRevision'=l.occurrence_revision::text
         AND b.payload->>'inputVersion'=l.input_version::text AND b.payload->>'progressVersion'=l.progress_version::text
         AND b.payload->'smsIntake'=$13::jsonb`,
      [auth.tenantId,original.senderPersonId,input.commandId,input.outboxId,input.commandDigest,binding.offerId,prompt.prompt_id,
        revision,prompt.occurrence_id,binding.offerVersion,binding.inputVersion,binding.progressVersion,JSON.stringify(smsIntake)]);
    if(rows.length!==1)throw new Error("Actual committed own late offer/receipt/event unavailable");
    await tx.query(`INSERT INTO messaging_accepted_intake
      (tenant_id,inbound_id,prompt_id,prompt_revision,command_id,outbox_id,actor_id,committed_version,committed_at,receipt_family,payload_digest)
      VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5::uuid,$6::uuid,$7::uuid,NULL,$8::timestamptz,'late',$9)`,
    [auth.tenantId,input.inboundId,prompt.prompt_id,revision,input.commandId,input.outboxId,original.senderPersonId,rows[0]!.created_at,input.commandDigest]);
    await tx.query("UPDATE messaging_ingress SET outcome='processed' WHERE tenant_id=$1::uuid AND inbound_id=$2::uuid",[auth.tenantId,input.inboundId]);
  };
}
