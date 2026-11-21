/** Personal reply transport. View/actions are display DATA, never server authority.
 * A retry preserves the exact per-person/per-leg intent and request-version CAS.
 * Nothing is persisted outside this instance's session-bound memory. */
import { databaseTimestampMicros } from '../../../../../packages/shared/src/database-clock.ts';

export type PersonalReplyDirection='outbound'|'return';
export type PersonalReplyAnswer='yes'|'no';
export interface PersonalReplySelection {requestId:string;personId:string;direction:PersonalReplyDirection}
export interface PersonalReplyView extends PersonalReplySelection {
 readonly tenantId:string;readonly occurrenceId:string;readonly controllerIncarnation:string;
 readonly controlRevision:number;readonly requestVersion:number;readonly occurrenceRevision:number;
 readonly inputVersion:number;readonly progressVersion:number;readonly publicationRevision:number;
 readonly requiredAfter:string;readonly answer:PersonalReplyAnswer|null;readonly actions:readonly PersonalReplyAnswer[];
}
export type PersonalReplyLoad={kind:'ready';view:Readonly<PersonalReplyView>}|{kind:'denied'|'unavailable'};
export type PersonalReplyWrite={kind:'recorded';replay:boolean}|{kind:'denied'|'unavailable'|'conflict'|'refused'|'uncertain'|'pending'};
export interface PersonalReplyTransport {
 currentWard():string|null;currentSessionGeneration():string|null;lifecycleSignal:AbortSignal;
 csrf(signal:AbortSignal):Promise<string|null>;fetcher?:typeof fetch;newCommandId?:()=>string;
}
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const integer=(v:unknown,min=0):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=2147483645;
function record(v:unknown,keys:readonly string[]):Record<string,unknown>|null{
 if(!v||typeof v!=='object'||Array.isArray(v)||Reflect.ownKeys(v).length!==keys.length)return null;
 const out:Record<string,unknown>={};
 for(const key of keys){const d=Object.getOwnPropertyDescriptor(v,key);if(!d?.enumerable||!Object.hasOwn(d,'value'))return null;out[key]=d.value;}
 return out;
}
const selected=(s:PersonalReplySelection)=>uuid(s.requestId)&&uuid(s.personId)&&(s.direction==='outbound'||s.direction==='return');
const endpoint=(s:PersonalReplySelection)=>`/v1/demand/requests/${encodeURIComponent(s.requestId)}/people/${encodeURIComponent(s.personId)}/legs/${s.direction}/control`;
const VIEW_KEYS=['tenantId','requestId','personId','direction','occurrenceId','controllerIncarnation','controlRevision','requestVersion','occurrenceRevision',
 'inputVersion','progressVersion','publicationRevision','requiredAfter','answer','actions'] as const;
function decode(value:unknown,s:PersonalReplySelection,ward:string):Readonly<PersonalReplyView>|null{
 const r=record(value,VIEW_KEYS);
 if(!r||r.tenantId!==ward||r.requestId!==s.requestId||r.personId!==s.personId||r.direction!==s.direction
  ||!uuid(r.occurrenceId)||!uuid(r.controllerIncarnation)||!integer(r.controlRevision,1)||!integer(r.requestVersion,1)||!integer(r.occurrenceRevision,1)
  ||!integer(r.inputVersion)||!integer(r.progressVersion)||!integer(r.publicationRevision)||typeof r.requiredAfter!=='string'
  ||databaseTimestampMicros(r.requiredAfter)===null||![null,'yes','no'].includes(r.answer as string|null)
  ||!Array.isArray(r.actions)||r.actions.length>2||Reflect.ownKeys(r.actions).length!==r.actions.length+1)return null;
 const actions:PersonalReplyAnswer[]=[];
 for(let i=0;i<r.actions.length;i++){
  const d=Object.getOwnPropertyDescriptor(r.actions,String(i));
  if(!d||!Object.hasOwn(d,'value')||(d.value!=='yes'&&d.value!=='no')||actions.includes(d.value))return null;
  actions.push(d.value);
 }
 return Object.freeze({...r,actions:Object.freeze(actions)}) as unknown as Readonly<PersonalReplyView>;
}
interface ReadContext {ward:string;generation:string;epoch:number}
interface IssuedRead extends ReadContext {view:Readonly<PersonalReplyView>}
interface Intent extends IssuedRead {body:string;commandId:string;uncertain:boolean}
export function createPersonalReplySource(options:PersonalReplyTransport){
 const send=options.fetcher??fetch;
 let epoch=0,busy=false,intent:Intent|null=null,reads=new WeakMap<object,IssuedRead>();
 const current=(r:ReadContext)=>r.epoch===epoch&&!options.lifecycleSignal.aborted&&options.currentWard()===r.ward&&options.currentSessionGeneration()===r.generation;
 const clear=()=>{++epoch;intent=null;reads=new WeakMap();};
 function target(value:unknown,view:Readonly<PersonalReplyView>):boolean{
  const r=record(value,['requestId','personId','direction','controllerIncarnation']);
  return !!r&&r.requestId===view.requestId&&r.personId===view.personId&&r.direction===view.direction&&r.controllerIncarnation===view.controllerIncarnation;
 }
 async function submit():Promise<PersonalReplyWrite>{
  if(busy)return {kind:'pending'};
  const active=intent;
  if(!active||!current(active)){clear();return {kind:'denied'};}
  busy=true;let sent=false;
  try{
   const token=await options.csrf(options.lifecycleSignal);
   if(!current(active)){clear();return {kind:'denied'};}
   if(!token){if(!active.uncertain)intent=null;return {kind:active.uncertain?'uncertain':'unavailable'};}
   sent=true;
   const response=await send(endpoint(active.view)+'/reply',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
    signal:options.lifecycleSignal,headers:{accept:'application/json','content-type':'application/json','x-seats-ward':active.ward,'x-seats-csrf':token},body:active.body});
   if(!current(active)){clear();return {kind:'denied'};}
   if([401,403,404].includes(response.status)){clear();return {kind:'denied'};}
   const body:unknown=await response.json();
   if(!current(active)){clear();return {kind:'denied'};}
   const family=body&&typeof body==='object'?Object.getOwnPropertyDescriptor(body,'family'):null;
   const kind=family&&Object.hasOwn(family,'value')?family.value:null;
   if(response.status===200&&kind==='already_applied'){
    const r=record(body,['family','requestId','personId','direction','controllerIncarnation','commandId','committedVersion']);
    if(r&&target({requestId:r.requestId,personId:r.personId,direction:r.direction,controllerIncarnation:r.controllerIncarnation},active.view)
     &&r.commandId===active.commandId&&integer(r.committedVersion,1)){clear();return {kind:'recorded',replay:true};}
   }
   if((response.status===200||response.status===201)&&kind==='committed'){
    const r=record(body,['family','commandId','requestId','personId','direction','controllerIncarnation','target','committedVersion','controlRevision','occurrenceId','inputVersion','outboxId']);
    if(r&&target(r.target,active.view)&&r.requestId===active.view.requestId&&r.personId===active.view.personId&&r.direction===active.view.direction
     &&r.controllerIncarnation===active.view.controllerIncarnation&&r.commandId===active.commandId&&integer(r.committedVersion,1)
     &&r.controlRevision===active.view.controlRevision+1&&r.occurrenceId===active.view.occurrenceId&&r.inputVersion===active.view.inputVersion+1&&uuid(r.outboxId)){
     clear();return {kind:'recorded',replay:false};
    }
   }
   if(response.status===409&&kind==='idempotency_conflict'){
    if(record(body,['family'])){clear();return {kind:'conflict'};}
   }
   if(response.status===409&&kind==='version_conflict'){
    const r=record(body,['family','field','currentVersion','target']);
    if(r&&target(r.target,active.view)&&typeof r.field==='string'
     &&['request_version','control_revision','controller_incarnation','occurrence_revision','input_version','progress_version','publication_revision'].includes(r.field)
     &&(r.field==='controller_incarnation'?uuid(r.currentVersion):integer(r.currentVersion))){clear();return {kind:'conflict'};}
   }
   if(response.status===422&&kind==='invalid_request'){clear();return {kind:'refused'};}
   if(response.status===422&&kind==='missing_fact'){
    const r=record(body,['family','fact','target']);
    if(r?.fact==='age'&&target(r.target,active.view)){clear();return {kind:'refused'};}
   }
   // Lost, malformed and server-error replies cannot establish non-commit.
   active.uncertain=true;reads=new WeakMap();return {kind:'uncertain'};
  }catch{
   if(!current(active)){clear();return {kind:'denied'};}
   if(sent||active.uncertain){active.uncertain=true;reads=new WeakMap();return {kind:'uncertain'};}
   intent=null;return {kind:'unavailable'};
  }finally{busy=false;}
 }
 return {
  clear,hasUncertainIntent:()=>intent?.uncertain===true,
  async load(selection:PersonalReplySelection):Promise<PersonalReplyLoad>{
   const ward=options.currentWard(),generation=options.currentSessionGeneration();
   if(!ward||!uuid(ward)||!generation||!selected(selection)||options.lifecycleSignal.aborted)return {kind:'denied'};
   const r:ReadContext={ward,generation,epoch};
   const captured={requestId:selection.requestId,personId:selection.personId,direction:selection.direction};
   try{
    const response=await send(endpoint(captured),{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',
     signal:options.lifecycleSignal,headers:{accept:'application/json','x-seats-ward':ward}});
    if(!current(r))return {kind:'denied'};
    if([401,403,404].includes(response.status)){clear();return {kind:'denied'};}
    if(!response.ok)return {kind:'unavailable'};
    const body=record(await response.json(),['kind','view']);
    if(!current(r))return {kind:'denied'};
    const view=body?.kind==='ready'?decode(body.view,captured,ward):null;
    if(!view)return {kind:'unavailable'};
    reads.set(view,{...r,view});return {kind:'ready',view};
   }catch{return {kind:current(r)?'unavailable':'denied'};}
  },
  async reply(view:Readonly<PersonalReplyView>,answer:PersonalReplyAnswer):Promise<PersonalReplyWrite>{
   if(busy)return {kind:'pending'};
   if(intent?.uncertain)return {kind:'uncertain'};
   const binding=reads.get(view);
   if(!binding||!current(binding)||(answer!=='yes'&&answer!=='no')||!binding.view.actions.includes(answer))return {kind:'denied'};
   const commandId=(options.newCommandId??(()=>crypto.randomUUID()))();
   if(!uuid(commandId))return {kind:'unavailable'};
   const v=binding.view;
   intent={...binding,commandId,uncertain:false,body:JSON.stringify({command_id:commandId,tenant_context:binding.ward,expected_version:v.requestVersion,
    payload:{request_id:v.requestId,person_id:v.personId,direction:v.direction,value:answer,controller_incarnation:v.controllerIncarnation,
     control_revision:v.controlRevision,occurrence_revision:v.occurrenceRevision,input_version:v.inputVersion,progress_version:v.progressVersion,publication_revision:v.publicationRevision}})};
   reads=new WeakMap();return submit();
  },
  retry:submit,
 };
}
export type PersonalReplySource=ReturnType<typeof createPersonalReplySource>;
