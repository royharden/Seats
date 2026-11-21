import { z } from "zod";
import { ASK_LEADERS, NOBODY_YET } from "../../../../../packages/domain/history/picker.ts";
import { createPrivacyBlockClient } from "../privacy/block-client.ts";
import type { HistoryService, HistoryRead, PickerRead } from "./service.ts";

const uuid=z.string().uuid();
const day=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>{
  const at=Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at)&&new Date(at).toISOString().slice(0,10)===value;
});
// Require a real complete instant; Date.parse alone normalizes impossible dates.
const instant=z.iso.datetime({offset:true}).refine(value=>Number.isFinite(Date.parse(value)));
// Parse directly to the visible contract. Unknown response fields are discarded
// before the controller receives a value; none become browser authority.
const rider=z.object({id:uuid,sunday:day,direction:z.enum(["to the meeting","home"]),
  state:z.enum(["assigned","driver no-show reported","with leaders"]),lastShownAt:instant,
  driverFirstName:z.string(),vehicle:z.string(),pickupAddress:z.string().nullable(),requestedByName:z.string().nullable()});
const driver=z.object({sunday:day,basis:z.enum(["counted","did-not-count"]),partyCount:z.number().int().nonnegative(),
  releasedByDriver:z.boolean().optional(),annotations:z.array(z.enum(["unreported","driver no-show reported","annotated"])).optional()});
const history=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("rider"),hasEarlier:z.boolean(),rows:z.array(rider)}),
  z.object({kind:z.literal("driver"),hasEarlier:z.boolean(),rows:z.array(driver)}),
]);
const read=z.object({outcome:z.literal("allowed"),history});
const picker=z.discriminatedUnion("state",[
  z.object({state:z.literal("empty"),text:z.literal(NOBODY_YET),search:z.literal(false),directory:z.literal(false),leaderRoute:z.literal(ASK_LEADERS)}),
  z.object({state:z.literal("list"),search:z.literal(false),directory:z.literal(false),absentPersonDisclosed:z.literal(false),leaderRoute:z.literal(ASK_LEADERS),
    people:z.array(z.object({pairingId:uuid,label:z.string(),sunday:day,role:z.enum(["driver","rider"])}))}),
]);

export type HistoryHttpAudience={kind:"rider";subjectId:string}|{kind:"driver"};
/** The selector chooses a URL only. Every read is authorized again by the
 * original server session and subject source; no client actor/role DTO is sent. */
export function createHistoryHttpService(input:{tenantId:string;audience:HistoryHttpAudience;fetch:typeof fetch;csrf:()=>Promise<string>}):HistoryService {
  const tenantId=uuid.parse(input.tenantId),fetcher=input.fetch,csrf=input.csrf;
  const audience=input.audience.kind==="driver"?{kind:"driver" as const}:{kind:"rider" as const,subjectId:uuid.parse(input.audience.subjectId)};
  const suffix=audience.kind==="driver"?"driver":`rider/${audience.subjectId}`;
  const blocks=createPrivacyBlockClient({tenantId,fetch:fetcher,csrf});
  async function get(path:string):Promise<{kind:"value";value:unknown}|{kind:"refused"|"unavailable"}>{
    try{
      const response=await fetcher(path,{method:"GET",credentials:"same-origin",cache:"no-store",redirect:"error",headers:{"x-seats-ward":tenantId}});
      if(response.status===401||response.status===403)return{kind:"refused"};
      if(!response.ok)return{kind:"unavailable"};
      return{kind:"value",value:await response.json()};
    }catch{return{kind:"unavailable"};}
  }
  return Object.freeze({
    async history(options:{showEarlier:boolean}):Promise<HistoryRead>{
      const result=await get(`/v1/history/${suffix}${options.showEarlier?"?earlier=true":""}`);
      if(result.kind!=="value")return{outcome:result.kind};
      const parsed=read.safeParse(result.value);
      return parsed.success&&parsed.data.history.kind===audience.kind?parsed.data:{outcome:"unavailable"};
    },
    async picker():Promise<PickerRead>{
      const result=await get(`/v1/history/picker/${suffix}`);
      if(result.kind!=="value")return{state:result.kind};
      const parsed=picker.safeParse(result.value);
      if(!parsed.success||(parsed.data.state==="list"&&parsed.data.people.some(person=>person.role===audience.kind)))return{state:"unavailable"};
      return parsed.data;
    },
    async block({pairingId,commandId}:{pairingId:string;commandId:string}){
      try{
        const result=await blocks.create(commandId,pairingId,"history");
        return{state:result.family==="committed"||result.family==="already_applied"?"pending-durable-reconciliation" as const:result.family==="forbidden"?"refused" as const:"unavailable" as const};
      }catch{return{state:"unavailable" as const};}
    },
  });
}
