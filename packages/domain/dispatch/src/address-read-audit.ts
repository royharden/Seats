/** Concrete append-only DATA sink, never an access/identity/contact grant.
 * The real card reader captures these ids from its protected SQL source and
 * invokes this on its SAME owned transaction before final private-session,
 * current-contact/purpose and DB-time checks. No callback/membership substitute.
 * Late denial or failure must roll back before any private view is released.
 */
import { lateTransaction, type LateSql } from "../../late/src/postgres.ts";

export interface DriverCardAddressAccess {
  tenantId: string; occurrenceId: string; assignmentId: string; routeId: string;
  planId: string; planRevision: number; requestId: string; requestVersion: number;
  direction: "outbound" | "return"; pickupSnapshotId: string; driverPersonId: string;
}
export class DriverCardAuditUnavailable extends Error {
  constructor() { super("Address access audit is unavailable."); }
}
const keys = ["tenantId", "occurrenceId", "assignmentId", "routeId", "planId", "planRevision", "requestId", "requestVersion", "direction", "pickupSnapshotId", "driverPersonId"] as const;
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const revision = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v < 2147483647;
function capture(value: DriverCardAddressAccess): Readonly<DriverCardAddressAccess> {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value, k))) throw new DriverCardAuditUnavailable();
  const v = Object.freeze(Object.fromEntries(keys.map(k => [k, value[k]]))) as unknown as Readonly<DriverCardAddressAccess>;
  if (![v.tenantId, v.occurrenceId, v.assignmentId, v.routeId, v.planId, v.requestId, v.pickupSnapshotId, v.driverPersonId].every(uuid)
    || !revision(v.planRevision) || !revision(v.requestVersion) || !["outbound", "return"].includes(v.direction)) throw new DriverCardAuditUnavailable();
  return v;
}

export const DRIVER_CARD_ADDRESS_ACCESS_SQL = `/* driver-card:address-access-audit */
 INSERT INTO driver_card_address_access
 (tenant_id,occurrence_id,assignment_id,route_id,plan_id,plan_revision,request_id,request_version,direction,pickup_snapshot_id,actor_id)
 SELECT a.tenant_id,a.occurrence_id,a.assignment_id,a.route_id,r.plan_id,p.plan_revision,a.request_id,a.request_version,a.direction,a.pickup_snapshot_id,r.driver_person_id
 FROM dispatch_assignment_leg a
 JOIN dispatch_route r ON r.tenant_id=a.tenant_id AND r.route_id=a.route_id AND r.occurrence_id=a.occurrence_id AND r.direction=a.direction
 JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.plan_id=r.plan_id AND p.occurrence_id=r.occurrence_id
 JOIN dispatch_proposal q ON q.tenant_id=p.tenant_id AND q.occurrence_id=p.occurrence_id AND q.proposal_id=p.proposal_id
 JOIN occurrence o ON o.tenant_id=a.tenant_id AND o.occurrence_id=a.occurrence_id
 JOIN ride_request req ON req.tenant_id=a.tenant_id AND req.request_id=a.request_id AND req.occurrence_id=a.occurrence_id
 WHERE a.tenant_id=$1::uuid AND a.occurrence_id=$2::uuid AND a.assignment_id=$3::uuid AND a.route_id=$4::uuid
 AND r.plan_id=$5::uuid AND p.plan_revision=$6 AND a.request_id=$7::uuid AND a.request_version=$8 AND a.direction=$9
 AND a.pickup_snapshot_id=$10::uuid AND r.driver_person_id=$11::uuid AND a.active
 AND req.version=a.request_version AND req.pickup_snapshot_id=a.pickup_snapshot_id
 AND o.status='scheduled' AND p.plan_revision=o.publication_revision AND q.occurrence_revision=o.revision
 AND a.tenant_id=nullif(current_setting('seats.tenant_id',true),'')::uuid
 AND r.driver_person_id=nullif(current_setting('seats.actor_id',true),'')::uuid
 AND current_user='seats_app' AND session_user='seats_app'
 AND current_setting('transaction_isolation')='read committed'
 RETURNING access_id::text,tenant_id::text,occurrence_id::text,assignment_id::text,route_id::text,plan_id::text,
 plan_revision,request_id::text,request_version,direction,pickup_snapshot_id::text,actor_id::text,event_kind,recorded_at::text,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,
 current_user AS actor_role,session_user AS login_role,current_setting('transaction_isolation') AS isolation`;

/** Row presence is an audit receipt only; no read or role authority is returned. */
export async function appendDriverCardAddressAccess(db: LateSql, selection: DriverCardAddressAccess): Promise<{ accessId: string; recordedAt: string }> {
  try {
    const key = capture(selection); // immutable original SQL tuple before await
    lateTransaction(db); // rejects raw/copied/cross-owner/finished facades
    const rows = (await db.query<Record<string, unknown>>(DRIVER_CARD_ADDRESS_ACCESS_SQL, [key.tenantId, key.occurrenceId,
      key.assignmentId, key.routeId, key.planId, key.planRevision, key.requestId, key.requestVersion, key.direction, key.pickupSnapshotId, key.driverPersonId])).rows;
    lateTransaction(db);
    const row = rows.length === 1 ? rows[0] : undefined;
    if (!row || !uuid(row.access_id) || row.tenant_id !== key.tenantId || row.occurrence_id !== key.occurrenceId
      || row.assignment_id !== key.assignmentId || row.route_id !== key.routeId || row.plan_id !== key.planId || row.plan_revision !== key.planRevision
      || row.request_id !== key.requestId || row.request_version !== key.requestVersion || row.direction !== key.direction
      || row.pickup_snapshot_id !== key.pickupSnapshotId || row.actor_id !== key.driverPersonId || row.event_kind !== "driver-card-address-release"
      || row.context_tenant !== key.tenantId || row.context_actor !== key.driverPersonId || row.actor_role !== "seats_app" || row.login_role !== "seats_app"
      || row.isolation !== "read committed" || typeof row.recorded_at !== "string" || !Number.isFinite(Date.parse(row.recorded_at))) throw new DriverCardAuditUnavailable();
    return { accessId: row.access_id, recordedAt: row.recorded_at }; // raw DB precision retained
  } catch { throw new DriverCardAuditUnavailable(); }
}
