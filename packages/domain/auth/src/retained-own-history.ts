import type { Tx } from "@seats/db";
import type { HistoryLeg } from "../../history/projection.ts";
import { historyDate, historyWindow, isSunday, retainedPickup, retainedSunday } from "../../history/window.ts";
import type { RetentionConfig } from "../../privacy/retention.ts";
import type { ServerSessionIdentity } from "./current-purpose.ts";

/** Owner RPCs must validate the live original identity, ward, owned attachment
 * and history purpose. The selection covers one source epoch; watermark is the
 * producer's committed prefix and complete_through the applied projection prefix.
 * The batch RPC must certify an exhaustive set for that exact selection or
 * yield no envelope. Owner reads must serialize with authority, attachment,
 * policy and display writers through transaction completion. Under READ
 * COMMITTED an unprotected matching version is insufficient. The database
 * owner must allow the selected policy only for the supplied New York date.
 * Neither RPC is supplied by this candidate. */
const dateSql = "SELECT to_char(clock_timestamp() AT TIME ZONE 'America/New_York','YYYY-MM-DD') AS read_date";
const selectSql = `SELECT tenant_id,subject_id,account_id,read_date::text,source_epoch,policy_version,
 policy,watermark::text,complete_through::text FROM public.seats_select_retained_own_history(
 $1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::date)`;
const batchSql = `SELECT tenant_id,subject_id,account_id,read_date::text,source_epoch,policy_version,
 watermark::text,complete_through::text,revision_count,revisions FROM public.seats_read_retained_own_leg_revisions(
 $1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::date,$7::uuid,$8::integer,$9::bigint)`;

export class RetainedHistoryUnavailable extends Error {}
function unavailable(): never { throw new RetainedHistoryUnavailable("Retained own history unavailable"); }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const bigintText = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9][0-9]{0,18})$/.test(v)
 && BigInt(v) <= 9223372036854775807n;
const object = (v: unknown): v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const nullableText = (v: unknown): v is string|null => v === null || typeof v === "string";
function decodeLeg(raw: unknown, id: string, subjectId: string): HistoryLeg {
 if (!object(raw) || raw.id !== id || raw.subjectId !== subjectId || typeof raw.householdId !== "string"
     || typeof raw.sunday !== "string" || !isSunday(raw.sunday)
     || (raw.direction !== "home" && raw.direction !== "to the meeting")
     || typeof raw.lastShownAt !== "string" || !/T.*(Z|[+-]\d\d:\d\d)$/.test(raw.lastShownAt) || !historyDate(raw.lastShownAt)
     || typeof raw.driverFirstName !== "string" || typeof raw.vehicle !== "string"
     || !nullableText(raw.pickupAddress) || !nullableText(raw.requestedById) || !nullableText(raw.requestedByFirstName)
     || (raw.annotation !== "assigned" && raw.annotation !== "driver no-show reported" && raw.annotation !== "with leaders")) unavailable();
 return {id,subjectId,householdId:raw.householdId,sunday:raw.sunday,direction:raw.direction,lastShownAt:raw.lastShownAt,
  driverFirstName:raw.driverFirstName,vehicle:raw.vehicle,pickupAddress:raw.pickupAddress,annotation:raw.annotation,
  requestedById:raw.requestedById,requestedByFirstName:raw.requestedByFirstName};
}

async function databaseDate(tx: Tx): Promise<string> {
 const rows = await tx.query(dateSql);
 const d = rows[0]?.read_date;
 if (rows.length !== 1 || typeof d !== "string" || historyDate(d) !== d) unavailable();
 return d;
}

export async function openRetainedOwnHistory(tx: Tx, identity: ServerSessionIdentity, tenantId: string, subjectId: string, accountId: string) {
 const date = await databaseDate(tx);
 const params = [identity.sessionId,identity.userId,tenantId,subjectId,accountId,date];
 const select = async () => {
  const rows = await tx.query(selectSql,params), row = rows[0];
  if (rows.length !== 1 || !row || row.tenant_id !== tenantId || row.subject_id !== subjectId || row.account_id !== accountId
      || row.read_date !== date || typeof row.source_epoch !== "string" || !uuid.test(row.source_epoch)
      || !bigintText(row.watermark) || row.complete_through !== row.watermark
      || typeof row.policy_version !== "number" || !Number.isSafeInteger(row.policy_version) || row.policy_version < 1
      || !object(row.policy) || row.policy.version !== row.policy_version || row.policy.aiPayloadPersistence !== "disabled"
      || typeof row.policy.effectiveOn !== "string" || historyDate(row.policy.effectiveOn) !== row.policy.effectiveOn
      || row.policy.effectiveOn > date || !Array.isArray(row.policy.windows)) unavailable();
  const policy = structuredClone(row.policy) as RetentionConfig;
  for (const id of ["weekly-rows","pickup-snapshots"]) {
   if (policy.windows.some(w => !object(w)) || policy.windows.filter(w => w.id === id).length !== 1) unavailable();
  }
  const window = historyWindow(date,policy);
  if (!window) unavailable();
  return {epoch:row.source_epoch,version:row.policy_version,watermark:row.watermark,policy,window};
 };
 const initial = await select();
 return {
  date, policy:structuredClone(initial.policy),
  async readLegs(boundTx: Tx, ward: string, subject: string): Promise<HistoryLeg[]> {
   if (boundTx !== tx || ward !== tenantId || subject !== subjectId) unavailable();
   const result = await tx.query(batchSql,[...params,initial.epoch,initial.version,initial.watermark]);
   const batch = result[0];
   if (result.length !== 1 || !batch || batch.tenant_id !== ward || batch.subject_id !== subject || batch.account_id !== accountId
       || batch.read_date !== date || batch.policy_version !== initial.version || batch.source_epoch !== initial.epoch
       || batch.watermark !== initial.watermark || batch.complete_through !== initial.watermark
       || !Array.isArray(batch.revisions) || batch.revisions.length !== batch.revision_count) unavailable();
   const latest = new Map<string,{seq:bigint;leg:HistoryLeg|null}>();
   const seen = new Set<string>();
   for (const row of batch.revisions) {
    if (!object(row) || row.tenantId !== ward || row.subjectId !== subject || typeof row.legId !== "string" || !row.legId
        || !bigintText(row.sequence) || row.sequence === "0" || BigInt(row.sequence)>BigInt(initial.watermark)
        || seen.has(JSON.stringify([row.legId,row.sequence]))) unavailable();
    seen.add(JSON.stringify([row.legId,row.sequence]));
    const seq = BigInt(row.sequence);
    const leg = row.kind === "removed" && row.leg === null ? null :
      row.kind === "displayed" ? decodeLeg(row.leg,row.legId,subject) : unavailable();
    const prev = latest.get(row.legId);
    if (!prev || prev.seq < seq) latest.set(row.legId,{seq,leg});
   }
   const legs: HistoryLeg[] = [];
   for (const {leg} of latest.values()) {
    if (leg && retainedSunday(leg.sunday,initial.window)) legs.push({...leg,
     pickupAddress:retainedPickup(leg.sunday,initial.window) ? leg.pickupAddress : null});
   }
   return legs;
  },
  async recheck(): Promise<boolean> {
   const current = await select();
   return current.epoch === initial.epoch && current.version === initial.version &&
    current.watermark === initial.watermark && JSON.stringify(current.policy) === JSON.stringify(initial.policy)
    && await databaseDate(tx) === date;
  },
 };
}
