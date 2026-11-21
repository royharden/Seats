/** Fictional protocol fixture promoted from D48 assembly001; scripted SQL only. */
/** Derived selected fixture, no test-suite imports or role/purpose/capabilities. */
import {storedSupplementDataFixture} from "./supplement-data-fixture.ts";
import {createSelectedSupplyLegParser,type SelectedSupplyLegRows,type SelectedSupplyLegKey} from "../../../../../packages/domain/supply/src/selected-supply-leg.ts";
export function selectedFixture(direction:"outbound"|"return"="return"){
 const source=storedSupplementDataFixture(),s=source.stored;
 const key={...source.scopeData.scope,offerId:s.offer_id,driverPersonId:s.driver_person_id,vehicleId:s.vehicle_id,direction} satisfies SelectedSupplyLegKey;
 const base:Record<string,unknown>={...structuredClone(source.base),tenant_id:key.tenantId};delete base.legs;delete base.ride_alongs;delete base.occupancy;
 const declaration=structuredClone(s.occupancy[direction]!),leg={...structuredClone(source.legs.find(l=>l.leg===direction)!),declaration};
 const ids=[key.driverPersonId,...declaration.person_ids];
 const peopleCore=ids.map((person_id,i)=>({tenant_id:key.tenantId,person_id,position:i+1,birth_date:i?"2010-01-01":"1980-01-01",sex:i?"female":"male",household_id:base.household_id,household_revision:base.household_revision,joined_on:"2020-01-01",left_on:null,profile_present:true,member_present:i===0,license_attested:i===0}));
 const rows:SelectedSupplyLegRows={base:[base],leg:[leg],peopleCore,physicalEquipment:[structuredClone(source.equipment)],legInventory:[structuredClone(source.inventory.find(l=>l.leg===direction)!)],personTravel:declaration.person_ids.map(id=>structuredClone(source.people.find(p=>p.person_id===id)!)),timing:[structuredClone(source.tf.rows.find(t=>t.leg===direction)!)]};
 const parse=createSelectedSupplyLegParser(source.options);return{source,key,rows,parse};
}
