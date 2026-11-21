/** Stored policy/configuration/recorded matrix composition. No network under locks.
 * Relationships and notified commitments are current server ports, never row JSON
 * or default empty arrays. Foundation installs reviewed schema; missing rows hold. */
import { createTravelMatrix, type MatrixEntry } from "../../../geo/src/index.ts";
import { POLICY_V2, policyDigest } from "../../../policy/src/version.ts";
import type { Relationships, AcceptedPolicy } from "../../../policy/src/types.ts";
import type { NotifiedPairing } from "../../../matching/src/types.ts";
import type { SundayContextSnapshot, SundayMatchScope } from "../../../matching/src/sunday-input.ts";
import {databaseTimestampMicros,databaseTimestampISO,observeDatabaseClockBatch} from "../../../shared/src/database-clock.ts";
import { canonicalDigest } from "../../../shared/src/digest.ts";
import type { PublicationControl, PublicationTx } from "./publication-sql.ts";
import { recordedMatrixDigest, planningConfigRevision, type RecordedMatrixSource } from "./recorded-matrix-source.ts";
import { PublicationUnavailable, type SundayKey } from "./sunday-publication.ts";

export interface CurrentPlanningFacts {
  relationships(tx: PublicationTx, scope: SundayMatchScope): Promise<Relationships | null>;
  notified(tx: PublicationTx, scope: SundayMatchScope): Promise<readonly NotifiedPairing[] | null>;
}
interface PlanningRow extends Record<string, unknown> {
  tenant_id: string; occurrence_id: string; input_version: number; source_input_version: number;
  occurrence_date: string; status: string; kind: string; policy_digest: string; policy_content: AcceptedPolicy["content"];
  accepted_by: string; accepted_at: string; acceptance_authority_ref: string; config_authority_ref: string; config_revision: string; held: boolean;
  publish_before: string; venue_place_id: string; venue_place_revision: number;
  detour_threshold_minutes: number; max_parties_per_route: number; enumeration_budget: number; compute_budget_ms: number; seed: number;
  matrix_revision: string; matrix_digest: string; matrix_source_authority_ref: string;
  matrix_profile: string; matrix_entries: MatrixEntry[]; matrix_provenance: "synthetic_external_estimate" | "provider_record"; database_now: string;
}
/** Sunday cutoff is stored occurrence local start minus accepted150 minutes.
 * Explicit one-off deadline must be separately previewed/stored, never inferred. */
export const PLANNING_SQL = `SELECT o.tenant_id::text,o.occurrence_id::text,o.input_version,o.local_date::text AS occurrence_date,
 o.status,o.kind,c.source_input_version,c.config_revision,c.held,
 p.policy_digest,p.policy_content,p.accepted_by::text,p.accepted_at::text,p.acceptance_authority_ref,c.config_authority_ref,
 CASE WHEN o.kind='sunday' THEN ((o.local_date+o.start_local) AT TIME ZONE t.timezone-interval '150 minutes')::text
      ELSE c.event_publish_before::text END AS publish_before,
 mx.venue_place_id,mx.venue_place_revision,c.detour_threshold_minutes,c.max_parties_per_route,
 c.enumeration_budget,c.compute_budget_ms,c.seed,mx.matrix_revision,mx.matrix_digest,
 mx.source_authority_ref AS matrix_source_authority_ref,mx.matrix_profile,mx.matrix_entries,mx.matrix_provenance,
 clock_timestamp()::text AS database_now
 FROM occurrence o JOIN tenant t ON t.tenant_id=o.tenant_id
 JOIN dispatch_planning_context c ON c.tenant_id=o.tenant_id AND c.occurrence_id=o.occurrence_id
 JOIN dispatch_recorded_matrix mx ON mx.tenant_id=c.tenant_id AND mx.matrix_revision=c.matrix_revision
 JOIN dispatch_policy_acceptance p ON p.tenant_id=c.tenant_id AND p.policy_digest=c.policy_digest
 WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid`;
const integer = (v: unknown, min: number): v is number => Number.isSafeInteger(v) && Number(v) >= min;
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const instant = (v: unknown): v is string => databaseTimestampMicros(v)!==null;
const fail = (): never => { throw new PublicationUnavailable(); };

export function createStoredPlanningPorts(facts: CurrentPlanningFacts) {
  // Retain the actual required adapters before the first asynchronous read.
  if (typeof facts?.relationships !== "function" || typeof facts?.notified !== "function") return fail();
  const readRelationships = facts.relationships.bind(facts), readNotified = facts.notified.bind(facts);
  const queries=new WeakMap<PublicationTx,PublicationTx["query"]>();
  async function read(tx: PublicationTx, key: SundayKey) {
    let query=queries.get(tx);if(!query){query=tx.query.bind(tx);queries.set(tx,query);}
    key = Object.freeze({ ...key });
    // SQL adapters may retain their row objects. Own all nested bytes before any
    // current-fact await so a later mutation cannot rewrite the initial snapshot.
    const rows = structuredClone(await query<PlanningRow>(PLANNING_SQL, [key.tenantId, key.occurrenceId]));
    if(!observeDatabaseClockBatch(tx,rows.map(row=>row.database_now)))return fail();
    const row = rows[0], databaseNow=databaseTimestampMicros(row?.database_now), accepted=databaseTimestampMicros(row?.accepted_at);
    if (rows.length !== 1 || !row || row.tenant_id !== key.tenantId || row.occurrence_id !== key.occurrenceId
      || !integer(row.input_version, 0) || !integer(row.source_input_version, 0) || row.source_input_version > row.input_version
      || !["sunday", "one_off"].includes(row.kind) || typeof row.held !== "boolean"
      || !text(row.config_revision) || !instant(row.publish_before) || !instant(row.database_now)
      || !row.policy_content || row.policy_digest !== policyDigest(POLICY_V2) || policyDigest(row.policy_content) !== row.policy_digest
      || !text(row.accepted_by) || accepted===null || databaseNow===null || accepted>databaseNow
      || !text(row.acceptance_authority_ref) || !text(row.config_authority_ref)
      || !/^\d{4}-\d{2}-\d{2}$/.test(row.occurrence_date) || !text(row.venue_place_id) || !integer(row.venue_place_revision, 0)
      || !Number.isFinite(row.detour_threshold_minutes) || row.detour_threshold_minutes <= 0
      || !integer(row.max_parties_per_route, 1) || !integer(row.enumeration_budget, 0)
      || !Number.isFinite(row.compute_budget_ms) || row.compute_budget_ms < 0 || !Number.isFinite(row.seed)
      || !text(row.matrix_revision) || !text(row.matrix_source_authority_ref) || !text(row.matrix_profile)
      || !/^[0-9a-f]{64}$/.test(row.matrix_digest) || !Array.isArray(row.matrix_entries)
      || !["synthetic_external_estimate", "provider_record"].includes(row.matrix_provenance)) return fail();
    const source: RecordedMatrixSource = { matrixRevision: row.matrix_revision, venuePlaceId: row.venue_place_id,
      venuePlaceRevision: row.venue_place_revision, matrixProfile: row.matrix_profile,
      matrixEntries: row.matrix_entries, matrixProvenance: row.matrix_provenance };
    try {
      // The canonical interpreter validates exact directional cells and allowed
      // persistence evidence. Future evidence is unavailable; stale lookups keep
      // their existing quality classification at the final observed DB clock.
      if (recordedMatrixDigest(source) !== row.matrix_digest) return fail();
      for (const cell of row.matrix_entries) {
        const generated=databaseTimestampMicros(cell.result.generated_at);
        if(generated===null||generated>databaseNow)return fail();
      }
      const configRevision = planningConfigRevision(row.config_revision, source);
      // A valid digest alone does not allow acceptance, source authority, scalar
      // config or deadline bytes to change beneath the same claimed revision.
      const identity = canonicalDigest({ ...row, database_now: null });
      return { row, configRevision, identity, databaseNow };
    } catch { return fail(); }
  }
  return {
    async controls(tx: PublicationTx, key: SundayKey): Promise<PublicationControl | null> {
      const { row, configRevision } = await read(tx, key);
      return { policyRevision: row.policy_digest, configRevision,
        mode: row.kind === "sunday" ? "weekly_automatic" : "leader_event", publishBefore: row.publish_before,
        planningAllowed: row.status === "scheduled" && !row.held };
    },
    async context(tx: PublicationTx, scope: SundayMatchScope): Promise<SundayContextSnapshot> {
      scope = Object.freeze({ ...scope });
      const before = await read(tx, scope), { row } = before;
      if (String(row.input_version) !== scope.inputVersion || row.status !== "scheduled" || row.held) return fail();
      const relationships = structuredClone(await readRelationships(tx, scope));
      const notified = structuredClone(await readNotified(tx, scope));
      if (!relationships || !notified) return fail();
      // Bracket current-fact awaits by stored controls. Existing publication also
      // rereads input/authority after resource locks and independently validates.
      const after = await read(tx, scope);
      if (after.identity !== before.identity || after.configRevision !== before.configRevision
        || after.databaseNow < before.databaseNow) return fail();
      const matrix = createTravelMatrix(row.matrix_entries, { now: databaseTimestampISO(after.row.database_now) ?? fail(), provider: "geoapify", profile: row.matrix_profile });
      return { scope: { ...scope }, values: { occurrenceDate: row.occurrence_date,
        venue: { placeId: row.venue_place_id, revision: row.venue_place_revision },
        policy: { content: row.policy_content, digest: row.policy_digest, acceptance: { actor: row.accepted_by, acceptedAt: databaseTimestampISO(row.accepted_at) ?? fail() } },
        relationships: structuredClone(relationships), notified: structuredClone(notified), matrix,
        detourThresholdMinutes: row.detour_threshold_minutes, maxPartiesPerRoute: row.max_parties_per_route,
        enumerationBudget: row.enumeration_budget, computeBudgetMs: row.compute_budget_ms, seed: row.seed } };
    },
  };
}
