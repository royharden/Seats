/** Shared DATA interpretation, extracted from006. No SQL, context, capability,
 * consent, disposition, worker or publication permission lives here. */
import {assertIsoDate} from '../../people/src/dates.ts';
import {parseInstant} from '../../../geo/src/types.ts';
import {supplyHouseholdMembership} from './matching-supply-sql.ts';
import type {RideAlongTravelFacts} from './matching-supply.ts';
import type {Direction,PlaceRef,RestraintKind,Vehicle} from './matching-supply-contract.ts';
import type {OfferWindow} from './offers.ts';

export type Row=Record<string,unknown>;
export const text=(v:unknown):v is string=>typeof v==='string' && !!v.trim();
export const uuid=(v:unknown):v is string=>typeof v==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
export const natural=(v:unknown,min=0):v is number=>Number.isSafeInteger(v) && Number(v)>=min;
export const revision=(v:unknown):v is string=>typeof v==='string' && /^[1-9][0-9]*$/.test(v);
export const kind=(v:unknown):v is RestraintKind=>v==='infant_seat'||v==='convertible_seat'||v==='booster_seat';
export const array=<T>(v:unknown,p:(v:unknown)=>v is T):v is T[]=>Array.isArray(v)&&v.every(p);
export const record=(v:unknown):v is Row=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export function time(v:unknown):number {
 if(typeof v!=='string')return NaN;
 try {assertIsoDate(v.slice(0,10));return parseInstant(v.replace(' ','T').replace(/([+-]\d{2})$/,'$1:00'),'stored instant');}catch{return NaN;}
}
export const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
export const sameTime=(a:unknown,b:unknown)=>Number.isFinite(time(a))&&time(a)===time(b);
export function qualified(r:Row,now:number,recorded:boolean):boolean {
 return revision(r.revision)&&text(r.source_ref)&&['synthetic-fixture','accepted-configuration'].includes(String(r.qualification))
  &&r.revoked_at===null&&time(r.effective_from)<=now&&now<time(r.effective_to)
  &&(!recorded||time(r.recorded_at)<=now);
}
export function travel(r:Row):RideAlongTravelFacts|null {
 if(!uuid(r.person_id)||!natural(r.seat_occupying_equipment)||!Array.isArray(r.travel_needs)
  ||!r.travel_needs.every(n=>record(n)&&text(n.code)&&typeof n.representable==='boolean'))return null;
 let restraint:RideAlongTravelFacts['restraint'];
 if(r.restraint_state==='none'&&r.car_seat_need==='none'&&r.restraint_kind===null&&r.restraint_supplied_by===null)restraint=null;
 else if(r.restraint_state==='declared'&&r.car_seat_need==='needed'&&kind(r.restraint_kind)&&(r.restraint_supplied_by==='rider'||r.restraint_supplied_by==='vehicle'))restraint={kind:r.restraint_kind,suppliedBy:r.restraint_supplied_by};
 else return null;
 const householdMembership=supplyHouseholdMembership(r.tenant_id as string,r.person_id,r);if(!householdMembership)return null;
 return {id:r.person_id,restraint,seatOccupyingEquipment:r.seat_occupying_equipment,householdMembership,
  travelNeeds:r.travel_needs.map(n=>({code:n.code as string,representable:n.representable as boolean}))};
}
export function physicalEquipment(r:Row,vehicleId:string,physicalRevision:number,positionCount:number,now:number):Pick<Vehicle,'restraintPositions'|'supportedNeeds'>|null {
 if(!qualified(r,now,true)||r.vehicle_id!==vehicleId||r.physical_revision!==physicalRevision||!Array.isArray(r.restraint_positions)
  ||r.restraint_positions.length!==positionCount||!r.restraint_positions.every(p=>record(p)&&text(p.positionId)&&array(p.fits,kind))
  ||new Set(r.restraint_positions.map(p=>p.positionId)).size!==r.restraint_positions.length||!array(r.supported_needs,text))return null;
 return structuredClone({restraintPositions:r.restraint_positions as NonNullable<Vehicle['restraintPositions']>,supportedNeeds:r.supported_needs});
}
export function carriedRestraints(r:Row,tenantId:string,offerId:string,physicalRevision:number,answeredAt:string,now:number):readonly RestraintKind[]|null {
 return qualified(r,now,true)&&r.tenant_id===tenantId&&r.offer_id===offerId&&r.vehicle_revision===physicalRevision
  &&sameTime(r.offer_answered_at,answeredAt)&&array(r.provided_restraints,kind)?[...r.provided_restraints]:null;
}
export function declaration(raw:unknown,driverId:string,answeredAt:string,allowedIds:readonly string[]):readonly string[]|null {
 if(!record(raw)||raw.declared_by!==driverId||!sameTime(raw.declared_at,answeredAt)||!array(raw.person_ids,uuid)
  ||raw.count!==raw.person_ids.length||new Set(raw.person_ids).size!==raw.person_ids.length||raw.person_ids.some(id=>!allowedIds.includes(id)))return null;
 return [...raw.person_ids];
}
export function ownReservation(l:Row,w:OfferWindow,driverId:string,vehicleId:string):l is Row&{origin_place_id:string;origin_place_revision:number;destination_place_id:string;destination_place_revision:number;matrix_entries:unknown[]} {
 return !!w.recordedFact&&l.timing_fact_id===w.recordedFact.factId&&l.driver_kind==='driver'&&l.driver_id===driverId
  &&l.vehicle_kind==='vehicle'&&l.vehicle_id===vehicleId&&l.driver_half_open===true&&l.vehicle_half_open===true
  &&time(l.driver_from)<=time(w.from)&&time(w.to)<=time(l.driver_to)&&time(l.vehicle_from)<=time(w.from)&&time(w.to)<=time(l.vehicle_to)
  &&sameTime(l.departure_at,w.recordedFact.departureAt)&&text(l.origin_place_id)&&natural(l.origin_place_revision)
  &&text(l.destination_place_id)&&natural(l.destination_place_revision)&&Array.isArray(l.matrix_entries);
}
/** Canonical DriverOffer.origin: outbound driver START, return driver END.
 * Both endpoints must be actual validated leg/fact places; never venue fallback. */
export function driverEndpoint(direction:Direction,l:Row):PlaceRef|null {
 const placeId=direction==='outbound'?l.origin_place_id:l.destination_place_id;
 const revision=direction==='outbound'?l.origin_place_revision:l.destination_place_revision;
 return text(placeId)&&natural(revision)?{placeId,revision}:null;
}
