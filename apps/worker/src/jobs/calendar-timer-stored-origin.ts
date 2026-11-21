import type { Tx } from "@seats/db";
import type { CalendarJobGrant, CalendarOriginSources } from "./calendar-timer-origin.ts";

type DueJob = NonNullable<Awaited<ReturnType<NonNullable<CalendarOriginSources["dueJob"]>>>>;
type StoredOrigin = CalendarJobGrant & Pick<DueJob, "clockId" | "dueAt" | "expiresAt">;

/** Bind only from the dispatcher's private, selected attempt. The RPC checks the
 * actual login, holder, expiry and revocation while holding the 0009 mutex. */
export function storedCalendarOriginSources(job: string, grant: string, proof: string): CalendarOriginSources {
  async function lookup(tx: Tx, jobId: string) {
    if (jobId !== job || !/^[0-9a-f]{64}$/.test(proof)) return null;
    const rows = await tx.query<{ origin: StoredOrigin }>(
      "SELECT origin FROM public.seats_current_calendar_job($1::uuid,$2::uuid,$3::text) AS origin",
      [job, grant, proof]);
    const origin = rows[0]?.origin;
    return rows.length === 1 && origin?.jobId === job && origin.authorityRevision === grant ? origin : null;
  }
  return {
    async currentJob(tx, jobId) {
      const origin = await lookup(tx, jobId);
      if (!origin) return null;
      const {jobId: selected, tenantId, topic, authorityRevision, validUntil, outboxId, occurrenceId, revision, sourceTopic} = origin;
      return {jobId: selected, tenantId, topic, authorityRevision, validUntil, outboxId, occurrenceId, revision, sourceTopic};
    },
    async dueJob(tx, jobId) {
      const origin = await lookup(tx, jobId);
      if (origin?.topic !== "calendar.timer_due") return null;
      const {jobId: selected, tenantId, outboxId, occurrenceId, revision, clockId, dueAt, expiresAt} = origin;
      return {jobId: selected, tenantId, outboxId, occurrenceId, revision, clockId, dueAt, expiresAt};
    },
  };
}
