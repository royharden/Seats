/** Fixed canonical24 account classification and shared-human session witness.
 * This DATA never substitutes for the private current-purpose grant or original
 * HTTP session. Missing storage is unavailable, never an individual fallback. */
import {types as nodeTypes} from "node:util";
import type { Tx } from "@seats/db";
import { databaseTimestampISO, databaseTimestampMicros, observeDatabaseClockBatch } from "../../../shared/src/database-clock.ts";

const APPLY = Reflect.apply;
const IS_PROXY = nodeTypes.isProxy;
function invokeCapturedQuery<T extends Record<string,unknown>=Record<string,unknown>>(tx:Tx,query:Tx["query"],sql:string,
 params?:readonly unknown[]):Promise<T[]>{return APPLY(query,tx,params===undefined?[sql]:[sql,params]) as Promise<T[]>;}
function queryIsCurrent(tx:Tx,query:Tx["query"]):boolean{
 if(IS_PROXY(tx))return false;const d=Object.getOwnPropertyDescriptor(tx,"query");return !!d&&Object.hasOwn(d,"value")&&d.value===query;
}
function ownData(value:unknown,key:string):unknown{
 if(!value||typeof value!=="object"||IS_PROXY(value))return undefined;
 const d=Object.getOwnPropertyDescriptor(value,key);return d?.enumerable&&Object.hasOwn(d,"value")?d.value:undefined;
}
export const MEMBER_SESSION_START_SQL = "SELECT clock_timestamp()::text AS observed_at /* member-session:source-start */";
export const MEMBER_SESSION_FACTOR_SQL = `SELECT session_id::text,user_id::text,tenant_id::text,principal_id::text,
 session_kind,companionship_id::text,factor_generation::text,verification_id::text,acting_occupant_id::text,
 credential_version,authority_revision,observed_at::text,valid_until::text,source_ref,
 clock_timestamp()::text AS checked_at,current_user::text AS actor_role,session_user::text AS login_role,
 current_setting('transaction_isolation') AS isolation
 FROM public.seats_read_member_session_factor($1::uuid,$2::uuid,$3::uuid)`;
const KEYS = ["session_id","user_id","tenant_id","principal_id","session_kind","companionship_id","factor_generation",
 "verification_id","acting_occupant_id","credential_version","authority_revision","observed_at","valid_until","source_ref",
 "checked_at","actor_role","login_role","isolation"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const fields = (value: unknown): Record<string, unknown> | null => {
 if (!value || typeof value !== "object" || Array.isArray(value) || Reflect.ownKeys(value).length !== KEYS.length) return null;
 const result: Record<string, unknown> = {};
 for (const key of KEYS) {
  const descriptor = Object.getOwnPropertyDescriptor(value,key);
  if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor,"value")) return null;
  result[key]=descriptor.value;
 }
 return result;
};
export interface MemberSessionFactorWitness {
 readonly kind: "individual" | "companionship";
 readonly companionshipId: string | null;
 readonly generation: string | null;
 readonly verificationId: string | null;
 readonly actingOccupantId: string | null;
 readonly credentialVersion: string | null;
 readonly authorityRevision: string;
 readonly sourceRef: string;
 readonly validUntil: string;
}
export async function readMemberSessionFactor(tx: Tx, identity: Readonly<{sessionId:string;userId:string}>, tenantId:string,
 principalId:string, sessionExpiresAt:string):Promise<Readonly<MemberSessionFactorWitness>|null> {
 const selected=ownData(tx,"query");if(typeof selected!=="function"||IS_PROXY(selected))return null;const query=selected as Tx["query"];
 const starts=await invokeCapturedQuery(tx,query,MEMBER_SESSION_START_SQL);
 if (starts.length!==1 || !observeDatabaseClockBatch(tx,starts.map(row=>row.observed_at)) || !queryIsCurrent(tx,query)) return null;
 const raw=await invokeCapturedQuery(tx,query,MEMBER_SESSION_FACTOR_SQL,[identity.sessionId,identity.userId,tenantId]);
 // Observe actual clocks even when another returned field later refuses. A
 // malformed/rejected witness must not hide a backwards original-Tx clock.
 if (!observeDatabaseClockBatch(tx,raw.flatMap(row=>[Object.getOwnPropertyDescriptor(row,"observed_at")?.value,
   Object.getOwnPropertyDescriptor(row,"checked_at")?.value])) || !queryIsCurrent(tx,query) || raw.length!==1) return null;
 const row=fields(raw[0]);if (!row) return null;
 if(row.session_id!==identity.sessionId || row.user_id!==identity.userId || row.tenant_id!==tenantId || row.principal_id!==principalId
  || row.actor_role!=="seats_app" || row.login_role!=="seats_app" || row.isolation!=="read committed"
  || typeof row.authority_revision!=="string" || !DIGEST.test(row.authority_revision)) return null;
 const observed=databaseTimestampMicros(row.observed_at),checked=databaseTimestampMicros(row.checked_at),
  expires=databaseTimestampMicros(row.valid_until),sessionExpiry=databaseTimestampMicros(sessionExpiresAt);
 if(observed===null || checked===null || expires===null || sessionExpiry===null || observed>checked || expires<=checked || expires>sessionExpiry) return null;
 const shared=[row.companionship_id,row.factor_generation,row.verification_id,row.acting_occupant_id,row.credential_version];
 if(row.session_kind==="individual") {
  if(shared.some(value=>value!==null) || row.source_ref!=="assisted24:member-session:individual:"+principalId) return null;
 } else if(row.session_kind==="companionship") {
  if(typeof row.companionship_id!=="string" || !UUID.test(row.companionship_id) || typeof row.factor_generation!=="string"
   || !/^[1-9]\d*$/.test(row.factor_generation) || typeof row.verification_id!=="string" || !UUID.test(row.verification_id)
   || typeof row.acting_occupant_id!=="string" || !UUID.test(row.acting_occupant_id) || typeof row.credential_version!=="string"
   || !DIGEST.test(row.credential_version) || row.source_ref!=="assisted24:member-session:companionship:"+row.companionship_id) return null;
 } else return null;
 return Object.freeze({kind:row.session_kind,companionshipId:row.companionship_id as string|null,generation:row.factor_generation as string|null,
  verificationId:row.verification_id as string|null,actingOccupantId:row.acting_occupant_id as string|null,credentialVersion:row.credential_version as string|null,
  authorityRevision:row.authority_revision,sourceRef:row.source_ref as string,validUntil:databaseTimestampISO(row.valid_until)!});
}
