import {createElement as h,type ReactElement} from 'react';
import type {PersonalReplyPanelState} from './personal-reply-controller.ts';
import type {PersonalReplyAnswer} from './personal-reply-source.ts';

export interface PersonalReplyWords {
 title:string;outbound:string;return:string;loading:string;denied:string;unavailable:string;
 awaiting:string;yes:string;no:string;confirmed:string;declined:string;sending:string;saved:string;
 uncertain:string;retry:string;conflict:string;refused:string;refresh:string;separate:string;
}
export const personalReplyWords:PersonalReplyWords={title:'Confirm your ride',outbound:'Outbound',return:'Return',
 loading:'Checking your current ride…',denied:'This ride is not available. Recheck community access.',
 unavailable:'Your current ride could not be checked. Try again.',awaiting:'Your confirmation is needed.',
 yes:'I need this ride',no:'I do not need this ride',confirmed:'You confirmed this ride.',declined:'You declined this ride.',
 sending:'Saving your reply…',saved:'Your reply was saved.',uncertain:'We could not confirm whether your reply was saved. Check the same reply before answering again.',
 retry:'Check that reply',conflict:'The ride changed. Check the current details before replying.',refused:'This reply could not be recorded. Check the current details.',
 refresh:'Check again',separate:'Your reply applies to this person and this leg. Outbound and return are separate.'};
/** Labels may be localized by the shell. No profile/address/opaque IDs render.
 * A pending or uncertain result never renders a successful confirmation. */
export function PersonalReply({state,onReply,onRetry,onRefresh,words=personalReplyWords,lang="en"}:{state:PersonalReplyPanelState;
 onReply(answer:PersonalReplyAnswer):void;onRetry():void;onRefresh():void;words?:PersonalReplyWords;lang?:"en"|"es"|"pt-BR"}):ReactElement{
 const notice=state.command==='pending'?words.sending:state.command==='uncertain'?words.uncertain:
  state.command==='recorded'?words.saved:state.command==='conflict'?words.conflict:state.command==='refused'?words.refused:null;
 if(state.command==='uncertain')return h('section',{'aria-label':words.title,lang},h('h2',null,words.title),
  h('p',{role:'status'},words.uncertain),h('button',{type:'button',onClick:onRetry},words.retry));
 if(state.kind!=='ready')return h('section',{'aria-label':words.title,lang},h('h2',null,words.title),
  notice?h('p',{role:'status'},notice):h('p',{role:'status'},state.kind==='loading'?words.loading:state.kind==='denied'?words.denied:words.unavailable),
  state.command==='pending'?null:h('button',{type:'button',onClick:onRefresh},words.refresh));
 const view=state.view;
 return h('section',{'aria-label':words.title,lang},h('h2',null,words.title),h('h3',null,view.direction==='outbound'?words.outbound:words.return),
  notice?h('p',{role:'status'},notice):null,h('p',null,view.answer==='yes'?words.confirmed:view.answer==='no'?words.declined:words.awaiting),
  ...view.actions.map(answer=>h('button',{key:answer,type:'button',disabled:state.command==='pending',onClick:()=>onReply(answer)},answer==='yes'?words.yes:words.no)),
  h('p',null,words.separate),h('button',{type:'button',disabled:state.command==='pending',onClick:onRefresh},words.refresh));
}
