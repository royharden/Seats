export interface RequestEntryInput {
  occurrenceId:string;riderIds:string[];outbound:"required"|"declined";return:"required"|"declined";
  pickup:{source:"entered";addressLine:string}|{source:"profile"};
}
export type RequestEntryResult={kind:"committed";requestId:string}|{kind:"refused";family:string}|{kind:"uncertain"}|{kind:"pending"};
export interface RequestEntrySource {submit(input:RequestEntryInput):Promise<RequestEntryResult>;hasUncertainIntent():boolean}
/** One command per user intent, reused after a timeout. Editing an uncertain
 * intent requires resolving it first; no second request is silently created. */
export interface RequestEntryTransportOptions {
  currentWard():string|null;
  /** Nonsecret client lifecycle fence, not server authorization or a cookie token. */
  currentSessionGeneration():string|null;
  /** Host aborts on view cancellation/unmount; no manufactured never-cancel default. */
  lifecycleSignal:AbortSignal;
  csrf(signal:AbortSignal):Promise<string|null>;
  fetcher?:typeof fetch;newCommandId?:()=>string;
}
export function createRequestEntrySource(options:RequestEntryTransportOptions):RequestEntrySource{
  const fetcher=options.fetcher??fetch;let intent:{ward:string;generation:string;payload:string;commandId:string;mayHaveSent:boolean}|null=null,pending=false;
  return{hasUncertainIntent:()=>intent!==null,async submit(input){
    if(pending)return{kind:"pending"};const ward=options.currentWard(),generation=options.currentSessionGeneration();
    if(!ward||!generation||options.lifecycleSignal.aborted)return{kind:"refused",family:"forbidden"};
    const payload={occurrence_id:input.occurrenceId,rider_ids:[...input.riderIds],outbound:input.outbound,return:input.return,
      pickup:input.pickup.source==="entered"?{source:"entered",address_line:input.pickup.addressLine.trim()}:{source:"profile"}};
    const serialized=JSON.stringify(payload);
    if(intent&&(intent.ward!==ward||intent.generation!==generation||intent.payload!==serialized))return{kind:"refused",family:"resolve_previous_request"};
    if(!intent)intent={ward,generation,payload:serialized,commandId:options.newCommandId?.()??crypto.randomUUID(),mayHaveSent:false};pending=true;
    const unresolvedEarlierAttempt=intent.mayHaveSent;
    const current=()=>!options.lifecycleSignal.aborted&&options.currentWard()===ward&&options.currentSessionGeneration()===generation;
    try{
      const csrf=await options.csrf(options.lifecycleSignal);
      // This check must precede fetch: hiding the response after sending cannot
      // prevent a mutation using a different ward/user's current browser cookie.
      if(!current()){if(!intent.mayHaveSent)intent=null;return{kind:"refused",family:"forbidden"};}
      if(!csrf){if(intent.mayHaveSent)return{kind:"uncertain"};intent=null;return{kind:"refused",family:"csrf_unavailable"};}
      intent.mayHaveSent=true;
      const response=await fetcher("/v1/demand/requests",{method:"POST",credentials:"same-origin",cache:"no-store",redirect:"error",
        signal:options.lifecycleSignal,
        headers:{"content-type":"application/json","x-seats-ward":ward,"x-seats-csrf":csrf},
        body:JSON.stringify({command_id:intent.commandId,tenant_context:ward,expected_version:0,payload})});
      const value:unknown=await response.json();
      if(!current())return{kind:"refused",family:"forbidden"};
      if(!value||typeof value!=="object"||typeof (value as {family?:unknown}).family!=="string")return{kind:"uncertain"};
      const result=value as {family:string;requestId?:unknown};
      if(["committed","already_applied"].includes(result.family)&&response.ok&&typeof result.requestId==="string"
        &&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result.requestId)){
        // Replaced session: keep the original intent and do not disclose its request id.
        if(!current())return{kind:"refused",family:"forbidden"};
        intent=null;return{kind:"committed",requestId:result.requestId};
      }
      // A successful HTTP status without the usable receipt above cannot
      // establish non-commit, even if its body looks like a refusal.
      if(response.ok)return{kind:"uncertain"};
      if(response.status>=500)return{kind:"uncertain"};
      // A refused retry says nothing about an earlier possible commit. Keep
      // its key/body pinned until an actual command result resolves it.
      if(unresolvedEarlierAttempt)return{kind:"uncertain"};
      intent=null;return{kind:"refused",family:result.family};
    }catch{if(intent?.mayHaveSent)return{kind:"uncertain"};intent=null;return{kind:"refused",family:"temporarily_unavailable"};}finally{pending=false;}
  }};
}
