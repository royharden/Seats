import { isDeepStrictEqual } from "node:util";
import type { Tx } from "@seats/db";
import { parseOneOffEventDraft, previewOneOffEvent, type EventPreview } from "./one-off-event.ts";

export interface EventTimerSource { tenantId: string; outboxId: string }
type ClockId = EventPreview["clocks"][number]["id"];
export interface EventTimer extends EventTimerSource {
  occurrenceId: string; revision: number; clockId: ClockId; dueAt: string; expiresAt: string;
}
export interface EventTimerChange extends EventTimerSource {
  occurrenceId: string; revision: number; cancelled: boolean; timers: readonly EventTimer[];
}

type StoredTimerSource = {
  occurrence_id: string; current_revision: number; current_status: string; revision: number; status: string;
  intent: string; payload: Record<string,unknown>; draft: unknown; preview_digest: string; recorded_at: Date;
  receipt_tuple: unknown;
};

/** Worker first authorizes the exact durable outbox job. Storage lookups never accept a queued schedule. */
async function readCurrentChange(tx: Tx, source: EventTimerSource): Promise<EventTimerChange | null> {
  const { tenantId, outboxId } = source;
  const rows = await tx.query<StoredTimerSource>(
    `SELECT o.occurrence_id::text,o.revision AS current_revision,o.status AS current_status,
       h.revision,h.status,h.draft,h.preview_digest,h.recorded_at,b.intent,b.payload,r.result->'tuple' AS receipt_tuple
     FROM domain_outbox b
     JOIN occurrence o ON o.tenant_id=b.tenant_id AND o.occurrence_id::text=b.payload->>'occurrenceId'
     JOIN one_off_event_revision h ON h.tenant_id=o.tenant_id AND h.occurrence_id=o.occurrence_id
       AND h.revision::text=b.payload->>'occurrenceRevision'
     JOIN command_receipt r ON r.tenant_id=b.tenant_id AND r.command_id=b.command_id AND r.actor_id=h.recorded_by
       AND r.committed_version=h.revision AND r.result->>'kind'='one_off_event' AND r.result->>'family'='committed'
       AND r.result->>'occurrenceId'=o.occurrence_id::text AND r.result->>'committedVersion'=h.revision::text
       AND r.result->>'inputVersion'=b.payload->>'inputVersion'
     WHERE b.tenant_id=$1::uuid AND b.outbox_id=$2::uuid AND o.kind='one_off'
       AND b.payload->>'actorId'=h.recorded_by::text AND b.payload->>'kind'='one_off'
       AND b.created_at=h.recorded_at AND b.created_at=r.created_at
       AND b.tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid
     FOR SHARE OF o`, [tenantId,outboxId]);
  const row = rows[0];
  if (rows.length !== 1 || !row || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
      !Number.isSafeInteger(row.current_revision) || row.current_revision < row.revision) {
    throw new Error("Committed event timer source unavailable");
  }
  const cancelled = row.intent === "calendar.event_cancel";
  const action = row.revision === 1 ? "calendar.event_create" : "calendar.event_revise";
  if ((cancelled ? row.revision === 1 : row.intent !== action) ||
      row.payload.invalidatePreviousRevision !== (row.revision === 1 ? null : row.revision - 1) ||
      row.status !== (cancelled ? "cancelled" : "scheduled")) throw new Error("Invalid event timer revision");
  if (row.current_revision > row.revision) return null;
  if (row.current_status !== row.status) throw new Error("Inconsistent current event");
  const key = { tenantId, outboxId, occurrenceId:row.occurrence_id, revision:row.revision };
  if (cancelled) {
    if (Object.hasOwn(row.payload,"schedule") || row.receipt_tuple !== null) throw new Error("Unexpected cancelled schedule");
    return { ...key, cancelled, timers:[] };
  }
  const preview = previewOneOffEvent(parseOneOffEventDraft(row.draft),row.recorded_at.toISOString());
  if (preview.digest !== row.preview_digest || !isDeepStrictEqual(preview.tuple,row.payload.schedule) ||
      !isDeepStrictEqual(preview.tuple,row.receipt_tuple)) throw new Error("Event timer preview mismatch");
  return { ...key, cancelled, timers:preview.clocks.map(c => ({
    ...key, clockId:c.id, dueAt:c.at, expiresAt:preview.tuple.startsAt,
  })) };
}

async function databaseNow(tx: Tx): Promise<number> {
  const rows = await tx.query<{ now: Date }>("SELECT clock_timestamp() AS now");
  const time = rows[0]?.now?.getTime();
  if (rows.length !== 1 || time === undefined || !Number.isFinite(time)) throw new Error("Event timer clock unavailable");
  return time;
}

/** The worker ledger shares this Tx. Retire pending older revisions (all through current on cancel),
 * insert only absent future keys (tenant, occurrence, revision, clockId), verify source and dueAt on
 * conflict, and retain already-materialized current keys even when omitted on delayed replay. */
export async function consumeEventTimerChange(tx: Tx, source: EventTimerSource,
  reconcile: (tx: Tx, change: EventTimerChange) => Promise<void>) {
  const change = await readCurrentChange(tx,source);
  if (!change) return "superseded";
  const now = await databaseNow(tx);
  await reconcile(tx,{ ...change, timers:change.timers.filter(t => Date.parse(t.dueAt) > now) });
  return "reconciled";
}

/** Only a calendar deadline becomes due. The worker reserves its exact logical key once
 * in this transaction. Ride-leg state, validated publication and recipient effects have separate owners. */
export async function consumeDueEventTimer(tx: Tx, timer: EventTimer,
  reserveOnce: (tx: Tx, current: EventTimer) => Promise<"reserved" | "already_reserved">) {
  const requested = { ...timer };
  const change = await readCurrentChange(tx,requested);
  if (!change || change.cancelled) return "superseded";
  const current = change.timers.find(t => t.clockId === requested.clockId);
  if (!current || !isDeepStrictEqual(current,requested)) throw new Error("Event timer job does not match committed clock");
  const now = await databaseNow(tx);
  if (now < Date.parse(current.dueAt)) return "early";
  if (now >= Date.parse(current.expiresAt)) return "expired";
  return reserveOnce(tx,current);
}
