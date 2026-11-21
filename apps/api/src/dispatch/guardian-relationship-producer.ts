import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";

export interface GuardianReviewSelection {
  tenantId:string;
  occurrenceId:string;
  coverageId:string;
  riderId:string;
  driverId:string;
  bindingId:string;
  graphRevision:string;
  reviewRef:string;
}
export interface GuardianPosition {
  acceptedPosition:string;
  sourceEdition:string;
}
const selectionParams=(s:Readonly<GuardianReviewSelection>)=>
  [s.tenantId,s.occurrenceId,s.coverageId,s.riderId,s.driverId,s.bindingId,s.graphRevision,s.reviewRef] as const;

// The SQL write hook owns acceptance on the canonical mutation's transaction.
// This adapter is for the restricted producer reviewing a recorded fixture.
export async function readGuardianPosition(tx:PublicationTx,s:Readonly<GuardianReviewSelection>):Promise<GuardianPosition|null>{
  const rows=await tx.query<{accepted_position:string;source_edition:string}>(
    "SELECT accepted_position,source_edition FROM public.dispatch_guardian_head($1,$2,$3,$4,$5,$6,$7,$8)",selectionParams(s));
  const row=rows[0];
  return rows.length===1 && row && /^[1-9][0-9]*$/.test(row.accepted_position) && typeof row.source_edition==="string" && row.source_edition.length>0
    ? {acceptedPosition:row.accepted_position,sourceEdition:row.source_edition} : null;
}

// Supply the originally reviewed position. Never upgrade it after a refusal.
export async function completeGuardianReview(tx:PublicationTx,s:Readonly<GuardianReviewSelection>,
  position:Readonly<GuardianPosition>,directional:Readonly<{riderToDriver:string;driverToRider:string}>):Promise<void>{
  const [ward,occ,coverage,rider,driver,binding,graph,review]=selectionParams(s);
  const rows=await tx.query("SELECT public.dispatch_complete_guardian($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS recorded",
    [ward,occ,coverage,rider,driver,binding,position.acceptedPosition,position.sourceEdition,graph,review,
      directional.riderToDriver,directional.driverToRider]);
  if(rows.length!==1 || rows[0]?.recorded!==true) throw new Error("Guardian review unavailable.");
}
