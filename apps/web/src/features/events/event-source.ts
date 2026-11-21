export interface EventDraft {
 label:string;localDate:string;startLocal:string;timezone:string;durationMinutes:number;
 destination:{label:string;placeId:string;revision:number};
 deadlines:{requestOpensAt:string;confirmationClosesAt:string;publishAt:string;requestClosesAt:string};
 driverOfferWindow:{opensAt:string;closesAt:string};insertionWindow?:{opensAt:string;closesAt:string}|null;
}
export interface EventPreviewInput {draft:EventDraft;audiencePersonIds:string[]}
export interface LeaderEventPreview {digest:string;draft:EventDraft;clocks:{id:string;at:string}[];tuple:{startsAt:string;endsAt:string;timezone:string}}
export type EventCommandInput={action:"create";draft:EventDraft;audiencePersonIds:string[];previewDigest:string}|{action:"revise";occurrenceId:string;draft:EventDraft;audiencePersonIds:string[];previewDigest:string}|{action:"cancel";occurrenceId:string};
export type EventResult<T>={kind:"success";value:T}|{kind:"refused";family:string}|{kind:"uncertain"}|{kind:"pending"};
export interface EventSource {preview(input:EventPreviewInput):Promise<EventResult<LeaderEventPreview>>;command(input:EventCommandInput,expectedVersion:number):Promise<EventResult<{occurrenceId:string;revision:number}>>;hasUncertainIntent():boolean}
export interface EventTransportOptions {currentWard():string|null;currentSessionGeneration():string|null;lifecycleSignal:AbortSignal;csrf(signal:AbortSignal):Promise<string|null>;fetcher?:typeof fetch;newCommandId?:()=>string}
const uuid=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
type CapturedEventIntent={payload:unknown;expected_version:unknown};
function commandReceipt(v:Record<string,unknown>,captured:CapturedEventIntent):{occurrenceId:string;revision:number}|null{
 const version=captured.expected_version,payload=captured.payload;
 if(!obj(payload)||typeof version!=="number"||!Number.isSafeInteger(version)||!Number.isSafeInteger(version+1)
  ||!uuid(v.occurrenceId)||typeof v.committedVersion!=="number"||v.committedVersion<=0||v.committedVersion!==version+1)return null;
 if(payload.action==="create"){if(version!==0||v.committedVersion!==1)return null;}
 else if((payload.action!=="revise"&&payload.action!=="cancel")||v.occurrenceId!==payload.occurrenceId)return null;
 return{occurrenceId:v.occurrenceId,revision:v.committedVersion};
}
export function createEventSource(o:EventTransportOptions):EventSource{
 let intent:{ward:string;generation:string;body:string;requestBody:string;commandId:string;sent:boolean}|null=null,busy=false;const fetcher=o.fetcher??fetch;
 async function send<T>(payload:unknown,version:number,isPreview:boolean,decode:(v:Record<string,unknown>,captured:CapturedEventIntent)=>T|null):Promise<EventResult<T>>{
  if(busy)return{kind:"pending"};const ward=o.currentWard(),generation=o.currentSessionGeneration();
  if(!ward||!generation||o.lifecycleSignal.aborted)return{kind:"refused",family:"forbidden"};
  const body=JSON.stringify({payload,expected_version:version});
  if(intent&&(isPreview||intent.body!==body||intent.ward!==ward||intent.generation!==generation))return{kind:"refused",family:"resolve_previous_event"};
  const active=(!isPreview?intent:null)??(()=>{
   const commandId=o.newCommandId?.()??crypto.randomUUID();
   // Serialize the captured snapshot, never the caller's mutable object after an await.
   const captured=JSON.parse(body) as {payload:unknown;expected_version:number};
   const requestBody=JSON.stringify({command_id:commandId,tenant_context:ward,expected_version:captured.expected_version,payload:captured.payload});
   return{ward,generation,body,requestBody,commandId,sent:false};
  })();
  if(!isPreview)intent=active;const previouslySent=active.sent;busy=true;
  const current=()=>!o.lifecycleSignal.aborted&&o.currentWard()===ward&&o.currentSessionGeneration()===generation;
  try{
   const captured=JSON.parse(active.body) as CapturedEventIntent;
   const csrf=await o.csrf(o.lifecycleSignal);
   if(!current()||!csrf){if(!previouslySent&&!isPreview)intent=null;return previouslySent?{kind:"uncertain"}:{kind:"refused",family:current()?"csrf_unavailable":"forbidden"};}
   active.sent=true;
   const r=await fetcher(isPreview?"/v1/calendar/events/preview":"/v1/calendar/events",{method:"POST",credentials:"same-origin",cache:"no-store",redirect:"error",signal:o.lifecycleSignal,
    headers:{"content-type":"application/json","x-seats-ward":ward,"x-seats-csrf":csrf},body:active.requestBody});
   const raw:unknown=await r.json();if(!current())return{kind:"refused",family:"forbidden"};
   if(!obj(raw)||typeof raw.family!=="string")return{kind:"uncertain"};
   if(r.ok&&(isPreview?raw.family==="preview":["committed","already_applied"].includes(raw.family))){const value=decode(raw,captured);if(!value)return{kind:"uncertain"};if(!isPreview)intent=null;return{kind:"success",value};}
   if(r.status>=500||previouslySent)return{kind:"uncertain"};if(!isPreview)intent=null;return{kind:"refused",family:raw.family};
  }catch{if(!isPreview&&!active.sent)intent=null;return active.sent?{kind:"uncertain"}:{kind:"refused",family:"temporarily_unavailable"};}finally{busy=false;}
 }
 return{hasUncertainIntent:()=>intent!==null,preview:input=>send(input,0,true,v=>{
  if(typeof v.digest!=="string"||!/^[a-f0-9]{64}$/.test(v.digest)||!obj(v.draft)||!obj(v.tuple)||typeof v.tuple.startsAt!=="string"||typeof v.tuple.endsAt!=="string"||typeof v.tuple.timezone!=="string"||!Array.isArray(v.clocks)||!v.clocks.every(c=>obj(c)&&typeof c.id==="string"&&typeof c.at==="string"))return null;
  return v as unknown as LeaderEventPreview;
 }),command:(input,version)=>send(input,version,false,commandReceipt)};
}
