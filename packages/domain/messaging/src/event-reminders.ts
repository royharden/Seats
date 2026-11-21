/** Explicit one-off reminders over the same durable work ledger. No weekday ladder/backfill.
 * Calendar owns the event; caller must supply its locked current row in this transaction.
 */
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { enqueueIntent, type IntentInput } from "./outbound.ts";
import type { MessagingAccess } from "./ingress-repository.ts";

export interface EventSnapshot {
  tenantId: string; occurrenceId: string; revision: number; kind: "one_off";
  timezone: string; startsAt: string; cancelled: boolean;
}
export interface EventReminder {
  key: string; dueAt: string; expiresAt: string;
}
export interface EventReminderSource {
  /** Locks canonical event + revision, never a copied messaging event table. */
  lockCurrent(tx: Tx, authorized: AuthorizedContext, occurrenceId: string): Promise<EventSnapshot | null>;
}
export interface EventReminderAction {
  prepare(tx: Tx, authorized: AuthorizedContext, snapshot: EventSnapshot, key: string, now: Date):
    Promise<{ kind: "dependency_pending" } | { kind: "ready"; intents: IntentInput[] }>;
}
function validate(snapshot: EventSnapshot | null, auth: AuthorizedContext, id: string): asserts snapshot is EventSnapshot {
  if (!snapshot || snapshot.kind !== "one_off" || snapshot.tenantId !== auth.tenantId || snapshot.occurrenceId !== id
    || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 || !Number.isFinite(Date.parse(snapshot.startsAt))) {
    throw new Error("Current one-off event unavailable");
  }
  new Intl.DateTimeFormat("en", { timeZone: snapshot.timezone });
}

/** Only explicit FUTURE reminders, selected by the leader's event workflow. Publication is immediate
 * through the real publication command and is never invented as a late scheduled Sunday action.
 */
export async function materializeEventReminders(tx: Tx, auth: AuthorizedContext, occurrenceId: string,
  reminders: readonly EventReminder[], source: EventReminderSource, access: MessagingAccess, clock: Clock) {
  await access.require(tx,auth,"messaging.schedule");
  const snapshot = await source.lockCurrent(tx,auth,occurrenceId);
  validate(snapshot,auth,occurrenceId);
  const now = clock.now();
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid event clock");
  const keys = new Set<string>();
  for (const r of reminders) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(r.key) || keys.has(r.key)) throw new Error("Invalid/duplicate explicit reminder key");
    keys.add(r.key);
    const due = Date.parse(r.dueAt), expiry = Date.parse(r.expiresAt);
    if (!Number.isFinite(due) || !Number.isFinite(expiry) || due <= now.getTime() || expiry <= due
      || expiry > Date.parse(snapshot.startsAt)) throw new Error("Reminder must be future, expiring by event start");
  }
  await tx.query(`UPDATE messaging_sunday_action SET state='superseded',updated_at=clock_timestamp()
    WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND state='pending'
      AND (occurrence_revision<>$3 OR $4 OR schedule_kind<>'one_off')`,
  [auth.tenantId,occurrenceId,snapshot.revision,snapshot.cancelled]);
  if (snapshot.cancelled) return 0;
  let created = 0;
  for (const r of reminders) {
    const rows = await tx.query(`INSERT INTO messaging_sunday_action
      (tenant_id,occurrence_id,occurrence_revision,action_key,due_at,local_rule,timezone,state,updated_at,schedule_kind,expires_at)
      VALUES($1::uuid,$2::uuid,$3,$4,$5::timestamptz,'explicit event reminder',$6,'pending',clock_timestamp(),'one_off',$7::timestamptz)
      ON CONFLICT DO NOTHING RETURNING action_key`,
    [auth.tenantId,occurrenceId,snapshot.revision,`event:${r.key}`,r.dueAt,snapshot.timezone,r.expiresAt]);
    created += rows.length;
  }
  return created;
}

export async function tickEventReminders(tx: Tx, auth: AuthorizedContext, occurrenceId: string,
  source: EventReminderSource, action: EventReminderAction, access: MessagingAccess, clock: Clock) {
  await access.require(tx,auth,"messaging.schedule");
  const snapshot = await source.lockCurrent(tx,auth,occurrenceId);
  validate(snapshot,auth,occurrenceId);
  const rows = await tx.query<{ action_key: string; occurrence_revision: number; expires_at: string }>(
    `SELECT action_key,occurrence_revision,expires_at::text FROM messaging_sunday_action
     WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND schedule_kind='one_off' AND state='pending'
       AND due_at<=clock_timestamp() ORDER BY due_at,action_key FOR UPDATE SKIP LOCKED`,[auth.tenantId,occurrenceId]);
  const results: { key: string; outcome: string; intentIds: string[] }[] = [];
  for (const row of rows) {
    const now = clock.now(); // after all locks and after previous rows' awaits
    if (!Number.isFinite(now.getTime()) || !Number.isFinite(Date.parse(row.expires_at))) throw new Error("Invalid event reminder clock/expiry");
    let outcome = snapshot.cancelled || row.occurrence_revision !== snapshot.revision ? "superseded"
      : now.getTime() >= Math.min(Date.parse(row.expires_at),Date.parse(snapshot.startsAt)) ? "expired" : "completed";
    const ids: string[] = [];
    if (outcome === "completed") {
      const prepared = await action.prepare(tx,auth,snapshot,row.action_key,now);
      if (prepared.kind === "dependency_pending") outcome = "dependency_pending";
      else if (clock.now().getTime() >= Math.min(Date.parse(row.expires_at),Date.parse(snapshot.startsAt))) outcome = "expired";
      else for (const intent of prepared.intents) {
        if (intent.occurrenceId !== occurrenceId || intent.revisionPins?.occurrence !== snapshot.revision
          || intent.deliveryClass !== "routine" || !intent.expiresAt || intent.expiresAt.getTime() > Date.parse(row.expires_at)) {
          throw new Error("Event reminder must bind current event and explicit expiry");
        }
        const result = await enqueueIntent(tx,auth,{ ...intent,
          logicalKey: `event:${occurrenceId}:${snapshot.revision}:${row.action_key}:${intent.recipientPersonId}:${intent.purpose}` },clock);
        ids.push(result.intentId);
      }
    }
    if (outcome !== "dependency_pending") await tx.query(`UPDATE messaging_sunday_action SET state=$5,updated_at=clock_timestamp()
      WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND occurrence_revision=$3 AND action_key=$4 AND state='pending'`,
    [auth.tenantId,occurrenceId,row.occurrence_revision,row.action_key,outcome]);
    results.push({key:row.action_key,outcome,intentIds:ids});
  }
  return results;
}
