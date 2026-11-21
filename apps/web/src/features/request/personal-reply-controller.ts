import type {PersonalReplySource,PersonalReplySelection,PersonalReplyView,PersonalReplyAnswer,PersonalReplyWrite} from './personal-reply-source.ts';
type Command='idle'|PersonalReplyWrite['kind'];
export type PersonalReplyPanelState=({kind:'ready';view:Readonly<PersonalReplyView>}|{kind:'loading'|'denied'|'unavailable'})&{command:Command};
/** The current source read supplies the target. Navigation, ward/signout and
 * disposal fence late private replies; uncertain writes only retry that intent. */
export function createPersonalReplyController(source:PersonalReplySource,changed:(state:PersonalReplyPanelState)=>void){
 let live=true,sequence=0,authorityEpoch=0,selection:PersonalReplySelection|null=null,command:Command='idle';
 let state:PersonalReplyPanelState={kind:'unavailable',command};
 const publish=(next:PersonalReplyPanelState)=>{state=next;if(live)changed(next);};
 const clear=()=>{++sequence;++authorityEpoch;selection=null;command='idle';source.clear();publish({kind:'denied',command});};
 async function refresh(){
  if(!live||!selection||command==='pending'||source.hasUncertainIntent())return;
  const ticket=++sequence,key={...selection};publish({kind:'loading',command});
  let result:Awaited<ReturnType<PersonalReplySource['load']>>;
  try{result=await source.load(key);}catch{result={kind:'unavailable'};}
  if(!live||ticket!==sequence)return;
  if(result.kind==='denied'){clear();return;}
  publish({...result,command});
 }
 async function write(action:()=>Promise<PersonalReplyWrite>){
  if(!live||command==='pending')return;
  const ticket=authorityEpoch;++sequence;command='pending';publish({kind:'unavailable',command});
  let result:PersonalReplyWrite;
  try{result=await action();}catch{
   if(!live||ticket!==authorityEpoch)return;
   // The source alone owns the exact intent and whether a send is uncertain.
   // Never clear it or automatically retry a rejected operation.
   result={kind:source.hasUncertainIntent()?'uncertain':'unavailable'};
  }
  if(!live||ticket!==authorityEpoch)return;
  if(result.kind==='denied'){clear();return;}
  command=result.kind;publish({kind:'unavailable',command});
  if(result.kind!=='uncertain'&&result.kind!=='pending')await refresh();
 }
 return {
  get state(){return state;},clear,refresh,
  async open(key:PersonalReplySelection){
   if(!live||command==='pending'||source.hasUncertainIntent())return;
   ++sequence;++authorityEpoch;source.clear();selection={requestId:key.requestId,personId:key.personId,direction:key.direction};command='idle';await refresh();
  },
  async reply(answer:PersonalReplyAnswer){
   if(state.kind!=='ready'||command==='pending'||source.hasUncertainIntent())return;
   const view=state.view;await write(()=>source.reply(view,answer));
  },
  async retry(){if(source.hasUncertainIntent())await write(()=>source.retry());},
  dispose(){live=false;++sequence;++authorityEpoch;selection=null;source.clear();state={kind:'denied',command:'idle'};},
 };
}
