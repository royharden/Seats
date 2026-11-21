import { assignmentTimingDigest } from "../src/assignment-timing.ts";
import type { PersistedPublicationPromise } from "../src/publication-change.ts";
export const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
export function seal(p:PersistedPublicationPromise){p.timing={...p.timing,projectionRevision:assignmentTimingDigest({tenantId:p.tenantId,occurrenceId:p.occurrenceId,planId:p.planId,personIds:p.personIds,driverId:p.driverId},p.timing)};return p;}
export function promise(next=false):PersistedPublicationPromise{
 return seal({tenantId:id(1),occurrenceId:id(2),planId:id(next?4:3),planRevision:next?"2":"1",assignmentId:id(next?6:5),requestId:id(7),direction:"outbound",driverId:id(8),vehicleId:id(9),personIds:[id(10)],
  timing:{assignmentId:id(next?6:5),stopPosition:0,departureAt:"2026-10-18T14:00:00.000Z",pickupOffsetMinutes:5,dropoffOffsetMinutes:10,
   readyFromAt:"2026-10-18T14:04:00.000Z",readyUntilAt:"2026-10-18T14:06:00.000Z",promisedLegEndAt:"2026-10-18T14:10:00.000Z",timeZone:"America/New_York",factId:id(11),sourceRevision:1,
   matrixRevision:"matrix",matrixDigest:"a".repeat(64),effectiveConfigRevision:"b".repeat(64),policyRevision:"policy",policySourceRef:"actual-policy-source",qualification:"synthetic-fixture",projectionRevision:""},
  stops:[{position:0,placeId:"booked-pickup",revision:1,offsetMinutes:5},{position:1,placeId:"venue",revision:1,offsetMinutes:10}],
  occupants:[{segment:1,personId:id(10),role:"rider"}]});
}
