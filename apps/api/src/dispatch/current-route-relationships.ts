/** Restricted actual relationships of THIS complete published route. Does not
 * call the planning-wide graph reader or grant a worker private table access. */
import {canonicalDigest} from "../../../../packages/shared/src/digest.ts";
import {ageOn,assertIsoDate} from "../../../../packages/domain/people/src/dates.ts";
import type {Relationships} from "../../../../packages/policy/src/types.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type {PublishedEligibilitySelection} from "../../../../packages/domain/dispatch/src/current-eligibility-contract.ts";
import type {CurrentPublishedAuthority} from "./current-published-eligibility.ts";
import {readCurrentDatabaseClock} from "./current-database-clock.ts";
export interface RouteRelationshipSelection {routeId:string;inputVersion:string;participantIds:readonly string[]}
export interface RouteRelationshipRow extends Record<string,unknown>{
 tenant_id:string;occurrence_id:string;route_id:string;plan_id:string;plan_revision:number;publication_revision:number;occurrence_revision:number;input_version:number;occurrence_date:string;driver_id:string;
 revision:string;source_ref:string;initialized_at:string;expected_people:string[];people:readonly {id:string;birth:string|null;profile_revision:number;profile_present:boolean;current_member:boolean|null;covered:boolean}[];
 guardians:readonly {adult_id:string;minor_id:string;link_id:string;accepted_at:string}[];
 spouses:readonly {a_id:string;b_id:string;source_ref:string;confirmed_at:string}[];
 blocks:readonly {a_id:string;b_id:string;block_id:string;source_ref:string}[];block_integrity:boolean;context_tenant:string;context_actor:string;isolation:string;database_now:string;
}
export const CURRENT_ROUTE_RELATIONSHIPS_SQL=`WITH selected AS (
 SELECT r.*,o.input_version,o.revision AS occurrence_revision,o.publication_revision,o.local_date,p.plan_revision
 FROM dispatch_route r JOIN dispatch_plan p ON p.tenant_id=r.tenant_id AND p.occurrence_id=r.occurrence_id AND p.plan_id=r.plan_id
 JOIN occurrence o ON o.tenant_id=r.tenant_id AND o.occurrence_id=r.occurrence_id AND o.publication_revision=p.plan_revision AND o.status='scheduled'
 WHERE r.tenant_id=$1::uuid AND r.occurrence_id=$2::uuid AND r.plan_id=$3::uuid AND r.route_id=$4::uuid
 ),participants AS (
 SELECT driver_person_id AS person_id FROM selected UNION
 SELECT ap.person_id FROM selected r JOIN dispatch_assignment_leg a ON a.tenant_id=r.tenant_id AND a.route_id=r.route_id AND a.active
 JOIN dispatch_assignment_person ap ON ap.tenant_id=a.tenant_id AND ap.assignment_id=a.assignment_id AND ap.active UNION
 SELECT a.person_id FROM selected r JOIN supply_offer_leg_ride_along a ON a.tenant_id=r.tenant_id AND a.offer_id=r.offer_id AND a.leg=r.direction
 ),observed AS MATERIALIZED(SELECT clock_timestamp() AS now)
 SELECT r.tenant_id::text,r.occurrence_id::text,r.route_id::text,r.plan_id::text,r.plan_revision,r.publication_revision,r.occurrence_revision,r.input_version,r.local_date::text AS occurrence_date,r.driver_person_id::text AS driver_id,
 s.revision::text,s.source_ref,s.initialized_at::text,ARRAY(SELECT person_id::text FROM participants ORDER BY person_id) AS expected_people,
 (SELECT jsonb_agg(jsonb_build_object('id',x.person_id::text,'birth',p.birth_date::text,'profile_revision',p.revision,'profile_present',p.person_id IS NOT NULL,'current_member','member'=ANY(m.capabilities),'covered',c.person_id IS NOT NULL) ORDER BY x.person_id)
 FROM participants x LEFT JOIN people_profile p ON p.tenant_id=r.tenant_id AND p.person_id=x.person_id AND p.account_state<>'merged'
 LEFT JOIN membership m ON m.tenant_id=r.tenant_id AND m.person_id=x.person_id
 LEFT JOIN current_relationship_subject c ON c.tenant_id=r.tenant_id AND c.person_id=x.person_id) AS people,
 ARRAY(SELECT jsonb_build_object('adult_id',g.adult_id::text,'minor_id',g.minor_id::text,'link_id',g.link_id::text,'accepted_at',g.accepted_at::text)
 FROM guardian_link g WHERE g.tenant_id=r.tenant_id AND g.state='accepted' AND g.ended_at IS NULL AND g.accepted_at<=observed.now
 AND g.adult_id IN(SELECT person_id FROM participants) AND g.minor_id IN(SELECT person_id FROM participants) ORDER BY g.link_id) AS guardians,
 ARRAY(SELECT jsonb_build_object('a_id',p.left_person_id::text,'b_id',p.right_person_id::text,'source_ref',p.source_ref,'confirmed_at',p.confirmed_at::text)
 FROM spouse_pair p WHERE p.tenant_id=r.tenant_id AND p.left_person_id IN(SELECT person_id FROM participants) AND p.right_person_id IN(SELECT person_id FROM participants) ORDER BY p.left_person_id,p.right_person_id) AS spouses,
 ARRAY(SELECT jsonb_build_object('a_id',l.person_id::text,'b_id',rr.person_id::text,'block_id',b.block_id::text,'source_ref',b.source_ref)
 FROM person_block b JOIN person_block_endpoint l ON l.tenant_id=b.tenant_id AND l.block_id=b.block_id AND l.side='left'
 JOIN person_block_endpoint rr ON rr.tenant_id=b.tenant_id AND rr.block_id=b.block_id AND rr.side='right'
 WHERE b.tenant_id=r.tenant_id AND b.revoked_at IS NULL AND l.person_id IN(SELECT person_id FROM participants) AND rr.person_id IN(SELECT person_id FROM participants) ORDER BY b.block_id,l.person_id,rr.person_id) AS blocks,
 NOT EXISTS(SELECT 1 FROM person_block b WHERE b.tenant_id=r.tenant_id AND b.revoked_at IS NULL AND
 (NOT EXISTS(SELECT 1 FROM person_block_endpoint e WHERE e.tenant_id=b.tenant_id AND e.block_id=b.block_id AND e.side='left')
 OR NOT EXISTS(SELECT 1 FROM person_block_endpoint e WHERE e.tenant_id=b.tenant_id AND e.block_id=b.block_id AND e.side='right')
 OR EXISTS(SELECT 1 FROM person_block_endpoint l JOIN person_block_endpoint rr ON rr.tenant_id=l.tenant_id AND rr.block_id=l.block_id AND rr.person_id=l.person_id AND rr.side='right' WHERE l.tenant_id=b.tenant_id AND l.block_id=b.block_id AND l.side='left'))) AS block_integrity,
 current_setting('seats.tenant_id',true) AS context_tenant,current_setting('seats.actor_id',true) AS context_actor,current_setting('transaction_isolation') AS isolation,observed.now::text AS database_now
 FROM selected r LEFT JOIN current_relationship_state s ON s.tenant_id=r.tenant_id CROSS JOIN observed`;
export interface RouteRelationshipOptions {
 currentAuthority(tx:PublicationTx,selection:PublishedEligibilitySelection):Promise<CurrentPublishedAuthority|null>;
 sourceRows?(tx:PublicationTx,selection:PublishedEligibilitySelection,route:RouteRelationshipSelection):Promise<readonly RouteRelationshipRow[]>;
}
export interface CurrentRouteRelationships {relationships:Relationships;sourceRevision:string;observedAt:string;validUntil:string}
const instant=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v));
const text=(v:unknown):v is string=>typeof v==="string"&&!!v.trim();
const same=(a:readonly string[],b:readonly string[])=>canonicalDigest([...a].sort())===canonicalDigest([...b].sort());
function freeze<T>(v:T):T{if(v&&typeof v==="object"&&!Object.isFrozen(v)){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
export function createSqlCurrentRouteRelationships(options:RouteRelationshipOptions){
 const{currentAuthority,sourceRows}=options;
 return async(tx:PublicationTx,submitted:PublishedEligibilitySelection,routeSubmitted:RouteRelationshipSelection):Promise<CurrentRouteRelationships|null>=>{
  try{
   const selection=freeze(structuredClone(submitted)),route=freeze(structuredClone(routeSubmitted));
   const assignments=selection.assignments.filter(a=>a.routeId===route.routeId);
   if(!assignments.length||new Set(assignments.map(a=>a.driverId)).size!==1||assignments.some(a=>a.direction!==selection.direction))return null;
   if(!route.participantIds.length||new Set(route.participantIds).size!==route.participantIds.length||route.participantIds.some(v=>!text(v)))return null;
   const authority=structuredClone(await currentAuthority(tx,selection));if(!authority?.actorId||!authority.authorityRevision||!authority.sourceRef||!instant(authority.validUntil)||!["producer-session","worker-lease"].includes(authority.entry)||(authority.entry==="worker-lease"&&!sourceRows))return null;
   const read=async()=>structuredClone(sourceRows?await sourceRows(tx,selection,route):await tx.query<RouteRelationshipRow>(CURRENT_ROUTE_RELATIONSHIPS_SQL,[selection.tenantId,selection.occurrenceId,selection.planId,route.routeId]));
   const rows=await read(),r=rows[0];if(rows.length!==1||!r)return null;
   if(r.tenant_id!==selection.tenantId||r.occurrence_id!==selection.occurrenceId||r.plan_id!==selection.planId||r.route_id!==route.routeId
    ||String(r.occurrence_revision)!==selection.occurrenceRevision||String(r.plan_revision)!==selection.planRevision||r.plan_revision!==r.publication_revision
    ||!Number.isSafeInteger(r.input_version)||r.input_version<0||String(r.input_version)!==route.inputVersion||r.context_tenant!==selection.tenantId||r.context_actor!==authority.actorId||r.isolation!=="read committed"
    ||r.driver_id!==assignments[0]!.driverId||!text(r.driver_id)||!/^([1-9]\d*)$/.test(r.revision)||!text(r.source_ref)||!instant(r.initialized_at)||!instant(r.database_now)||Date.parse(r.initialized_at)>Date.parse(r.database_now)
    ||!Array.isArray(r.expected_people)||!same(r.expected_people,route.participantIds)||new Set(r.expected_people).size!==r.expected_people.length
    ||!Array.isArray(r.people)||!same(r.people.map(p=>p.id),route.participantIds)||new Set(r.people.map(p=>p.id)).size!==r.people.length
    ||!r.people.some(p=>p.id===r.driver_id&&p.current_member===true)||r.people.some(p=>p.profile_present!==true||p.covered!==true||!Number.isSafeInteger(p.profile_revision)||p.profile_revision<1)
    ||r.block_integrity!==true||![r.guardians,r.spouses,r.blocks].every(Array.isArray))return null;
   assertIsoDate(r.occurrence_date);const profiles=new Map(r.people.map(p=>[p.id,p]));for(const p of r.people)if(p.birth!==null)assertIsoDate(p.birth);
   const relationships:Relationships={guardianLinks:[],spouses:[],blocks:[]};
   const guardians:Relationships["guardianLinks"][number][]=[],spouses:Relationships["spouses"][number][]=[],blocks:Relationships["blocks"][number][]=[];
   for(const g of r.guardians){const adult=profiles.get(g.adult_id),minor=profiles.get(g.minor_id);
    if(!adult?.birth||!minor?.birth||g.adult_id===g.minor_id||!text(g.link_id)||!instant(g.accepted_at)||Date.parse(g.accepted_at)>Date.parse(r.database_now))return null;
    if(ageOn(adult.birth,r.occurrence_date)>=18&&ageOn(minor.birth,r.occurrence_date)>=0&&ageOn(minor.birth,r.occurrence_date)<18)guardians.push({adultId:g.adult_id,minorId:g.minor_id,active:true});
   }
   for(const p of r.spouses){if(!profiles.has(p.a_id)||!profiles.has(p.b_id)||p.a_id===p.b_id||!text(p.source_ref)||!instant(p.confirmed_at)||Date.parse(p.confirmed_at)>Date.parse(r.database_now))return null;spouses.push({aId:p.a_id,bId:p.b_id});}
   for(const b of r.blocks){if(!profiles.has(b.a_id)||!profiles.has(b.b_id)||b.a_id===b.b_id||!text(b.block_id)||!text(b.source_ref))return null;blocks.push({aId:b.a_id,bId:b.b_id});}
   const after=structuredClone(await currentAuthority(tx,selection));if(!after||canonicalDigest(after)!==canonicalDigest(authority))return null;
   const fresh=await read(),f=fresh[0],identity=(v:RouteRelationshipRow)=>{const{database_now:_clock,...data}=v;return canonicalDigest(data);};
   if(fresh.length!==1||!f||identity(f)!==identity(r)||!instant(f.database_now))return null;
   const now=await readCurrentDatabaseClock(tx,[r.database_now,f.database_now]);if(!now||Date.parse(now)>=Date.parse(authority.validUntil))return null;
   return freeze({relationships:{...relationships,guardianLinks:guardians,spouses,blocks},sourceRevision:identity(r),observedAt:now,validUntil:new Date(authority.validUntil).toISOString()});
  }catch{return null;}
 };
}
