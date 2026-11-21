import type {PersonalReplySelection} from './personal-reply-source.ts';
export interface PersonalTarget extends PersonalReplySelection {readonly occurrenceId:string;readonly localDate:string;readonly startLocal:string}
interface Cursor extends PersonalReplySelection {}
type Page={kind:'ready';items:readonly Readonly<PersonalTarget>[];next:Readonly<Cursor>|null}|{kind:'denied'|'unavailable'};
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
function data(value:unknown,keys:readonly string[]):Record<string,unknown>|null{
 if(!value||typeof value!=='object'||Array.isArray(value)||Reflect.ownKeys(value).length!==keys.length)return null;
 const r:Record<string,unknown>={};for(const k of keys){const d=Object.getOwnPropertyDescriptor(value,k);if(!d?.enumerable||!Object.hasOwn(d,'value'))return null;r[k]=d.value;}return r;
}
function selector(value:unknown):Readonly<Cursor>|null{
 const r=data(value,['requestId','personId','direction']);return r&&uuid(r.requestId)&&uuid(r.personId)&&(r.direction==='outbound'||r.direction==='return')?Object.freeze({requestId:r.requestId,personId:r.personId,direction:r.direction}):null;
}
const key=(v:PersonalReplySelection)=>`${v.requestId}/${v.personId}/${v.direction}`;
export function createPersonalTargetsSource(options:{ward():string|null;generation():string|null;signal:AbortSignal;fetcher?:typeof fetch}){
 type Lease={epoch:number;ward:string;generation:string};
 let epoch=0,items=new WeakMap<object,Lease>(),cursors=new WeakMap<object,Lease>();
 const send=options.fetcher??fetch,clear=()=>{epoch++;items=new WeakMap();cursors=new WeakMap();};
 const current=(ticket:number,ward:string,generation:string)=>epoch===ticket&&!options.signal.aborted&&options.ward()===ward&&options.generation()===generation;
 const leaseCurrent=(lease:Lease|undefined)=>!!lease&&current(lease.epoch,lease.ward,lease.generation);
 return {clear,owns(target:Readonly<PersonalTarget>){return leaseCurrent(items.get(target));},
  async load(after:Readonly<Cursor>|null=null):Promise<Page>{
   if(after!==null&&!leaseCurrent(cursors.get(after)))return{kind:'denied'};
   const ward=options.ward(),generation=options.generation(),tail=after===null?'':`?after_request=${encodeURIComponent(after.requestId)}&after_person=${encodeURIComponent(after.personId)}&after_direction=${after.direction}`;
   clear();const ticket=epoch;
   if(!ward||!uuid(ward)||!generation||options.signal.aborted)return{kind:'denied'};
   try{
    const response=await send('/v1/demand/personal-control-targets'+tail,{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',signal:options.signal,headers:{accept:'application/json','x-seats-ward':ward}});
    if(!current(ticket,ward,generation))return{kind:'denied'};
    if([401,403,404].includes(response.status)){clear();return{kind:'denied'};}
    if(!response.ok)return{kind:'unavailable'};
    const raw=data(await response.json(),['kind','items','next']);
    if(!current(ticket,ward,generation))return{kind:'denied'};
    if(raw?.kind!=='ready'||!Array.isArray(raw.items)||raw.items.length>50||Reflect.ownKeys(raw.items).length!==raw.items.length+1)return{kind:'unavailable'};
    const decoded:Readonly<PersonalTarget>[]=[];let previous=after?key(after):null;
    for(let i=0;i<raw.items.length;i++){
     const d=Object.getOwnPropertyDescriptor(raw.items,String(i));if(!d||!Object.hasOwn(d,'value'))return{kind:'unavailable'};
     const r=data(d.value,['requestId','personId','direction','occurrenceId','localDate','startLocal']);if(!r)return{kind:'unavailable'};
     const target=selector({requestId:r.requestId,personId:r.personId,direction:r.direction});
     if(!target||!uuid(r.occurrenceId)||typeof r.localDate!=='string'||!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(r.localDate)
      ||new Date(r.localDate+'T00:00:00Z').toISOString().slice(0,10)!==r.localDate
      ||typeof r.startLocal!=='string'||!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?$/.test(r.startLocal)||(previous!==null&&key(target)<=previous))return{kind:'unavailable'};
     previous=key(target);decoded.push(Object.freeze({...target,occurrenceId:r.occurrenceId,localDate:r.localDate,startLocal:r.startLocal}));
    }
    const next=raw.next===null?null:selector(raw.next),last=decoded.at(-1);
    if(raw.next!==null&&(!next||decoded.length!==50||!last||key(next)!==key(last)))return{kind:'unavailable'};
    const lease={epoch:ticket,ward,generation};
    for(const target of decoded)items.set(target,lease);if(next)cursors.set(next,lease);
    return{kind:'ready',items:Object.freeze(decoded),next};
   }catch{return{kind:current(ticket,ward,generation)?'unavailable':'denied'};}
  },
 };
}
