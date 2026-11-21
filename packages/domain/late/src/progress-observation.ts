/** Unmounted attributed observation store. Proposed progress-observation SQL is
 * owned by D62 for migration/ACL/RLS reconciliation; no installed schema claim.
 * Original server session capture + offer-own recheck is narrowed to the stored
 * active assigned driver. D62 must bind this to the actual original request.
 * Events are factual reports, never a qualified remaining route or attendance.
 */
import { createHash } from "node:crypto";
import { authorizeCurrentPurpose, recheckCurrentPurpose, type ServerSessionIdentity } from "../../auth/src/current-purpose.ts";
import { lateTransaction, LateInfrastructureError, type LateScope, type LateSql } from "./postgres.ts";

type Direction = "outbound" | "return";
type PersonAction = "boarded" | "not_here" | "not_boarded" | "alighted";
type Action = { kind: "arrived" | "departed"; stopPosition: number }
  | { kind: PersonAction; stopPosition: number; personId: string };
export interface ProgressSelection { assignmentId: string; direction: Direction }
export interface ProgressCommand extends ProgressSelection {
  commandId: string; expectedOccurrenceRevision: number; expectedInputVersion: number;
  expectedProgressVersion: number; expectedPlanRevision: number; action: Action;
}
export interface ProgressRecorded {
  code: "recorded"; commandId: string; assignmentId: string; direction: Direction;
  progressVersion: number; replay: boolean; requiresRemainingRouteRecheck: true;
}
export type ProgressResult = ProgressRecorded | { code: "invalid" | "forbidden" | "version_conflict" | "idempotency_conflict" | "invalid_transition" };
interface Source extends Record<string, unknown> {
  assignment_id: string; route_id: string; request_id: string; supply_offer_id: string;
  direction: Direction; driver_id: string; vehicle_id: string; plan_id: string;
  plan_revision: number; occurrence_revision: number; input_version: number; progress_version: number;
}
interface Event extends Record<string, unknown> {
  command_id: string; actor_id: string; kind: Action["kind"]; stop_position: number;
  person_id: string | null; progress_version: number; recorded_at: string;
  occurrence_revision: number; input_version: number; plan_revision: number; authority_revision: string;
}
export interface ReportedProgress {
  assignmentId: string; direction: Direction; progressVersion: number;
  /** Only explicit latest reports; absent people remain unknown, never offboard. */
  people: { personId: string; latest: PersonAction | "unknown"; eventId: string | null }[];
  location: { stopPosition: number; eventId: string } | null;
  events: readonly Event[];
  qualification: "unqualified"; qualifiedBounds: null;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const integer = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n < 2147483647;
const actions: readonly string[] = ["arrived", "departed", "boarded", "not_here", "not_boarded", "alighted"];
const isPersonAction = (kind: string): kind is PersonAction => !["arrived", "departed"].includes(kind);

// Nonlocking selection is reread after canonical locks; it is not a capability.
export const PROGRESS_SOURCE_SQL = `/* progress:source */
 SELECT a.assignment_id::text,a.route_id::text,a.request_id::text,r.offer_id::text AS supply_offer_id,
 a.direction,r.driver_person_id::text AS driver_id,r.vehicle_id::text,r.plan_id::text,
 p.plan_revision,o.revision AS occurrence_revision,o.input_version,o.progress_version
 FROM dispatch_assignment_leg a
 JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.occurrence_id=a.occurrence_id AND r.direction=a.direction
 JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.plan_id=r.plan_id AND p.occurrence_id=r.occurrence_id
 JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
 JOIN occurrence o ON o.tenant_id=a.tenant_id AND o.occurrence_id=a.occurrence_id
 JOIN supply_offer s ON s.tenant_id=r.tenant_id AND s.offer_id=r.offer_id AND s.occurrence_id=r.occurrence_id
 JOIN request_leg rl ON rl.tenant_id=a.tenant_id AND rl.request_id=a.request_id AND rl.leg=a.direction
 WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.assignment_id=$3::uuid AND a.direction=$4
 AND a.active AND r.driver_person_id=$5::uuid AND s.driver_person_id=r.driver_person_id
 AND s.vehicle_id=r.vehicle_id AND s.status='confirmed' AND rl.intent='required' AND rl.state='assigned'
 AND o.status='scheduled' AND p.plan_revision=o.publication_revision AND q.occurrence_revision=o.revision`;
export const PROGRESS_HISTORY_SQL = `/* progress:history */
 SELECT command_id::text,actor_id::text,kind,stop_position,person_id::text,progress_version,recorded_at::text,
 occurrence_revision,input_version,plan_revision,authority_revision
 FROM driver_progress_observation WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid
 AND assignment_id=$3::uuid AND route_id=$4::uuid AND plan_id=$5::uuid AND direction=$6
 ORDER BY progress_version`;

function captureSelection(scope: LateScope, selected: ProgressSelection) {
  if (!scope || !selected || ![scope.tenantId, scope.occurrenceId, selected.assignmentId].every(id => typeof id === "string" && UUID.test(id))
    || !["outbound", "return"].includes(selected.direction)) return null;
  return Object.freeze({ tenantId: scope.tenantId, occurrenceId: scope.occurrenceId,
    assignmentId: selected.assignmentId, direction: selected.direction });
}
function captureCommand(input: ProgressCommand): Readonly<ProgressCommand> | null {
  if (!input || !UUID.test(input.commandId) || !input.action || !actions.includes(input.action.kind)
    || !integer(input.action.stopPosition) || ![input.expectedOccurrenceRevision, input.expectedInputVersion,
      input.expectedProgressVersion, input.expectedPlanRevision].every(integer)
    || input.expectedOccurrenceRevision < 1 || input.expectedPlanRevision < 1) return null;
  const action = input.action;
  if (isPersonAction(action.kind) && (!("personId" in action) || !UUID.test(action.personId))) return null;
  return Object.freeze({ commandId: input.commandId, assignmentId: input.assignmentId, direction: input.direction,
    expectedOccurrenceRevision: input.expectedOccurrenceRevision, expectedInputVersion: input.expectedInputVersion,
    expectedProgressVersion: input.expectedProgressVersion, expectedPlanRevision: input.expectedPlanRevision,
    action: Object.freeze(isPersonAction(action.kind) && "personId" in action
      ? { kind: action.kind, stopPosition: action.stopPosition, personId: action.personId }
      : { kind: action.kind as "arrived" | "departed", stopPosition: action.stopPosition }) });
}
function project(source: Source, members: readonly string[], events: readonly Event[]): ReportedProgress {
  const latestLocation = events.filter(e => e.kind === "arrived" || e.kind === "departed").at(-1);
  return { assignmentId: source.assignment_id, direction: source.direction, progressVersion: source.progress_version,
    people: members.map(personId => {
      const event = events.filter(e => e.person_id === personId && e.kind !== "not_here").at(-1);
      // Not-here reports never cancel an earlier boarded fact or establish not-boarded.
      return { personId, latest: event ? event.kind as PersonAction : "unknown", eventId: event?.command_id ?? null };
    }),
    location: latestLocation?.kind === "arrived" ? { stopPosition: latestLocation.stop_position, eventId: latestLocation.command_id } : null,
    events, qualification: "unqualified", qualifiedBounds: null };
}

export function createDriverProgressStore(originalServerSession: Readonly<ServerSessionIdentity>) {
  const identity = Object.freeze({ userId: originalServerSession.userId, sessionId: originalServerSession.sessionId });
  async function locked(db: LateSql, scope: LateScope, selected: ProgressSelection) {
    const tx = lateTransaction(db); // Refuses raw/cross-owner/finished transaction facades.
    const purpose = { tenantId: scope.tenantId, occurrenceId: scope.occurrenceId, purpose: "offer-own" as const };
    const authorization = await authorizeCurrentPurpose(tx, identity, purpose);
    if (!authorization.ok) return null;
    const grant = authorization.grant;
    const params = [scope.tenantId, scope.occurrenceId, selected.assignmentId, selected.direction, grant.principalId];
    const read = async () => {
      const rows = (await db.query<Source>(PROGRESS_SOURCE_SQL, params)).rows;
      const s = rows.length === 1 ? rows[0] : undefined;
      return s && s.assignment_id === selected.assignmentId && s.direction === selected.direction && s.driver_id === grant.principalId
        && [s.route_id,s.request_id,s.supply_offer_id,s.driver_id,s.vehicle_id,s.plan_id].every(id => UUID.test(id))
        && [s.plan_revision,s.occurrence_revision,s.input_version,s.progress_version].every(integer) ? structuredClone(s) : null;
    };
    const first = await read();
    if (!first) return null;
    const environment = (await db.query<{ isolation: string }>("/* progress:isolation */ SELECT current_setting('transaction_isolation') AS isolation")).rows;
    if (environment.length !== 1 || environment[0]?.isolation !== "read committed") throw new LateInfrastructureError("progress requires READ COMMITTED");
    await db.query(`/* progress:occurrence-lock */ SELECT o.occurrence_id FROM occurrence o JOIN tenant_stream t USING(tenant_id)
      WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid FOR UPDATE OF o,t`, [scope.tenantId,scope.occurrenceId]);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:occ-input:' || $1 || ':' || $2,0))", [scope.tenantId,scope.occurrenceId]);
    await db.query(`/* progress:request-lock */ SELECT request_id FROM ride_request WHERE tenant_id=$1::uuid
      AND occurrence_id=$2::uuid AND request_id=$3::uuid FOR UPDATE`, [scope.tenantId,scope.occurrenceId,first.request_id]);
    await db.query(`/* progress:supply-lock */ SELECT offer_id FROM supply_offer WHERE tenant_id=$1::uuid
      AND occurrence_id=$2::uuid AND offer_id=$3::uuid FOR UPDATE`, [scope.tenantId,scope.occurrenceId,first.supply_offer_id]);
    for (const [kind, id] of [["driver",first.driver_id],["vehicle",first.vehicle_id]].sort((a,b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`, "en"))) {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:resource:' || $1 || ':' || $2,0))", [kind,id]);
    }
    if (!await recheckCurrentPurpose(tx, grant, purpose)) return null;
    const source = await read();
    if (!source || ["route_id","request_id","supply_offer_id","driver_id","vehicle_id","plan_id"].some(k => source[k] !== first[k])) return null;
    const people = (await db.query<{ person_id: string; rider_active: boolean }>(`/* progress:members */
      SELECT ap.person_id::text,rr.active AS rider_active FROM dispatch_assignment_person ap JOIN request_rider_leg rr
      ON rr.tenant_id=ap.tenant_id AND rr.request_id=ap.request_id AND rr.person_id=ap.person_id AND rr.leg=ap.direction
      WHERE ap.tenant_id=$1::uuid AND ap.occurrence_id=$2::uuid AND ap.assignment_id=$3::uuid AND ap.direction=$4
      AND ap.request_id=$5::uuid AND rr.occurrence_id=ap.occurrence_id AND ap.active ORDER BY ap.person_id`,
    [scope.tenantId,scope.occurrenceId,selected.assignmentId,selected.direction,source.request_id])).rows;
    const members = people.map(p => p.person_id);
    if (!members.length || people.some(p => p.rider_active !== true) || new Set(members).size !== members.length || members.some(id => !UUID.test(id))) return null;
    const history = (await db.query<Event>(PROGRESS_HISTORY_SQL,
      [scope.tenantId,scope.occurrenceId,source.assignment_id,source.route_id,source.plan_id,source.direction])).rows;
    if (history.some((e,i) => !UUID.test(e.command_id) || e.actor_id !== grant.principalId || !actions.includes(e.kind)
      || !integer(e.stop_position) || !integer(e.progress_version) || e.progress_version > source.progress_version
      || !integer(e.occurrence_revision) || e.occurrence_revision < 1 || !integer(e.input_version)
      || e.plan_revision !== source.plan_revision || !/^[0-9a-f]{64}$/.test(e.authority_revision)
      || (i > 0 && history[i-1]!.progress_version >= e.progress_version) || !Number.isFinite(Date.parse(e.recorded_at))
      || (isPersonAction(e.kind) ? e.person_id === null || !members.includes(e.person_id) : e.person_id !== null))) {
      throw new LateInfrastructureError("invalid stored progress lineage");
    }
    return { tx, purpose, grant, source, members, history };
  }
  return {
    async read(db: LateSql, scope: LateScope, selection: ProgressSelection): Promise<ReportedProgress | null> {
      const key = captureSelection(scope, selection);
      if (!key) return null;
      const current = await locked(db, key, key);
      if (!current || !await recheckCurrentPurpose(current.tx, current.grant, current.purpose)) return null;
      return project(current.source, current.members, structuredClone(current.history));
    },
    async record(db: LateSql, scope: LateScope, input: ProgressCommand): Promise<ProgressResult> {
      const key = captureSelection(scope, input), command = captureCommand(input);
      if (!key || !command) return { code: "invalid" };
      const current = await locked(db, key, key);
      if (!current) return { code: "forbidden" };
      const { source, history, members, tx, grant, purpose } = current;
      const digest = createHash("sha256").update(JSON.stringify(["driver-progress-v1",key,command])).digest("hex");
      const receipts = (await db.query<{ payload_digest: string; result: ProgressRecorded }>(`/* progress:receipt */
        SELECT payload_digest,result FROM command_receipt WHERE tenant_id=$1::uuid AND actor_id=$2::uuid AND command_id=$3::uuid`,
      [key.tenantId,grant.principalId,command.commandId])).rows;
      if (receipts.length) {
        const receipt = receipts.length === 1 ? receipts[0] : undefined;
        if (!receipt || receipt.payload_digest !== digest) return { code: "idempotency_conflict" };
        if (!await recheckCurrentPurpose(tx, grant, purpose)) return { code: "forbidden" };
        const r = receipt.result;
        if (r?.code !== "recorded" || r.commandId !== command.commandId || r.assignmentId !== key.assignmentId
          || r.direction !== key.direction || !integer(r.progressVersion) || r.progressVersion > source.progress_version
          || r.requiresRemainingRouteRecheck !== true) throw new LateInfrastructureError("invalid progress receipt");
        return { code: "recorded", commandId: command.commandId, assignmentId: key.assignmentId, direction: key.direction,
          progressVersion: r.progressVersion, replay: true, requiresRemainingRouteRecheck: true };
      }
      if (source.occurrence_revision !== command.expectedOccurrenceRevision || source.input_version !== command.expectedInputVersion
        || source.progress_version !== command.expectedProgressVersion || source.plan_revision !== command.expectedPlanRevision) return { code: "version_conflict" };
      const action = command.action;
      const stops = (await db.query<{ position: number }>(`/* progress:stop */ SELECT position FROM dispatch_stop
        WHERE tenant_id=$1::uuid AND route_id=$2::uuid AND position=$3`, [key.tenantId,source.route_id,action.stopPosition])).rows;
      if (stops.length !== 1 || stops[0]?.position !== action.stopPosition) return { code: "forbidden" };
      if ("personId" in action && !members.includes(action.personId)) return { code: "forbidden" };
      const reported = project(source, members, history);
      const previous = "personId" in action ? reported.people.find(p => p.personId === action.personId)?.latest : undefined;
      if (action.kind !== "arrived" && reported.location?.stopPosition !== action.stopPosition) return { code: "invalid_transition" };
      if ((action.kind === "boarded" && ["boarded","alighted"].includes(previous ?? ""))
        || (action.kind === "alighted" && previous !== "boarded")
        || (action.kind === "not_boarded" && ["boarded","alighted"].includes(previous ?? ""))) return { code: "invalid_transition" };
      if (!await recheckCurrentPurpose(tx, grant, purpose)) return { code: "forbidden" };
      const advanced = (await db.query<{ progress_version: number }>(`/* progress:advance */ UPDATE occurrence SET progress_version=progress_version+1
        WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND status='scheduled' AND revision=$3 AND input_version=$4
        AND progress_version=$5 AND publication_revision=$6 AND progress_version<2147483646 RETURNING progress_version`,
      [key.tenantId,key.occurrenceId,source.occurrence_revision,source.input_version,source.progress_version,source.plan_revision])).rows;
      if (advanced.length !== 1 || advanced[0]?.progress_version !== source.progress_version + 1) throw new LateInfrastructureError("progress revision race; rollback required");
      const nextVersion = advanced[0].progress_version;
      const tenant = (await db.query<{ version: number }>(`/* progress:tenant-advance */ UPDATE tenant_stream SET version=version+1
        WHERE tenant_id=$1::uuid AND version=$2 AND version<2147483646 RETURNING version`, [key.tenantId,Number(grant.tenantVersion)])).rows;
      if (tenant.length !== 1 || tenant[0]?.version !== Number(grant.tenantVersion)+1) throw new LateInfrastructureError("progress tenant race; rollback required");
      const inserted = (await db.query(`/* progress:append */ INSERT INTO driver_progress_observation
        (tenant_id,occurrence_id,assignment_id,route_id,plan_id,direction,command_id,actor_id,kind,stop_position,person_id,
         occurrence_revision,input_version,plan_revision,progress_version,authority_revision,recorded_at)
        VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7::uuid,$8::uuid,$9,$10,$11::uuid,$12,$13,$14,$15,$16,clock_timestamp()) RETURNING command_id`,
      [key.tenantId,key.occurrenceId,key.assignmentId,source.route_id,source.plan_id,key.direction,command.commandId,grant.principalId,
        action.kind,action.stopPosition,"personId" in action ? action.personId : null,source.occurrence_revision,source.input_version,
        source.plan_revision,nextVersion,grant.authorityRevision])).rows;
      if (inserted.length !== 1 || inserted[0]?.command_id !== command.commandId) throw new LateInfrastructureError("progress append failed; rollback required");
      const result: ProgressRecorded = { code: "recorded", commandId: command.commandId, assignmentId: key.assignmentId,
        direction: key.direction, progressVersion: nextVersion, replay: false, requiresRemainingRouteRecheck: true };
      const receipt = (await db.query(`/* progress:receipt-write */ INSERT INTO command_receipt
        (tenant_id,actor_id,command_id,payload_digest,result,committed_version,created_at)
        VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5::jsonb,$6,clock_timestamp()) RETURNING command_id`,
      [key.tenantId,grant.principalId,command.commandId,digest,JSON.stringify(result),tenant[0].version])).rows;
      if (receipt.length !== 1 || receipt[0]?.command_id !== command.commandId) throw new LateInfrastructureError("progress receipt race; rollback required");
      // Our own tenant advance legitimately stales the original grant. Re-enter
      // actual authorization from the same captured server identity; never copy
      // or relabel a grant. This brackets awaited writes and catches expiry or
      // source changes before the transaction owner may commit the batch.
      const final = await authorizeCurrentPurpose(tx, identity, purpose);
      if (!final.ok || final.grant.principalId !== grant.principalId
        || final.grant.tenantVersion !== String(tenant[0].version)) {
        throw new LateInfrastructureError("progress authority changed; rollback required");
      }
      const finalSource = (await db.query<Source>(PROGRESS_SOURCE_SQL,
        [key.tenantId,key.occurrenceId,key.assignmentId,key.direction,grant.principalId])).rows;
      const last = finalSource.length === 1 ? finalSource[0] : undefined;
      if (!last || last.progress_version !== nextVersion
        || ["assignment_id","route_id","request_id","supply_offer_id","direction","driver_id","vehicle_id","plan_id",
          "plan_revision","occurrence_revision","input_version"].some(field => last[field] !== source[field])
        || !await recheckCurrentPurpose(tx, final.grant, purpose)) {
        throw new LateInfrastructureError("progress source or authority changed; rollback required");
      }
      return result;
    },
  };
}
