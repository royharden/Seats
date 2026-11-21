/** Canonical proposal reader; no missing-row allowance and no placeholder switch. */
import { randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import type { DeliverySafety } from "./outbound.ts";

export function createSqlDeliverySafety(contactToken: DeliverySafety["contactToken"], publicBaseUrl?: string): DeliverySafety {
  return { contactToken, ...(publicBaseUrl ? { publicBaseUrl } : {}), async stopAll(tx,auth) {
    const rows=await tx.query<{stop_all:boolean}>(
      "SELECT seats_lock_messaging_policy($1::uuid) AS stop_all",[auth.tenantId]);
    return rows.length !== 1 || rows[0]!.stop_all !== false;
  } };
}
export interface PolicyOperator {
  /** D29 actual current server identity/purpose and leader capability; checked while row locked. */
  requireCurrentLeader(tx: Tx, auth: AuthorizedContext): Promise<void>;
}
export async function changeStopAll(tx: Tx,auth: AuthorizedContext,stopAll: boolean,operator: PolicyOperator) {
  await operator.requireCurrentLeader(tx,auth);
  await tx.query("SELECT revision FROM ward_messaging_policy WHERE tenant_id=$1::uuid FOR UPDATE",[auth.tenantId]);
  await operator.requireCurrentLeader(tx,auth); // recheck after lock wait
  const rows=await tx.query<{revision:string}>(`INSERT INTO ward_messaging_policy(tenant_id,stop_all,changed_by)
    VALUES($1::uuid,$2,$3::uuid) ON CONFLICT(tenant_id) DO UPDATE SET stop_all=EXCLUDED.stop_all,
    changed_by=EXCLUDED.changed_by,changed_at=clock_timestamp(),revision=nextval('messaging_policy_revision_seq')
    RETURNING revision::text`,[auth.tenantId,stopAll,auth.actorId]);
  const row=rows[0];
  if (rows.length!==1 || typeof row?.revision!=="string" || !/^[1-9][0-9]*$/.test(row.revision)) {
    throw new Error("Current messaging policy unavailable");
  }
  await tx.query(`INSERT INTO ward_messaging_policy_event(tenant_id,event_id,revision,stop_all,actor_id)
    VALUES($1::uuid,$2::uuid,$3::bigint,$4,$5::uuid)`,[auth.tenantId,randomUUID(),row.revision,stopAll,auth.actorId]);
  return row;
}
