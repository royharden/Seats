import { isDeepStrictEqual } from "node:util";
import type { Tx } from "@seats/db";
import {
  consumeDueEventTimer, consumeEventTimerChange, type EventTimer,
} from "../../../../packages/domain/calendar/src/committed-event-timers.ts";

type EventTopic = "calendar.event_create" | "calendar.event_revise" | "calendar.event_cancel";
export interface CalendarTimerDelivery {
  jobId: string;
  tenantId: string;
  topic: EventTopic | "calendar.timer_due";
}

/** Returned only by the worker's transaction-bound authority for this queue job.
 * The queue delivery itself cannot supply the origin, clock key or authorization revision. */
export interface CalendarTimerOrigin extends CalendarTimerDelivery {
  authorityRevision: string;
  outboxId: string;
  sourceTopic: EventTopic;
  occurrenceId: string;
  revision: number;
  timer: EventTimer | null;
}

export interface CalendarTimerWorker {
  /** The trusted host owns BEGIN/COMMIT/ROLLBACK. Resolve only after confirmed COMMIT. */
  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Lock and recheck the live job authority, deriving the tenant context from its stored origin.
   * Preserve the authority lock through commit; return null for missing, expired or revoked work. */
  currentOrigin(tx: Tx, delivery: Readonly<CalendarTimerDelivery>): Promise<CalendarTimerOrigin | null>;
  acknowledge(delivery: Readonly<CalendarTimerDelivery>): Promise<void>;
}

const topics = new Set<EventTopic>(["calendar.event_create","calendar.event_revise","calendar.event_cancel"]);
const uuid = (v: unknown): v is string => typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
function unavailable(): never { throw new Error("Current calendar timer job unavailable"); }

export async function runCalendarEventTimerJob(worker: CalendarTimerWorker, delivery: CalendarTimerDelivery) {
  const job = Object.freeze({jobId:delivery.jobId, tenantId:delivery.tenantId, topic:delivery.topic});
  if (!uuid(job.jobId) || !uuid(job.tenantId) || (job.topic !== "calendar.timer_due" && !topics.has(job.topic))) unavailable();
  const outcome = await worker.transaction(async tx => {
    const selected = await worker.currentOrigin(tx, job);
    if (!selected) unavailable();
    const origin = structuredClone(selected);
    if (origin.jobId !== job.jobId || origin.topic !== job.topic || origin.tenantId !== job.tenantId ||
        typeof origin.authorityRevision !== "string" || !origin.authorityRevision.trim() ||
        !topics.has(origin.sourceTopic) || !uuid(origin.outboxId) || !uuid(origin.occurrenceId) ||
        !Number.isSafeInteger(origin.revision) || origin.revision < 1) unavailable();

    if (job.topic === "calendar.timer_due") {
      const timer = origin.timer;
      if (!timer || origin.sourceTopic === "calendar.event_cancel" || timer.tenantId !== job.tenantId ||
          timer.outboxId !== origin.outboxId || timer.occurrenceId !== origin.occurrenceId ||
          timer.revision !== origin.revision) unavailable();
    } else if (origin.outboxId !== job.jobId || origin.sourceTopic !== job.topic || origin.timer !== null) unavailable();

    // The same occurrence can receive all three event topics. Match the exact source and revision.
    const source = await tx.query<{ matches: boolean }>(
      `SELECT true AS matches FROM public.domain_outbox b
       WHERE b.tenant_id=$1::uuid AND b.outbox_id=$2::uuid AND b.intent=$3
         AND b.payload->>'kind'='one_off' AND b.payload->>'occurrenceId'=$4
         AND b.payload->>'occurrenceRevision'=$5 AND b.tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid`,
      [origin.tenantId, origin.outboxId, origin.sourceTopic, origin.occurrenceId, String(origin.revision)]);
    if (source.length !== 1 || source[0]?.matches !== true) unavailable();

    async function recheck(actual: Tx) {
      if (actual !== tx || !isDeepStrictEqual(origin, await worker.currentOrigin(tx,job))) unavailable();
    }
    let result;
    if (origin.timer) {
      result = await consumeDueEventTimer(tx, origin.timer, async (actual,t) => {
        await recheck(actual);
        const rows = await actual.query<{ outcome: unknown }>(
          `SELECT public.seats_event_timer_reserve($1::uuid,$2::uuid,$3::uuid,$4::integer,$5::text,$6::timestamptz,$7::timestamptz) AS outcome`,
          [t.tenantId,t.outboxId,t.occurrenceId,t.revision,t.clockId,t.dueAt,t.expiresAt]);
        const status = rows[0]?.outcome;
        if (rows.length !== 1 || (status !== "reserved" && status !== "already_reserved")) unavailable();
        return status;
      });
      if (result === "early") throw new Error("Calendar timer is not yet due; retain for retry");
    } else {
      result = await consumeEventTimerChange(tx,{tenantId:origin.tenantId,outboxId:origin.outboxId},async (actual,change) => {
        await recheck(actual);
        // The void RPC reconstructs the clock set. A completed invocation yields exactly one marker.
        const rows = await actual.query<{ reconciled: boolean }>(
          `SELECT true AS reconciled FROM public.seats_event_timer_reconcile($1::uuid,$2::uuid,$3::uuid,$4::integer)`,
          [change.tenantId,change.outboxId,change.occurrenceId,change.revision]);
        if (rows.length !== 1 || rows[0]?.reconciled !== true) unavailable();
      });
    }
    await recheck(tx);
    return result;
  });
  await worker.acknowledge(job);
  return outcome;
}
