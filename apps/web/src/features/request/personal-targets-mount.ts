import {currentSession,onSessionChange,sessionGeneration} from '../../shell/session.ts';
import {createPersonalTargetsSource,type PersonalTarget} from './personal-targets-source.ts';
import {mountPersonalReply} from './personal-reply-mount.ts';
import {personalReplyLocale,personalReplyLocales,personalReplyWordsFor,personalTargetWordsFor,type PersonalReplyLocale} from './personal-reply-locales.ts';
/** Actual selector list -> exact server-issued target -> separately reauthorized
 * personal panel. No freeform person/request ID or authority field is accepted.
 * Pending/uncertain replies hold paging, selection, language and shell navigation. */
export function mountPersonalConfirmations(element:HTMLElement,options:{csrf(signal:AbortSignal):Promise<string|null>;
 onReauthorize():void;onAuthorityLost?():void;fetcher?:typeof fetch;locale?:PersonalReplyLocale}){
 const doc=element.ownerDocument,browser=doc.defaultView,abort=new AbortController();let live=true,loading=false,ticket=0;
 let locale=options.locale??personalReplyLocale(doc.documentElement.lang),panel:ReturnType<typeof mountPersonalReply>|null=null,selected:Readonly<PersonalTarget>|null=null;
 let page:Awaited<ReturnType<ReturnType<typeof createPersonalTargetsSource>['load']>>={kind:'unavailable'};
 const host=doc.createElement('section'),title=doc.createElement('h2'),status=doc.createElement('p'),tools=doc.createElement('div'),list=doc.createElement('div'),panelHost=doc.createElement('div');
 status.setAttribute('role','status');status.setAttribute('aria-live','polite');host.append(title,status,tools,list,panelHost);element.replaceChildren(host);
 const ward=()=>{const s=currentSession();return s.signedIn?s.tenantId:null;};
 const source=createPersonalTargetsSource({ward,generation:()=>currentSession().signedIn?String(sessionGeneration()):null,signal:abort.signal,fetcher:options.fetcher});
 const held=()=>panel?.hasUncertainIntent()===true;
 const disable=()=>{for(const b of host.querySelectorAll<HTMLButtonElement|HTMLSelectElement>('button,select'))if(!panelHost.contains(b))b.disabled=loading||held();};
 const button=(text:string,action:()=>void)=>{const b=doc.createElement('button');b.type='button';b.textContent=text;b.addEventListener('click',action);return b;};
 function retirePanel(){panel?.dispose();panel=null;selected=null;panelHost.replaceChildren();}
 function hold(){if(!held())return false;status.textContent=personalTargetWordsFor(locale).held;return true;}
 function choose(target:Readonly<PersonalTarget>){
  if(!live||loading||hold()||!source.owns(target))return;
  retirePanel();selected=target;
  panel=mountPersonalReply(panelHost,{selection:{requestId:target.requestId,personId:target.personId,direction:target.direction},csrf:options.csrf,
   fetcher:options.fetcher,locale,onReauthorize:options.onReauthorize,onAuthorityLost:options.onAuthorityLost,onActivityChange:disable});disable();
 }
 function render(){
  if(!live)return;host.lang=locale;const words=personalTargetWordsFor(locale),reply=personalReplyWordsFor(locale);title.textContent=words.title;tools.replaceChildren();list.replaceChildren();
  const label=doc.createElement('label'),language=doc.createElement('select');label.textContent=words.language;
  for(const l of personalReplyLocales){const option=doc.createElement('option');option.value=l;option.lang=l;option.textContent=l==='en'?'English':l==='es'?'Español':'Português (Brasil)';language.append(option);}language.value=locale;
  language.addEventListener('change',()=>{if(hold()){language.value=locale;return;}locale=personalReplyLocale(language.value);const old=selected;render();if(old)choose(old);});label.append(language);tools.append(label,button(words.reload,()=>{void load();}));
  if(loading){status.textContent=words.loading;disable();return;}
  if(page.kind!=='ready'){status.textContent=page.kind==='denied'?words.denied:words.unavailable;if(page.kind==='denied')tools.append(button(reply.refresh,options.onReauthorize));disable();return;}
  status.textContent=page.items.length?words.choose:words.empty;
  for(const target of page.items){
   // These are supplied local meeting values. UTC formatting prevents the browser
   // from silently shifting the date/time into its own timezone.
   const when=new Intl.DateTimeFormat(locale,{dateStyle:'medium',timeStyle:'short',timeZone:'UTC'}).format(new Date(`${target.localDate}T${target.startLocal}Z`));
   list.append(button(`${when} · ${target.direction==='outbound'?reply.outbound:reply.return}`,()=>choose(target)));
  }
  if(page.next){const next=page.next;list.append(button(words.next,()=>{void load(next);}));}disable();
 }
 async function load(after:Parameters<typeof source.load>[0]=null){
  if(!live||hold())return;const mine=++ticket;retirePanel();loading=true;render();const result=await source.load(after);
  if(!live||mine!==ticket)return;loading=false;page=result;render();if(result.kind==='denied')options.onAuthorityLost?.();
 }
 function clear(){++ticket;abort.abort();source.clear();retirePanel();loading=false;page={kind:'denied'};render();}
 const unsubscribe=onSessionChange(clear),restore=(event:PageTransitionEvent)=>{if(event.persisted)clear();};
 browser?.addEventListener('pagehide',clear);browser?.addEventListener('pageshow',restore);void load();
 return {clear,hasUncertainIntent:held,refresh:()=>load(),dispose(){live=false;++ticket;abort.abort();source.clear();retirePanel();unsubscribe();browser?.removeEventListener('pagehide',clear);browser?.removeEventListener('pageshow',restore);element.replaceChildren();}};
}
