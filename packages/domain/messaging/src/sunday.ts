/**
 * WP-06 durable Sunday work, contract 03. The ledger and message intents share the caller's Tx:
 * failures roll back both, duplicate ticks lock/skip the same row, and no provider runs in that Tx.
 * PROVISIONAL PORTS: calendar/publication/audience owners supply locked current facts and domain
 * actions. A missing dependency remains pending, never a fabricated publication or sent message.
 * Proposed SQL is not an installed migration; no real database execution is claimed here.
 */
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock } from "@seats/shared";
import { buildLadder, type Ladder, type Meeting } from "../../../sms/src/ladder.ts";
import { enqueueIntent, WORKER_CAPABILITY, type IntentInput } from "./outbound.ts";

export interface SundaySnapshot {
  /** Required by readiness bootstrap; optional only for the frozen legacy source controls. */
  kind?: "sunday" | "one_off";
  tenantId: string;
  occurrenceId: string;
  revision: number;
  meeting: Meeting;
  cancelled: boolean;
  published: boolean;
  recapUseful: boolean;
}

export interface SundaySource {
  /** Must lock the real occurrence and publication state in this Tx, with tenant/current authority. */
  lockCurrent(tx: Tx, authorized: AuthorizedContext, occurrenceId: string): Promise<SundaySnapshot | null>;
}

export type SundayEffect =
  | { kind: "dependency_pending" }
  | { kind: "ready"; intents: IntentInput[] };

export interface SundayActionPort {
  /**
   * Named provisional domain port. Execute actual current audience/shortage/publication/leader work
   * in this Tx or return dependency_pending. No provider call and no inferred consent/driver YES.
   * ready with [] means actual non-SMS domain work was committed, not a generic no-op success.
   */
  prepare(tx: Tx, authorized: AuthorizedContext, snapshot: SundaySnapshot, actionKey: string, now: Date): Promise<SundayEffect>;
  /** Commit the owned leader escalation for missed publication, or leave dependency work pending. */
  escalateExpiredPublication?(tx: Tx, authorized: AuthorizedContext, snapshot: SundaySnapshot, now: Date): Promise<boolean>;
}

function check(authorized: AuthorizedContext, snapshot: SundaySnapshot | null, occurrenceId: string): asserts snapshot is SundaySnapshot {
  if (!authorized.capabilities.includes(WORKER_CAPABILITY)) throw new Error("Sunday tick needs messaging worker capability");
  if (!snapshot || snapshot.tenantId !== authorized.tenantId || snapshot.occurrenceId !== occurrenceId) throw new Error("Sunday occurrence unavailable");
  if (snapshot.kind === "one_off") throw new Error("One-off events cannot use the Sunday ladder");
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1) throw new Error("Invalid Sunday revision");
}

const CONFIRMATION_ACTIONS = new Set([
  "friday_driver_ask", "saturday_driver_reminder", "saturday_rider_ask", "saturday_chase", "saturday_rider_reminder",
]);

export function sundayDisposition(key: string, snapshot: SundaySnapshot, ladder: Ladder, now: Date): "ready" | "superseded" | "expired" {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid tick clock");
  if (snapshot.cancelled) return "superseded";
  if (key === "friday_driver_ask" && snapshot.published) return "superseded";
  if (CONFIRMATION_ACTIONS.has(key) && now.getTime() >= Date.parse(ladder.boundaries.ordinaryClosesAt)) return "superseded";
  if (key === "saturday_publish" && now.getTime() >= Date.parse(ladder.boundaries.fullSolveClosesAt)) return "expired";
  if (key === "sunday_recap" && (!snapshot.recapUseful || now.getTime() >= Date.parse(ladder.meetingAt))) return "expired";
  return "ready";
}

/** Called in the actual occurrence-change transaction, replacing obsolete revision work atomically. */
export async function materializeSunday(tx: Tx, authorized: AuthorizedContext, occurrenceId: string, source: SundaySource, clock: Clock): Promise<number> {
  if (!authorized.capabilities.includes(WORKER_CAPABILITY)) throw new Error("Sunday tick needs messaging worker capability");
  const snapshot = await source.lockCurrent(tx, authorized, occurrenceId);
  check(authorized, snapshot, occurrenceId);
  const at = clock.now().toISOString();
  await tx.query(
    `UPDATE messaging_sunday_action SET state = 'superseded', updated_at = $4::timestamptz
     WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND occurrence_revision <> $3 AND state = 'pending'`,
    [authorized.tenantId, occurrenceId, snapshot.revision, at],
  );
  if (snapshot.cancelled) {
    await tx.query(
      `UPDATE messaging_sunday_action SET state = 'superseded', updated_at = $3::timestamptz
       WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND state = 'pending'`,
      [authorized.tenantId, occurrenceId, at],
    );
    return 0;
  }
  let created = 0;
  for (const action of buildLadder(snapshot.meeting).actions) {
    const rows = await tx.query(
      `INSERT INTO messaging_sunday_action
       (tenant_id, occurrence_id, occurrence_revision, action_key, due_at, local_rule, timezone, state, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::timestamptz, $6, $7, 'pending', $8::timestamptz)
       ON CONFLICT DO NOTHING RETURNING action_key`,
      [authorized.tenantId, occurrenceId, snapshot.revision, action.key, action.dueAt, action.local, snapshot.meeting.timeZone, at],
    );
    created += rows.length;
  }
  return created;
}

/** One bounded occurrence tick. The worker/reconciler may retry after downtime without re-sending. */
export async function tickSunday(tx: Tx, authorized: AuthorizedContext, occurrenceId: string, source: SundaySource, actions: SundayActionPort, clock: Clock) {
  if (!authorized.capabilities.includes(WORKER_CAPABILITY)) throw new Error("Sunday tick needs messaging worker capability");
  const snapshot = await source.lockCurrent(tx, authorized, occurrenceId);
  check(authorized, snapshot, occurrenceId);
  // Read clock AFTER the source lock; waiting for a lock cannot backdate cutoff decisions.
  const now = clock.now();
  const at = now.toISOString();
  const ladder = buildLadder(snapshot.meeting);
  const rows = await tx.query<{ occurrence_revision: number; action_key: string }>(
    `SELECT occurrence_revision, action_key FROM messaging_sunday_action
     WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND schedule_kind='sunday' AND state = 'pending' AND due_at <= $3::timestamptz
     ORDER BY due_at, action_key FOR UPDATE SKIP LOCKED`,
    [authorized.tenantId, occurrenceId, at],
  );
  const results: { actionKey: string; outcome: "completed" | "superseded" | "expired" | "dependency_pending"; intentIds: string[] }[] = [];
  for (const row of rows) {
    if (!ladder.actions.some((action) => action.key === row.action_key)) throw new Error("Unknown Sunday action");
    const disposition = row.occurrence_revision !== snapshot.revision ? "superseded" : sundayDisposition(row.action_key, snapshot, ladder, now);
    const intentIds: string[] = [];
    const state: "completed" | "superseded" | "expired" = disposition === "ready" ? "completed" : disposition;
    if (disposition === "expired" && row.action_key === "saturday_publish"
      && !await actions.escalateExpiredPublication?.(tx, authorized, snapshot, now)) {
      results.push({ actionKey: row.action_key, outcome: "dependency_pending", intentIds });
      continue;
    }
    if (disposition === "ready") {
      const prepared = await actions.prepare(tx, authorized, snapshot, row.action_key, now);
      if (prepared.kind === "dependency_pending") {
        results.push({ actionKey: row.action_key, outcome: "dependency_pending", intentIds });
        continue;
      }
      for (const intent of prepared.intents) {
        if (intent.occurrenceId !== occurrenceId || !intent.revisionPins || intent.revisionPins.occurrence !== snapshot.revision) {
          throw new Error("Sunday intent must bind the locked occurrence revision");
        }
        // Stable action/recipient key is not chosen by a retrying handler.
        const result = await enqueueIntent(tx, authorized, {
          ...intent,
          logicalKey: `sunday:${occurrenceId}:${snapshot.revision}:${row.action_key}:${intent.recipientPersonId}:${intent.purpose}`,
        }, { now: () => now });
        intentIds.push(result.intentId);
      }
    }
    await tx.query(
      `UPDATE messaging_sunday_action SET state = $5, updated_at = $6::timestamptz
       WHERE tenant_id = $1::uuid AND occurrence_id = $2::uuid AND occurrence_revision = $3 AND action_key = $4 AND state = 'pending'`,
      [authorized.tenantId, occurrenceId, row.occurrence_revision, row.action_key, state, at],
    );
    results.push({ actionKey: row.action_key, outcome: state, intentIds });
  }
  return results;
}
