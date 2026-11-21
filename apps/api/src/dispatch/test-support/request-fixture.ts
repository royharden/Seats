/** Fictional protocol fixture promoted from D48 assembly001; scripted SQL only. */
/** REAL exact frozen020 DATA parser + D48 actual SQL/source orchestration;

 * scripted SQL/purpose only. No productadoption/actualPG/currentjobauthority. */

import test from "node:test";

import assert from "node:assert/strict";

import {createSelectedRequestDataParser,bookedPickupDigest} from "../../../../../packages/domain/demand/src/selected-request-data.ts";

import {createSqlCurrentRouteRequests,type CurrentRouteRequestOptions} from "../current-route-requests.ts";

import {SELECTED_PUBLISHED_REQUEST_SQL,SELECTED_REQUEST_OPERATION_SQL,SELECTED_BOOKED_PLACE_SQL} from "../current-route-request-sql.ts";

import {CURRENT_DATABASE_CLOCK_SQL} from "../current-database-clock.ts";

import type {PublicationTx} from "../../../../../packages/domain/dispatch/src/publication-sql.ts";

import type {PublishedEligibilitySelection} from "../../../../../packages/domain/dispatch/src/current-eligibility-contract.ts";

const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,"0")}`;

export function requestFixture(){

 const selection:PublishedEligibilitySelection={tenantId:id(1),occurrenceId:id(2),occurrenceRevision:"3",planId:id(3),planRevision:"1",recipientPersonId:id(4),recipientAudience:"driver",direction:"return",aboutPersonIds:[id(7)],displayedSubjectIds:[id(7)],assignments:[{assignmentId:id(5),routeId:id(6),requestId:id(8),direction:"return",driverId:id(4),personIds:[id(7)],timingProjectionRevision:"e".repeat(64)}]};

 const key={routeId:id(6),requestId:id(8),direction:"return" as const,inputVersion:"7",personIds:[id(7)]};

 const booked={tenant_id:id(1),occurrence_id:id(2),occurrence_revision:3,request_id:id(8),request_version:5,direction:"return",intent:"required",state:"assigned",rider_ids:[id(7)],pickup_snapshot_id:id(10),snapshot_tenant_id:id(1),snapshot_id:id(10),requested_by:id(9),person_id:id(9),address_line:"Unit4 � Fictional immutable booking",source:"profile",source_revision:11,

  input_version:7,current_occurrence_revision:3,publication_revision:1,route_id:id(6),plan_id:id(3),plan_revision:1,assignment_request_version:5,assignment_person_ids:[id(7)],context_tenant:id(1),context_actor:id(11),isolation:"read committed",database_now:"2026-10-15T12:00:00Z"};

 const operation={tenant_id:id(1),request_id:id(8),request_version:5,revision:"7",source_ref:"explicit-operation-source",qualification:"accepted-configuration",effective_from:"2026-10-15T10:00:00Z",effective_to:"2026-10-15T14:00:00Z",database_now:"2026-10-15T12:00:00Z",revoked_at:null,speaker_flag:false,standing_review_valid_until:null};

 const place={tenant_id:id(1),pickup_snapshot_id:id(10),revision:"8",source_ref:"explicit-booked-place-source",qualification:"accepted-configuration",effective_from:"2026-10-15T10:00:00Z",effective_to:"2026-10-15T14:00:00Z",revoked_at:null,database_now:"2026-10-15T12:00:00Z",snapshot_digest:bookedPickupDigest({tenantId:id(1),snapshotId:id(10),personId:id(9),addressLine:booked.address_line,source:"profile",sourceRevision:11}),place_id:"recorded-stop",place_revision:19,precision:"exact",confirmed_at:"2026-10-15T10:30:00Z",

  provider_result:{schema:"seats.booked-pickup-place.v1",selectedCandidateId:"actual-selected-candidate",geocode:{provider:"geoapify",product_version:"geocode-source-edition",coordinate_revision:3,profile:"geocode",departure_bucket:null,generated_at:"2026-10-15T10:00:00Z",freshness_expires_at:"2026-10-15T13:00:00Z",storage_policy_id:"explicit-policy",persistence_allowed:true,attribution:"Fictional recorded source",result:[{candidateId:"actual-selected-candidate",matchKind:"address_point",houseNumber:"5",street:"Fictional street",locality:"Fictional town",postcode:"00000",unit:"PROVIDER_UNIT_MUST_NOT_LEAK",formatted:"PROVIDER_LINE_MUST_NOT_LEAK",lat:40,lon:-75,confidence:.95}]}}};

 const sourceBinding={operation:{sourceRef:operation.source_ref,revision:"7",qualification:"accepted-configuration"},place:{sourceRef:place.source_ref,revision:"8",qualification:"accepted-configuration",productVersion:"geocode-source-edition",storagePolicyId:"explicit-policy",coordinateRevision:3}} satisfies Parameters<typeof createSelectedRequestDataParser>[0];
 const parser=createSelectedRequestDataParser(sourceBinding);

 let authorizations=0,queries=0,now="2026-10-15T12:00:00.500Z",onAuthority=()=>{};

 const tx:PublicationTx={async query<T extends Record<string,unknown>>(sql:string,params?:readonly unknown[]){queries++;let rows:unknown[];

  if(sql===CURRENT_DATABASE_CLOCK_SQL)rows=[{current_database_time:now}];

  else if(sql===SELECTED_PUBLISHED_REQUEST_SQL){assert.deepEqual(params,[id(1),id(2),id(3),id(6),id(8),"return"]);rows=[booked];}

  else if(sql===SELECTED_REQUEST_OPERATION_SQL){assert.deepEqual(params,[id(1),id(8)]);rows=[operation];}

  else{assert.equal(sql,SELECTED_BOOKED_PLACE_SQL);assert.deepEqual(params,[id(1),id(10)]);rows=[place];}return structuredClone(rows) as T[];

 }};

 const options:CurrentRouteRequestOptions={qualification:"accepted-configuration",parsers:new Map([[id(8),parser]]),currentAuthority:async(actual,s)=>{assert.equal(actual,tx);assert.deepEqual(s,selection);authorizations++;onAuthority();return{entry:"producer-session",actorId:id(11),authorityRevision:"scripted-original-purpose",sourceRef:"actual-binding-test-double",validUntil:"2026-10-15T15:00:00Z"};}};

 return{selection,key,booked,operation,place,sourceBinding,tx,options,get read(){return createSqlCurrentRouteRequests(options);},get authorizations(){return authorizations;},get queries(){return queries;},set now(v:string){now=v;},set onAuthority(v:()=>void){onAuthority=v;}};

}

