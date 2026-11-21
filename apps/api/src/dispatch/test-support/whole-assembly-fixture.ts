/** Canonical parser/route fixtures, scripted SQL, never runtime defaults. */
/** REAL008 parser/SQL assets + REAL020 decoder + ALLactualD48 readers/producer
 * transport/full assembler/canonicalmatrix+hardpolicy. SQL/purpose/identity
 * probes are SCRIPTED. Not actualPG/RLS/genuinejob/qualifiedwriter/runtime. */
import test from "node:test";
import assert from "node:assert/strict";
import {binderFixture} from "./binder-fixture.ts";
import {selectedFixture} from "./selected-fixture.ts";
import {SUPPLY_PEOPLE_SQL} from "../../../../../packages/domain/supply/src/matching-supply-sql.ts";
import {SUPPLEMENT_EQUIPMENT_SQL,SUPPLEMENT_INVENTORY_SQL,SUPPLEMENT_PEOPLE_SQL} from "../../../../../packages/domain/supply/src/stored-supplement.ts";
import {STORED_FIXTURE_TIMING_SQL} from "../../../../../packages/domain/supply/src/stored-fixture-ports.ts";
import {createSqlProducerSelectedSupplyRows} from "../selected-supply-source.ts";
import {SELECTED_SUPPLY_BASE_SQL,SELECTED_SUPPLY_LEG_SQL} from "../selected-supply-source-sql.ts";
import {createSqlCurrentPublishedRouteFacts,type CurrentRouteCompositionOptions} from "../current-route-composition.ts";
import type {PublicationTx} from "../../../../../packages/domain/dispatch/src/publication-sql.ts";
import type {PublishedEligibilitySelection} from "../../../../../packages/domain/dispatch/src/current-eligibility-contract.ts";
const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
type Raw=Record<string,unknown>;
export async function wholeAssemblyFixture(){
 const h=await binderFixture(),f=selectedFixture("return");
 const replacements=new Map([[f.key.tenantId,id(1)],[f.key.occurrenceId,id(2)],[f.key.driverPersonId,id(4)],[f.key.vehicleId,id(13)],[f.key.offerId,id(15)],[String(f.rows.base[0]!.household_id),id(20)],[String(f.rows.base[0]!.context_actor),id(11)],[String(f.rows.leg[0]!.timing_fact_id),id(12)]]);
 const rows=JSON.parse(JSON.stringify(f.rows,(_key,value)=>typeof value==="string"?(replacements.get(value)??value):value)) as {[K in keyof typeof f.rows]:Raw[]};
 const b=rows.base[0]!,l=rows.leg[0]!,t=rows.timing[0]!;
 Object.assign(b,{occurrence_revision:3,input_version:7,database_now:"2026-10-15T12:00:00Z",local_today:"2026-10-15",answered_at:"2026-10-15T11:00:00Z",missionary_recorded_at:"2026-10-15T09:00:00Z",setup_updated_at:"2026-10-15T10:00:00Z",source_route_id:id(6),source_plan_id:id(3),source_plan_revision:1,source_publication_revision:1,source_driver_commitment_id:h.p.driver_commitment_id,source_vehicle_commitment_id:h.p.vehicle_commitment_id,source_timing_fact_id:id(12)});
 Object.assign(l,{driver_from:h.p.driver_from,driver_to:h.p.driver_to,vehicle_from:h.p.vehicle_from,vehicle_to:h.p.vehicle_to,origin_place_id:"venue",origin_place_revision:1,destination_place_id:"driver-end",destination_place_revision:2,departure_at:h.p.departure_at,freshness_expires_at:h.p.freshness_expires_at,matrix_entries:structuredClone(h.c.matrix_entries)});
 (l.declaration as Raw).declared_at=b.answered_at;
 Object.assign(t,{occurrence_revision:3,actual_revision:3,actual_input_version:7,context_source_input_version:h.c.source_input_version,config_revision:h.c.config_revision,actual_config_revision:h.c.config_revision,config_authority_ref:h.c.config_authority_ref,actual_config_authority_ref:h.c.config_authority_ref,effective_config_revision:h.p.config_revision,matrix_revision:h.c.matrix_revision,actual_matrix_revision:h.c.matrix_revision,matrix_digest:h.c.matrix_digest,recorded_matrix_digest:h.c.matrix_digest,matrix_source_authority_ref:h.c.matrix_authority_ref,actual_matrix_authority_ref:h.c.matrix_authority_ref,setup_updated_at:b.setup_updated_at,actual_setup_updated_at:b.setup_updated_at,origin_place_id:"venue",origin_place_revision:1,destination_place_id:"driver-end",destination_place_revision:2,venue_place_id:"venue",venue_place_revision:1,matrix_profile:"drive",matrix_entries:structuredClone(h.c.matrix_entries),departure_at:h.p.departure_at,departure_local:"10:00:00",departure_date:"2026-10-18",reservation_from:h.p.reservation_from,reservation_to:h.p.reservation_to,return_minutes:h.p.return_minutes,buffer_minutes:h.p.buffer_minutes,generated_at:"2026-10-15T10:00:00Z",freshness_expires_at:h.p.freshness_expires_at,database_now:"2026-10-15T12:00:00Z"});
 for(const family of [rows.physicalEquipment,rows.legInventory])for(const r of family)Object.assign(r,{recorded_at:"2026-10-15T11:00:00Z",effective_from:"2026-10-15T11:00:00Z",effective_to:"2026-10-20T00:00:00Z"});
 rows.legInventory[0]!.offer_answered_at=b.answered_at;
 h.relationships.people[0]!.profile_revision=Number(b.profile_revision);
 let sourceReads=0,onSource=()=>{};
 const calls:{sql:string;params:readonly unknown[]}[]=[];
 const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string,params:readonly unknown[]=[]){calls.push({sql,params:structuredClone(params)});let result:unknown[];
  if(sql===SELECTED_SUPPLY_BASE_SQL){sourceReads++;onSource();result=[b];}
  else if(sql===SELECTED_SUPPLY_LEG_SQL)result=[l];
  else if(sql===SUPPLY_PEOPLE_SQL){assert.deepEqual(params,[id(1),[id(4)]]);result=rows.peopleCore;}
  else if(sql===SUPPLEMENT_EQUIPMENT_SQL)result=rows.physicalEquipment;
  else if(sql===SUPPLEMENT_INVENTORY_SQL){assert.deepEqual(params[2],["return"]);result=rows.legInventory;}
  else if(sql===SUPPLEMENT_PEOPLE_SQL)throw Error("No declared returnridealongs, private travel query not permitted");
  else if(sql===STORED_FIXTURE_TIMING_SQL+" AND f.fact_id=$9::uuid"){assert.equal(params[8],id(12));result=rows.timing;}
  else return h.tx.query<T>(sql,params);
  return structuredClone(result) as T[];
 }};
 const currentAuthority=async(actual:PublicationTx,selection:PublishedEligibilitySelection)=>{assert.equal(actual,tx);assert.deepEqual(selection,h.h.selection);return{entry:"producer-session" as const,actorId:id(11),authorityRevision:"scripted-original-current-purpose",sourceRef:"actual-root-binding-required",validUntil:"2026-10-15T15:00:00Z"};};
 const source=createSqlProducerSelectedSupplyRows({currentAuthority,canonicalSql:{people:SUPPLY_PEOPLE_SQL,equipment:SUPPLEMENT_EQUIPMENT_SQL,inventory:SUPPLEMENT_INVENTORY_SQL,travel:SUPPLEMENT_PEOPLE_SQL,timing:STORED_FIXTURE_TIMING_SQL},timingSource:f.source.options});
 const expectedSupplySources=new Map<string,{sourceRef:string;revision:string;qualification:"synthetic-fixture"}>([["physical_equipment/"+id(13),{sourceRef:"explicit-fictional-qualified-source",revision:"1",qualification:"synthetic-fixture"}],["leg_inventory/"+id(15)+":return",{sourceRef:"explicit-fictional-qualified-source",revision:"1",qualification:"synthetic-fixture"}]]);
 const expectedTimingSources=new Map([[id(12),{sourceRef:`${f.source.options.fixtureRef}:${id(12)}:1:declared-scenario-interval-v1`,sourceRevision:1}]]);
 const options:CurrentRouteCompositionOptions={...h.options,currentAuthority,supplyRows:source,parseSupply:f.parse,expectedSupplySources,expectedTimingSources};
 return{h,f,rows,b,l,t,tx,calls,options,read:createSqlCurrentPublishedRouteFacts(options),get sourceReads(){return sourceReads;},set onSource(v:()=>void){onSource=v;}};
}
