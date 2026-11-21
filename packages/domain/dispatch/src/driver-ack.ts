/** Explicit own-driver route acknowledgment. Viewing, progress and delivery never call this store. */
import { createHash } from "node:crypto";
import { authorizeCurrentPurpose, recheckCurrentPurpose, type ServerSessionIdentity } from "../../auth/src/current-purpose.ts";
import { lateTransaction, LateInfrastructureError, type LateScope, type LateSql } from "../../late/src/postgres.ts";

export interface DriverAckSelection { assignmentId: string; direction: "outbound" | "return" }
export interface DriverAckCommand extends DriverAckSelection {
  commandId: string; expectedTenantVersion: number; expectedOccurrenceRevision: number; expectedInputVersion: number; expectedPlanRevision: number;
}
export interface DriverAckView extends DriverAckSelection {
  acknowledged: boolean; acknowledgedAt: string | null;
  context: { tenantId: string; occurrenceId: string; tenantVersion: number; occurrenceRevision: number; inputVersion: number; planRevision: number };
}
export interface DriverAckRecorded extends DriverAckSelection {
  code: "acknowledged"; commandId: string; acknowledgedAt: string; alreadyAcknowledged: boolean; replay: boolean; committedVersion: number;
}
export type DriverAckResult = DriverAckRecorded | { code: "forbidden" | "invalid" | "version_conflict" | "idempotency_conflict" };
interface Row extends Record<string, unknown> {
  assignment_id: string; direction: DriverAckSelection["direction"]; route_id: string; plan_id: string; driver_id: string;
  occurrence_revision: number; input_version: number; plan_revision: number; acknowledged_at: string | null;
  request_id: string; assignment_request_version: number; current_request_version: number;
  pickup_snapshot_id: string; current_pickup_snapshot_id: string; request_intent: string; request_state: string;
  offer_id: string; offer_status: string; offer_driver_id: string; route_vehicle_id: string; offer_vehicle_id: string;
  route_driver_commitment: string; route_vehicle_commitment: string; offer_driver_commitment: string; offer_vehicle_commitment: string;
  assigned_people: string[]; current_people: string[]; inactive_assigned_people: number;
}
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 2147483647;
const timestamp = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
export const DRIVER_ACK_SOURCE_SQL = `/* driver-ack:source */
 SELECT a.assignment_id::text,a.direction,r.route_id::text,r.plan_id::text,r.driver_person_id::text AS driver_id,
 o.revision AS occurrence_revision,o.input_version,p.plan_revision,k.acknowledged_at::text,
 a.request_id::text,a.request_version AS assignment_request_version,req.version AS current_request_version,
 a.pickup_snapshot_id::text,req.pickup_snapshot_id::text AS current_pickup_snapshot_id,
 rl.intent AS request_intent,rl.state AS request_state,s.offer_id::text,s.status AS offer_status,
 s.driver_person_id::text AS offer_driver_id,r.vehicle_id::text AS route_vehicle_id,s.vehicle_id::text AS offer_vehicle_id,
 r.driver_commitment_id::text AS route_driver_commitment,r.vehicle_commitment_id::text AS route_vehicle_commitment,
 sl.driver_commitment_id::text AS offer_driver_commitment,sl.vehicle_commitment_id::text AS offer_vehicle_commitment,
 ARRAY(SELECT ap.person_id::text FROM dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id
   AND ap.occurrence_id=a.occurrence_id AND ap.assignment_id=a.assignment_id AND ap.request_id=a.request_id AND ap.direction=a.direction ORDER BY ap.person_id) AS assigned_people,
 (SELECT count(*)::integer FROM dispatch_assignment_person ap WHERE ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND NOT ap.active) AS inactive_assigned_people,
 ARRAY(SELECT rp.person_id::text FROM request_person rp JOIN request_rider_leg rr ON rr.tenant_id=rp.tenant_id
   AND rr.request_id=rp.request_id AND rr.person_id=rp.person_id AND rr.occurrence_id=a.occurrence_id AND rr.leg=a.direction
   WHERE rp.tenant_id=a.tenant_id AND rp.request_id=a.request_id AND rr.active ORDER BY rp.person_id) AS current_people
 FROM dispatch_assignment_leg a JOIN dispatch_route r
 ON r.tenant_id=a.tenant_id AND r.occurrence_id=a.occurrence_id AND r.route_id=a.route_id AND r.direction=a.direction
 JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id AND p.plan_id=r.plan_id
 JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
 JOIN occurrence o ON o.tenant_id=a.tenant_id AND o.occurrence_id=a.occurrence_id
 LEFT JOIN ride_request req ON req.tenant_id=a.tenant_id AND req.request_id=a.request_id AND req.occurrence_id=a.occurrence_id
 LEFT JOIN request_leg rl ON rl.tenant_id=a.tenant_id AND rl.request_id=a.request_id AND rl.leg=a.direction
 LEFT JOIN supply_offer s ON s.tenant_id=r.tenant_id AND s.offer_id=r.offer_id AND s.occurrence_id=r.occurrence_id
 LEFT JOIN supply_offer_leg sl ON sl.tenant_id=s.tenant_id AND sl.offer_id=s.offer_id AND sl.leg=a.direction
 LEFT JOIN dispatch_driver_ack k ON k.tenant_id=r.tenant_id AND k.route_id=r.route_id AND k.plan_id=r.plan_id AND k.driver_person_id=r.driver_person_id
 WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.assignment_id=$3::uuid AND a.direction=$4
 AND a.active AND r.driver_person_id=$5::uuid AND o.status='scheduled'
 AND p.plan_revision=o.publication_revision AND q.occurrence_revision=o.revision`;

/** Current source facts are read on every pass, not inferred from a.active or
 * a future invalidation worker. Party arrays are dense exact sets, never a
 * filtered list that hides withdrawn/missing assigned people. */
function currentFacts(row: Row, actor: string): boolean {
  const people = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0
    && Array.from(value).every(uuid) && new Set(value).size === value.length;
  return uuid(row.request_id) && integer(row.assignment_request_version) && row.assignment_request_version > 0
    && row.current_request_version === row.assignment_request_version && uuid(row.pickup_snapshot_id)
    && row.current_pickup_snapshot_id === row.pickup_snapshot_id && row.request_intent === "required" && row.request_state === "assigned"
    && uuid(row.offer_id) && row.offer_status === "confirmed" && row.offer_driver_id === actor
    && uuid(row.route_vehicle_id) && row.offer_vehicle_id === row.route_vehicle_id
    && uuid(row.route_driver_commitment) && uuid(row.route_vehicle_commitment)
    && row.offer_driver_commitment === row.route_driver_commitment && row.offer_vehicle_commitment === row.route_vehicle_commitment
    && row.inactive_assigned_people === 0 && people(row.assigned_people) && people(row.current_people)
    && JSON.stringify([...row.assigned_people].sort()) === JSON.stringify([...row.current_people].sort());
}
function sourceStamp(row: Row): string {
  return JSON.stringify([row.assignment_id,row.direction,row.route_id,row.plan_id,row.driver_id,row.occurrence_revision,row.input_version,row.plan_revision,
    row.request_id,row.assignment_request_version,row.current_request_version,row.pickup_snapshot_id,row.current_pickup_snapshot_id,row.request_intent,row.request_state,
    row.offer_id,row.offer_status,row.offer_driver_id,row.route_vehicle_id,row.offer_vehicle_id,row.route_driver_commitment,row.route_vehicle_commitment,
    row.offer_driver_commitment,row.offer_vehicle_commitment,[...row.assigned_people].sort(),[...row.current_people].sort(),row.inactive_assigned_people]);
}

export function createDriverAckStore(originalSession: Readonly<ServerSessionIdentity>) {
  const identity = originalSession;
  function capture(scope: LateScope, input: DriverAckSelection) {
    if (!scope || !input || ![scope.tenantId, scope.occurrenceId, input.assignmentId].every(uuid)
      || !["outbound", "return"].includes(input.direction)) return null;
    return Object.freeze({ tenantId: scope.tenantId, occurrenceId: scope.occurrenceId, assignmentId: input.assignmentId, direction: input.direction });
  }
  async function locked(db: LateSql, key: NonNullable<ReturnType<typeof capture>>) {
    const tx = lateTransaction(db), purpose = { tenantId: key.tenantId, occurrenceId: key.occurrenceId, purpose: "offer-own" as const };
    const initial = await authorizeCurrentPurpose(tx, identity, purpose); if (!initial.ok) return null;
    const actor = initial.grant.principalId, params = [key.tenantId, key.occurrenceId, key.assignmentId, key.direction, actor];
    async function read() {
      const rows = (await db.query<Row>(DRIVER_ACK_SOURCE_SQL, params)).rows; const row = rows.length === 1 ? rows[0] : undefined;
      return row && row.assignment_id === key.assignmentId && row.direction === key.direction && row.driver_id === actor
        && uuid(row.route_id) && uuid(row.plan_id) && [row.occurrence_revision, row.input_version, row.plan_revision].every(integer)
        && row.occurrence_revision > 0 && row.plan_revision > 0 && currentFacts(row, actor) && (row.acknowledged_at === null || timestamp(row.acknowledged_at)) ? structuredClone(row) : null;
    }
    const before = await read(); if (!before) return null;
    const isolation = (await db.query<{ isolation: string }>("/* driver-ack:isolation */ SELECT current_setting('transaction_isolation') AS isolation")).rows;
    if (isolation.length !== 1 || isolation[0]?.isolation !== "read committed") throw new LateInfrastructureError("ack requires READ COMMITTED");
    const lockedRows = (await db.query<{ occurrence_id: string }>(`/* driver-ack:scope-lock */
      SELECT o.occurrence_id::text FROM occurrence o JOIN tenant_stream t USING(tenant_id)
      WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid FOR UPDATE OF o,t`, [key.tenantId, key.occurrenceId])).rows;
    if (lockedRows.length !== 1 || lockedRows[0]?.occurrence_id !== key.occurrenceId) return null;
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('seats:occ-input:' || $1 || ':' || $2,0))", [key.tenantId, key.occurrenceId]);
    // dispatch_route is SELECT/INSERT-only for seats_app. The canonical
    // occurrence/tenant and authority mutexes enclose this current source read;
    // do not invent UPDATE permission merely to take a route row lock.
    const route = (await db.query<{ route_id: string }>(`/* driver-ack:route-check */ SELECT route_id::text FROM dispatch_route
      WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND route_id=$3::uuid
      AND plan_id=$4::uuid AND driver_person_id=$5::uuid`, [key.tenantId, key.occurrenceId, before.route_id, before.plan_id, actor])).rows;
    if (route.length !== 1 || route[0]?.route_id !== before.route_id) return null;
    const granted = await authorizeCurrentPurpose(tx, identity, purpose);
    if (!granted.ok || granted.grant.principalId !== actor) return null;
    const row = await read(); if (!row || row.route_id !== before.route_id || row.plan_id !== before.plan_id) return null;
    const tenantVersion = Number(granted.grant.tenantVersion);
    if (!integer(tenantVersion) || !await recheckCurrentPurpose(tx, granted.grant, purpose)) return null;
    return { row, read, actor, grant: granted.grant, tenantVersion, tx, purpose };
  }
  return {
    async read(db: LateSql, scope: LateScope, input: DriverAckSelection): Promise<DriverAckView | null> {
      const key = capture(scope, input); if (!key) return null;
      const current = await locked(db, key); if (!current) return null;
      if (!await recheckCurrentPurpose(current.tx, current.grant, current.purpose)) return null;
      const final = await current.read();
      if (!final || sourceStamp(final) !== sourceStamp(current.row)) return null;
      return { assignmentId: key.assignmentId, direction: key.direction, acknowledged: current.row.acknowledged_at !== null,
        acknowledgedAt: current.row.acknowledged_at === null ? null : new Date(current.row.acknowledged_at).toISOString(),
        context: { tenantId: key.tenantId, occurrenceId: key.occurrenceId, tenantVersion: current.tenantVersion,
          occurrenceRevision: current.row.occurrence_revision, inputVersion: current.row.input_version, planRevision: current.row.plan_revision } };
    },
    async record(db: LateSql, scope: LateScope, input: DriverAckCommand): Promise<DriverAckResult> {
      const key = capture(scope, input);
      if (!key || !uuid(input.commandId) || ![input.expectedTenantVersion, input.expectedOccurrenceRevision, input.expectedInputVersion, input.expectedPlanRevision].every(integer)
        || input.expectedOccurrenceRevision < 1 || input.expectedPlanRevision < 1) return { code: "invalid" };
      const command = Object.freeze({ commandId: input.commandId, expectedTenantVersion: input.expectedTenantVersion,
        expectedOccurrenceRevision: input.expectedOccurrenceRevision, expectedInputVersion: input.expectedInputVersion, expectedPlanRevision: input.expectedPlanRevision });
      const current = await locked(db, key); if (!current) return { code: "forbidden" };
      const digest = createHash("sha256").update(JSON.stringify(["driver-ack-v1", key, command])).digest("hex");
      const receipts = (await db.query<{ payload_digest: string; result: DriverAckRecorded }>(`/* driver-ack:receipt */
        SELECT payload_digest,result FROM command_receipt WHERE tenant_id=$1::uuid AND actor_id=$2::uuid AND command_id=$3::uuid`,
      [key.tenantId, current.actor, command.commandId])).rows;
      if (receipts.length) {
        const receipt = receipts.length === 1 ? receipts[0] : undefined;
        if (!receipt || receipt.payload_digest !== digest) return { code: "idempotency_conflict" };
        const result = receipt.result;
        const finalSource = await current.read();
        if (!finalSource || sourceStamp(finalSource) !== sourceStamp(current.row)) throw new LateInfrastructureError("ack current source changed; rollback required");
        if (result?.code !== "acknowledged" || result.commandId !== command.commandId || result.assignmentId !== key.assignmentId
          || result.direction !== key.direction || !timestamp(result.acknowledgedAt) || !integer(result.committedVersion)
          || result.committedVersion !== command.expectedTenantVersion + 1 || result.committedVersion > current.tenantVersion
          || typeof result.alreadyAcknowledged !== "boolean" || result.replay !== false || current.row.acknowledged_at === null
          || new Date(current.row.acknowledged_at).toISOString() !== result.acknowledgedAt
          || !await recheckCurrentPurpose(current.tx, current.grant, current.purpose)) throw new LateInfrastructureError("invalid ack receipt");
        return { code: "acknowledged", commandId: command.commandId, assignmentId: key.assignmentId, direction: key.direction,
          acknowledgedAt: result.acknowledgedAt, alreadyAcknowledged: result.alreadyAcknowledged, committedVersion: result.committedVersion, replay: true };
      }
      const row = current.row;
      if (current.tenantVersion !== command.expectedTenantVersion || row.occurrence_revision !== command.expectedOccurrenceRevision
        || row.input_version !== command.expectedInputVersion || row.plan_revision !== command.expectedPlanRevision) return { code: "version_conflict" };
      const alreadyAcknowledged = row.acknowledged_at !== null;
      let at = row.acknowledged_at;
      if (at === null) {
        const created = (await db.query<{ acknowledged_at: string }>(`/* driver-ack:insert */
          INSERT INTO dispatch_driver_ack(tenant_id,plan_id,route_id,driver_person_id,command_id,acknowledged_at)
          VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,clock_timestamp()) RETURNING acknowledged_at::text`,
        [key.tenantId, row.plan_id, row.route_id, current.actor, command.commandId])).rows;
        if (created.length !== 1 || !timestamp(created[0]?.acknowledged_at)) throw new LateInfrastructureError("ack insert unavailable");
        at = created[0]!.acknowledged_at;
      }
      const advanced = (await db.query<{ version: number }>(`/* driver-ack:advance */ UPDATE tenant_stream SET version=version+1
        WHERE tenant_id=$1::uuid AND version=$2 AND version<2147483646 RETURNING version`, [key.tenantId, current.tenantVersion])).rows;
      if (advanced.length !== 1 || advanced[0]?.version !== current.tenantVersion + 1) throw new LateInfrastructureError("ack version race");
      const result: DriverAckRecorded = { code: "acknowledged", commandId: command.commandId, assignmentId: key.assignmentId,
        direction: key.direction, acknowledgedAt: new Date(at).toISOString(), alreadyAcknowledged, replay: false, committedVersion: advanced[0].version };
      const written = (await db.query<{ command_id: string }>(`/* driver-ack:receipt-write */ INSERT INTO command_receipt
        (tenant_id,actor_id,command_id,payload_digest,result,committed_version,created_at)
        VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5::jsonb,$6,clock_timestamp()) RETURNING command_id`,
      [key.tenantId, current.actor, command.commandId, digest, JSON.stringify(result), result.committedVersion])).rows;
      if (written.length !== 1 || written[0]?.command_id !== command.commandId) throw new LateInfrastructureError("ack receipt unavailable");
      const final = await authorizeCurrentPurpose(current.tx, identity, current.purpose), last = await current.read();
      if (!final.ok || final.grant.principalId !== current.actor || final.grant.tenantVersion !== String(result.committedVersion)
        || !last || sourceStamp(last) !== sourceStamp(row) || last.route_id !== row.route_id || last.plan_id !== row.plan_id || last.occurrence_revision !== row.occurrence_revision
        || last.input_version !== row.input_version || last.plan_revision !== row.plan_revision || last.acknowledged_at === null
        || new Date(last.acknowledged_at).toISOString() !== result.acknowledgedAt
        || !await recheckCurrentPurpose(current.tx, final.grant, current.purpose)) throw new LateInfrastructureError("ack authority changed; rollback required");
      return result;
    },
  };
}
