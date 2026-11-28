import type { FastifyInstance, FastifyRequest } from "fastify";
import { EventInputError,parseOneOffEventDraft } from "../../../../../packages/domain/calendar/src/one-off-event.ts";
import { executeOneOffEventCommand,parseEventCommandPayload,previewAuthorizedOneOffEvent,parseEventAudience,type EventStoragePorts } from "../../../../../packages/domain/calendar/src/one-off-event-store.ts";
import { DemandPayloadError } from "../../../../../packages/domain/demand/src/results.ts";
import { commandRunner,readRunner,familyStatus,installResponseRules,type RouteOptions } from "../demand/http.ts";
import type { listCoordinatedEvents } from "../../../../../packages/domain/calendar/src/coordinated-occurrence.ts";
import type { AudienceSelectionResult } from "../../dispatch/event-audience-selection.ts";
import { MAX_CANDIDATE_IDS_PER_RESOLUTION } from "../../dispatch/event-audience-selection.ts";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
type EventPortsForRequest = (request: FastifyRequest, tx: Tx, actor: AuthorizedContext) => Promise<EventStoragePorts | null>;
export interface OneOffEventRouteOptions extends RouteOptions {leader:EventPortsForRequest;
  audience(request:FastifyRequest,tx:Tx,actor:AuthorizedContext,ids:readonly string[]):Promise<AudienceSelectionResult>;
  reader:{current(tx:Tx,actor:AuthorizedContext,from:string,to:string,request:FastifyRequest):Promise<Awaited<ReturnType<typeof listCoordinatedEvents>>|null>}}
const validated=(body:unknown,preview=false)=>{
  try {if(preview){const p=body as {draft?:unknown;audiencePersonIds?:unknown};if(!p||typeof p!=="object"||Object.keys(p).length!==2)throw new EventInputError("event preview fields required");parseOneOffEventDraft(p.draft);parseEventAudience(p.audiencePersonIds);}else parseEventCommandPayload(body);}catch(error){
    if(error instanceof EventInputError)throw new DemandPayloadError([error.message]);throw error;
  }
};
const localDate=(v:unknown):v is string=>{if(typeof v!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(v))return false;
  const date=new Date(`${v}T00:00:00.000Z`);return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===v;};
/** Exported mount for the integration step. Same-origin cookie/ward/CSRF/no-store runner; current
 * purpose-specific leader permission is required, never derived from the body. */
export async function oneOffEventRoutes(app:FastifyInstance,options:OneOffEventRouteOptions):Promise<void>{
  installResponseRules(app);const run=commandRunner(options);
  const read=readRunner(options);
  app.post("/v1/calendar/events/audience", async (request,reply) =>
    run(request,reply,async(tx,actor,envelope)=>{
      const ids=(envelope.payload as {personIds:string[]}).personIds;
      const result=await options.audience(request,tx,actor,ids);
      return result.status==="ready" ? {family:"ready",value:result.value} : {family:result.status};
    }, family=>family==="ready"?200:(family==="denied" || family==="forbidden")?403:family==="stale"?409:503, body=>{
      const ids=(body as {personIds?:unknown}|null)?.personIds;
      if(!body || Object.keys(body).length!==1 || !Array.isArray(ids) ||
         ids.length>MAX_CANDIDATE_IDS_PER_RESOLUTION || ids.some(id=>typeof id!=="string"))
        throw new DemandPayloadError(["Explicit candidate person IDs required"]);
    }));
  app.get("/v1/calendar/events",async(request,reply)=>{
    const q=request.query as {from?:unknown;to?:unknown};
    return read(request,reply,async(tx,actor)=>{const events=await options.reader.current(tx,actor,String(q.from),String(q.to),request);
      return events ? {family:"events",events} : null;},
      ()=>localDate(q.from)&&localDate(q.to)&&q.from<=q.to?null:["from/to: ordered local dates required"]);
  });
  app.post("/v1/calendar/events/preview",async(request,reply)=>run(request,reply,async(tx,actor,envelope)=>{
    const ports=await options.leader(request,tx,actor);
    if(!ports)return {family:"forbidden"};
    try {const preview=await previewAuthorizedOneOffEvent(tx,actor,parseOneOffEventDraft((envelope.payload as {draft:unknown}).draft),options.clock,ports,parseEventAudience((envelope.payload as {audiencePersonIds:unknown}).audiencePersonIds));
      return preview?{family:"preview",...preview}:{family:"forbidden"};
    }catch(e){if(e instanceof EventInputError)return{family:"invalid_event"};throw e;}
  },family=>family==="preview"?200:family==="invalid_event"?422:familyStatus(family),body=>validated(body,true)));
  app.post("/v1/calendar/events",async(request,reply)=>run(request,reply,async(tx,actor,envelope)=>{
    // Validation ran before the transaction. Any later throw must reach the
    // outer transaction runner, including input errors after staged effects.
    const ports=await options.leader(request,tx,actor);
    if(!ports)return {family:"forbidden"};
    return executeOneOffEventCommand(tx,actor,envelope,options.clock,ports);
  },family=>family==="invalid_event"?422:familyStatus(family),body=>validated(body)));
}
