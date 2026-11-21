import assert from 'node:assert/strict';
import test from 'node:test';
import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {PersonalReply} from './personal-reply.tsx';
import {personalReplyLocales,personalReplyWordsFor,personalTargetWordsFor} from './personal-reply-locales.ts';
for(const locale of personalReplyLocales)test(`${locale} uncertain rendering never offers a new answer or claims saved`,()=>{
 const words=personalReplyWordsFor(locale),html=renderToStaticMarkup(h(PersonalReply,{state:{kind:'unavailable',command:'uncertain'},words,lang:locale,onReply(){},onRetry(){},onRefresh(){}}));
 assert.ok(html.includes(`lang="${locale}"`));assert.ok(html.includes(words.uncertain));assert.ok(html.includes(words.retry));assert.equal(html.includes(words.saved),false);assert.equal(html.includes(words.yes),false);assert.equal(html.includes(words.no),false);assert.equal((html.match(/<button/g)??[]).length,1);assert.ok(Object.values(personalTargetWordsFor(locale)).every(v=>v.length>0));
});

test('default pending/loading messages retain their Unicode ellipsis',()=>{for(const state of [{kind:'loading' as const,command:'idle' as const},{kind:'unavailable' as const,command:'pending' as const}]){const html=renderToStaticMarkup(h(PersonalReply,{state,onReply(){},onRetry(){},onRefresh(){}}));assert.ok(html.includes('\u2026'));assert.ok(!html.includes('\u00e2\u20ac\u00a6'));}});
