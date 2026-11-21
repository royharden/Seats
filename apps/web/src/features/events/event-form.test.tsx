import assert from"node:assert/strict";import{test}from"node:test";import{createElement}from"react";import{renderToStaticMarkup}from"react-dom/server";
import{EventForm,eventDraftFromFields,initialEventFields}from"./event-form.tsx";import type{EventSource}from"./event-source.ts";
const source:EventSource={hasUncertainIntent:()=>false,preview:async()=>({kind:"uncertain"}),command:async()=>({kind:"uncertain"})};
test("new event form requires explicit windows/timezone and no invented default audience",()=>{
 const html=renderToStaticMarkup(createElement(EventForm,{source,access:"allowed",selection:{status:"ready",personIds:[],revision:"1",render:()=>null},onCommitted:()=>undefined}));
 for(const text of["Local event date","Local start time","Time zone (IANA)","Destination place reference","Driver offers open","Driver offers close","Rider requests open","Rider confirmation closes","Rider requests close","Optional automatic insertion","Preview event","Outbound and return rides are arranged separately"] )assert.ok(html.includes(text),text);
 assert.match(html,/disabled=""[^>]*>Create event/);assert.throws(()=>eventDraftFromFields(initialEventFields()));
});
for(const access of["loading","denied","error"]as const)test(`event ${access} state exposes no member choices or editable inputs`,()=>{
 const html=renderToStaticMarkup(createElement(EventForm,{source,access,selection:{status:"ready",personIds:["secret"],revision:"1",render:()=>"Private member"},onCommitted:()=>undefined}));assert.match(html,/role="status"/);assert.doesNotMatch(html,/Private member|<input|Create event/);
});
test("partial optional insertion and nonpositive duration never become server drafts",()=>{
 const f=initialEventFields();for(const key of Object.keys(f)as(keyof typeof f)[])f[key]="explicit";f.duration="60";f.placeRevision="1";f.insertionClose="";assert.throws(()=>eventDraftFromFields(f));f.insertionOpen="";assert.equal(eventDraftFromFields(f).insertionWindow,null);f.duration="0";assert.throws(()=>eventDraftFromFields(f));
});
