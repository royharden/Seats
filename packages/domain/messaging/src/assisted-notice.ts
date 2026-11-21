/** `assisted.notice` resolves current storage, never the old queued recipient/body. */
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { enqueueIntent, type IntentInput } from "./outbound.ts";
import type { MessagingAccess } from "./ingress-repository.ts";

export interface CurrentAssistedNotice {
  noticeId: string; subjectId: string; subjectRevision: number;
  recipientKind: "companionship" | "leader"; currentOwnerId: string | null;
}
export interface AssistedNoticeDelivery {
  /** Resolve real current steward/leader recipient policy; no direct assisted-person text.
   * The shared D35 outbox/assignment relation must be persisted atomically by linkIntent below.
   */
  prepare(tx: Tx, auth: AuthorizedContext, current: CurrentAssistedNotice):
    Promise<{ kind: "dependency_pending" } | { kind: "ready"; intents: IntentInput[] }>;
  linkIntent(tx: Tx, auth: AuthorizedContext, current: CurrentAssistedNotice, intentId: string): Promise<void>;
}
export async function processAssistedNotice(tx: Tx, auth: AuthorizedContext,
  input: { noticeId: string; subjectId: string }, access: MessagingAccess, delivery: AssistedNoticeDelivery, clock: Clock) {
  await access.require(tx,auth,"messaging.dispatch");
  const rows=await tx.query<{ subject_id:string; revision:number; owner_id:string|null; account_id:string|null;
    details:{status?:string;toKind?:string} }>(
    `SELECT s.subject_id::text,s.revision,s.owner_id::text,s.account_id::text,n.details
     FROM assisted_notice n JOIN assisted_subject s USING(tenant_id,subject_id)
     WHERE n.tenant_id=$1::uuid AND n.notice_id=$2 AND n.subject_id=$3::uuid FOR UPDATE OF n,s`,
    [auth.tenantId,input.noticeId,input.subjectId]);
  const row=rows[0];
  if (!row || row.details.status!=="queued" || row.account_id || !Number.isSafeInteger(row.revision)) return {outcome:"superseded",intentIds:[]};
  if (row.details.toKind!=="companionship" && row.details.toKind!=="leader") return {outcome:"subject_sms_forbidden",intentIds:[]};
  if (row.details.toKind==="companionship") {
    if (!row.owner_id) return {outcome:"superseded",intentIds:[]};
    const owner=await tx.query<{active:boolean}>(`SELECT details->>'numberStatus'='active' AS active
      FROM assisted_companionship WHERE tenant_id=$1::uuid AND companionship_id=$2::uuid FOR UPDATE`,[auth.tenantId,row.owner_id]);
    if (owner.length!==1 || !owner[0]!.active) return {outcome:"dependency_pending",intentIds:[]};
  }
  const current:CurrentAssistedNotice={noticeId:input.noticeId,subjectId:row.subject_id,subjectRevision:row.revision,
    recipientKind:row.details.toKind,currentOwnerId:row.owner_id};
  const prepared=await delivery.prepare(tx,auth,current);
  if (prepared.kind==="dependency_pending") return {outcome:"dependency_pending",intentIds:[]};
  const intentIds:string[]=[];
  for (const intent of prepared.intents) {
    if (intent.recipientPersonId===row.subject_id || intent.templateId!=="assisted_notice" || !intent.sourceOutboxId) {
      throw new Error("Assisted notice must bind actual lineage and steward, with zero subject SMS");
    }
    await access.require(tx,auth,"messaging.dispatch",intent.recipientPersonId);
    const result=await enqueueIntent(tx,auth,{...intent,
      logicalKey:`assisted:${input.noticeId}:${row.revision}:${intent.recipientPersonId}`},clock);
    await delivery.linkIntent(tx,auth,current,result.intentId);
    intentIds.push(result.intentId);
  }
  await access.require(tx,auth,"messaging.dispatch");
  // Intent creation is not a sent/acknowledged assisted notice. Preserve original delivery status.
  return {outcome:"intended",intentIds};
}
