import type { Tx } from "@seats/db";
import type { ServerSessionIdentity } from "./current-purpose.ts";
import { projectHistory, type HistoryLeg } from "../../history/projection.ts";
import type { RetentionConfig } from "../../privacy/retention.ts";

interface AttachedHistorySource {
 readLegs(tx: Tx, tenantId: string, subjectId: string): Promise<readonly HistoryLeg[]>;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ownAttachmentSql =
 "SELECT subject_id,account_id FROM public.seats_read_own_assisted_history_attachment($1::uuid,$2::uuid,$3::uuid,$4::uuid)";

/** Server binds its persisted ward-scoped history source and original session.
 * This adapter handles the claiming subject. Delegated readers retain their
 * existing relationship-specific current authority checks. */
export async function projectClaimedAssistedHistory(
 tx: Tx, identity: ServerSessionIdentity, tenantId: string, subjectId: string,
 source: AttachedHistorySource, view: {viewedOn:string; showEarlier?:boolean; config?:RetentionConfig},
) {
 const params = [identity.sessionId, identity.userId, tenantId, subjectId];
 if (!params.every(id => typeof id === "string" && uuid.test(id))) return null;
 const readAttachment = async () => {
  const rows = await tx.query<{subject_id:string; account_id:string}>(ownAttachmentSql, params);
  const row = rows[0];
  return rows.length === 1 && row?.subject_id === subjectId && typeof row.account_id === "string"
   && uuid.test(row.account_id) && row.account_id !== subjectId ? row.account_id : null;
 };
 const accountId = await readAttachment();
 if (!accountId) return null;
 const rows = await source.readLegs(tx,tenantId,subjectId);
 const legs = rows.filter(row => row.subjectId === subjectId).map(row => ({...row,subjectId:accountId}));
 if (await readAttachment() !== accountId) return null;
 return projectHistory({...view, reader:{id:accountId,kind:"subject",householdId:null,subjectAgeYears:null},
  subjectId:accountId,householdId:"",legs});
}
