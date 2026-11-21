/** Narrow original-Tx claim continuation. Capture all protected domain sources
 * and pending intent BEFORE merge. This capability grants no business read or
 * mutation by itself; actual25/35 private frozen markers remain mandatory.
 * Completion proves the exact24 claim transition, not domain effects or COMMIT. */
import { types as nodeTypes } from "node:util";
const IS_PROXY = nodeTypes.isProxy;
import { createHash } from "node:crypto";
import type { Tx } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose, liveServerSession,
 type CurrentPurposeGrant, type ServerSessionIdentity } from "./current-purpose.ts";
import { readMemberSessionFactor } from "./member-session-factor.ts";
import { normalizeScopedPurposeScope, type ScopedPurposeScope } from "./scoped-purpose.ts";
import { databaseTimestampISO, databaseTimestampMicros, observeDatabaseClockBatch } from "../../../shared/src/database-clock.ts";
export type AssistedClaimTransitionScope = Extract<ScopedPurposeScope,{purpose:"assisted-command"}>;
export interface AssistedClaimTransitionSelection {tenantId:string;subjectId:string;accountId:string;linkId:string;confirmationId:string;commandId:string}
export interface AssistedClaimTransitionEffect {kind:"assisted-block-control"|"request-person-control";sourceDigest:string}
declare const preparedBrand:unique symbol;
export interface PreparedAssistedClaimTransition {readonly [preparedBrand]:true}
export interface AssistedClaimTransitionReadback {
 readonly principalId:string;readonly sessionId:string;readonly userId:string;readonly originalTransactionId:string;
 readonly metadataDigest:string;readonly selection:Readonly<AssistedClaimTransitionSelection>;readonly effect:Readonly<AssistedClaimTransitionEffect>;
}
export class AssistedClaimTransitionUnavailableError extends Error {
 constructor(){super("Assisted claim transition unavailable; transaction rollback required.");}
}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const APPLY=Reflect.apply;
function originalRead<T extends Record<string,unknown>>(tx:Tx,query:Tx["query"],sql:string,params?:readonly unknown[]):Promise<T[]>{
 return APPLY(query,tx,params===undefined?[sql]:[sql,params]) as Promise<T[]>;
}
const HEX=/^[0-9a-f]{64}$/;const POSITIVE=/^[1-9][0-9]*$/;
const SELECTORS=["tenantId","subjectId","accountId","linkId","confirmationId","commandId"] as const;
const META=["tenant_id","subject_id","account_id","link_id","confirmation_id","principal_id","session_id","user_id",
 "subject_revision","subject_profile_revision","subject_authority_epoch","authority_kind","authority_ref","acting_occupant_id",
 "verification_id","factor_generation","issued_at","expires_at","original_transaction_id","observed_at","valid_until","checked_at"] as const;
function fail():never{throw new AssistedClaimTransitionUnavailableError();}
function fields(value:unknown,keys:readonly string[]):Record<string,unknown>|null {
 if(!value||typeof value!=="object"||IS_PROXY(value)||Array.isArray(value)||Reflect.ownKeys(value).length!==keys.length)return null;
 const out:Record<string,unknown>={};
 for(const key of keys){const d=Object.getOwnPropertyDescriptor(value,key);if(!d||!d.enumerable||!Object.hasOwn(d,"value"))return null;out[key]=d.value;}
 return out;
}
function selection(value:unknown):Readonly<AssistedClaimTransitionSelection>|null {
 const row=fields(value,SELECTORS);if(!row)return null;
 const out:Record<string,string>={};for(const key of SELECTORS){const v=row[key];if(typeof v!=="string"||!UUID.test(v))return null;out[key]=v.toLowerCase();}
 if(out.subjectId===out.accountId||out.linkId===out.confirmationId)return null;
 return Object.freeze(out) as unknown as Readonly<AssistedClaimTransitionSelection>;
}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const uuid=(v:unknown):v is string=>typeof v==="string"&&UUID.test(v)&&v===v.toLowerCase();
const positive=(v:unknown):v is string=>typeof v==="string"&&POSITIVE.test(v)&&v.length<=20&&BigInt(v)<=18446744073709551615n;
const revision=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=1&&v<=2147483647;
function queryIsCurrent(tx:Tx,query:Tx["query"]):boolean{if(!tx||IS_PROXY(tx))return false;const d=Object.getOwnPropertyDescriptor(tx,"query");return !!d&&Object.hasOwn(d,"value")&&d.value===query;}
function effects(value:unknown):readonly Readonly<AssistedClaimTransitionEffect>[]|null {
 if(!Array.isArray(value)||IS_PROXY(value)||value.length<1||value.length>2||Reflect.ownKeys(value).length!==value.length+1)return null;
 const out:Readonly<AssistedClaimTransitionEffect>[]=[];
 for(let i=0;i<value.length;i++){
  const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||!Object.hasOwn(d,"value"))return null;
  const e=fields(d.value,["kind","sourceDigest"]);if(!e||(e.kind!=="assisted-block-control"&&e.kind!=="request-person-control")
   ||typeof e.sourceDigest!=="string"||!HEX.test(e.sourceDigest)||out.some(x=>x.kind===e.kind))return null;
  out.push(Object.freeze({kind:e.kind,sourceDigest:e.sourceDigest}));
 }
 return Object.freeze(out.sort((a,b)=>a.kind.localeCompare(b.kind)));
}
export const ASSISTED_CLAIM_TRANSITION_START_SQL="SELECT clock_timestamp()::text AS observed_at /* assisted-claim-transition:start */";
/** Exact21 source24 metadata columns plus the independent outer check clock. */
export const ASSISTED_CLAIM_ISSUED_METADATA_SQL=`SELECT tenant_id::text,subject_id::text,account_id::text,link_id::text,confirmation_id::text,
 principal_id::text,session_id::text,user_id::text,subject_revision,subject_profile_revision,subject_authority_epoch,
 authority_kind,authority_ref,acting_occupant_id::text,verification_id::text,factor_generation,issued_at::text,expires_at::text,
 original_transaction_id::text,observed_at::text,valid_until::text,clock_timestamp()::text AS checked_at
 FROM public.seats_read_assisted_claim_issued_metadata24($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::uuid)`;
/** Neutral fixed-ID proof. It reveals no source25/35 snapshot after authority loss. */
export const ASSISTED_CLAIM_CONSUMED_SQL=`SELECT public.seats_recheck_assisted_claim_consumed24(
 $1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9::xid8) AS current,
 pg_current_xact_id_if_assigned()::text AS original_transaction_id,clock_timestamp()::text AS checked_at,
 current_user::text AS actor_role,session_user::text AS login_role,current_setting('transaction_isolation') AS isolation`;
interface Issued {digest:string;originalTransactionId:string;validUntil:string}
interface Binding {tx:Tx;query:Tx["query"];identity:Readonly<ServerSessionIdentity>;grant:Readonly<CurrentPurposeGrant>;
 scope:Readonly<AssistedClaimTransitionScope>;selection:Readonly<AssistedClaimTransitionSelection>;principalId:string;
 issued:Readonly<Issued>;effects:readonly Readonly<AssistedClaimTransitionEffect>[]|null;used:boolean}
const bindings=new WeakMap<object,Binding>();
function bound(tx:Tx,cap:PreparedAssistedClaimTransition,expected:AssistedClaimTransitionSelection):Binding|null {
 const b=bindings.get(cap),s=selection(expected);return b&&!b.used&&b.tx===tx&&queryIsCurrent(tx,b.query)&&s&&same(s,b.selection)?b:null;
}
async function readIssued(b:Omit<Binding,"issued"|"effects"|"used">,sessionExpiresAt:string):Promise<Readonly<Issued>|null>{
 const {tx,query,identity,principalId,scope,selection:s}=b;
 if(!queryIsCurrent(tx,query))return null;
 const start=await originalRead(tx,query,ASSISTED_CLAIM_TRANSITION_START_SQL);
 if(!queryIsCurrent(tx,query)||start.length!==1||!fields(start[0],["observed_at"])||!observeDatabaseClockBatch(tx,start.map(r=>r.observed_at)))return null;
 const raw=await originalRead(tx,query,ASSISTED_CLAIM_ISSUED_METADATA_SQL,[identity.sessionId,identity.userId,s.tenantId,principalId,s.subjectId,s.accountId,s.linkId,s.confirmationId]);
 if(!observeDatabaseClockBatch(tx,raw.flatMap(row=>[Object.getOwnPropertyDescriptor(row,"observed_at")?.value,Object.getOwnPropertyDescriptor(row,"checked_at")?.value]))
  ||!queryIsCurrent(tx,query)||raw.length!==1)return null;
 const r=fields(raw[0],META);if(!r)return null;
 if(r.tenant_id!==s.tenantId||r.subject_id!==s.subjectId||r.account_id!==s.accountId||r.link_id!==s.linkId||r.confirmation_id!==s.confirmationId
  ||r.principal_id!==principalId||r.session_id!==identity.sessionId||r.user_id!==identity.userId||!revision(r.subject_revision)
  ||!revision(r.subject_profile_revision)||!revision(r.subject_authority_epoch)||!positive(r.original_transaction_id)
  ||(scope.action==="claim"&&scope.expectedVersion!==r.subject_revision))return null;
 const observed=databaseTimestampMicros(r.observed_at),checked=databaseTimestampMicros(r.checked_at),issued=databaseTimestampMicros(r.issued_at),
  expires=databaseTimestampMicros(r.expires_at),until=databaseTimestampMicros(r.valid_until),sessionExpiry=databaseTimestampMicros(sessionExpiresAt);
 if(observed===null||checked===null||issued===null||expires===null||until===null||sessionExpiry===null||issued>observed||observed>checked
  ||expires<=checked||until<=checked||until>expires||until>sessionExpiry)return null;
 const member=await readMemberSessionFactor(tx,identity,s.tenantId,principalId,sessionExpiresAt);
 if(!member||!queryIsCurrent(tx,query))return null;
 if(r.authority_kind==="owning-companionship"){
  if(member.kind!=="companionship"
   ||member.actingOccupantId!==r.acting_occupant_id||member.verificationId!==r.verification_id||member.generation!==r.factor_generation
   ||(scope.action===undefined&&(scope.companionshipIds.length!==1||scope.companionshipIds[0]!==member.companionshipId))
   ||r.authority_ref!=="assisted24:session-factor:"+member.companionshipId
   ||!uuid(r.acting_occupant_id)||!uuid(r.verification_id)||!positive(r.factor_generation))return null;
 }else if(r.authority_kind==="ward-mission-leader"){
  // The fixed source implementation MUST compare immutable issued_member_*
  // independently of these role-kind NULL fields, including configured action
  // issuance revisions. The unchanged21 shape alone does not qualify old SQL.
  if(typeof r.authority_ref!=="string"||!r.authority_ref.startsWith("governance25:assignment:")||!r.authority_ref.slice(24).trim()
   ||r.acting_occupant_id!==null||r.verification_id!==null||r.factor_generation!==null)return null;
 }else return null;
 const stable:Record<string,unknown>={issuedMember:{userId:identity.userId,kind:member.kind,companionshipId:member.companionshipId,verificationId:member.verificationId,actingOccupantId:member.actingOccupantId,generation:member.generation}};for(const key of META){if(key!=="observed_at"&&key!=="checked_at")stable[key]=key.endsWith("_at")||key==="valid_until"?databaseTimestampISO(r[key]):r[key];}
 return Object.freeze({digest:createHash("sha256").update(JSON.stringify(stable)).digest("hex"),originalTransactionId:r.original_transaction_id,
  validUntil:databaseTimestampMicros(member.validUntil)!<until?member.validUntil:databaseTimestampISO(r.valid_until)!});
}
export async function prepareAssistedClaimTransition(tx:Tx,input:{grant:Readonly<CurrentPurposeGrant>;identity:ServerSessionIdentity;
 scope:AssistedClaimTransitionScope;selection:AssistedClaimTransitionSelection}):Promise<PreparedAssistedClaimTransition>{
 const outer=fields(input,["grant","identity","scope","selection"]),id=outer&&fields(outer.identity,["userId","sessionId"]),s=outer&&selection(outer.selection),scope=outer&&normalizeScopedPurposeScope(outer.scope);
 if(!outer||!id||!uuid(id.userId)||!uuid(id.sessionId)||!s||!scope||scope.purpose!=="assisted-command"||scope.tenantId!==s.tenantId||scope.subjectId!==s.subjectId)fail();
 if(scope.action!==undefined&&(scope.action!=="claim"||scope.commandId!==s.commandId||scope.confirmationId!==s.confirmationId))fail();
 if(!tx||IS_PROXY(tx))fail();
 const query=Object.getOwnPropertyDescriptor(tx,"query")?.value as unknown;if(typeof query!=="function"||IS_PROXY(query))fail();
 const identity=Object.freeze({userId:id.userId,sessionId:id.sessionId}),grant=outer.grant as Readonly<CurrentPurposeGrant>;
 try{
  if(!await recheckCurrentPurpose(tx,grant,scope)||!queryIsCurrent(tx,query as Tx["query"]))fail();
  const current=await authorizeCurrentPurpose(tx,identity,scope);
  if(!current.ok||current.grant.principalId!==grant.principalId||current.grant.authorityRevision!==grant.authorityRevision||!queryIsCurrent(tx,query as Tx["query"]))fail();
  const live=await liveServerSession(tx,identity);if(!live||!queryIsCurrent(tx,query as Tx["query"]))fail();
  const base={tx,query:query as Tx["query"],identity,grant,scope,selection:s,principalId:grant.principalId};
  const issued=await readIssued(base,live.expires_at);if(!issued||!await recheckCurrentPurpose(tx,grant,scope)||!queryIsCurrent(tx,base.query))fail();
  const cap=Object.freeze({}) as PreparedAssistedClaimTransition;bindings.set(cap,{...base,issued,effects:null,used:false});return cap;
 }catch{fail();}
}
/** Only before source authority loss. Never treat false as permission to read. */
export async function recheckPreparedAssistedClaimTransition(tx:Tx,cap:PreparedAssistedClaimTransition,expected:AssistedClaimTransitionSelection):Promise<boolean>{
 const b=bound(tx,cap,expected);if(!b)return false;
 try{
  if(!await recheckCurrentPurpose(tx,b.grant,b.scope)||!queryIsCurrent(tx,b.query))return false;
  const live=await liveServerSession(tx,b.identity);if(!live||!queryIsCurrent(tx,b.query))return false;
  const issued=await readIssued(b,live.expires_at);
  return !!issued&&same(issued,b.issued)&&await recheckCurrentPurpose(tx,b.grant,b.scope)&&queryIsCurrent(tx,b.query);
 }catch{fail();}
}
export async function sealPreparedAssistedClaimTransition(tx:Tx,cap:PreparedAssistedClaimTransition,expected:AssistedClaimTransitionSelection,
 supplied:readonly AssistedClaimTransitionEffect[]):Promise<void>{
 const b=bound(tx,cap,expected),held=effects(supplied);if(!b||b.effects||!held)fail();
 if(!await recheckPreparedAssistedClaimTransition(tx,cap,expected)||!queryIsCurrent(tx,b.query)||b.effects)fail();
 b.effects=held;
}
/** Frozen IDs/digests only. Domain SQL must match its actual PRELOSS marker;
 * this readback confers no person/business read, new selector or write grant. */
export function readPreparedAssistedClaimTransition(tx:Tx,cap:PreparedAssistedClaimTransition,expected:AssistedClaimTransitionSelection,
 supplied:AssistedClaimTransitionEffect):Readonly<AssistedClaimTransitionReadback>|null{
 const b=bound(tx,cap,expected),e=fields(supplied,["kind","sourceDigest"]);if(!b?.effects||!e)return null;
 const effect=b.effects.find(x=>x.kind===e.kind&&x.sourceDigest===e.sourceDigest);if(!effect)return null;
 return Object.freeze({principalId:b.principalId,sessionId:b.identity.sessionId,userId:b.identity.userId,originalTransactionId:b.issued.originalTransactionId,
  metadataDigest:b.issued.digest,selection:b.selection,effect});
}
export async function completeAssistedClaimTransition(tx:Tx,cap:PreparedAssistedClaimTransition,expected:AssistedClaimTransitionSelection):Promise<void>{
 const b=bound(tx,cap,expected);if(!b?.effects)fail();b.used=true;
 const s=b.selection;try{
  const raw=await originalRead(tx,b.query,ASSISTED_CLAIM_CONSUMED_SQL,[b.identity.sessionId,b.identity.userId,s.tenantId,b.principalId,s.subjectId,s.accountId,s.linkId,s.confirmationId,b.issued.originalTransactionId]);
  if(!observeDatabaseClockBatch(tx,raw.map(r=>Object.getOwnPropertyDescriptor(r,"checked_at")?.value))||!queryIsCurrent(tx,b.query)||raw.length!==1)fail();
  const r=fields(raw[0],["current","original_transaction_id","checked_at","actor_role","login_role","isolation"]);
  if(!r||r.current!==true||r.original_transaction_id!==b.issued.originalTransactionId||r.actor_role!=="seats_app"||r.login_role!=="seats_app"||r.isolation!=="read committed")fail();
  const now=databaseTimestampMicros(r.checked_at),until=databaseTimestampMicros(b.issued.validUntil);if(now===null||until===null||now>=until)fail();
 }catch{fail();}
}


/** Canonical full-CLAIM merge entry must hold the SAME genuinely prepared and
 * sealed native capability before any writes. No post-merge protected recheck. */
export async function recheckPreparedAssistedClaimMerge(tx:Tx,cap:PreparedAssistedClaimTransition,
 expected:AssistedClaimTransitionSelection,suppliedScope:AssistedClaimTransitionScope):Promise<boolean>{
 const b=bound(tx,cap,expected),scope=normalizeScopedPurposeScope(suppliedScope);
 if(!b?.effects||!scope||scope.purpose!=="assisted-command"||scope.action!=="claim"||!same(scope,b.scope))return false;
 const held=b.effects;
 return await recheckPreparedAssistedClaimTransition(tx,cap,expected)&&b.effects===held&&!b.used&&queryIsCurrent(tx,b.query);
}

/** Server-owned storage. Resolve the subject's private candidate only after
 * independent name/address and human confirmation. Each call uses the same Tx.
 * merge must enforce both private preloss markers, transfer blocks and history,
 * revoke stewardship and consume the confirmation atomically. */
export interface AssistedClaimStore {
 resolveConfirmed(tx: Tx, identity: ServerSessionIdentity, scope: VerifiedClaimScope):
  Promise<{ accountId: string; linkId: string; claimantUserId: string; claimantSessionId: string; confirmationId: string } | null>;
 capture(tx: Tx, cap: PreparedAssistedClaimTransition, selection: AssistedClaimTransitionSelection, identity: ServerSessionIdentity):
  Promise<readonly AssistedClaimTransitionEffect[]>;
 merge(tx: Tx, cap: PreparedAssistedClaimTransition, selection: AssistedClaimTransitionSelection, markers: readonly AssistedClaimTransitionEffect[]):
  Promise<void>;
}

export type VerifiedClaimScope = Extract<AssistedClaimTransitionScope, { action: "claim" }>;

/** Caller must let any failure escape its transaction and wait for COMMIT
 * before reporting success. No caller-provided account, factor or recipient. */
export async function transferConfirmedAssistedClaim(
 tx: Tx, identity: ServerSessionIdentity, command: VerifiedClaimScope, store: AssistedClaimStore,
): Promise<void> {
 const scope = normalizeScopedPurposeScope(command);
 if (!scope || scope.purpose !== "assisted-command" || scope.action !== "claim") fail();
 const current = await authorizeCurrentPurpose(tx, identity, scope);
 if (!current.ok) fail();
 const confirmed = await store.resolveConfirmed(tx, identity, scope);
 if (!confirmed || confirmed.confirmationId !== scope.confirmationId || !uuid(confirmed.claimantUserId)
  || !uuid(confirmed.claimantSessionId) || confirmed.claimantUserId === identity.userId
  || confirmed.claimantSessionId === identity.sessionId) fail();
 const selected = selection({tenantId: scope.tenantId, subjectId: scope.subjectId,
  confirmationId: scope.confirmationId, commandId: scope.commandId,
  accountId: confirmed.accountId, linkId: confirmed.linkId});
 if (!selected) fail();
 const cap = await prepareAssistedClaimTransition(tx, {grant: current.grant, identity, scope, selection: selected});
 const markers = await store.capture(tx, cap, selected, identity);
 // Both private owners must witness their complete source sets, including empty sets.
 if (markers.length !== 2) fail();
 await sealPreparedAssistedClaimTransition(tx, cap, selected, markers);
 if (!await recheckPreparedAssistedClaimMerge(tx, cap, selected, scope)) fail();
 await store.merge(tx, cap, selected, markers);
 await completeAssistedClaimTransition(tx, cap, selected);
}

/** No request-owned store or SQL selector. The private database owners verify
 * both source markers before writes, then consume only the original witness. */
export const databaseAssistedClaimStore: AssistedClaimStore = {
 async resolveConfirmed(tx, identity, scope) {
  const rows = await tx.query<{account_id:string;link_id:string;claimant_user_id:string;claimant_session_id:string;confirmation_id:string}>(
   "SELECT * FROM public.seats_resolve_confirmed_assisted_claim($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7::integer)",
   [identity.sessionId,identity.userId,scope.tenantId,scope.subjectId,scope.confirmationId,scope.commandId,scope.expectedVersion]);
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  return {accountId:row.account_id,linkId:row.link_id,claimantUserId:row.claimant_user_id,
   claimantSessionId:row.claimant_session_id,confirmationId:row.confirmation_id};
 },
 async capture(tx, _cap, selected, identity) {
  const rows = await tx.query<{kind:AssistedClaimTransitionEffect["kind"];source_digest:string}>(
   "SELECT kind,source_digest FROM public.seats_capture_assisted_claim_markers($1::uuid,$2::uuid,$3::jsonb)",
   [identity.sessionId,identity.userId,JSON.stringify(selected)]);
  return rows.map(row => ({kind:row.kind,sourceDigest:row.source_digest}));
 },
 async merge(tx, cap, selected, markers) {
  const proofs = markers.map(marker => readPreparedAssistedClaimTransition(tx,cap,selected,marker));
  if (proofs.length !== 2 || proofs.some(proof => !proof)) fail();
  const rows = await tx.query<{applied:boolean}>(
   "SELECT public.seats_merge_confirmed_assisted_claim($1::jsonb) AS applied",[JSON.stringify(proofs)]);
  if (rows.length !== 1 || rows[0]?.applied !== true) fail();
 },
};
