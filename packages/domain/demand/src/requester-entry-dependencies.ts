import type { Tx } from "@seats/db";
import type { DemandDependencies } from "./submit.ts";
import type { HomeAddressSource } from "./home-address.ts";
import type { HouseholdScope } from "./household-placeholder.ts";
import { lockCoordinatedOccurrence } from "../../calendar/src/coordinated-occurrence.ts";
export interface RequesterEntryAuthority {
  /** Current authenticated purpose+subject grant; same Tx and server dates. */
  current(tx:Tx,tenantId:string,requesterId:string,riderId:string,occurrenceDate:string):
    Promise<{tenantId:string;principalId:string;subjectId:string;allowed:boolean;revision:string}|null>;
}
export function createRequesterEntryDependencies(ports:{authority:RequesterEntryAuthority;homeAddress:HomeAddressSource;sameHousehold:HouseholdScope["sameHousehold"]}):DemandDependencies{
  return{homeAddress:ports.homeAddress,lockOccurrence:lockCoordinatedOccurrence,household:{sameHousehold:ports.sameHousehold,
    async mayName(tx,tenant,actor,rider,on){const grant=await ports.authority.current(tx,tenant,actor,rider,on);
      return grant?.allowed===true&&grant.tenantId===tenant&&grant.principalId===actor&&grant.subjectId===rider&&!!grant.revision;},
  }};
}
