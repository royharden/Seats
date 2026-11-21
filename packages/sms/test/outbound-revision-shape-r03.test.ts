/** what_bug_this_catches: equal malformed/missing revision values must never
 * authorize a send. Pure synthetic decision inputs; no DB/clock observer. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {decideSend,type OutboundIntent,type Revisions,type SendDecision} from '../src/dispatch.ts';
const keys=['occurrence','plan','contact','template'] as const;
const revisions=()=>({occurrence:1,plan:1,contact:1,template:1});
const day=new Date('2026-10-23T16:00:00Z'),night=new Date('2026-10-23T02:00:00Z'),zone='America/New_York';
function intent(patch:Partial<OutboundIntent>={}):OutboundIntent{return {id:'synthetic-revision-review',purpose:'ride',quietClass:'routine',userInitiatedOtp:false,rideConsent:true,stopAll:false,carrierBlocked:false,pinned:revisions(),current:revisions(),expiresAt:null,priorAttempt:'none',...patch};}
function sides(value:unknown,side:string){return {pinned:(side==='current'?revisions():value) as Revisions,current:(side==='pinned'?revisions():value) as Revisions};}
function denied(value:OutboundIntent,effect:SendDecision['effect']='suppress',reason='stale_revision',now=day){const d=decideSend(value,now,zone);assert.equal(d.effect,effect);if(reason)assert.equal(d.reason,reason);assert.equal(d.appSend,false);assert.equal(d.mock,null);}
const malformed:[string,unknown][]=[['undefined',undefined],['null',null],['negative',-1],['fraction',0.5],['unsafe',Number.MAX_SAFE_INTEGER+1],['NaN',NaN],['infinity',Infinity],['negativeInfinity',-Infinity],['string','1'],['true',true],['false',false],['object',{}],['array',[]],['bigint',1n]];
for(const key of keys)for(const [label,value] of malformed)for(const side of ['both','pinned','current'])test(`${key} ${label} ${side} denied neutrally`,()=>{denied(intent(sides({...revisions(),[key]:value},side)));});
for(const key of keys)for(const side of ['both','pinned','current'])test(`${key} missing ${side} denied`,()=>{const missing:Partial<Revisions>=revisions();delete missing[key];denied(intent(sides(missing,side)));});
for(const [label,value] of [['null',null],['undefined',undefined],['empty',{}],['array',[]],['string','bad'],['boolean',true]] as [string,unknown][])for(const side of ['both','pinned','current'])test(`container ${label} ${side} denied without throw`,()=>{denied(intent(sides(value,side)));});
for(const key of keys)for(const [label,value] of [['zero',0],['negativeZero',-0],['one',1],['max',Number.MAX_SAFE_INTEGER]] as const)test(`${key} valid ${label} accepted without coercion`,()=>{const valid={...revisions(),[key]:value};const d=decideSend(intent({pinned:valid,current:{...valid}}),day,zone);assert.equal(d.effect,'mock_submit');assert.equal(d.appSend,true);assert.deepEqual(d.mock,{transport:'mock',label:'mock delivery',outcome:'mock_accepted',bodyLogged:false});});
for(const key of keys)test(`valid unequal ${key} still suppressed`,()=>{denied(intent({current:{...revisions(),[key]:2}}));});
const precedence:[string,Partial<OutboundIntent>,SendDecision['effect'],string][]=[
 ['provider purpose',{purpose:'carrier_opt_out_confirmation'},'provider_owned',''],['provider class',{quietClass:'carrier_opt_out_confirmation'},'provider_owned',''],
 ['uncertain',{priorAttempt:'uncertain'},'reconcile',''],['delivered',{priorAttempt:'delivered'},'already_settled',''],['mock settled',{priorAttempt:'mock_accepted'},'already_settled',''],
 ['STOP',{stopAll:true},'suppress','stop_all'],['carrier',{carrierBlocked:true},'suppress','carrier_block'],['consent',{rideConsent:false},'suppress','no_ride_consent'],['OTP',{purpose:'user_otp',userInitiatedOtp:false},'suppress','otp_not_user_initiated']];
for(const [label,patch,effect,reason] of precedence)test(`${label} precedes missing revision containers and expiry`,()=>{denied(intent({...sides(null,'both'),expiresAt:'bad',...patch}),effect,reason);});
test('malformed revisions precede expiry and quiet; valid expiry and quiet remain',()=>{
 const bad={...revisions(),plan:-1};denied(intent({...sides(bad,'both'),expiresAt:'bad'}));denied(intent({...sides(bad,'both'),expiresAt:day.toISOString()}));denied(intent(sides(bad,'both')),'suppress','stale_revision',night);
 denied(intent({expiresAt:day.toISOString()}),'expire','expired');denied(intent(),'hold','quiet_hours',night);
 const future=decideSend(intent({expiresAt:'2026-10-23T16:00:00.000001Z'}),day,zone);assert.equal(future.effect,'mock_submit');assert.equal(future.mock?.label,'mock delivery');
});
