import { createHash } from "node:crypto";
import { utcToZoned, zonedToUtc } from "./clocks.ts";

/** Roy's additive readiness direction, 2026-10-14. Event deadlines are explicit
 * provisional construction choices, never inferred from the Sunday ladder. */
export interface EventDeadlines {
  requestOpensAt: string; confirmationClosesAt: string; publishAt: string; requestClosesAt: string;
}
export interface OneOffEventDraft {
  label: string; localDate: string; startLocal: string; timezone: string; durationMinutes: number;
  destination: { label: string; placeId: string; revision: number };
  deadlines: EventDeadlines;
  driverOfferWindow: { opensAt: string; closesAt: string };
  /** Missing/null means automatic insertion is disabled; intake is not insertion. */
  insertionWindow?: { opensAt: string; closesAt: string } | null;
}
export interface EventScheduleTuple extends EventDeadlines {
  kind: "one_off"; localDate: string; startLocal: string; timezone: string; startsAt: string; endsAt: string;
  destination: OneOffEventDraft["destination"];
  insertionWindow: { opensAt: string; closesAt: string } | null;
  driverOfferWindow: { opensAt: string; closesAt: string };
}
export interface EventPreview {
  draft: OneOffEventDraft; tuple: EventScheduleTuple; digest: string;
  clocks: { id: "rider_ask" | "ordinary_close" | "publish" | "new_request_close" | "driver_ask" | "driver_offer_close"; at: string }[];
  timingPolicy: "explicit-event-deadlines-provisional";
}
export class EventInputError extends Error {}
const text=(v:unknown):v is string=>typeof v==="string"&&v.trim().length>0;
export function parseOneOffEventDraft(value:unknown):OneOffEventDraft {
  const object=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
  const exact=(v:Record<string,unknown>,keys:string[])=>Object.keys(v).length===keys.length&&Object.keys(v).every(k=>keys.includes(k));
  if(!object(value)||!exact(value,["label","localDate","startLocal","timezone","durationMinutes","destination","deadlines","driverOfferWindow",...(Object.hasOwn(value,"insertionWindow")?["insertionWindow"]:[])])
    ||!object(value.destination)||!exact(value.destination,["label","placeId","revision"])
    ||!object(value.deadlines)||!exact(value.deadlines,["requestOpensAt","confirmationClosesAt","publishAt","requestClosesAt"])
    ||!object(value.driverOfferWindow)||!exact(value.driverOfferWindow,["opensAt","closesAt"]))throw new EventInputError("explicit event body required");
  if(value.insertionWindow!==undefined&&value.insertionWindow!==null&&(!object(value.insertionWindow)||!exact(value.insertionWindow,["opensAt","closesAt"])))throw new EventInputError("explicit insertion window required");
  return value as unknown as OneOffEventDraft;
}
export function eventInstant(value: string): number {
  const time=Date.parse(value);
  if(!Number.isFinite(time)||new Date(time).toISOString()!==value)throw new EventInputError("canonical UTC instant required");
  return time;
}
/** Civil time is roundtripped: invalid dates and skipped DST times are rejected.
 * DST folds are also rejected rather than silently choosing a repeated local time. */
export function previewOneOffEvent(draft: OneOffEventDraft, now: string): EventPreview {
  if(!draft||!text(draft.label)||!text(draft.timezone)||!/^\d{4}-\d{2}-\d{2}$/.test(draft.localDate)
    ||!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.startLocal)
    ||!Number.isSafeInteger(draft.durationMinutes)||draft.durationMinutes<=0
    ||!draft.destination||!text(draft.destination.label)||!text(draft.destination.placeId)
    ||!Number.isSafeInteger(draft.destination.revision)||draft.destination.revision<1||!draft.deadlines||!draft.driverOfferWindow)throw new EventInputError("explicit event facts required");
  const [year,month,day]=draft.localDate.split("-").map(Number),[hour,minute]=draft.startLocal.split(":").map(Number);
  const civil={year:year!,month:month!,day:day!,hour:hour!,minute:minute!};
  let startsAt:string;
  try{startsAt=zonedToUtc(civil,draft.timezone);}catch{throw new EventInputError("valid timezone required");}
  const same=(at:string)=>JSON.stringify(utcToZoned(at,draft.timezone))===JSON.stringify(civil);
  if(!same(startsAt))throw new EventInputError("invalid local date or nonexistent local time");
  const start=Date.parse(startsAt);
  if([-7_200_000,-3_600_000,-1_800_000,1_800_000,3_600_000,7_200_000].some(offset=>same(new Date(start+offset).toISOString())))throw new EventInputError("ambiguous local time requires an explicit offset contract");
  const current=eventInstant(now),d=draft.deadlines;
  const open=eventInstant(d.requestOpensAt),close=eventInstant(d.confirmationClosesAt),publish=eventInstant(d.publishAt),intake=eventInstant(d.requestClosesAt);
  if(!(current<=open&&open<=close&&close<=publish&&publish<=intake&&intake<start))throw new EventInputError("past event or unordered/past explicit deadlines");
  const driverOpen=eventInstant(draft.driverOfferWindow.opensAt),driverClose=eventInstant(draft.driverOfferWindow.closesAt);
  if(!(current<=driverOpen&&driverOpen<driverClose&&driverClose<=publish))throw new EventInputError("explicit initial driver offer window must close before publication");
  const insertion=draft.insertionWindow??null;
  if(insertion){const opens=eventInstant(insertion.opensAt),closes=eventInstant(insertion.closesAt);
    if(!(current<=opens&&opens<closes&&closes<start))throw new EventInputError("invalid explicit insertion window");}
  const end=start+draft.durationMinutes*60_000;
  if(!Number.isFinite(end)||end>8_640_000_000_000_000)throw new EventInputError("invalid event duration");
  const normalized:OneOffEventDraft={label:draft.label.trim(),localDate:draft.localDate,startLocal:draft.startLocal,timezone:draft.timezone,
    durationMinutes:draft.durationMinutes,destination:{label:draft.destination.label.trim(),placeId:draft.destination.placeId,revision:draft.destination.revision},
    deadlines:{requestOpensAt:d.requestOpensAt,confirmationClosesAt:d.confirmationClosesAt,publishAt:d.publishAt,requestClosesAt:d.requestClosesAt},
    insertionWindow:insertion?{opensAt:insertion.opensAt,closesAt:insertion.closesAt}:null,
    driverOfferWindow:{opensAt:draft.driverOfferWindow.opensAt,closesAt:draft.driverOfferWindow.closesAt}};
  const tuple:EventScheduleTuple={kind:"one_off",localDate:draft.localDate,startLocal:draft.startLocal,timezone:draft.timezone,startsAt,endsAt:new Date(end).toISOString(),destination:normalized.destination,insertionWindow:normalized.insertionWindow??null,driverOfferWindow:normalized.driverOfferWindow,...normalized.deadlines};
  const clocks:EventPreview["clocks"]=[{id:"rider_ask",at:d.requestOpensAt},{id:"ordinary_close",at:d.confirmationClosesAt},{id:"publish",at:d.publishAt},{id:"new_request_close",at:d.requestClosesAt},
    {id:"driver_ask",at:draft.driverOfferWindow.opensAt},{id:"driver_offer_close",at:draft.driverOfferWindow.closesAt}];
  return {draft:normalized,tuple,clocks,digest:createHash("sha256").update(JSON.stringify({draft:normalized,tuple,clocks})).digest("hex"),timingPolicy:"explicit-event-deadlines-provisional"};
}
