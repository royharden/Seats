import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {PersonalReply,personalReplyWords} from './personal-reply.tsx';
import type {PersonalReplyPanelState} from './personal-reply-controller.ts';
const view={tenantId:'private-tenant',requestId:'private-request',personId:'private-person',direction:'return' as const,
 occurrenceId:'private-occurrence',controllerIncarnation:'private-incarnation',controlRevision:2,requestVersion:4,occurrenceRevision:2,inputVersion:3,
 progressVersion:1,publicationRevision:1,requiredAfter:'2026-10-19T02:00:00.000001Z',answer:null,actions:['yes','no'] as const};
const render=(state:PersonalReplyPanelState,words=personalReplyWords)=>renderToStaticMarkup(h(PersonalReply,{state,words,onReply(){},onRetry(){},onRefresh(){}}));
test('personal reply renders only selected leg choices and no opaque identifiers',()=>{
 const html=render({kind:'ready',view,command:'idle'});assert.match(html,/>Return</);assert.match(html,/I need this ride/);assert.match(html,/I do not need this ride/);
 assert.doesNotMatch(html,/private-/);assert.doesNotMatch(html,/Your reply was saved/);assert.match(html,/Outbound and return are separate/);
});
test('uncertain state has only same-intent retry, no answer/reload or claimed success',()=>{
 const html=render({kind:'unavailable',command:'uncertain'});assert.match(html,/Check that reply/);assert.match(html,/could not confirm whether/);
 assert.doesNotMatch(html,/I need this ride|I do not need this ride|Check again|Your reply was saved/);
});
test('pending state cannot offer a second answer or refresh',()=>{
 const html=render({kind:'unavailable',command:'pending'});assert.match(html,/Saving your reply/);assert.doesNotMatch(html,/<button/);
});
test('known committed state may show saved while refreshing current projection',()=>{
 const html=render({kind:'loading',command:'recorded'});assert.match(html,/Your reply was saved/);assert.doesNotMatch(html,/You confirmed this ride/);
});
test('shell-supplied localized labels are used without exposing implementation terms',()=>{
 const html=render({kind:'ready',view,command:'idle'},{...personalReplyWords,title:'Confirma tu viaje',return:'Regreso',yes:'Sí, necesito este viaje',no:'No necesito este viaje'});
 assert.match(html,/Confirma tu viaje/);assert.match(html,/Regreso/);assert.doesNotMatch(html,/CAS|SQL|controllerIncarnation|expected_version/);
});
