import assert from "node:assert/strict";import {test} from "node:test";import{createElement}from"react";import{renderToStaticMarkup}from"react-dom/server";
import{RequestEntry}from"./request-entry.tsx";
test("requester event entry visibly names date/time/timezone/destination and independent return",()=>{
 const html=renderToStaticMarkup(createElement(RequestEntry,{occurrence:{id:"event",label:"Thursday gathering",localDate:"2026-10-15",startLocal:"18:00",timezone:"America/New_York",destination:"Fictional hall"},riderId:"self",source:{submit:async()=>({kind:"uncertain" as const}),hasUncertainIntent:()=>false},onCommitted:()=>undefined}));
 for(const text of ["2026-10-15","18:00","America/New_York","Fictional hall","Return ride needed","Outbound and return are arranged separately"]){assert.ok(html.includes(text));}
 assert.match(html,/Pickup address/);assert.doesNotMatch(html,/driver confirmed|Friday/);
});
