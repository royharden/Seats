/** Pure canonical behavior; no legacy answers module/SQL harness imported. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { effectiveAnswer, riderStandings, type AnswerRecord } from "../src/answer-rules.ts";
import type { MemberFacts } from "../src/member-facts-placeholder.ts";
const first=new Date("2026-10-10T14:00:00Z");
const boundary=new Date("2026-10-10T15:00:00Z");
function answer(personId:string,answeredBy:string,value:"yes"|"no",receivedAt=first,seq=1):AnswerRecord {
  return {personId,answeredBy,value,receivedAt,seq};
}
const facts=(isChild:boolean)=>new Map<string,MemberFacts>([["rider",{isChild,assisted:false,textConsent:false,hasPhone:false}]]);
test("adult own answer beats a later proxy answer",()=>{
  const own=answer("rider","rider","no");const proxy=answer("rider","requester","yes",boundary);
  assert.equal(effectiveAnswer("rider",false,"requester",[own,proxy]),own);
});
test("child follows requester rather than own or other guardian reply",()=>{
  const requested=answer("rider","requester","no");
  assert.equal(effectiveAnswer("rider",true,"requester",[requested,answer("rider","rider","yes",boundary),answer("rider","guardian","yes",boundary)]),requested);
});
test("equal receipt times resolve by recorded sequence regardless of array order",()=>{
  const earlier=answer("rider","rider","yes",first,1);const later=answer("rider","rider","no",first,2);
  assert.equal(effectiveAnswer("rider",false,"requester",[later,earlier]),later);
});
for(const [label,when,expected] of [["old",new Date(boundary.getTime()-1),false],["equal",boundary,true],["new",new Date(boundary.getTime()+1),true]] as const){
  test(`fresh boundary ${label} answer is ${expected?"current":"excluded"}`,()=>{
    const standing=riderStandings({riders:["rider"],facts:facts(false),requesterId:"requester",answers:[answer("rider","rider","yes",when)],phase:"before_ask",receivedAt:first,freshFrom:boundary})[0]!;
    assert.equal(standing.effective,expected?"yes":null);assert.equal(standing.comingSince,expected?when:null);
  });
}
test("preask silence awaits answer; postask request confirms without fabricating answer",()=>{
  const input={riders:["rider"],facts:facts(false),requesterId:"requester",answers:[],receivedAt:first};
  assert.deepEqual(riderStandings({...input,phase:"before_ask"}),[{personId:"rider",effective:null,comingSince:null}]);
  assert.deepEqual(riderStandings({...input,phase:"in_window"}),[{personId:"rider",effective:null,comingSince:first}]);
});
test("revision invalidates earlier request confirmation; equal boundary request is current",()=>{
  const input={riders:["rider"],facts:facts(false),requesterId:"requester",answers:[],phase:"in_window" as const,freshFrom:boundary};
  assert.equal(riderStandings({...input,receivedAt:first})[0]!.comingSince,null);
  assert.equal(riderStandings({...input,receivedAt:boundary})[0]!.comingSince,boundary);
});
test("canonical helpers leave answer order, records and facts untouched",()=>{
  const answers=[answer("rider","rider","yes",boundary,2),answer("rider","rider","no",first,1)];
  const map=facts(false);const before=JSON.stringify([answers,[...map]]);
  assert.equal(effectiveAnswer("rider",false,"requester",answers),answers[0]);
  riderStandings({riders:["rider"],facts:map,requesterId:"requester",answers,phase:"before_ask",receivedAt:first});
  assert.equal(JSON.stringify([answers,[...map]]),before);
});

// Regression: missing or malformed child status previously inherited adult rules,
// allowing request-as-confirmation or an answer to manufacture a coming rider.
for (const [label, value] of [
  ["missing row", undefined], ["null row", null], ["missing status", {}],
  ["null status", {isChild:null}], ["string false", {isChild:"false"}],
  ["string true", {isChild:"true"}], ["numeric zero", {isChild:0}],
  ["numeric one", {isChild:1}],
] as const) {
  test(`unknown child status (${label}) cannot confirm through a request or answer`,()=>{
    const map = new Map<string, unknown>(label === "missing row" ? [] : [["rider", value]]) as ReadonlyMap<string, {isChild:boolean}>;
    for (const phase of ["before_ask", "in_window", "after_close", "after_resolve_cutoff", "standing"] as const) {
      for (const answers of [[], [answer("rider","rider","yes")], [answer("rider","requester","yes")], [answer("rider","requester","no")]]) {
        assert.deepEqual(riderStandings({riders:["rider"], facts:map, requesterId:"requester", answers, phase, receivedAt:first}),
          [{personId:"rider", effective:null, comingSince:null}]);
      }
    }
  });
}

test("mixed riders retain known adult and child authority while unknown riders stay held",()=>{
  const map = new Map([["adult",{isChild:false}], ["child",{isChild:true}]]);
  const answers = [answer("adult","adult","no"), answer("adult","requester","yes",boundary),
    answer("child","requester","no"), answer("child","child","yes",boundary),
    answer("unknown","unknown","yes",boundary)];
  assert.deepEqual(riderStandings({riders:["adult","unknown","child"],facts:map,requesterId:"requester",answers,phase:"in_window",receivedAt:first}),[
    {personId:"adult",effective:"no",comingSince:null},
    {personId:"unknown",effective:null,comingSince:null},
    {personId:"child",effective:"no",comingSince:null},
  ]);
});

test("known children still use request confirmation and fresh requester answers",()=>{
  const input={riders:["rider"],facts:facts(true),requesterId:"requester",phase:"in_window" as const,receivedAt:boundary,freshFrom:boundary};
  assert.deepEqual(riderStandings({...input,answers:[]}),[{personId:"rider",effective:null,comingSince:boundary}]);
  assert.deepEqual(riderStandings({...input,receivedAt:first,answers:[answer("rider","requester","yes",boundary),answer("rider","rider","no",new Date(boundary.getTime()+1))]}),
    [{personId:"rider",effective:"yes",comingSince:boundary}]);
  assert.deepEqual(riderStandings({...input,receivedAt:first,answers:[answer("rider","requester","yes",first)]}),
    [{personId:"rider",effective:null,comingSince:null}]);
});
