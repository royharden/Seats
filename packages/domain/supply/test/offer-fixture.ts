import type { Tx } from "@seats/db";
import type { AuthorizedContext,CommandEnvelope } from "@seats/shared";
import { saveDriverOffer,withdrawDriverOffer,readOwnSupply,validWindows,saveOfferPayload,
  type SupplyPorts,type TimingScope } from "../src/offers.ts";
import type { OfferFacts } from "../src/offer-facts.ts";

export const tenant="10000000-0000-4000-8000-000000000001",actorId="20000000-0000-4000-8000-000000000001";
export const vehicle="30000000-0000-4000-8000-000000000001",occurrence="40000000-0000-4000-8000-000000000001";
export const actor:AuthorizedContext={tenantId:tenant,actorId,capabilities:["member"]};
export const clock={now:()=>new Date("2026-10-16T15:00:00Z")};
export function envelope(id="50000000-0000-4000-8000-000000000001"):CommandEnvelope{return {command_id:id,tenant_context:tenant,expected_version:7,payload:{
  occurrence_id:occurrence,vehicle_id:vehicle,legs:["outbound","return"],start_point:"Synthetic Riverside origin",earliest_leave:"09:00",show_phone_on_day:false,
  ride_alongs:{outbound:{confirmed:true,person_ids:[]},return:{confirmed:true,person_ids:[]}}}};}
export function facts():OfferFacts{return {household_id:"60000000-0000-4000-8000-000000000001",household_revision:4,
  birth_date:"1990-01-01",full_time_missionary:false,missionary_recorded_by:actorId,missionary_recorded_at:"2026-10-01T12:00:00Z",
  account_state:"claimed",message_language:"en",volunteering:"driving",license_attested:true,tier:"every_week",driving_vehicle_id:vehicle,
  vehicle_id:vehicle,vehicle_label:"Fictional sedan",vehicle_household_id:"60000000-0000-4000-8000-000000000001",seat_count:5,restraint_positions:0,vehicle_revision:3,vehicle_retired:false,consent_state:"given"};}
export function timing(scope:TimingScope){return {scope,windows:scope.legs.map(leg=>({leg,
  from:leg==="outbound"?"2026-10-18T13:00:00Z":"2026-10-18T17:00:00Z",
  to:leg==="outbound"?"2026-10-18T14:00:00Z":"2026-10-18T18:00:00Z",
  provenance:{kind:"synthetic_fixture" as const,reference:"fictional-sunday-estimate-v1",persistenceAllowed:true,approachMinutes:10,returnMinutes:20,bufferMinutes:5}}))};}
export const ports:SupplyPorts={timing:async(_tx,scope)=>timing({...scope,legs:[...scope.legs]}),publicationCustody:async()=>"unpublished"};

/** Deliberately scripted SQL protocol, NOT PostgreSQL/RLS/constraint proof.
 * Fail on every unrecognized statement so missing effects cannot pass silently. */
export class ScriptTx implements Tx {
  log:Array<{sql:string;params:readonly unknown[]}>=[];
  eventWindow:{opens:Date|null;closes:Date|null;timezone:string|null;digest:string|null}|null={opens:null,closes:null,timezone:null,digest:null};
  current=true;kind="sunday";localDate="2026-10-18";revision=1;version=7;input=2;f:OfferFacts|null=facts();overlap:false|"driver"|"vehicle"=false;
  /** When set, the exclusion error is raised only at INSERT, after the hold query misses. */
  deferOverlapToInsert=false;
  existing:Array<{tenant_id:string;resource_kind:string;resource_id:string;from:string;to:string}>=[];
  offers:Array<{offer_id:string;vehicle_id:string;status:string;legs:string[]}>=[];
  reservations:Array<readonly unknown[]>=[];legs:Array<{leg:string;driver_commitment_id:string;vehicle_commitment_id:string}>=[];
  receipts=new Map<string,{payload_digest:string;committed_version:number;result:Record<string,unknown>}>();
  outbox:Array<readonly unknown[]>=[];snapshot:unknown;
  rideAlongFacts:Array<{person_id:string;car_seat_need:string;birth_date:string;sex:string;guardian:boolean}>=[];
  storedRideAlongs:Array<readonly unknown[]>=[];
  onQuery:((sql:string)=>void)|undefined;
  /** Calendar lock custody reads an own `query` function, not a prototype method. */
  constructor(){
    const bound=ScriptTx.prototype.query.bind(this);
    Object.defineProperty(this,"query",{value:bound,writable:true,configurable:true});
  }
  async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]):Promise<T[]> {
    this.onQuery?.(sql);
    this.log.push({sql,params});let rows:unknown[]=[];
    if(sql.includes("supply:context"))rows=[{tenant_id:tenant,actor_id:actorId,member:this.current}];
    else if(sql.includes("pg_advisory_xact_lock"))rows=[];
    else if(sql.includes("AS event_revision"))rows=[...this.receipts.values()]
      .filter(r=>r.result.offerId===params[2] && r.result.family==="committed")
      .map(r=>({event_revision:r.result.eventRevision,event_digest:r.result.eventPreviewDigest}));
    else if(sql.includes("FROM command_receipt"))rows=this.receipts.has(String(params[2]))?[this.receipts.get(String(params[2]))!]:[];
    else if(sql.includes("INSERT INTO command_receipt"))this.receipts.set(String(params[2]),{payload_digest:String(params[3]),result:JSON.parse(String(params[4])),committed_version:Number(params[5])});
    else if(sql.includes("FOR UPDATE OF o"))rows=[{occurrence_id:occurrence,series_id:occurrence,local_date:this.localDate,start_local:"11:00",venue:"Fictional venue",
      status:"scheduled",revision:this.revision,input_version:this.input,progress_version:0,fresh_answers_from:null,timezone:"America/New_York"}];
    else if(sql.includes("supply:event-offer-window"))rows=this.eventWindow?[this.eventWindow]:[];
    else if(sql.includes("supply:kind"))rows=[{kind:this.kind}];
    else if(sql.includes("supply:current-facts"))rows=this.f?[this.f]:[];
    else if(sql.includes("supply:own-offers"))rows=this.offers;
    else if(sql.includes("supply:own-leg-custody"))rows=this.legs;
    else if(sql.includes("supply:ride-along-facts"))rows=this.rideAlongFacts;
    else if(sql.includes("supply:own-picker"))rows=[];
    else if(sql.includes("supply:insert-ride-along"))this.storedRideAlongs.push(params);
    else if(sql.includes("supply:version"))rows=[{version:this.version}];
    else if(sql.includes("supply:read-occurrence"))rows=[{kind:this.kind,revision:this.revision,sunday:this.localDate,timezone:"America/New_York",input_version:this.input}];
    else if(sql==="SAVEPOINT supply_effect")this.snapshot=structuredClone({version:this.version,input:this.input,offers:this.offers,reservations:this.reservations,legs:this.legs,storedRideAlongs:this.storedRideAlongs,outbox:this.outbox,receipts:this.receipts});
    else if(sql==="ROLLBACK TO SAVEPOINT supply_effect")Object.assign(this,structuredClone(this.snapshot));
    else if(sql==="RELEASE SAVEPOINT supply_effect")this.snapshot=undefined;
    else if(sql.includes("supply:advance-stream")){if(params[1]===this.version)rows=[{version:++this.version}];}
    else if(sql.includes("supply:advance-input")){if(params[2]===this.input)rows=[{input_version:++this.input}];}
    else if(sql.includes("supply:insert-offer"))this.offers.push({offer_id:String(params[1]),vehicle_id:String(params[5]),status:"confirmed",legs:[]});
    else if(sql.includes("supply:overlap-hold")){
      if(params.length!==5)throw new Error("Overlap query requires five bound strings");
      const boundString=(index:number):string=>{
        const value=params[index];
        if(typeof value!=="string")throw new Error("Overlap query requires five bound strings");
        return value;
      };
      const tid=boundString(0),kind=boundString(1),id=boundString(2),from=boundString(3),to=boundString(4);
      const overlaps=(row:{from:string;to:string})=>Date.parse(row.from)<Date.parse(to) && Date.parse(from)<Date.parse(row.to);
      if(this.overlap===kind && !this.deferOverlapToInsert) rows=[{tenant_id:tid}];
      else rows=this.existing.filter(row=>row.tenant_id===tid && row.resource_kind===kind && row.resource_id===id && overlaps(row)).map(row=>({tenant_id:row.tenant_id}));
    }
    else if(sql.includes("supply:insert-reservation")){if(this.overlap===params[2])throw Object.assign(new Error("synthetic exclusion error, hidden foreign identity"),{code:"23P01"});this.reservations.push(params);}
    else if(sql.includes("supply:insert-leg")){this.legs.push({leg:String(params[2]),driver_commitment_id:String(params[3]),vehicle_commitment_id:String(params[4])});this.offers[0]!.legs.push(String(params[2]));}
    else if(sql.includes("INSERT INTO domain_outbox"))this.outbox.push(params);
    else if(sql.includes("supply:withdraw")){this.offers[0]!.status="withdrawn";}
    else if(sql.includes("supply:release-unpublished")){}
    else throw new Error(`Unrecognized scripted SQL: ${sql}`);
    return rows as T[];
  }
}

