import{createElement as h,useState,type ReactElement,type ReactNode}from"react";
import type{EventDraft,EventSource,LeaderEventPreview,EventCommandInput}from"./event-source.ts";
export interface EventFormProps {
 source:EventSource;access:"loading"|"allowed"|"denied"|"error";
 /** D34/host owns approved-person selection; this form never discovers/selects members. */
 selection:{status:"loading"|"ready"|"denied"|"error";personIds:readonly string[];revision:string;render(disabled:boolean):ReactNode};
 existing?:{occurrenceId:string;revision:number;draft:EventDraft;audiencePersonIds:readonly string[]};
 onCommitted(value:{occurrenceId:string;revision:number}):void;
}
export type EventFields=Record<"label"|"date"|"time"|"timezone"|"duration"|"destination"|"placeId"|"placeRevision"|"requestOpen"|"confirmationClose"|"publish"|"requestClose"|"driverOpen"|"driverClose"|"insertionOpen"|"insertionClose",string>;
export function initialEventFields(d?:EventDraft):EventFields{return{label:d?.label??"",date:d?.localDate??"",time:d?.startLocal??"",timezone:d?.timezone??"",duration:d?String(d.durationMinutes):"",destination:d?.destination.label??"",placeId:d?.destination.placeId??"",placeRevision:d?String(d.destination.revision):"",requestOpen:d?.deadlines.requestOpensAt??"",confirmationClose:d?.deadlines.confirmationClosesAt??"",publish:d?.deadlines.publishAt??"",requestClose:d?.deadlines.requestClosesAt??"",driverOpen:d?.driverOfferWindow.opensAt??"",driverClose:d?.driverOfferWindow.closesAt??"",insertionOpen:d?.insertionWindow?.opensAt??"",insertionClose:d?.insertionWindow?.closesAt??""};}
export function eventDraftFromFields(f:EventFields):EventDraft{
 const required=(Object.keys(f)as(keyof EventFields)[]).filter(k=>k!=="insertionOpen"&&k!=="insertionClose");
 if(required.some(k=>!f[k].trim())||!Number.isSafeInteger(Number(f.duration))||Number(f.duration)<1||!Number.isSafeInteger(Number(f.placeRevision))||Number(f.placeRevision)<1)throw Error("Complete every event field with a positive duration and destination revision.");
 if(!!f.insertionOpen!==!!f.insertionClose)throw Error("Enter both insertion times or leave both empty.");
 return{label:f.label,localDate:f.date,startLocal:f.time,timezone:f.timezone,durationMinutes:Number(f.duration),destination:{label:f.destination,placeId:f.placeId,revision:Number(f.placeRevision)},deadlines:{requestOpensAt:f.requestOpen,confirmationClosesAt:f.confirmationClose,publishAt:f.publish,requestClosesAt:f.requestClose},driverOfferWindow:{opensAt:f.driverOpen,closesAt:f.driverClose},insertionWindow:f.insertionOpen?{opensAt:f.insertionOpen,closesAt:f.insertionClose}:null};
}
const labels:Record<keyof EventFields,string>={label:"Event name",date:"Local event date",time:"Local start time",timezone:"Time zone (IANA)",duration:"Duration (minutes)",destination:"Destination name",placeId:"Destination place reference",placeRevision:"Destination revision",requestOpen:"Rider requests open (UTC)",confirmationClose:"Rider confirmation closes (UTC)",publish:"Publish assignments (UTC)",requestClose:"Rider requests close (UTC)",driverOpen:"Driver offers open (UTC)",driverClose:"Driver offers close (UTC)",insertionOpen:"Optional automatic insertion opens (UTC)",insertionClose:"Optional automatic insertion closes (UTC)"};
/** Isolated form. Host supplies only currently authorized audience choices and
 * actual lifecycle/source; this component is not a shell or route mount. */
export function EventForm(p:EventFormProps):ReactElement{
 const[baseline]=useState(()=>p.existing?{occurrenceId:p.existing.occurrenceId,revision:p.existing.revision}:null);
 const[f,setFields]=useState(()=>initialEventFields(p.existing?.draft)),[preview,setPreview]=useState<(LeaderEventPreview&{selectedIds:string[];selectionKey:string})|null>(null),[busy,setBusy]=useState(false),[message,setMessage]=useState(""),[cancelConfirmed,setCancel]=useState(false),[done,setDone]=useState(false);
 const[retry,setRetry]=useState<{input:EventCommandInput;version:number}|null>(null);
 if(p.access!=="allowed")return h("section",{"aria-label":"Coordinate an event"},h("h2",null,"Coordinate an event"),h("p",{role:"status"},p.access==="loading"?"Loading current event permissions...":p.access==="denied"?"You do not currently have permission to manage events.":"Event permissions could not be loaded. Try again after signing in."));
 const ids=[...p.selection.personIds],selectionKey=JSON.stringify({ids:[...ids].sort(),revision:p.selection.revision});
 const usablePreview=preview&&preview.selectionKey===selectionKey&&p.selection.status==="ready"?preview:null;
 const staleEvent=baseline?.occurrenceId!==p.existing?.occurrenceId||baseline?.revision!==p.existing?.revision;
 const locked=busy||done||staleEvent||p.source.hasUncertainIntent();
 const change=(key:keyof EventFields,value:string)=>{setFields({...f,[key]:value});setPreview(null);setMessage("Details changed. Preview again before saving.");};
 const showResult=(family:string)=>{setPreview(null);setMessage(family==="version_conflict"?"This event or its audience changed. Reload current details and preview again.":family==="forbidden"?"Your event permission changed. Sign in or reload before continuing.":"The event could not be saved. Check the details and preview again.");};
 const inspect=async()=>{if(locked||p.selection.status!=="ready"||ids.length===0)return;let draft:EventDraft;try{draft=eventDraftFromFields(f);}catch(e){setMessage(e instanceof Error?e.message:"Check the event details.");return;}setBusy(true);setMessage("Loading preview...");
  try{const r=await p.source.preview({draft,audiencePersonIds:ids});if(r.kind==="success"){setPreview({...r.value,selectedIds:ids,selectionKey});setMessage("Review the explicit dates and windows before saving.");}else if(r.kind==="refused")showResult(r.family);else setMessage("Preview unavailable. Try preview again.");}catch{setMessage("Preview unavailable. Try preview again.");}finally{setBusy(false);}};
 const save=async(cancel=false)=>{if(busy||done||staleEvent)return;let input:EventCommandInput;
  if(retry){input=retry.input;}else if(cancel&&p.existing&&cancelConfirmed){input={action:"cancel",occurrenceId:p.existing.occurrenceId};}else if(usablePreview){input=p.existing?{action:"revise",occurrenceId:p.existing.occurrenceId,draft:usablePreview.draft,audiencePersonIds:usablePreview.selectedIds,previewDigest:usablePreview.digest}:{action:"create",draft:usablePreview.draft,audiencePersonIds:usablePreview.selectedIds,previewDigest:usablePreview.digest};}else return;
  const version=retry?.version??p.existing?.revision??0;setBusy(true);setMessage("Saving event...");
  try{const r=await p.source.command(input,version);if(r.kind==="success"){setRetry(null);setPreview(null);setDone(true);setMessage(input.action==="cancel"?"Event cancelled.":"Event saved.");p.onCommitted(r.value);}else if(r.kind==="uncertain"||p.source.hasUncertainIntent()){setRetry({input,version});setMessage("The result is not yet known. Retry the same event command; details stay locked.");}else if(r.kind==="refused"){setRetry(null);showResult(r.family);}}catch{setRetry({input,version});setMessage("The result is not yet known. Retry the same event command.");}finally{setBusy(false);}};
 return h("section",{"aria-label":"Coordinate an event"},h("h2",null,p.existing?"Revise or cancel event":"Create an event"),h("p",null,"All dates and windows are explicit. Outbound and return rides are arranged separately. No recurring Sunday deadlines are added."),
 staleEvent?h("p",{role:"alert"},"This event changed. Reload the form before continuing."):null,
 h("fieldset",{disabled:locked},h("legend",null,"Event details and coordination windows"),...(Object.keys(labels)as(keyof EventFields)[]).map(key=>h("label",{key},labels[key],h("input",{name:key,value:f[key],type:key==="date"?"date":key==="time"?"time":"text",placeholder:key.endsWith("Open")||["confirmationClose","publish","requestClose","driverClose","insertionClose"].includes(key)?"YYYY-MM-DDTHH:mm:ss.sssZ":undefined,onChange:(e:{target:{value:string}})=>change(key,e.target.value)}))),
 h("fieldset",null,h("legend",null,"Audience - approved-person selection"),p.selection.render(locked),p.selection.status==="ready"?h("p",null,ids.length?`${ids.length} selected accounts`:"Select at least one approved account before previewing."):h("p",{role:"status"},"Current audience selection is unavailable.")),h("button",{type:"button",disabled:p.selection.status!=="ready"||ids.length===0,onClick:inspect},"Preview event")),
 preview&&!usablePreview?h("p",{role:"status"},"Audience changed. Preview again before saving."):null,
 usablePreview ? h("aside", {"aria-label":"Event preview"},
   h("p", null, usablePreview.draft.destination.label),
   h("p", null, `${usablePreview.tuple.startsAt} to ${usablePreview.tuple.endsAt} (${usablePreview.tuple.timezone})`),
   h("ul", null, ...usablePreview.clocks.map(clock => h("li", {key:clock.id},
     clock.id, ": ", h("time", {dateTime:clock.at}, new Intl.DateTimeFormat("en-US", {
       timeZone:usablePreview.tuple.timezone, dateStyle:"medium", timeStyle:"long",
     }).format(new Date(clock.at)))))),
   h("p", null, `${ids.length} selected audience accounts`)) : null,
 h("button",{type:"button",disabled:busy||done||staleEvent||(!retry&&!usablePreview),onClick:()=>save()},retry?"Retry same event command":p.existing?"Save event revision":"Create event"),
 p.existing?h("div",null,h("label",null,h("input",{type:"checkbox",checked:cancelConfirmed,disabled:locked,onChange:(e:{target:{checked:boolean}})=>setCancel(e.target.checked)}),"Confirm cancellation of this event"),h("button",{type:"button",disabled:locked||!cancelConfirmed,onClick:()=>save(true)},"Cancel event")):null,h("p",{role:"status","aria-live":"polite"},message));
}
