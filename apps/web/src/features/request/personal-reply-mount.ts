import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {currentSession,onSessionChange,sessionGeneration} from '../../shell/session.ts';
import {newCommandId} from '../../shell/api.ts';
import {createPersonalReplySource,type PersonalReplySelection} from './personal-reply-source.ts';
import {createPersonalReplyController,type PersonalReplyPanelState} from './personal-reply-controller.ts';
import {PersonalReply,type PersonalReplyWords} from './personal-reply.tsx';
import {personalReplyWordsFor,type PersonalReplyLocale} from './personal-reply-locales.ts';

/** The shell supplies a discovered target, never a browser authority DTO.
 * Actual read/write routes reauthorize that original person and leg. */
export function mountPersonalReply(element:HTMLElement,options:{selection:PersonalReplySelection;
 csrf(signal:AbortSignal):Promise<string|null>;onReauthorize():void;onAuthorityLost?():void;words?:PersonalReplyWords;
 locale?:PersonalReplyLocale;fetcher?:typeof fetch;onActivityChange?():void}){
 const root=createRoot(element),abort=new AbortController();let disposed=false;
 const ward=()=>{const session=currentSession();return session.signedIn?session.tenantId:null;};
 const generation=()=>currentSession().signedIn?String(sessionGeneration()):null;
 const fetcher:typeof fetch=async(input,init)=>{
  const askedIn=sessionGeneration(),response=await (options.fetcher??fetch)(input,init);
  if(!disposed&&!abort.signal.aborted&&askedIn===sessionGeneration()&&[401,403].includes(response.status)){
   clear();options.onAuthorityLost?.();
  }
  return response;
 };
 const source=createPersonalReplySource({currentWard:ward,currentSessionGeneration:generation,lifecycleSignal:abort.signal,
  csrf:options.csrf,fetcher,newCommandId});
 function render(state:PersonalReplyPanelState){
  if(disposed)return;
  const content=h(PersonalReply,{state,lang:options.locale??'en',words:options.words??personalReplyWordsFor(options.locale??'en'),onReply:answer=>{void controller.reply(answer);},
   onRetry:()=>{void controller.retry();},onRefresh:state.kind==='denied'?options.onReauthorize:()=>{void controller.refresh();}});
  if(state.kind!=='ready')flushSync(()=>root.render(content));else root.render(content);
  options.onActivityChange?.();
 }
 const controller=createPersonalReplyController(source,render);
 function clear(){abort.abort();controller.clear();}
 const unsubscribe=onSessionChange(clear),window=element.ownerDocument.defaultView;
 const restore=(event:PageTransitionEvent)=>{if(event.persisted)clear();};
 window?.addEventListener('pagehide',clear);window?.addEventListener('pageshow',restore);
 if(!ward())clear();else void controller.open(options.selection);
 return {clear,refresh:()=>controller.refresh(),hasUncertainIntent:()=>controller.state.command==='pending'||source.hasUncertainIntent(),dispose(){
  disposed=true;abort.abort();controller.dispose();unsubscribe();
  window?.removeEventListener('pagehide',clear);window?.removeEventListener('pageshow',restore);root.unmount();
 }};
}
