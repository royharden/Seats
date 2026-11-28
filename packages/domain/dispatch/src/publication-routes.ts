/** Thin server mount for the integration step. The real session/ward/CSRF resolver and SQL
 * repository are injected by bootstrap; nothing here manufactures a principal. */
import { randomUUID } from "node:crypto";
import { prepareSundayPlan,publishSundayPlan,type PublicationMode,type Revisions,type SundayKey,type SundayRepository } from "./sunday-publication.ts";
export interface DispatchRequest { params: unknown; body: unknown; headers: Record<string,unknown> }
export interface DispatchReply { code(status:number):DispatchReply; header(name:string,value:string):DispatchReply; send(body:unknown):unknown }
export interface DispatchRouter { post(path:string,handler:(req:DispatchRequest,reply:DispatchReply)=>Promise<unknown>):unknown }
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
function revisions(v:unknown):v is Revisions {
  const keys=["tenant","input","progress","policy","config","occurrence","plan"];
  return object(v)&&Object.keys(v).length===keys.length&&keys.every(k=>typeof v[k]==="string"&&String(v[k]).trim()!=="");
}
export function publicationRoutes<Tx>(app:DispatchRouter,deps:{
  repo:SundayRepository<Tx>;
  resolvePrincipal(req:DispatchRequest,key:SundayKey,action:"prepare"|"publish",mode:PublicationMode):Promise<{actorId:string;tenantId:string}|null>;
}) {
  for(const action of ["prepare","publish"] as const)app.post(`/v1/dispatch/occurrences/:occurrenceId/${action}`,async(req,reply)=>{
    reply.header("Cache-Control","no-store");
    const body=req.body,params=req.params;
    const keys=action==="prepare"?["tenantContext","mode"]:["tenantContext","mode","commandId","proposalId","expected"];
    if(!object(body)||!object(params)||typeof params.occurrenceId!=="string"||!UUID.test(params.occurrenceId)
      ||Object.keys(body).length!==keys.length||!Object.keys(body).every(k=>keys.includes(k))
      ||typeof body.tenantContext!=="string"||!UUID.test(body.tenantContext)
      ||(body.mode!=="weekly_automatic"&&body.mode!=="leader_event")
      ||(action==="publish"&&(!revisions(body.expected)||typeof body.commandId!=="string"||!UUID.test(body.commandId)||typeof body.proposalId!=="string"||!UUID.test(body.proposalId))))return reply.code(400).send({family:"invalid"});
    const key={tenantId:body.tenantContext.toLowerCase(),occurrenceId:params.occurrenceId.toLowerCase()};
    const mode=body.mode;
    const commandId=typeof body.commandId==="string"?body.commandId.toLowerCase():"";
    const proposalId=typeof body.proposalId==="string"?body.proposalId.toLowerCase():"";
    const expected=action==="publish"?{...(body.expected as Revisions)}:null;
    try {
      const principal=await deps.resolvePrincipal(req,key,action,mode);
      if(!principal||principal.tenantId!==key.tenantId||!UUID.test(principal.actorId))return reply.code(403).send({family:"forbidden"});
      if(action==="prepare"){
        const proposal=await prepareSundayPlan(deps.repo,key,principal.actorId,randomUUID(),mode);
        return proposal?reply.code(200).send({proposalId:proposal.proposalId,expected:proposal.revisions,mode:proposal.mode,
          coveredLegs:proposal.result.coveredLegIds.length,unmetLegs:proposal.result.unmet.length}):reply.code(409).send({family:"temporarily_unavailable"});
      }
      const result=await publishSundayPlan(deps.repo,{...key,actorId:principal.actorId,commandId,proposalId,expected:expected!,mode});
      return reply.code(result.family==="committed"||result.family==="already_applied"?200:result.family==="forbidden"?403:409).send(result);
    }catch{return reply.code(503).send({family:"temporarily_unavailable"});}
  });
}
