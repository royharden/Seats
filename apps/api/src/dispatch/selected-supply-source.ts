/** Producer-only SAME-Tx selected rows for accepted D50 pure DATA parser.
 * Actual root must bind genuine ORIGINAL request/purpose. Worker MUST use its
 * separately scoped source/job RPC; no raw worker table SELECT fallback. */
import {canonicalDigest} from "../../../../packages/shared/src/digest.ts";
import {localDate} from "../../../../packages/domain/people/src/dates.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type {PublishedEligibilitySelection} from "../../../../packages/domain/dispatch/src/current-eligibility-contract.ts";
import type {CurrentPublishedAuthority} from "./current-published-eligibility.ts";
import type {CurrentSupplyKey,CurrentSupplyRows} from "./current-route-composition.ts";
import {readCurrentDatabaseClock} from "./current-database-clock.ts";
import {SELECTED_SUPPLY_BASE_SQL,SELECTED_SUPPLY_LEG_SQL} from "./selected-supply-source-sql.ts";
/** Bind EXACT accepted D50 exports at the server composition, never request
 * strings: SUPPLY_PEOPLE_SQL, SUPPLEMENT_EQUIPMENT_SQL, INVENTORY_SQL,
 * SUPPLEMENT_PEOPLE_SQL and STORED_FIXTURE_TIMING_SQL. No semantic clones. */
export interface CanonicalSelectedSupplySql {people:string;equipment:string;inventory:string;travel:string;timing:string}
export interface ProducerSelectedSupplyOptions {
 currentAuthority(tx:PublicationTx,selection:PublishedEligibilitySelection):Promise<CurrentPublishedAuthority|null>;
 canonicalSql:CanonicalSelectedSupplySql;
 timingSource:{fixtureRef:string;authorityRef:string;sourceRevision:number};
}
const uuid=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const instant=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v));
const unavailable=()=>new Error("Selected supply source unavailable.");
function freeze<T>(v:T):T{if(v&&typeof v==="object"&&!Object.isFrozen(v)){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
export function createSqlProducerSelectedSupplyRows(options:ProducerSelectedSupplyOptions){
 const{currentAuthority}=options,sql=Object.freeze({...options.canonicalSql}),timing=Object.freeze({...options.timingSource});
 return async(tx:PublicationTx,submitted:PublishedEligibilitySelection,keySubmitted:CurrentSupplyKey):Promise<CurrentSupplyRows>=>{
  const selection=freeze(structuredClone(submitted)),key=freeze(structuredClone(keySubmitted));
  const routes=[...new Set(selection.assignments.filter(a=>a.driverId===key.driverPersonId&&a.direction===key.direction).map(a=>a.routeId))];
  if(selection.sourceOutboxId!==undefined||key.tenantId!==selection.tenantId||key.occurrenceId!==selection.occurrenceId||key.direction!==selection.direction||!routes.length
   ||![key.tenantId,key.occurrenceId,key.offerId,key.driverPersonId,key.vehicleId,...routes].every(uuid)
   ||!timing.fixtureRef||!timing.authorityRef||!Number.isSafeInteger(timing.sourceRevision)||timing.sourceRevision<1)throw unavailable();
  const authority=structuredClone(await currentAuthority(tx,selection));
  if(!authority||authority.entry!=="producer-session"||!authority.actorId||!authority.authorityRevision||!authority.sourceRef||!instant(authority.validUntil))throw unavailable();
  const check=async()=>{const current=await currentAuthority(tx,selection);if(!current||canonicalDigest(current)!==canonicalDigest(authority))throw unavailable();};
  const read=async(text:string,params:readonly unknown[])=>{await check();const rows=structuredClone(await tx.query(text,params));await check();return rows;};
  const baseParams=[key.tenantId,key.occurrenceId,key.offerId,key.driverPersonId,key.vehicleId,key.direction,selection.planId,routes];
  const initial=await read(SELECTED_SUPPLY_BASE_SQL,baseParams),b=initial[0];
  const validBase=(v:Record<string,unknown>)=>v.tenant_id===key.tenantId&&v.offer_id===key.offerId&&v.occurrence_id===key.occurrenceId&&v.driver_person_id===key.driverPersonId&&v.vehicle_id===key.vehicleId
   &&String(v.input_version)===key.inputVersion&&String(v.occurrence_revision)===selection.occurrenceRevision&&v.source_plan_id===selection.planId&&String(v.source_plan_revision)===selection.planRevision&&v.source_publication_revision===v.source_plan_revision
   &&routes.includes(String(v.source_route_id))&&v.context_tenant===key.tenantId&&v.context_actor===authority.actorId&&v.actor_role==="seats_app"&&v.login_role==="seats_app"&&v.isolation==="read committed"&&instant(v.database_now);
  if(initial.length!==1||!b||!validBase(b))throw unavailable();
  const leg=await read(SELECTED_SUPPLY_LEG_SQL,[key.tenantId,key.offerId,key.direction]),l=leg[0];
  if(leg.length!==1||!l||l.leg!==key.direction||!uuid(l.timing_fact_id)||l.timing_fact_id!==b.source_timing_fact_id)throw unavailable();
  const raw=l.declaration;if(!raw||typeof raw!=="object"||Array.isArray(raw)||!("person_ids"in raw)||!("count"in raw))throw unavailable();
  const ids=raw.person_ids;if(!Array.isArray(ids)||!ids.every(uuid)||new Set(ids).size!==ids.length||ids.length>14||ids.includes(key.driverPersonId)||raw.count!==ids.length)throw unavailable();
  const peopleCore=await read(sql.people,[key.tenantId,[key.driverPersonId,...ids]]);
  const physicalEquipment=await read(sql.equipment,[key.vehicleId,b.database_now]);
  const legInventory=await read(sql.inventory,[key.tenantId,key.offerId,[key.direction],b.database_now]);
  const personTravel=ids.length?await read(sql.travel,[key.tenantId,ids,b.database_now,b.local_today]):[];
  // Canonical query's $1..$8 scope remains intact; exact saved leg pointer is
  // an additional AND filter, never a row chosen from histories by position.
  const timingRows=await read(sql.timing+" AND f.fact_id=$9::uuid",[key.tenantId,key.occurrenceId,key.driverPersonId,key.vehicleId,[key.direction],timing.fixtureRef,timing.authorityRef,timing.sourceRevision,l.timing_fact_id]);
  const final=await read(SELECTED_SUPPLY_BASE_SQL,baseParams),last=final[0],identity=(v:Record<string,unknown>)=>{const{database_now:_clock,...fields}=v;return canonicalDigest(fields);};
  if(final.length!==1||!last||!validBase(last)||identity(last)!==identity(b))throw unavailable();
  await check();const now=await readCurrentDatabaseClock(tx,[String(b.database_now),String(last.database_now)]);
  if(!now||Date.parse(now)>=Date.parse(authority.validUntil)||typeof last.timezone!=="string"||localDate(new Date(now),last.timezone)!==last.local_today)throw unavailable();
  // Actual DB-clock observation collected LAST after all source/purpose work.
  // D50 separately validates every bound/current source at this real timestamp.
  return{base:[{...last,database_now:now}],leg,peopleCore,physicalEquipment,legInventory,personTravel,timing:timingRows};
 };
}
