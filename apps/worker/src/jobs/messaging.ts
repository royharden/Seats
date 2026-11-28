/** Executable worker composition; shared main/queue registration remains owned by the integration step.
 * Every job requires real persisted purpose/lease checks. This is not scheduler installation.
 */
import { setTransactionContext, withTransaction, type Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import type { Pool } from "pg";
import { dispatchDue, reconcileUncertain, recoverExpiredSubmitting, recordProviderEvent,
  type DeliverySafety, type MessageRevisionSource } from "../../../../packages/domain/messaging/src/outbound.ts";
import type { PublicationDispatchScope } from "../../../../packages/domain/messaging/src/outbound.ts";
import { tickEventReminders, type EventReminderSource, type EventReminderAction } from "../../../../packages/domain/messaging/src/event-reminders.ts";
import { createSqlIngressRepository, type MessagingAccess } from "../../../../packages/domain/messaging/src/ingress-repository.ts";
import type { RecipientSource, SmsProvider } from "../../../../packages/domain/messaging/src/support.ts";
import { assertVerifiedCallback,type VerifiedCallback,type VerifiedInbound } from "../../../../packages/sms/src/synthetic-vendor.ts";
import { processAssistedNotice, type AssistedNoticeDelivery } from "../../../../packages/domain/messaging/src/assisted-notice.ts";

export interface MessagingRuntime {
  publication?: PublicationDispatchScope;
  pool: Pool; authorized: AuthorizedContext; clock: Clock; access: MessagingAccess;
  safety: DeliverySafety; recipients: RecipientSource; revisions: MessageRevisionSource; provider: SmsProvider;
  events: { source: EventReminderSource; action: EventReminderAction };
  assisted: AssistedNoticeDelivery;
}
export function createMessagingJobs(runtime: MessagingRuntime) {
  const {pool,authorized:auth,clock,access,safety}=runtime;
  const transaction=<T>(purpose: Parameters<MessagingAccess["require"]>[2],run:(tx:Tx)=>Promise<T>) =>
    withTransaction(pool,async tx=>{ await setTransactionContext(tx,auth); await access.require(tx,auth,purpose); return run(tx); });
  const ingress=createSqlIngressRepository(access,safety.contactToken);
  return {
    "messaging.dispatch": () => dispatchDue(pool,auth,clock,runtime.provider,safety,runtime.recipients,runtime.revisions,access,runtime.publication),
    "messaging.ingress": (input: VerifiedInbound) => transaction("messaging.ingress",tx=>ingress.receive(tx,auth,input)),
    "messaging.callback": (event: VerifiedCallback) => transaction("messaging.callback",async tx=>{
      assertVerifiedCallback(event);
      const receivers=await tx.query("SELECT receiver_id FROM seats_lock_messaging_receiver($1::uuid,$2)",[auth.tenantId,event.receiverKey]);
      if(receivers.length!==1)throw new Error("Receiving callback endpoint unavailable");
      return recordProviderEvent(tx,auth,{eventId:event.eventId,sid:event.sid,status:event.status,providerTime:new Date(event.providerTime)},clock);
    }),
    async "messaging.reconcile"() {
      const recovered=await transaction("messaging.reconcile",tx=>recoverExpiredSubmitting(tx,auth,access));
      const reconciled=await reconcileUncertain(pool,auth,clock,runtime.provider,access);
      return {recovered,reconciled};
    },
    "messaging.event-reminders": (occurrenceId:string) => transaction("messaging.schedule",tx=>
      tickEventReminders(tx,auth,occurrenceId,runtime.events.source,runtime.events.action,access,clock)),
    "assisted.notice": (input:{noticeId:string;subjectId:string}) => transaction("messaging.dispatch",tx=>
      processAssistedNotice(tx,auth,input,access,runtime.assisted,clock)),
  };
}
