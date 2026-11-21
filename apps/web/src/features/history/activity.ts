import { mountHistory } from "./mount.ts";
import { createHistoryHttpService } from "./http-service.ts";
import { guardHistoryActivity } from "./activity-guard.ts";

/** Member shell supplies its verified own profile selector and scoped fetch.
 * This mount does not enumerate households or invent a role/subject authority. */
export function mountMemberHistory(root:HTMLElement,options:{tenantId:string;subjectId:string;fetch:typeof fetch;csrf:()=>Promise<string>;onLeaderHelp:()=>void}){
  const doc=root.ownerDocument,nav=doc.createElement("nav"),notice=doc.createElement("div"),screen=doc.createElement("section");
  nav.setAttribute("aria-label","Ride history views");root.append(nav,notice,screen);
  let live=true,mounted:ReturnType<typeof mountHistory>|null=null,guard:ReturnType<typeof guardHistoryActivity>|null=null;
  function render(){
    if(!live)return;notice.replaceChildren();
    if(!guard?.uncertain())return;
    const message=doc.createElement("p");message.setAttribute("role","alert");
    message.textContent="Your last block change could not be confirmed. Keep this screen open and check that same change before starting another.";
    const retry=doc.createElement("button");retry.type="button";retry.textContent="Check last block change";
    retry.addEventListener("click",()=>{
      const selected=guard;
      void selected?.retry().then(result=>{
        if(!live||selected!==guard)return;
        if(result.state!=="unavailable")void mounted?.refresh();
      });
    });notice.append(message,retry);
  }
  function open(kind:"rider"|"driver"){
    if(!live||guard?.hasUncertainIntent()){render();return;}
    mounted?.dispose();guard?.clear();screen.replaceChildren();
    const service=createHistoryHttpService({tenantId:options.tenantId,audience:kind==="driver"?{kind}:{kind,subjectId:options.subjectId},fetch:options.fetch,csrf:options.csrf});
    guard=guardHistoryActivity(service,render);
    mounted=mountHistory(screen,{service:guard.service,onLeaderHelp:options.onLeaderHelp});render();
  }
  for(const [kind,label] of [["rider","My rides"],["driver","My driving"]] as const){
    const button=doc.createElement("button");button.type="button";button.textContent=label;button.addEventListener("click",()=>open(kind));nav.append(button);
  }
  open("rider");
  return{hasUncertainIntent:()=>guard?.hasUncertainIntent()??false,
    clear(){guard?.clear();mounted?.clear();notice.replaceChildren();},
    dispose(){live=false;guard?.clear();mounted?.dispose();root.replaceChildren();},
  };
}
