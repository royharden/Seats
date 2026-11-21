import { randomUUID } from "node:crypto";
import type { Tx } from "@seats/db";
import type { AuthorizedContext, Clock, CommandEnvelope } from "@seats/shared";
import { canonicalDigest } from "@seats/shared";
import { appendOutbox, lockCommand, priorReceipt, replayed, storeReceipt } from "../../demand/src/receipts.ts";
import { previewOneOffEvent, parseOneOffEventDraft, EventInputError, type OneOffEventDraft, type EventPreview, type EventScheduleTuple } from "./one-off-event.ts";

export interface EventLeaderAuthority {
  current(tx: Tx, actor: AuthorizedContext, purpose: "event.preview" | "event.create" | "event.revise" | "event.cancel"):
    Promise<{ tenantId: string; actorId: string; revision: string } | null>;
}
export interface EventStoragePorts extends EventLeaderAuthority {
 audience: {selection(tx:Tx,actor:AuthorizedContext,ids:readonly string[]):Promise<string|null>;replace(tx:Tx,actor:AuthorizedContext,occurrenceId:string,ids:readonly string[]):Promise<boolean>};
 invalidate(tx:Tx,actor:AuthorizedContext,input:{occurrenceId:string;previousRevision:number;revision:number;inputVersion:number;action:"revise"|"cancel"}):Promise<void>;
}
export interface EventCommandPayload { audiencePersonIds?:string[];action: "create" | "revise" | "cancel"; occurrenceId?: string; draft?: OneOffEventDraft; previewDigest?: string }
export interface OneOffEventRecord {
  occurrenceId: string; revision: number; inputVersion: number; status: "scheduled" | "cancelled";
  draft: OneOffEventDraft; previewDigest: string;
}
export type EventCommandResult = { family: string; occurrenceId?: string; committedVersion?: number; inputVersion?: number; tuple?: EventScheduleTuple };
export function parseEventCommandPayload(value:unknown):EventCommandPayload {
  if(typeof value!=="object"||value===null||Array.isArray(value))throw new EventInputError("event command required");
  const p=value as Record<string,unknown>;
  if(!["create","revise","cancel"].includes(String(p.action)))throw new EventInputError("event action required");
  const keys=p.action==="create"?["action","draft","previewDigest","audiencePersonIds"]:p.action==="revise"?["action","occurrenceId","draft","previewDigest","audiencePersonIds"]:["action","occurrenceId"];
  if(Object.keys(p).length!==keys.length||Object.keys(p).some(k=>!keys.includes(k)))throw new EventInputError("unexpected event command field");
  if(p.action!=="create"&&(typeof p.occurrenceId!=="string"||! /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.occurrenceId)))throw new EventInputError("event id required");
  if(p.action!=="cancel"){
    parseOneOffEventDraft(p.draft);
    parseEventAudience(p.audiencePersonIds);
    if(typeof p.previewDigest!=="string"||! /^[a-f0-9]{64}$/.test(p.previewDigest))throw new EventInputError("preview digest required");
  }
  return p as unknown as EventCommandPayload;
}

async function leader(tx: Tx,actor: AuthorizedContext,ports: EventLeaderAuthority,purpose: Parameters<EventLeaderAuthority["current"]>[2]) {
  const grant=await ports.current(tx,actor,purpose);
  if(!grant||grant.tenantId!==actor.tenantId||grant.actorId!==actor.actorId||!grant.revision)return null;
  const current=await tx.query<{present:boolean}>(`SELECT true AS present FROM membership
    WHERE tenant_id=$1::uuid AND person_id=$2::uuid
      AND tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid
      AND person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid`,[actor.tenantId,actor.actorId]);
  return current.length===1?grant:null;
}
export function parseEventAudience(value:unknown):string[]{
 if(!Array.isArray(value)||value.length===0||!value.every(v=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(v))||new Set(value.map(v=>v.toLowerCase())).size!==value.length)throw new EventInputError("explicit approved-account audience required");
 return value.map(v=>v.toLowerCase()).sort();
}
export function audienceEventDigest(preview:EventPreview,ids:readonly string[],revision:string):string{return canonicalDigest({event:preview.digest,audience:[...ids].sort(),audienceRevision:revision});}
export async function previewAuthorizedOneOffEvent(tx:Tx,actor:AuthorizedContext,draft:OneOffEventDraft,clock:Clock,ports:EventStoragePorts,personIds:readonly string[]):Promise<EventPreview|null>{
 const grant=await leader(tx,actor,ports,"event.preview");if(!grant)return null;
 const ids=parseEventAudience(personIds),audienceRevision=await ports.audience.selection(tx,actor,ids);if(!audienceRevision)return null;
 const preview=previewOneOffEvent(draft,clock.now().toISOString());
 const final=await leader(tx,actor,ports,"event.preview");if(!final||final.revision!==grant.revision)return null;
 return{...preview,digest:audienceEventDigest(preview,ids,audienceRevision)};
}
/** Server-owned IDs/current authority; executes on the caller's same Tx. The
 * shared bootstrap MUST roll back this entire command on any throw. SQL below
 * targets proposed-one-off-events.sql (not yet applied), never an in-memory store.
 */
export async function executeOneOffEventCommand(tx:Tx,actor:AuthorizedContext,envelope:CommandEnvelope,clock:Clock,ports:EventStoragePorts):Promise<EventCommandResult>{
  const p=parseEventCommandPayload(envelope.payload);
  if(envelope.tenant_context!==actor.tenantId)return{family:"forbidden"};
  // Canonical current-purpose port acquires the authority mutex FIRST.
  const grant=await leader(tx,actor,ports,`event.${p.action}`);
  if(!grant)return{family:"forbidden"};
  await lockCommand(tx,actor,envelope.command_id);
  const digest=canonicalDigest({kind:"one_off_event",action:p.action,expectedVersion:envelope.expected_version,payload:p});
  const prior=await priorReceipt(tx,actor,envelope.command_id,digest,"one_off_event");
  if(prior.kind==="conflict")return{family:"idempotency_conflict"};
  if(prior.kind==="same"){
    const currentGrant=await leader(tx,actor,ports,`event.${p.action}`);
    if(!currentGrant||currentGrant.revision!==grant.revision)return{family:"forbidden"};
    return replayed(prior,envelope.command_id) as EventCommandResult;
  }
  const current=p.action==="create"?null:await readOneOffEvent(tx,actor.tenantId,p.occurrenceId!,true);
  if(p.action!=="create"&&!current)return{family:"forbidden"};
  const now=clock.now().toISOString();
  const refuse=async(family:string):Promise<EventCommandResult>=>{const result={family};
    await storeReceipt(tx,actor,envelope.command_id,digest,"one_off_event",result,0,now);return result;};
  if((current?.revision??0)!==envelope.expected_version)return refuse("version_conflict");
  if(current?.status==="cancelled")return refuse("cutoff_closed");
  let preview:EventPreview|null=null;
  try{if(p.action!=="cancel")preview=previewOneOffEvent(p.draft!,now);}catch(error){if(error instanceof EventInputError)return refuse("invalid_event");throw error;}
  const ids=p.action==="cancel"?[]:parseEventAudience(p.audiencePersonIds);
  const audienceRevision=p.action==="cancel"?null:await ports.audience.selection(tx,actor,ids);
  if(p.action!=="cancel"&&!audienceRevision)return{family:"forbidden"};
  if(preview&&audienceEventDigest(preview,ids,audienceRevision!)!==p.previewDigest)return refuse("version_conflict");
  const currentGrant=await leader(tx,actor,ports,`event.${p.action}`);
  if(!currentGrant||currentGrant.revision!==grant.revision)return{family:"forbidden"};
  const id=current?.occurrenceId??randomUUID(),revision=(current?.revision??0)+1,inputVersion=(current?.inputVersion??0)+1;
  if(preview&&p.action==="create"){
    const series=randomUUID();
    await tx.query(`INSERT INTO event_series(tenant_id,series_id,label,start_local,duration_minutes,venue,effective_from,version,kind)
      VALUES($1::uuid,$2::uuid,$3,$4::time,$5,$6,$7::date,1,'one_off')`,[actor.tenantId,series,preview.draft.label,preview.draft.startLocal,preview.draft.durationMinutes,preview.draft.destination.label,preview.draft.localDate]);
    await tx.query(`INSERT INTO occurrence(tenant_id,occurrence_id,series_id,local_date,start_local,venue,status,revision,input_version,progress_version,kind)
      VALUES($1::uuid,$2::uuid,$3::uuid,$4::date,$5::time,$6,'scheduled',1,1,0,'one_off')`,[actor.tenantId,id,series,preview.draft.localDate,preview.draft.startLocal,preview.draft.destination.label]);
  }else{
    const rows=await tx.query<{revision:number}>(`UPDATE occurrence SET local_date=COALESCE($4::date,local_date),start_local=COALESCE($5::time,start_local),
      venue=COALESCE($6,venue),status=$7,revision=revision+1,input_version=input_version+1
      WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND kind='one_off' AND revision=$3 AND input_version=$8 RETURNING revision`,
      [actor.tenantId,id,current!.revision,preview?.draft.localDate??null,preview?.draft.startLocal??null,preview?.draft.destination.label??null,p.action==="cancel"?"cancelled":"scheduled",current!.inputVersion]);
    if(rows.length!==1)throw Error("event revision moved under lock");
  }
  if(preview){await tx.query(`INSERT INTO one_off_event(tenant_id,occurrence_id,timezone,starts_at,ends_at,destination_place_id,destination_revision,draft,preview_digest,
    request_opens_at,confirmation_closes_at,publish_at,request_closes_at,insertion_opens_at,insertion_closes_at,driver_offer_opens_at,driver_offer_closes_at) VALUES($1::uuid,$2::uuid,$3,$4::timestamptz,$5::timestamptz,$6,$7,$8::jsonb,$9,$10::timestamptz,$11::timestamptz,$12::timestamptz,$13::timestamptz,$14::timestamptz,$15::timestamptz,$16::timestamptz,$17::timestamptz)
    ON CONFLICT(tenant_id,occurrence_id) DO UPDATE SET timezone=EXCLUDED.timezone,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,
    destination_place_id=EXCLUDED.destination_place_id,destination_revision=EXCLUDED.destination_revision,draft=EXCLUDED.draft,preview_digest=EXCLUDED.preview_digest,
    request_opens_at=EXCLUDED.request_opens_at,confirmation_closes_at=EXCLUDED.confirmation_closes_at,publish_at=EXCLUDED.publish_at,request_closes_at=EXCLUDED.request_closes_at,
    insertion_opens_at=EXCLUDED.insertion_opens_at,insertion_closes_at=EXCLUDED.insertion_closes_at,
    driver_offer_opens_at=EXCLUDED.driver_offer_opens_at,driver_offer_closes_at=EXCLUDED.driver_offer_closes_at`,
    [actor.tenantId,id,preview.tuple.timezone,preview.tuple.startsAt,preview.tuple.endsAt,preview.tuple.destination.placeId,preview.tuple.destination.revision,JSON.stringify(preview.draft),preview.digest,
      preview.tuple.requestOpensAt,preview.tuple.confirmationClosesAt,preview.tuple.publishAt,preview.tuple.requestClosesAt,preview.tuple.insertionWindow?.opensAt??null,preview.tuple.insertionWindow?.closesAt??null,
      preview.tuple.driverOfferWindow.opensAt,preview.tuple.driverOfferWindow.closesAt]);}
  // A failed/partial canonical helper MUST abort the entire caller transaction,
  // including the new occurrence; never return a refusal after retained effects.
  if(!await ports.audience.replace(tx,actor,id,ids))throw Error("event audience requires transaction rollback");
  if(current)await ports.invalidate(tx,actor,{occurrenceId:id,previousRevision:current.revision,revision,inputVersion,action:p.action as "revise"|"cancel"});
  await tx.query(`INSERT INTO one_off_event_revision(tenant_id,occurrence_id,revision,draft,preview_digest,status,recorded_by,recorded_at)
    VALUES($1::uuid,$2::uuid,$3,$4::jsonb,$5,$6,$7::uuid,$8::timestamptz)`,[actor.tenantId,id,revision,JSON.stringify(preview?.draft??current!.draft),preview?.digest??current!.previewDigest,p.action==="cancel"?"cancelled":"scheduled",actor.actorId,now]);
  const result:EventCommandResult={family:"committed",occurrenceId:id,committedVersion:revision,inputVersion,...(preview?{tuple:preview.tuple}:{})};
  await appendOutbox(tx,actor.tenantId,randomUUID(),envelope.command_id,`calendar.event_${p.action}`,{occurrenceId:id,occurrenceRevision:revision,inputVersion,
    kind:"one_off",...(preview?{schedule:preview.tuple}:{}),invalidatePreviousRevision:current?.revision??null,actorId:actor.actorId},now);
  await storeReceipt(tx,actor,envelope.command_id,digest,"one_off_event",result,revision,now);
  if(p.action!=="cancel"&&await ports.audience.selection(tx,actor,ids)!==audienceRevision)throw Error("event audience changed; transaction rollback required");
  // Recheck after every awaited audience/invalidation/receipt boundary.
  const finalGrant=await leader(tx,actor,ports,`event.${p.action}`);
  if(!finalGrant||finalGrant.revision!==grant.revision)throw Error("event authority changed; transaction rollback required");
  if(preview){try{previewOneOffEvent(preview.draft,clock.now().toISOString());}catch{throw Error("event deadline moved; transaction rollback required");}}
  return result;
}
/** Tenant predicates and optional occurrence row lock; no authority inferred from the ID. */
export async function readOneOffEvent(tx:Tx,tenantId:string,occurrenceId:string,lock=false):Promise<OneOffEventRecord|null>{
  const rows=await tx.query<{occurrence_id:string;revision:number;input_version:number;status:"scheduled"|"cancelled";draft:OneOffEventDraft;preview_digest:string}>(
    `SELECT o.occurrence_id::text,o.revision,o.input_version,o.status,e.draft,e.preview_digest FROM occurrence o
     JOIN one_off_event e ON e.tenant_id=o.tenant_id AND e.occurrence_id=o.occurrence_id
     WHERE o.tenant_id=$1::uuid AND o.occurrence_id=$2::uuid AND o.kind='one_off'${lock?" FOR UPDATE OF o":""}`,[tenantId,occurrenceId]);
  const row=rows[0];return row?{occurrenceId:row.occurrence_id,revision:row.revision,inputVersion:row.input_version,status:row.status,draft:row.draft,previewDigest:row.preview_digest}:null;
}

/** ROOT injects these exact D29 canonical functions and server-resolved identity.
 * No authority bit, browser identity, no-op invalidator or fallback implementation.
 * Shared auth modules/migrations remain centrally owned and require real mounting. */
export interface CanonicalEventFunctions {
 authorizeCurrentPurpose(tx:Tx,identity:{userId:string;sessionId:string},scope:{tenantId:string;purpose:"create-event"|"revise-event"|"cancel-event"}):Promise<{ok:false}|{ok:true;actor:AuthorizedContext;grant:{authorityRevision:string}}>;
 grantOccurrenceAudience(tx:Tx,identity:{userId:string;sessionId:string},input:{tenantId:string;occurrenceId:string;personIds:readonly string[]}):Promise<boolean>;
 revokeOccurrenceAudience(tx:Tx,identity:{userId:string;sessionId:string},input:{tenantId:string;occurrenceId:string;personIds:readonly string[]}):Promise<number|null>;
}
export function canonicalEventStorage(identity:{userId:string;sessionId:string},functions:CanonicalEventFunctions,invalidate:EventStoragePorts["invalidate"]):EventStoragePorts{
 if(!identity||!identity.userId||!identity.sessionId||typeof functions?.authorizeCurrentPurpose!=="function"||typeof functions?.grantOccurrenceAudience!=="function"||typeof functions?.revokeOccurrenceAudience!=="function"||typeof invalidate!=="function")throw Error("canonical event dependencies required");
 return{invalidate,async current(tx,actor,purpose){
  const actual=purpose==="event.preview"||purpose==="event.create"?"create-event":purpose==="event.revise"?"revise-event":"cancel-event";
  const result=await functions.authorizeCurrentPurpose(tx,identity,{tenantId:actor.tenantId,purpose:actual});
  return result.ok&&result.actor.actorId===actor.actorId&&result.actor.tenantId===actor.tenantId?{tenantId:actor.tenantId,actorId:actor.actorId,revision:result.grant.authorityRevision}:null;
 },audience:{async selection(tx,actor,ids){
  if(ids.length===0)return null;
  const rows=await tx.query<{person_id:string;membership_revision:string|null;profile_revision:number}>(`SELECT m.person_id::text,to_jsonb(m)->>'revision' AS membership_revision,p.revision AS profile_revision
   FROM membership m JOIN people_profile p ON p.tenant_id=m.tenant_id AND p.person_id=m.person_id
   WHERE m.tenant_id=$1::uuid AND m.person_id=ANY($2::uuid[]) AND 'member'=ANY(m.capabilities) AND p.account_state='claimed'
    AND m.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid ORDER BY m.person_id`,[actor.tenantId,ids]);
  if(rows.length!==ids.length||new Set(rows.map(r=>r.person_id)).size!==ids.length||rows.some(r=>!ids.includes(r.person_id)||!r.membership_revision||!Number.isSafeInteger(r.profile_revision)||r.profile_revision<1))return null;
  return canonicalDigest(rows.sort((a,b)=>a.person_id.localeCompare(b.person_id)));
 },async replace(tx,actor,occurrenceId,ids){
  const current=await tx.query<{person_id:string}>(`SELECT person_id::text FROM occurrence_member_grant
   WHERE tenant_id=$1::uuid AND occurrence_id=$2::uuid AND revoked_at IS NULL ORDER BY person_id FOR UPDATE`,[actor.tenantId,occurrenceId]);
  const removed=current.map(r=>r.person_id).filter(id=>!ids.includes(id));
  if(removed.length&&(await functions.revokeOccurrenceAudience(tx,identity,{tenantId:actor.tenantId,occurrenceId,personIds:removed}))!==removed.length)return false;
  return ids.length===0||await functions.grantOccurrenceAudience(tx,identity,{tenantId:actor.tenantId,occurrenceId,personIds:ids});
 }}};
}
