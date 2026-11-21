import type { BlockResult, HistoryService } from "./service.ts";

/** Keep the original opaque token and idempotency key when a block response is
 * unavailable. Reading a list does not prove whether that command committed. */
export function guardHistoryActivity(base: HistoryService, changed: () => void = () => {}) {
  let live=true,pending=0,uncertain=false;
  let original:{pairingId:string;commandId:string}|null=null;
  const unavailable=():BlockResult=>({state:"unavailable"});
  async function submit():Promise<BlockResult>{
    if(!live||pending||!original)return unavailable();
    const captured={...original};pending++;changed();
    try{
      const result=await base.block(captured);
      if(!live)return unavailable();
      uncertain=result.state==="unavailable";
      if(!uncertain)original=null;
      return result;
    }catch{
      if(live)uncertain=true;
      return unavailable();
    }finally{pending--;if(live)changed();}
  }
  const service:HistoryService={
    history:input=>live&&!uncertain&&!pending?base.history(input):Promise.resolve({outcome:"unavailable"}),
    picker:()=>live&&!uncertain&&!pending?base.picker():Promise.resolve({state:"unavailable"}),
    block(input){
      if(!live||pending||uncertain)return Promise.resolve(unavailable());
      original={pairingId:input.pairingId,commandId:input.commandId};return submit();
    },
  };
  return{service,hasUncertainIntent:()=>live&&(pending>0||uncertain),
    uncertain:()=>live&&uncertain,
    retry:()=>live&&uncertain&&!pending?submit():Promise.resolve(unavailable()),
    clear(){live=false;uncertain=false;original=null;},
  };
}
