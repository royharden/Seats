import type { Tx } from "@seats/db";
import type { CalendarTimerDelivery, CalendarTimerOrigin, CalendarTimerWorker } from "./calendar-event-timers.ts";

type EventTopic = CalendarTimerOrigin["sourceTopic"];
type Timer = NonNullable<CalendarTimerOrigin["timer"]>;

/** Installed by the trusted root only. Re-read the canonical job and its revocation
 * under the held worker mutex on this Tx. Never construct a grant from delivery data. */
export interface CalendarJobGrant extends CalendarTimerDelivery {
  authorityRevision: string;
  validUntil: string;
  outboxId: string;
  occurrenceId: string;
  revision: number;
  sourceTopic: EventTopic;
}

export interface CalendarOriginSources {
  currentJob(tx: Tx, jobId: string): Promise<CalendarJobGrant | null>;
  /** Immutable dedicated job-to-timer relation, covered by the same authority lock. */
  dueJob?(tx: Tx, jobId: string): Promise<(Timer & { jobId: string }) | null>;
}

const eventTopics = new Set(["calendar.event_create", "calendar.event_revise", "calendar.event_cancel"]);
const clockIds = new Set(["rider_ask", "ordinary_close", "publish", "new_request_close", "driver_ask", "driver_offer_close"]);

export function createCalendarTimerOrigin(sources?: CalendarOriginSources): CalendarTimerWorker["currentOrigin"] {
  return async (tx, delivery) => {
    if (!sources) throw new Error("Canonical calendar job authority unavailable");
    const locks = await tx.query<{ locked: boolean }>("SELECT public.seats_lock_worker_authority() AS locked");
    if (locks.length !== 1 || locks[0]?.locked !== true) return null;

    const grant = structuredClone(await sources.currentJob(tx, delivery.jobId));
    if (!grant || grant.jobId !== delivery.jobId || grant.tenantId !== delivery.tenantId ||
        grant.topic !== delivery.topic || !grant.authorityRevision?.trim() || !grant.validUntil ||
        !eventTopics.has(grant.sourceTopic) || !Number.isSafeInteger(grant.revision) || grant.revision < 1) return null;

    const due = grant.topic === "calendar.timer_due";
    if (!due && (grant.jobId !== grant.outboxId || grant.topic !== grant.sourceTopic)) return null;
    if (due && grant.sourceTopic === "calendar.event_cancel") return null;

    // Use the authorized tenant only. Refuse a pre-existing foreign transaction scope.
    const scope = await tx.query<{ tenant: string }>(
      `SELECT set_config('seats.tenant_id',$1,true) AS tenant
       WHERE nullif(current_setting('seats.tenant_id',true),'') IS NULL
          OR current_setting('seats.tenant_id',true)=$1`, [grant.tenantId]);
    if (scope.length !== 1 || scope[0]?.tenant !== grant.tenantId) return null;

    const original = await tx.query<{ matched: boolean }>(
      `SELECT true AS matched FROM public.domain_outbox b
       WHERE b.tenant_id=$1::uuid AND b.outbox_id=$2::uuid AND b.intent=$3
         AND b.payload->>'kind'='one_off' AND b.payload->>'occurrenceId'=$4
         AND b.payload->>'occurrenceRevision'=$5 FOR SHARE OF b`,
      [grant.tenantId, grant.outboxId, grant.sourceTopic, grant.occurrenceId, String(grant.revision)]);
    if (original.length !== 1 || original[0]?.matched !== true) return null;

    let timer: Timer | null = null;
    if (due) {
      if (!sources.dueJob) throw new Error("Canonical calendar due-job source unavailable");
      const row = structuredClone(await sources.dueJob(tx, grant.jobId));
      if (!row || row.jobId !== grant.jobId || row.tenantId !== grant.tenantId ||
          row.outboxId !== grant.outboxId || row.occurrenceId !== grant.occurrenceId ||
          row.revision !== grant.revision || !clockIds.has(row.clockId)) return null;
      const exact = await tx.query<{ matched: boolean }>(
        `SELECT true AS matched FROM public.event_timer
         WHERE tenant_id=$1::uuid AND source_outbox_id=$2::uuid AND occurrence_id=$3::uuid
           AND revision=$4 AND clock_id=$5 AND due_at=$6::timestamptz AND expires_at=$7::timestamptz`,
        [row.tenantId, row.outboxId, row.occurrenceId, row.revision, row.clockId, row.dueAt, row.expiresAt]);
      if (exact.length !== 1 || exact[0]?.matched !== true) return null;
      timer = { tenantId: row.tenantId, outboxId: row.outboxId, occurrenceId: row.occurrenceId,
        revision: row.revision, clockId: row.clockId, dueAt: row.dueAt, expiresAt: row.expiresAt };
    }
    const lease = await tx.query<{ live: boolean }>(
      "SELECT isfinite($1::timestamptz) AND clock_timestamp() < $1::timestamptz AS live", [grant.validUntil]);
    if (lease.length !== 1 || lease[0]?.live !== true) return null;
    return { jobId: grant.jobId, topic: grant.topic, tenantId: grant.tenantId, outboxId: grant.outboxId,
      occurrenceId: grant.occurrenceId, revision: grant.revision, sourceTopic: grant.sourceTopic,
      authorityRevision: grant.authorityRevision, timer };
  };
}
