import type { FastifyInstance } from "fastify";
import { setTransactionContext, withTransaction, type Tx } from "@seats/db";
import { authorizeCurrentPurpose, liveServerSession, type CurrentPurposeGrant, type PurposeScope } from "@seats/auth";
import { commandEnvelopeSchema, type AuthorizedContext } from "@seats/shared";
import { z } from "zod";
import type { RouteDeps, SessionIdentity } from "../../platform/session.ts";
import { declareFirstVehicle,declareVehiclePayload,saveDriverOffer,withdrawDriverOffer,readOwnSupply,saveOfferPayload,withdrawOfferPayload,
  type SupplyPorts,type OfferResult } from "../../../../../packages/domain/supply/src/offers.ts";

/** Server-only, per-request construction inputs. The original identity and actual
 * same-Tx purpose grant are supplied after canonical admission, never from JSON.
 * Foundation binds the real timing source and publication custody here. */
export interface SupplyRequestContext {
  tx:Tx;
  session:Readonly<SessionIdentity>;
  actor:Readonly<Omit<AuthorizedContext,"capabilities"> & {capabilities:readonly string[]}>;
  purpose:Readonly<CurrentPurposeGrant>;
}
export type SupplyRouteDeps=RouteDeps & {
  supplyForRequest(context:Readonly<SupplyRequestContext>):SupplyPorts|Promise<SupplyPorts>;
};
class SupplyAuthorityDenied extends Error {}
async function finalAuthority(tx:Tx,session:Readonly<SessionIdentity>,scope:PurposeScope,actorId:string){
  // Reauthorize the ORIGINAL session after all domain awaits/effects. Comparing
  // grant hashes would reject our own tenant-stream advance; compare current
  // purpose/tenant/person instead. Throw so withTransaction rolls back effects
  // and receipts BEFORE a neutral denial can leave the route.
  const current=await authorizeCurrentPurpose(tx,session,scope);
  if(!current.ok || current.actor.tenantId!==scope.tenantId || current.actor.actorId!==actorId)
    throw new SupplyAuthorityDenied();
  // Purpose itself contains later awaited membership/occurrence reads. Expiry
  // can pass while those wait, so finish with canonical original-session DB-clock
  // liveness under the same already-held authority locks, immediately before return.
  if(!(await liveServerSession(tx,session)))throw new SupplyAuthorityDenied();
}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function status(family:string){
  return family==="committed"?201:family==="already_applied"?200:family==="forbidden"?403:family==="missing_fact"?422:409;
}
/** Foundation mounts this plugin with canonical AuthContext and explicit
 * same-Tx timing/custody ports. No listener, fake auth or guessed timing default. */
export async function registerSupplyRoutes(app:FastifyInstance,deps:SupplyRouteDeps){
  app.addHook("onSend",async(_request,reply,payload)=>{reply.header("cache-control","no-store");return payload;});
  app.setErrorHandler(async(error,_request,reply)=>{
    if(error instanceof SupplyAuthorityDenied)return reply.code(403).send({family:"forbidden"});
    if(error instanceof z.ZodError || ((error as {statusCode?:number}).statusCode??500)<500)
      return reply.code(422).send({family:"invalid_request"});
    return reply.code(503).send({family:"temporarily_unavailable"});
  });
  for(const kind of ["save","withdraw","declare"] as const){
    const url=kind==="declare"?"/v1/supply/first-vehicle":kind==="save"?"/v1/supply/offers":"/v1/supply/offers/:offerId/withdraw";
    app.post<{Params:{offerId?:string}}>(url,async(request,reply)=>{
      const parsed=commandEnvelopeSchema.parse(request.body);
      const payload=kind==="declare"?declareVehiclePayload.parse(parsed.payload):kind==="save"?saveOfferPayload.parse(parsed.payload):withdrawOfferPayload.parse(parsed.payload);
      // z.unknown() in the outer envelope retains a browser-body reference.
      // Bind only a private copy of the validated payload before the first await.
      const envelope={...parsed,payload:structuredClone(payload)};
      if(kind==="withdraw" && (!request.params.offerId || !UUID.test(request.params.offerId)
        || !("offer_id" in payload) || request.params.offerId.toLowerCase()!==payload.offer_id))return reply.code(422).send({family:"invalid_request"});
      const admitted=await deps.auth.session(request);
      if(!admitted)return reply.code(401).send({family:"forbidden"});
      const session=Object.freeze({userId:admitted.userId,sessionId:admitted.sessionId});
      if(!deps.auth.csrfAllows(request,session))return reply.code(403).send({family:"forbidden"});
      const result=await withTransaction(deps.pool,async tx=>{
        // MUST be the first protected operation; canonical session locks precede
        // current-purpose, occurrence and global resource locks on this same Tx.
        const ward=await deps.auth.ward(tx,request,envelope.tenant_context);
        if(!ward.ok)return {family:"forbidden"} as OfferResult;
        await setTransactionContext(tx,ward.actor);
        const scope=Object.freeze({tenantId:ward.actor.tenantId,purpose:"offer-own" as const,occurrenceId:payload.occurrence_id});
        const current=await authorizeCurrentPurpose(tx,session,scope);
        if(!current.ok || current.actor.actorId!==ward.actor.actorId)return {family:"forbidden"} as OfferResult;
        const actor=Object.freeze({...current.actor,capabilities:Object.freeze([...current.actor.capabilities])});
        if(kind==="declare"){
          const additionalScopes: PurposeScope[] = [];
          if ("create_own_household_if_missing" in payload && payload.create_own_household_if_missing === true)
            additionalScopes.push({tenantId:ward.actor.tenantId,purpose:"household-manage"});
          if ("message_language" in payload && payload.message_language)
            additionalScopes.push({tenantId:ward.actor.tenantId,purpose:"profile-own"});
          for (const additional of additionalScopes) {
            const grant = await authorizeCurrentPurpose(tx,session,additional);
            if (!grant.ok || grant.actor.actorId !== actor.actorId) return {family:"forbidden"};
          }
          const result=await declareFirstVehicle(tx,current.actor,envelope,deps.clock);
          for (const additional of additionalScopes) await finalAuthority(tx,session,additional,actor.actorId);
          await finalAuthority(tx,session,scope,actor.actorId);
          return result;
        }
        const supply=await deps.supplyForRequest(Object.freeze({tx,session,actor,purpose:current.grant}));
        const result=kind==="save"?await saveDriverOffer(tx,current.actor,envelope,deps.clock,supply)
          :await withdrawDriverOffer(tx,current.actor,envelope,deps.clock,supply);
        await finalAuthority(tx,session,scope,actor.actorId);
        return result;
      });
      // withTransaction returns only after confirmed COMMIT. Any lost reply
      // reaches neutral503, no new command ID and no automatic command replay.
      return reply.code(status(result.family)).send(result);
    });
  }
  app.get<{Querystring:{occurrenceId?:string}}>("/v1/supply/self",async(request,reply)=>{
    const occurrenceId=request.query.occurrenceId;
    if(typeof occurrenceId!=="string" || !UUID.test(occurrenceId))return reply.code(422).send({family:"invalid_request"});
    const admitted=await deps.auth.session(request);if(!admitted)return reply.code(401).send({family:"forbidden"});
    const session=Object.freeze({userId:admitted.userId,sessionId:admitted.sessionId});
    const result=await withTransaction(deps.pool,async tx=>{
      const ward=await deps.auth.ward(tx,request);if(!ward.ok)return null;
      await setTransactionContext(tx,ward.actor);
      const scope=Object.freeze({tenantId:ward.actor.tenantId,purpose:"offer-own" as const,occurrenceId:occurrenceId.toLowerCase()});
      const current=await authorizeCurrentPurpose(tx,session,scope);
      if(!current.ok || current.actor.actorId!==ward.actor.actorId)return null;
      const result=await readOwnSupply(tx,current.actor,scope.occurrenceId,deps.clock);
      await finalAuthority(tx,session,scope,current.actor.actorId);
      return result;
    });
    return result?reply.send(result):reply.code(403).send({family:"forbidden"});
  });
}
