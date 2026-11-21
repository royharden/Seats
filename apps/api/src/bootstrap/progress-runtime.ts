/** Original-request action factory. Composition supplies the existing pool and
 * app.seatsAuth by reference; this module never creates identity or mounts HTTP.
 * SQL0016 and actual PostgreSQL acceptance remain separate integration work.
 */
import type { Pool } from "pg";
import type { FastifyRequest } from "fastify";
import { setTransactionContext } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose } from "../../../../packages/domain/auth/src/current-purpose.ts";
import { createDriverProgressStore, PROGRESS_SOURCE_SQL, type ProgressCommand, type ProgressResult, type ProgressSelection, type ReportedProgress } from "../../../../packages/domain/late/src/progress-observation.ts";
import { lateTransaction, pgLatePool, withConfirmedLateTransaction, type LateScope, type LateSql } from "../../../../packages/domain/late/src/postgres.ts";
import type { AuthContext } from "../platform/session.ts";

export interface ProgressReadInput extends LateScope, ProgressSelection {}
/** Same-Tx command context, never inferred from published-plan metadata. No contact fields. */
export interface ProgressReadView extends ReportedProgress {
  context: { tenantId: string; occurrenceId: string; tenantVersion: number; occurrenceRevision: number;
    inputVersion: number; planRevision: number; stopPositions: number[] };
}
export interface ProgressWriteInput extends LateScope {
  expectedTenantVersion: number;
  command: ProgressCommand;
}
export interface ProgressActions {
  read(request: FastifyRequest, input: ProgressReadInput): Promise<ProgressReadView | null>;
  record(request: FastifyRequest, input: ProgressWriteInput): Promise<ProgressResult>;
}
export class ProgressAccessDenied extends Error {
  constructor(readonly statusCode: 401 | 403 | 422) { super("That is not available."); }
}
class StaleTenant extends Error {}
const uuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);

export function createOriginalRequestProgressActions(ports: { pool: Pool; auth: AuthContext }): ProgressActions {
  // Capture actual objects, not later-replaceable properties on the caller bag.
  const { pool, auth } = ports;
  const commandPool = pgLatePool(pool);
  async function run<T>(request: FastifyRequest, scope: LateScope, writing: boolean,
    work: (store: ReturnType<typeof createDriverProgressStore>, db: LateSql,
      tenantVersion: string, actorId: string) => Promise<T>): Promise<T> {
    if (!uuid(scope.tenantId) || !uuid(scope.occurrenceId)) throw new ProgressAccessDenied(422);
    // The original object stays in AuthContext's private request cache; it is
    // never replaced with a serialized identity or another request-shaped DTO.
    const original = await auth.session(request);
    if (!original) throw new ProgressAccessDenied(401);
    if (!auth.csrfAllows(request, original)) throw new ProgressAccessDenied(403);
    return withConfirmedLateTransaction(commandPool, async db => {
      const tx = lateTransaction(db);
      const initial = await auth.currentSession(tx, request); // first protected operation
      if (initial !== original) throw new ProgressAccessDenied(401);
      const ward = await auth.ward(tx, request, scope.tenantId);
      if (!ward.ok) throw new ProgressAccessDenied(ward.status);
      if (ward.actor.tenantId !== scope.tenantId) throw new ProgressAccessDenied(403);
      await setTransactionContext(tx, ward.actor);
      const purpose = { tenantId: scope.tenantId, occurrenceId: scope.occurrenceId, purpose: "offer-own" as const };
      let admitted = await authorizeCurrentPurpose(tx, original, purpose);
      if (!admitted.ok || admitted.actor.actorId !== ward.actor.actorId) throw new ProgressAccessDenied(403);
      const actorId = admitted.actor.actorId;
      if (writing) {
        // Check the command's tenant version under the same occurrence/tenant
        // locks as the core. A pre-lock version can become stale while waiting.
        const locked = (await db.query<{ occurrence_id: string }>(`/* progress-action:scope-lock */
          SELECT o.occurrence_id::text FROM occurrence o JOIN tenant_stream t USING(tenant_id)
          WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid FOR UPDATE OF o,t`,
        [scope.tenantId, scope.occurrenceId])).rows;
        if (locked.length !== 1 || locked[0]?.occurrence_id !== scope.occurrenceId) throw new ProgressAccessDenied(403);
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:occ-input:' || $1 || ':' || $2,0))", [scope.tenantId, scope.occurrenceId]);
        admitted = await authorizeCurrentPurpose(tx, original, purpose);
        if (!admitted.ok || admitted.actor.actorId !== actorId || await auth.currentSession(tx, request) !== original) throw new ProgressAccessDenied(403);
      }
      const result = await work(createDriverProgressStore(original), db, admitted.grant.tenantVersion, actorId);
      // Own progress writes advance tenant authority. Obtain a genuine new grant,
      // never compare a stale pre-write revision or clone/relabel its capability.
      const finalWard = await auth.ward(tx, request, scope.tenantId);
      if (!finalWard.ok || finalWard.actor.actorId !== actorId || finalWard.actor.tenantId !== scope.tenantId) throw new ProgressAccessDenied(403);
      const final = await authorizeCurrentPurpose(tx, original, purpose);
      if (!final.ok || final.actor.actorId !== actorId || !await recheckCurrentPurpose(tx, final.grant, purpose)) throw new ProgressAccessDenied(403);
      // LAST awaited authority operation: original private token, verified phone
      // and DB clock after every other awaited recheck, on this same owned Tx.
      if (await auth.currentSession(tx, request) !== original) throw new ProgressAccessDenied(401);
      return result; // only the confirmed transaction owner can release this value
    });
  }
  return Object.freeze({
    async read(request: FastifyRequest, input: ProgressReadInput) {
      const captured = structuredClone(input);
      return run(request, captured, false, async (store, db, _initialVersion, actorId): Promise<ProgressReadView | null> => {
        const progress = await store.read(db, captured, captured);
        if (!progress) return null;
        // The genuine store owns occurrence/tenant/resource locks and narrowed
        // assignment/member authority. Read its actual source again on that Tx.
        const rows = (await db.query<Record<string, unknown>>(PROGRESS_SOURCE_SQL,
          [captured.tenantId, captured.occurrenceId, captured.assignmentId, captured.direction, actorId])).rows;
        const row = rows.length === 1 ? rows[0] : undefined;
        const integer = (value: unknown): value is number => typeof value === "number"
          && Number.isSafeInteger(value) && value >= 0 && value < 2147483647;
        // Initial pre-lock purpose revisions may already be stale. The store now
        // owns the tenant row lock; read that actual current version, with all
        // normal final purpose/original-session guards still enclosing release.
        const versions = (await db.query<{ version: number }>(`/* progress-action:read-version */
          SELECT version FROM tenant_stream WHERE tenant_id=$1::uuid`, [captured.tenantId])).rows;
        const version = versions.length === 1 ? versions[0]?.version : undefined;
        if (!row || row.assignment_id !== captured.assignmentId || row.direction !== captured.direction || row.driver_id !== actorId
          || typeof row.route_id !== "string" || !uuid(row.route_id) || !integer(version)
          || !integer(row.occurrence_revision) || row.occurrence_revision < 1 || !integer(row.input_version)
          || !integer(row.plan_revision) || row.plan_revision < 1 || row.progress_version !== progress.progressVersion) return null;
        const stops = (await db.query<{ position: number }>(`/* progress-action:read-stops */
          SELECT position FROM dispatch_stop WHERE tenant_id=$1::uuid AND route_id=$2::uuid ORDER BY position`,
        [captured.tenantId, row.route_id])).rows;
        if (!stops.length || stops.some((stop, index) => !integer(stop.position)
          || (index > 0 && stops[index - 1]!.position >= stop.position))) return null;
        return { ...progress, context: { tenantId: captured.tenantId, occurrenceId: captured.occurrenceId,
          tenantVersion: version, occurrenceRevision: row.occurrence_revision, inputVersion: row.input_version,
          planRevision: row.plan_revision, stopPositions: stops.map(stop => stop.position) } };
      });
    },
    async record(request: FastifyRequest, input: ProgressWriteInput): Promise<ProgressResult> {
      const captured = structuredClone(input); // before preflight or any await
      if (!Number.isSafeInteger(captured.expectedTenantVersion) || captured.expectedTenantVersion < 0) throw new ProgressAccessDenied(422);
      try {
        return await run(request, captured, true, async (store, db, version, actorId) => {
          const stale = String(captured.expectedTenantVersion) !== version;
          if (stale) {
            // A retry keeps its original expected version. Only an existing
            // same-actor receipt permits the core to verify exact replay/digest.
            const receipts = (await db.query<{ command_id: string }>(`/* progress-action:receipt-exists */
              SELECT command_id::text FROM command_receipt WHERE tenant_id=$1::uuid AND actor_id=$2::uuid AND command_id=$3::uuid`,
            [captured.tenantId, actorId, captured.command.commandId])).rows;
            if (receipts.length !== 1 || receipts[0]?.command_id !== captured.command.commandId) return { code: "version_conflict" } as const;
          }
          const result = await store.record(db, captured, captured.command);
          // Receipt disappearance cannot authorize a fresh stale-version write.
          if (stale && result.code === "recorded" && !result.replay) throw new StaleTenant();
          return result;
        });
      } catch (error) {
        if (error instanceof StaleTenant) return { code: "version_conflict" };
        throw error;
      }
    },
  });
}
