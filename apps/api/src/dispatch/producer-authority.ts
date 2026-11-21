/** Genuine producer original-request purpose binding. Does not grant worker
 * access, change source identity, or deserialize a grant/session from a DTO. */
import type { FastifyRequest } from "fastify";
import type { RouteDeps } from "../platform/session.ts";
import type { SundayKey } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { authorizeCurrentPurpose } from "../../../../packages/domain/auth/src/current-purpose.ts";
import type { CurrentPublishedAuthority } from "./current-published-eligibility.ts";
export function createOriginalRequestProducerAuthority(deps:Pick<RouteDeps,"auth">,originalRequest:FastifyRequest,expected:SundayKey){
 const key=Object.freeze({...expected}),auth=deps.auth;
 // Keep methods on actual canonical object (private credential provenance stays
 // there); do not construct a substitute identity/session cache.
 return async(tx:PublicationTx,scope:SundayKey):Promise<CurrentPublishedAuthority|null>=>{
  if(scope.tenantId!==key.tenantId||scope.occurrenceId!==key.occurrenceId)return null;
  const ward=await auth.ward(tx,originalRequest,key.tenantId);
  if(!ward.ok||ward.actor.tenantId!==key.tenantId)return null;
  const identity=await auth.currentSession(tx,originalRequest);if(!identity)return null;
  const current=await authorizeCurrentPurpose(tx,identity,{...key,purpose:"publish-plan"});
  if(!current.ok||current.actor.actorId!==ward.actor.actorId)return null;
  const expiry=await tx.query<{expires_at:string}>(`SELECT expires_at::text FROM identity_session
   WHERE id=$1::uuid AND user_id=$2::uuid AND expires_at>clock_timestamp()`,[identity.sessionId,identity.userId]);
  if(expiry.length!==1||!expiry[0]?.expires_at||!Number.isFinite(Date.parse(expiry[0].expires_at)))return null;
  return Object.freeze({entry:"producer-session",actorId:current.actor.actorId,validUntil:new Date(expiry[0].expires_at).toISOString(),
   authorityRevision:current.grant.authorityRevision,sourceRef:"canonical:publish-plan"});
 };
}
