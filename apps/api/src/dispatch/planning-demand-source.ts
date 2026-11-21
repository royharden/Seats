import {databaseTimestampMicros as micros,observeDatabaseClockBatch} from "../../../../packages/shared/src/database-clock.ts";
/** Original-request prepublication demand. No published-plan identity, source
 * callbacks, speaker/review flags, empty fallback or live qualification default.
 * The caller retains canonical authority/occurrence/input guards and the same
 * all-writer agreement; repeated reads do not manufacture that agreement. */
import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../platform/session.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type { SundayKey } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { observeLocalSyntheticSource, type SyntheticSourceScope, type LocalSyntheticValidityObservation } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import { createSqlConfirmedDemandPorts } from "../../../../packages/domain/demand/src/matching-demand-sql.ts";
import { createConfirmedDemandReader, type ConfirmedDemandRead, type DemandSnapshotGrant } from "../../../../packages/domain/demand/src/matching-demand.ts";
import type { SundayMatchScope } from "../../../../packages/domain/demand/src/matching-demand-contract.ts";
import { bookedPickupDigest, parseCurrentRequestOperationData, parseQualifiedPickupPlaceData,
  type BookedPickupData, type OperationSourceBinding, type PickupPlaceSourceBinding, type SelectedRequestDataScope } from "../../../../packages/domain/demand/src/selected-request-data.ts";
import { createSqlCurrentRouteRiders } from "./current-route-riders.ts";
import { RESTRICTED_RIDER_SQL, type RestrictedRiderSourceRow, type MatchingRiderRequestContext } from "./rider-facts.ts";
import { createOriginalRequestProducerAuthority } from "./producer-authority.ts";
import { SELECTED_REQUEST_OPERATION_SQL, SELECTED_BOOKED_PLACE_SQL } from "./current-route-request-sql.ts";
import { readCurrentDatabaseClockWithQuery } from "./current-database-clock.ts";

export interface PlanningDemandSourceOptions {
  /** Only the private disposable-target seal is currently supported. A label
   * accepted-configuration is not an alternative authority implementation. */
  qualification: "synthetic-fixture";
  localSyntheticContext: unknown;
  syntheticScope: SyntheticSourceScope;
  personSources: ReadonlyMap<string, { sourceRef: string; revision: string }>;
  requestSources: ReadonlyMap<string, { operation: OperationSourceBinding; place: PickupPlaceSourceBinding }>;
}

/** Own projection of original confirmed storage, without a dispatch-plan JOIN.
 * Capture all request people/answers as drift witnesses, including non-coming
 * adults. The canonical demand reader still owns confirmation/answer semantics. */
export const PLANNING_CONFIRMED_REQUEST_SQL = `/* dispatch:planning-confirmed-request */
 SELECT q.tenant_id::text,q.occurrence_id::text,q.occurrence_revision,q.request_id::text,q.version AS request_version,
 q.requested_by::text,q.pickup_snapshot_id::text,q.confirmation_phase,q.received_at::text,l.leg AS direction,l.intent,l.state,l.required_from::text,
 ARRAY(SELECT rp.person_id::text FROM request_person rp WHERE rp.tenant_id=q.tenant_id AND rp.request_id=q.request_id ORDER BY rp.person_id) AS rider_ids,
 ARRAY(SELECT rl.person_id::text FROM request_rider_leg rl WHERE rl.tenant_id=q.tenant_id AND rl.request_id=q.request_id
   AND rl.occurrence_id=q.occurrence_id AND rl.leg=l.leg AND rl.active ORDER BY rl.person_id) AS active_rider_ids,
 (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.recorded_seq) FROM request_answer a WHERE a.tenant_id=q.tenant_id AND a.request_id=q.request_id) AS answer_witness,
 p.tenant_id::text AS snapshot_tenant_id,p.snapshot_id::text,p.person_id::text,p.address_line,p.source,p.source_revision,
 o.input_version,o.revision AS current_occurrence_revision,o.status,o.local_date::text,
 to_char(o.start_local,'HH24:MI') AS start_local,o.fresh_answers_from::text,o.kind,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_setting('transaction_isolation') AS isolation,current_user::text AS actor_role,session_user::text AS login_role,
 clock_timestamp()::text AS database_now
 FROM ride_request q JOIN request_leg l ON l.tenant_id=q.tenant_id AND l.request_id=q.request_id
 JOIN occurrence o ON o.tenant_id=q.tenant_id AND o.occurrence_id=q.occurrence_id
 JOIN pickup_snapshot p ON p.tenant_id=q.tenant_id AND p.snapshot_id=q.pickup_snapshot_id
 WHERE q.tenant_id=$1::uuid AND q.occurrence_id=$2::uuid AND l.intent='required'
 AND l.state IN('confirmed','assigned','unmet') ORDER BY q.request_id,l.leg`;

export const PLANNING_DEMAND_CONTEXT_SQL = `/* dispatch:planning-demand-context */
 SELECT current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_setting('transaction_isolation') AS isolation,current_user::text AS actor_role,session_user::text AS login_role,
 clock_timestamp()::text AS database_now`;

type Row = Readonly<Record<string, unknown>>;
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const instant = (v: unknown): v is string => micros(v)!==null;
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(uuid) && new Set(v).size === v.length;
const sameIds = (a: readonly string[], b: readonly string[]) => canonicalDigest([...a].sort()) === canonicalDigest([...b].sort());
const identity = (rows: readonly Row[]) => canonicalDigest(rows.map(({ database_now: _clock, ...fields }) => fields));
const unavailable = (): never => { throw new Error("Planning demand unavailable."); };
interface Selected { scope: SelectedRequestDataScope; requestedBy: string; phase: string; booked: BookedPickupData }

/** DATA decoder for this confirmed-only query. The selected published booked
 * decoder deliberately does not accept confirmed, and is never tricked here. */
function selected(row: Row, scope: SundayMatchScope, actorId: string): Selected | null {
  if (row.tenant_id !== scope.tenantId || row.occurrence_id !== scope.occurrenceId || row.status !== "scheduled"
    || !Number.isSafeInteger(row.input_version) || String(row.input_version) !== scope.inputVersion
    || !positive(row.occurrence_revision) || row.occurrence_revision !== row.current_occurrence_revision
    || !uuid(row.request_id) || !positive(row.request_version) || !uuid(row.requested_by) || !uuid(row.pickup_snapshot_id)
    || !["outbound", "return"].includes(String(row.direction)) || row.intent !== "required" || row.state !== "confirmed"
    || !ids(row.rider_ids) || !ids(row.active_rider_ids) || !sameIds(row.rider_ids, row.active_rider_ids)
    || !["before_ask", "in_window", "after_close", "after_resolve_cutoff", "standing"].includes(String(row.confirmation_phase))
    || !instant(row.received_at) || (row.required_from !== null && !instant(row.required_from))
    || row.snapshot_tenant_id !== scope.tenantId || row.snapshot_id !== row.pickup_snapshot_id || row.person_id !== row.requested_by
    || !text(row.address_line) || (row.source !== "profile" && row.source !== "entered")
    || (row.source === "profile" ? !positive(row.source_revision) : row.source_revision !== null)
    || !context(row, scope.tenantId, actorId)) return null;
  return { scope: { tenantId: scope.tenantId, occurrenceId: scope.occurrenceId, occurrenceRevision: row.occurrence_revision,
    requestId: row.request_id, requestVersion: row.request_version, direction: row.direction as "outbound" | "return",
    pickupSnapshotId: row.pickup_snapshot_id, riderIds: [...row.rider_ids] }, requestedBy: row.requested_by, phase: String(row.confirmation_phase),
    booked: { tenantId: scope.tenantId, snapshotId: row.pickup_snapshot_id, personId: row.requested_by,
      addressLine: row.address_line, source: row.source, sourceRevision: row.source_revision as number | null } };
}
function context(row: Row, tenantId: string, actorId: string): boolean {
  return row.context_tenant === tenantId && row.context_actor === actorId && row.isolation === "read committed"
    && row.actor_role === "seats_app" && row.login_role === "seats_app" && instant(row.database_now);
}

/** Construct while holding the actual repository Tx, before any await. The
 * repository already supplies an immutable Tx; requiring that here lets every
 * canonical reader retain the SAME object without a facade or replaced query.
 * This is a source constructor, not proof of a mounted target/policy/writer. */
export function createOriginalRequestPlanningDemandSource(boundTx: PublicationTx, deps: Pick<RouteDeps, "auth">,
  originalRequest: FastifyRequest, expected: SundayKey, options: PlanningDemandSourceOptions) {
  const originalQuery = boundTx.query, query = originalQuery.bind(boundTx);
  const key = Object.freeze({ tenantId: expected.tenantId, occurrenceId: expected.occurrenceId });
  const auth = deps.auth;
  // Preserve the actual canonical method receivers, including private credential
  // provenance, while preventing later method replacement through a root DTO.
  const fixedAuth = Object.freeze({ ...auth, ward: auth.ward.bind(auth), currentSession: auth.currentSession.bind(auth) });
  const purpose = createOriginalRequestProducerAuthority({ auth: fixedAuth }, originalRequest, key);
  const qualification = options.qualification, seal = options.localSyntheticContext;
  const syntheticScope = Object.freeze({ ...options.syntheticScope });
  const personSources = new Map([...options.personSources].map(([id, source]) => [id, Object.freeze({ ...source })]));
  const requestSources = new Map([...options.requestSources].map(([id, source]) => [id, {
    operation: Object.freeze({ ...source.operation }), place: Object.freeze({ ...source.place }) }]));
  let busy = false;
  return { async confirmedLegsForMatching(submitted: SundayMatchScope, actualTx: PublicationTx): Promise<ConfirmedDemandRead> {
    const fail = { ok: false as const, reason: "unavailable" as const };
    if (busy || actualTx !== boundTx || !Object.isFrozen(boundTx) || boundTx.query !== originalQuery) return fail;
    const scope = Object.freeze({ tenantId: submitted?.tenantId, occurrenceId: submitted?.occurrenceId, inputVersion: submitted?.inputVersion });
    if (![key.tenantId, key.occurrenceId].every(uuid) || scope.tenantId !== key.tenantId || scope.occurrenceId !== key.occurrenceId
      || !/^(0|[1-9]\d*)$/.test(scope.inputVersion) || !Number.isSafeInteger(Number(scope.inputVersion))
      || qualification !== "synthetic-fixture" || syntheticScope.tenantId !== key.tenantId) return fail;
    busy = true;
    try {
      const observations: string[] = [], expiries: string[] = [], starts: string[] = [];
      const seals: Readonly<LocalSyntheticValidityObservation>[] = [];
      const authority = structuredClone(await purpose(boundTx, key));
      if (!authority || authority.entry !== "producer-session") return fail;
      expiries.push(authority.validUntil);
      const current = async () => {
        if (boundTx.query !== originalQuery) return unavailable();
        const fresh = await purpose(boundTx, key);
        if (!fresh || canonicalDigest(fresh) !== canonicalDigest(authority)) return unavailable();
        return fresh;
      };
      const qualified = async () => {
        const value = await observeLocalSyntheticSource(seal, { query: async sql => ({ rows: await query(sql) }) }, syntheticScope);
        if (!value) return unavailable();
        seals.push(value); observations.push(value.observedAt); starts.push(value.validFrom); expiries.push(value.validUntil);
      };
      const currentContext = async () => {
        const rows = await query(PLANNING_DEMAND_CONTEXT_SQL);
        if (rows.length !== 1 || !context(rows[0]!, scope.tenantId, authority.actorId)) return unavailable();
        observations.push(rows[0]!.database_now as string);
      };
      await currentContext(); await qualified();
      const readSelected = async () => structuredClone(await query(PLANNING_CONFIRMED_REQUEST_SQL, [scope.tenantId, scope.occurrenceId]));
      const rows = await readSelected(), selections: Selected[] = [], seen = new Set<string>();
      for (const row of rows) {
        const value = selected(row, scope, authority.actorId);
        if (!value || !requestSources.has(value.scope.requestId) || seen.has(`${value.scope.requestId}:${value.scope.direction}`)) return fail;
        seen.add(`${value.scope.requestId}:${value.scope.direction}`); selections.push(value); observations.push(row.database_now as string);
      }
      // This reader is an explicit nonempty confirmed-demand source. An empty
      // result is held; it cannot hide failed filters/schema/source availability.
      if (!selections.length) return fail;
      const frames: { sql: string; args: readonly unknown[]; rows: readonly Row[] }[] = [];
      const factRows = async <T extends Row=Row>(sql: string, args: readonly unknown[]):Promise<T[]> => {
        const value = structuredClone(await query<T>(sql, args));
        if(value.length&&!observeDatabaseClockBatch(boundTx,value.map(row=>row.database_now)))return unavailable();
        frames.push({ sql, args: [...args], rows: value }); return value;
      };
      const operation = async (s: Selected) => {
        await current(); await qualified();
        const binding = requestSources.get(s.scope.requestId)!.operation;
        if (binding.qualification !== qualification) return unavailable();
        const parsed = parseCurrentRequestOperationData(await factRows(SELECTED_REQUEST_OPERATION_SQL,
          [scope.tenantId, s.scope.requestId, s.scope.requestVersion]), s.scope, binding);
        if (!parsed) return unavailable();
        observations.push(parsed.bounds.observedAt); starts.push(parsed.bounds.effectiveFrom); expiries.push(parsed.bounds.effectiveTo);
        return parsed;
      };
      const riderReader = createSqlCurrentRouteRiders({ qualification, expectedSources: personSources,
        localSyntheticContext: seal, syntheticScope,
        // This internal transport always executes the canonical SQL on the
        // original captured Tx. No caller-supplied rows/parser can reach it.
        sourceRows: async (tx, s) => {
          if (tx !== boundTx) return unavailable();
          return await factRows<RestrictedRiderSourceRow>(RESTRICTED_RIDER_SQL, [s.tenantId, s.occurrenceId, s.requestId, [...s.personIds], s.direction]);
        }, currentAuthority: async (tx, s) => {
          if (tx !== boundTx || !selections.some(v => v.scope.requestId === s.requestId && v.scope.direction === s.direction
            && v.scope.requestVersion === s.requestVersion && String(v.scope.occurrenceRevision) === s.occurrenceRevision
            && s.tenantId === scope.tenantId && s.occurrenceId === scope.occurrenceId && s.inputVersion === scope.inputVersion
            && sameIds(v.scope.riderIds, s.personIds))) return null;
          return current();
        } });
      const ports = createSqlConfirmedDemandPorts({
        currentAuthority: async (s, tx) => tx === boundTx && s.tenantId === scope.tenantId && s.occurrenceId === scope.occurrenceId
          && s.inputVersion === scope.inputVersion ? { actorId: (await current()).actorId, revision: authority.authorityRevision } : null,
        riderFacts: async (_grant, tx, requesterId, personIds, context?: Readonly<MatchingRiderRequestContext>) => {
          // Named provisional fifth-context seam, supplied by the canonical
          // demand reader repair. Missing context cannot select a guessed request.
          if (tx !== boundTx || !context) return unavailable();
          const matched = selections.filter(s => s.scope.requestId === context.requestId && s.scope.direction === context.direction
            && s.scope.occurrenceRevision === context.occurrenceRevision && s.requestedBy === requesterId && sameIds(s.scope.riderIds, personIds));
          if (matched.length !== 1) return unavailable();
          const s = matched[0]!;
          const data = await riderReader(boundTx, { ...scope, requestId: s.scope.requestId, requestVersion: s.scope.requestVersion,
            occurrenceRevision: String(s.scope.occurrenceRevision), direction: s.scope.direction, personIds: [...personIds] });
          if (!data) return unavailable();
          observations.push(data.observedAt); expiries.push(data.validUntil);
          // Depends on the named canonical demand contract repair preserving
          // policy Occupant's unknown household + membership. There is no
          // cast/default to turn the truthful unknown into a boolean.
          return new Map(data.facts.map(f => [f.personId, { authorized: true, isChild: f.isChild, occupant: structuredClone(f.occupant) }]));
        },
        placeForBookedSnapshot: async (_grant, tx, snapshot) => {
          if (tx !== boundTx) return { available: false };
          const matched = selections.filter(s => s.booked.snapshotId === snapshot.snapshotId);
          if (!matched.length || matched.some(s => bookedPickupDigest(s.booked) !== bookedPickupDigest({ tenantId: scope.tenantId, ...snapshot }))) return { available: false };
          let place: { placeId: string; revision: number } | undefined;
          for (const s of matched) {
            await current(); await qualified();
            const binding = requestSources.get(s.scope.requestId)!.place;
            if (binding.qualification !== qualification) return { available: false };
            const parsed = parseQualifiedPickupPlaceData(await factRows(SELECTED_BOOKED_PLACE_SQL,
              [scope.tenantId, snapshot.snapshotId]), s.booked, binding);
            if (!parsed || (place && canonicalDigest(place) !== canonicalDigest(parsed.place))) return { available: false };
            place = parsed.place; observations.push(parsed.bounds.observedAt, parsed.confirmedAt, parsed.provider.generatedAt);
            starts.push(parsed.bounds.effectiveFrom); expiries.push(parsed.bounds.effectiveTo, parsed.provider.freshnessExpiresAt);
          }
          return place ? { available: true, place } : { available: false };
        },
        speakerFlag: async (_grant, tx, requestId) => {
          const s = selections.find(v => v.scope.requestId === requestId); return tx === boundTx && s ? (await operation(s)).speakerFlag : null;
        },
        standingReview: async (grant: DemandSnapshotGrant, tx, requestId) => {
          const s = selections.find(v => v.scope.requestId === requestId); if (tx !== boundTx || !s) return null;
          const fact = await operation(s), until = fact.standingReviewValidUntil;
          if (until === null) return false;
          expiries.push(until);
          return micros(fact.bounds.observedAt)! < micros(until)! && grant.scope.inputVersion === scope.inputVersion;
        },
      });
      const result = await createConfirmedDemandReader(ports).confirmedLegsForMatching(scope, boundTx);
      if (!result.ok) return result;
      if (!sameIds(result.snapshot.confirmedLegs.map(l => l.legId), [...seen])) return fail;
      await current(); await qualified(); await currentContext();
      const fresh = await readSelected();
      if (fresh.length !== rows.length || identity(fresh) !== identity(rows) || fresh.some(r => !selected(r, scope, authority.actorId))) return fail;
      observations.push(...fresh.map(r => r.database_now as string));
      // Re-observe canonical operation/place rows after every authority/source
      // await. Raw booked text never leaves this private closure or diagnostics.
      for (const frame of frames) {
        const latest = await query(frame.sql, frame.args);
        if (identity(latest) !== identity(frame.rows) || latest.some((r, i) => !instant(r.database_now)
          || !instant(frame.rows[i]?.database_now) || micros(r.database_now)! < micros(frame.rows[i]!.database_now)!)) return fail;
        observations.push(...latest.map(r => r.database_now as string));
      }
      const now = await readCurrentDatabaseClockWithQuery(query, observations,boundTx);
      if (!now || expiries.some(v => !instant(v) || micros(now)! >= micros(v)!)
        || starts.some(v => !instant(v) || micros(now)! < micros(v)!) || seals.length < 2) return fail;
      return result;
    } catch { return fail; } finally { busy = false; }
  } };
}
