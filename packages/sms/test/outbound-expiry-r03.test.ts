/** what_bug_this_catches: incomplete/invalid expiry accidentally authorizes a
 * mock send, or Date millisecond rounding expires a still-future microsecond.
 * Pure synthetic inputs only; no clock observer, DB, fetch, or real provider. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {decideSend, type OutboundIntent, type SendDecision} from '../src/dispatch.ts';
const zone='America/New_York';
const day=new Date('2026-10-23T16:00:00Z');
const revisions={occurrence:1,plan:1,contact:1,template:1};
function intent(patch:Partial<OutboundIntent>={}):OutboundIntent{return {id:'synthetic-review-expiry',purpose:'ride',quietClass:'routine',userInitiatedOtp:false,rideConsent:true,stopAll:false,carrierBlocked:false,pinned:{...revisions},current:{...revisions},expiresAt:null,priorAttempt:'none',...patch};}
function runtimeExpiry(value:unknown,patch:Partial<OutboundIntent>={}) {return intent({...patch,expiresAt:value as string|null});}
function denied(d:SendDecision,effect:SendDecision['effect'],reason?:string){assert.equal(d.effect,effect);if(reason!==undefined)assert.equal(d.reason,reason);assert.equal(d.appSend,false);assert.equal(d.mock,null);}
const invalid:unknown[]=['not-a-date','',' ','\t','2026-10-24','2026-10-24T16:00:00',
 '2027-02-29T16:00:00Z','2026-04-31T16:00:00Z','0000-01-01T00:00:00Z','2026-13-01T00:00:00Z','2026-00-01T00:00:00Z','2026-01-00T00:00:00Z',
 '2026-10-24T24:00:00Z','2026-10-24T16:60:00Z','2026-10-24T16:00:60Z','2026-10-24T16:00:00+24:00','2026-10-24T16:00:00+00:60',
 '2026-10-24T16:00:00.1234567Z','2026-10-24T16:00:00.Z','2026-10-24T16:00:00Z\n','2026-10-24T16:00:00Z\r\n',' 2026-10-24T16:00:00Z','2026-10-24T16:00:00Z ',undefined,0,{},[],false];
for(const [i,value] of invalid.entries()) test(`invalid expiry ${i} never sends or emits mock receipt`,()=>{
 for(const mode of ['accept','definite_reject','timeout_after_possible_accept'] as const)denied(decideSend(runtimeExpiry(value),day,zone,mode),'expire','expired');
});
const future=[null,'2026-10-23T16:00:01Z','2026-10-23T16:00:00.000001Z','2026-10-23T12:00:00.000001-04:00','2026-10-23 12:00:00.000001-04','2026-10-23 12:00:01-0400','2028-02-29T00:00:00Z'];
for(const value of future)test(`future or no-expiry ${String(value)} retains mock-only decision`,()=>{
 const d=decideSend(runtimeExpiry(value),day,zone);assert.equal(d.effect,'mock_submit');assert.equal(d.appSend,true);assert.deepEqual(d.mock,{transport:'mock',label:'mock delivery',outcome:'mock_accepted',bodyLogged:false});
});
for(const value of ['2026-10-23T16:00:00Z','2026-10-23T12:00:00-04:00','2026-10-23 12:00:00.000000-04','2026-10-23T15:59:59.999999Z'])test(`exact/past expiry ${value}`,()=>{denied(decideSend(runtimeExpiry(value),day,zone),'expire','expired');});
const precedence:[string,Partial<OutboundIntent>,SendDecision['effect'],string|undefined][]=[
 ['provider purpose',{purpose:'carrier_opt_out_confirmation',priorAttempt:'uncertain',stopAll:true},'provider_owned',undefined],
 ['provider class',{quietClass:'carrier_opt_out_confirmation',stopAll:true},'provider_owned',undefined],
 ['uncertain',{priorAttempt:'uncertain',stopAll:true},'reconcile',undefined],
 ['delivered',{priorAttempt:'delivered',stopAll:true},'already_settled',undefined],
 ['mock settled',{priorAttempt:'mock_accepted',stopAll:true},'already_settled',undefined],
 ['STOP',{stopAll:true,carrierBlocked:true},'suppress','stop_all'],
 ['carrier',{carrierBlocked:true,rideConsent:false},'suppress','carrier_block'],
 ['consent',{rideConsent:false,current:{...revisions,plan:2}},'suppress','no_ride_consent'],
 ['OTP',{purpose:'user_otp',userInitiatedOtp:false},'suppress','otp_not_user_initiated'],
 ...(['occurrence','plan','contact','template'] as const).map(k=>[k,{current:{...revisions,[k]:2}},'suppress','stale_revision'] as [string,Partial<OutboundIntent>,SendDecision['effect'],string]),
];
for(const [label,patch,effect,reason] of precedence)test(`${label} wins before malformed expiry`,()=>{denied(decideSend(runtimeExpiry('bad',patch),day,zone),effect,reason);});
test('quiet hold/reopening retains expiry, stale, uncertain and settled ordering',()=>{
 const night=new Date('2026-10-23T02:00:00Z'),opening=new Date('2026-10-23T11:30:00Z');
 for(const quietClass of ['routine','first_assignment'] as const){
   const expiry='2026-10-23T11:30:00Z';const held=decideSend(intent({quietClass,expiresAt:expiry}),night,zone);
   denied(held,'hold','quiet_hours');assert.equal(held.reopenAt,opening.toISOString());assert.equal(held.callAction,quietClass==='first_assignment');
   denied(decideSend(intent({quietClass,expiresAt:expiry}),opening,zone),'expire','expired');
   denied(decideSend(runtimeExpiry('bad',{quietClass}),night,zone),'expire','expired');
   denied(decideSend(intent({quietClass,expiresAt:expiry,current:{...revisions,contact:2}}),opening,zone),'suppress','stale_revision');
   denied(decideSend(runtimeExpiry('bad',{quietClass,priorAttempt:'uncertain'}),opening,zone),'reconcile');
   for(const priorAttempt of ['delivered','mock_accepted'] as const)denied(decideSend(runtimeExpiry('bad',{quietClass,priorAttempt}),opening,zone),'already_settled');
   const released=decideSend(intent({quietClass,expiresAt:'2026-10-23T11:30:00.000001Z'}),opening,zone);assert.equal(released.effect,'mock_submit');assert.equal(released.mock?.label,'mock delivery');
 }
});
