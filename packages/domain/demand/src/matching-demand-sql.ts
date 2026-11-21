import type { Tx } from "@seats/db";
import { scheduleClocks } from "../../calendar/src/clocks.ts";
import type { SundayMatchScope, PlaceRef } from "./matching-demand-contract.ts";
import type { ConfirmedDemandPorts, DemandSnapshotGrant } from "./matching-demand.ts";

/** One boundary for the stored integer and the matching contract's decimal token. */
export function storedInputVersion(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("invalid stored input version");
  return String(value);
}

/** Server-only dependencies: membership/context alone are NOT session or role authority.
 * The host must resolve a current authenticated service/seat grant in this same Tx.
 * Full facts, geocoding provenance, speaker designation and standing review are still
 * owning-package adapters; this module neither defaults nor invents those facts.
 */
export interface DemandSqlDependencies {
  currentAuthority(scope: SundayMatchScope, tx: Tx): Promise<{ actorId: string; revision: string } | null>;
  riderFacts: ConfirmedDemandPorts["riderFacts"];
  placeForBookedSnapshot(grant: DemandSnapshotGrant, tx: Tx, snapshot: {
    snapshotId: string; personId: string; addressLine: string; source: "profile" | "entered"; sourceRevision: number | null;
  }): Promise<{ available: true; place: PlaceRef | null } | { available: false }>;
  speakerFlag: ConfirmedDemandPorts["speakerFlag"];
  standingReview: NonNullable<ConfirmedDemandPorts["standingReview"]>;
}

export function createSqlConfirmedDemandPorts(deps: DemandSqlDependencies): ConfirmedDemandPorts {
  return {
    async currentSnapshot(scope, tx) {
      const authority = await deps.currentAuthority(scope, tx);
      if (!authority?.actorId || !authority.revision) return null;
      const rows = await tx.query<{
        input_version: number; revision: number; local_date: string; start_local: string;
        status: DemandSnapshotGrant["status"]; fresh_answers_from: Date | null; timezone: string;
        kind?: "sunday" | "one_off"; event_timezone?: string | null; publish_at?: Date | null; preview_digest?: string | null;
      }>(
        `SELECT o.input_version, o.revision, o.local_date::text,
                to_char(o.start_local,'HH24:MI') AS start_local, o.status, o.fresh_answers_from, t.timezone,
                o.kind
         FROM occurrence o JOIN tenant t ON t.tenant_id=o.tenant_id
         JOIN membership m ON m.tenant_id=o.tenant_id AND m.person_id=$3::uuid
         WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid
           AND o.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
           AND m.person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid`,
        [scope.tenantId, scope.occurrenceId, authority.actorId],
      );
      if (rows.length !== 1) return null;
      const row = rows[0]!;
      if (row.kind !== "sunday" && row.kind !== "one_off") return null;
      // Ordinary Sunday reads use numbered occurrence storage only. Unpromoted
      // event metadata must not break every Sunday via an unconditional JOIN.
      // One-off events still require their own explicit stored metadata; absence
      // or SQL failure can never select Sunday clocks as a fallback.
      const events = row.kind === "one_off" ? await tx.query<{
        event_timezone: string | null; publish_at: Date | null; preview_digest: string | null;
      }>(`SELECT e.timezone AS event_timezone,e.publish_at,e.preview_digest FROM one_off_event e
         WHERE e.tenant_id=$1::uuid AND e.occurrence_id=$2::uuid`, [scope.tenantId, scope.occurrenceId]) : null;
      if (events !== null && events.length !== 1) return null;
      const event = events?.[0];
      const inputVersion = storedInputVersion(row.input_version);
      const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(row.local_date);
      const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(row.start_local);
      if (!date || !time || !Number.isSafeInteger(row.revision) || row.revision < 1) return null;
      const fresh = row.fresh_answers_from === null ? null : new Date(row.fresh_answers_from);
      if (fresh !== null && !Number.isFinite(fresh.getTime())) return null;
      const timezone=row.kind==="one_off"?event?.event_timezone:row.timezone;
      if(!timezone)return null;
      const cutoff=row.kind==="one_off"?new Date(event?.publish_at??NaN):new Date(scheduleClocks({meeting:{year:Number(date[1]),month:Number(date[2]),day:Number(date[3]),
        hour:Number(time[1]),minute:Number(time[2])},timeZone:timezone,nowUtc:"1970-01-01T00:00:00Z"}).find(c=>c.id==="resolve_cutoff")!.utc);
      if(!Number.isFinite(cutoff.getTime())||(row.kind==="one_off"&&!event?.preview_digest))return null;
      // Re-read comparison in the producer detects clock/revision/freshness AND
      // current authority changes, even if a writer forgot to bump input_version.
      return { allowed: true, scope: { tenantId: scope.tenantId, occurrenceId: scope.occurrenceId, inputVersion },
        authorityRevision: JSON.stringify([authority.actorId, authority.revision, row.revision, row.local_date,
          row.start_local, timezone, row.status, fresh?.toISOString() ?? null,row.kind,event?.preview_digest??null,cutoff.toISOString()]),
        occurrenceRevision: row.revision, status: row.status, localDate: row.local_date,
        freshAnswersFrom: fresh, resolveCutoff: cutoff };
    },
    riderFacts: deps.riderFacts,
    async bookedPlace(grant, tx, snapshotId) {
      const rows = await tx.query<{ snapshot_id: string; person_id: string; address_line: string;
        source: "profile" | "entered"; source_revision: number | null }>(
        `SELECT snapshot_id::text, person_id::text, address_line, source, source_revision
         FROM pickup_snapshot WHERE tenant_id=$1::uuid AND snapshot_id=$2::uuid`, [grant.scope.tenantId, snapshotId]);
      const row = rows[0];
      if (rows.length !== 1 || !row?.address_line) return { available: false };
      return deps.placeForBookedSnapshot(grant, tx, { snapshotId: row.snapshot_id, personId: row.person_id,
        addressLine: row.address_line, source: row.source, sourceRevision: row.source_revision });
    },
    speakerFlag: deps.speakerFlag,
    standingReview: deps.standingReview,
  };
}
