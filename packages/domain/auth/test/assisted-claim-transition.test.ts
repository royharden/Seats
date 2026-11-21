/** Real private auth/continuation modules with SCRIPTED exact source24 DATA.
 * No PostgreSQL/helper implementation/RLS or actual domain effect acceptance. */
import assert from "node:assert/strict";import test from "node:test";
import {types as nodeTypes} from "node:util";
import type {Tx} from "@seats/db";
import {authorizeCurrentPurpose,recheckCurrentPurpose,type CurrentPurposeGrant} from "../src/current-purpose.ts";
import {ASSISTED_PURPOSE_AUTHORITY_SQL,SCOPED_PURPOSE_CLOCK_SQL} from "../src/scoped-purpose.ts";
import {prepareAssistedClaimTransition,recheckPreparedAssistedClaimTransition,sealPreparedAssistedClaimTransition,
 readPreparedAssistedClaimTransition,completeAssistedClaimTransition,AssistedClaimTransitionUnavailableError,
 ASSISTED_CLAIM_TRANSITION_START_SQL,ASSISTED_CLAIM_ISSUED_METADATA_SQL,ASSISTED_CLAIM_CONSUMED_SQL,
 type AssistedClaimTransitionSelection,type AssistedClaimTransitionScope,type PreparedAssistedClaimTransition} from "../src/assisted-claim-transition.ts";
const id=(n:number)=>`b0000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const tenant=id(1),principal=id(2),user=id(3),session=id(4),comp=id(5),subject=id(6),account=id(7),link=id(8),confirmation=id(9),command=id(10),occupant=id(11),verification=id(12);
const selection:AssistedClaimTransitionSelection={tenantId:tenant,subjectId:subject,accountId:account,linkId:link,confirmationId:confirmation,commandId:command};
const scope:AssistedClaimTransitionScope={tenantId:tenant,purpose:"assisted-command",subjectId:subject,companionshipIds:[comp]};
const effect={kind:"assisted-block-control" as const,sourceDigest:"a".repeat(64)};
function fixture(){
 const state={clock:0,fixedClock:false,lost:false,consumed:false,neutral:true,source:true,sourceRevision:"actual24-source",wml:false,wmlShared:false,
  verification,occupant,duplicate:false,missingFunction:false,metadataOverride:{} as Record<string,unknown>,completionOverride:{} as Record<string,unknown>};
 const log:string[]=[];const stamp=()=>`2026-10-18T03:00:00.${String(state.fixedClock?0:state.clock+=2).padStart(6,"0")}Z`;
 const tx:Tx={async query<T extends Record<string,unknown>>(sql:string,args:readonly unknown[]=[]):Promise<T[]>{
  log.push(sql);let rows:Record<string,unknown>[];
  if(sql.includes("seats_lock_current_authority"))rows=[{locked:true}];
  else if(sql.includes("FROM identity_session"))rows=[{id:args[0],user_id:args[1],expires_at:"2026-10-19T00:00:00.000000Z"}];
  else if(sql.includes("seats_authorize"))rows=[{person_id:principal,tenant_id:tenant,capabilities:["member"]}];
  else if(sql.includes("seats_set_context"))rows=[];
  else if(sql.includes("membership_revision"))rows=[{capabilities:["member"],version:7,membership_revision:"2"}];
  else if(sql.includes("member-session:source-start"))rows=[{observed_at:stamp()}];
  else if(sql.includes("seats_read_member_session_factor")){const at=stamp();rows=[{session_id:session,user_id:user,tenant_id:tenant,principal_id:principal,
   session_kind:(state.wml&&!state.wmlShared)?"individual":"companionship",companionship_id:(state.wml&&!state.wmlShared)?null:comp,factor_generation:(state.wml&&!state.wmlShared)?null:"2",
   verification_id:(state.wml&&!state.wmlShared)?null:state.verification,acting_occupant_id:(state.wml&&!state.wmlShared)?null:state.occupant,credential_version:(state.wml&&!state.wmlShared)?null:"f".repeat(64),
   authority_revision:"b".repeat(64),observed_at:at,valid_until:"2026-10-18T03:01:00.000000Z",
   source_ref:(state.wml&&!state.wmlShared)?"assisted24:member-session:individual:"+principal:"assisted24:member-session:companionship:"+comp,
   checked_at:at,actor_role:"seats_app",login_role:"seats_app",isolation:"read committed"}];}
  else if(sql===SCOPED_PURPOSE_CLOCK_SQL||sql===ASSISTED_CLAIM_TRANSITION_START_SQL)rows=[{observed_at:stamp()}];
  else if(sql===ASSISTED_PURPOSE_AUTHORITY_SQL){const at=stamp(),full=JSON.parse(args[4] as string).action!==undefined;rows=state.source&&!state.lost?[{session_id:session,user_id:user,principal_id:principal,tenant_id:tenant,
   purpose:args[3],scope:JSON.parse(args[4] as string),source_ref:state.wml?"governance25:assignment:actualWML":full?"assisted24:command-factor:"+comp:"assisted24:session-factor:"+comp,
   source_revision:state.sourceRevision,authority_epoch:"actual24-epoch",observed_at:at,valid_until:"2026-10-18T03:01:00.000000Z",
   authority_kind:state.wml?"ward-mission-leader":full?"acting-companionship":"owning-companionship",acting_occupant_id:state.wml?null:state.occupant,
   second_factor_generation:state.wml?null:"2",checked_at:at}]:[];}
  else if(sql===ASSISTED_CLAIM_ISSUED_METADATA_SQL){
   if(state.lost)throw new Error("BUG: protected issued read after authority loss");if(state.missingFunction)throw new Error("missing actual24 source");
   const at=stamp();const row={tenant_id:tenant,subject_id:subject,account_id:account,link_id:link,confirmation_id:confirmation,
    principal_id:principal,session_id:session,user_id:user,subject_revision:3,subject_profile_revision:4,subject_authority_epoch:5,
    authority_kind:state.wml?"ward-mission-leader":"owning-companionship",authority_ref:state.wml?"governance25:assignment:actualWML":"assisted24:session-factor:"+comp,
    acting_occupant_id:state.wml?null:occupant,verification_id:state.wml?null:verification,factor_generation:state.wml?null:"2",
    issued_at:"2026-10-18T02:59:59.000001Z",expires_at:"2026-10-18T03:01:00.000000Z",original_transaction_id:"5001",
    observed_at:at,valid_until:"2026-10-18T03:01:00.000000Z",checked_at:at,...state.metadataOverride};rows=state.wmlShared&&(state.verification!==verification||state.occupant!==occupant)?[]:[row];if(state.duplicate)rows.push({...row});
  }else if(sql===ASSISTED_CLAIM_CONSUMED_SQL){rows=[{current:state.consumed&&state.neutral&&state.verification===verification&&state.occupant===occupant,
   original_transaction_id:"5001",checked_at:stamp(),actor_role:"seats_app",login_role:"seats_app",isolation:"read committed",...state.completionOverride}];}
  else throw new Error("unexpected scripted source SQL "+sql);
  return rows as T[];
 }};
 const identity={userId:user,sessionId:session};
 async function grant(selected:AssistedClaimTransitionScope=scope){const result=await authorizeCurrentPurpose(tx,identity,selected);assert.ok(result.ok);return result.grant;}
 async function prepare(){return prepareAssistedClaimTransition(tx,{grant:await grant(),identity,scope,selection});}
 return{state,tx,log,identity,grant,prepare};
}

test("native claim capability captures genuine issued proof before loss and completes only neutral exact sameTx proof",async()=>{
 // what_bug_this_catches: old current grant or caller boolean becomes protected postclaim authority.
 const f=fixture(),grant=await f.grant(),cap=await prepareAssistedClaimTransition(f.tx,{grant,identity:f.identity,scope,selection});
 assert.ok(await recheckPreparedAssistedClaimTransition(f.tx,cap,selection));
 assert.equal(readPreparedAssistedClaimTransition(f.tx,cap,selection,effect),null);
 await sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect,{kind:"request-person-control",sourceDigest:"b".repeat(64)}]);
 const before=f.log.length,readback=readPreparedAssistedClaimTransition(f.tx,cap,selection,effect);assert.ok(readback);
 assert.equal(f.log.length,before);assert.equal(readback.originalTransactionId,"5001");assert.equal(Object.hasOwn(readback,"grant"),false);assert.ok(Object.isFrozen(readback));
 f.state.lost=true;f.state.consumed=true;
 const loss=f.log.length;assert.ok(readPreparedAssistedClaimTransition(f.tx,cap,selection,effect));
 await completeAssistedClaimTransition(f.tx,cap,selection);
 assert.deepEqual(f.log.slice(loss),[ASSISTED_CLAIM_CONSUMED_SQL]);
 assert.equal(readPreparedAssistedClaimTransition(f.tx,cap,selection,effect),null);
 await assert.rejects(completeAssistedClaimTransition(f.tx,cap,selection),AssistedClaimTransitionUnavailableError);
});

test("recovered claim metadata and neutral completion ignore function-owned invocation hooks",async()=>{
 // what_bug_this_catches: a richer claim continuation restores query.call and executes attacker-owned hooks for issued/consumed metadata.
 const f=fixture(),grant=await f.grant();let hooks=0;
 Object.defineProperty(f.tx.query,"call",{configurable:true,value:()=>{hooks++;throw Error("owned call");}});
 const cap=await prepareAssistedClaimTransition(f.tx,{grant,identity:f.identity,scope,selection});
 await sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]);
 f.state.lost=true;f.state.consumed=true;
 await completeAssistedClaimTransition(f.tx,cap,selection);assert.equal(hooks,0);
});

test("real WML source with no flat superleader can prepare exact claim transition",async()=>{
 // what_bug_this_catches: actual effective WML confirmation is substituted by broad membership capability.
 const f=fixture();f.state.wml=true;const grant=await f.grant();
 const cap=await prepareAssistedClaimTransition(f.tx,{grant,identity:f.identity,scope,selection});
 assert.ok(await recheckPreparedAssistedClaimTransition(f.tx,cap,selection));
});

test("prepared transition denies copied grants/caps foreignTx changed selectors and late query substitution",async()=>{
 // what_bug_this_catches: JSON/copy or another command/person/transaction borrows a private prepared transition.
 const f=fixture(),grant=await f.grant();
 await assert.rejects(prepareAssistedClaimTransition(f.tx,{grant:{...grant},identity:f.identity,scope,selection}),AssistedClaimTransitionUnavailableError);
 const cap=await prepareAssistedClaimTransition(f.tx,{grant,identity:f.identity,scope,selection});
 for(const invalid of [{...cap},JSON.parse(JSON.stringify(cap))] as PreparedAssistedClaimTransition[])
  assert.equal(await recheckPreparedAssistedClaimTransition(f.tx,invalid,selection),false);
 assert.equal(await recheckPreparedAssistedClaimTransition({query:f.tx.query},cap,selection),false);
 for(const key of ["subjectId","accountId","linkId","confirmationId","commandId"] as const)
  assert.equal(await recheckPreparedAssistedClaimTransition(f.tx,cap,{...selection,[key]:id(99)}),false);
 await sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]);
 assert.equal(readPreparedAssistedClaimTransition(f.tx,cap,selection,{...effect,sourceDigest:"c".repeat(64)}),null);
 const before=f.log.length;f.tx.query=async()=>[];assert.equal(readPreparedAssistedClaimTransition(f.tx,cap,selection,effect),null);
 await assert.rejects(completeAssistedClaimTransition(f.tx,cap,selection),AssistedClaimTransitionUnavailableError);assert.equal(f.log.length,before);
});

for(const [name,override] of Object.entries({subject:{subject_id:id(99)},account:{account_id:id(99)},session:{session_id:id(99)},principal:{principal_id:id(99)},
 verification:{verification_id:id(99)},kind:{authority_kind:"super-leader"},ref:{authority_ref:"member"},xid:{original_transaction_id:null},
 expiry:{valid_until:"2026-10-18T03:00:00.000001Z"},version:{subject_revision:0},extra:{allow:true}}))
 test(`claim source rejects ${name} DATA`,async()=>{
 // what_bug_this_catches: foreign, stale or caller-shaped metadata substitutes for the actual issued24 marker.
 const f=fixture();f.state.metadataOverride=override;
 await assert.rejects(f.prepare(),AssistedClaimTransitionUnavailableError);
});

test("missing duplicate and revoked sources fail unavailable without a fake empty success",async()=>{
 // what_bug_this_catches: absent fixed source or real original authority becomes an empty successful continuation.
 for(const flags of [{duplicate:true},{missingFunction:true}]){const f=fixture();Object.assign(f.state,flags);await assert.rejects(f.prepare(),AssistedClaimTransitionUnavailableError);}
 const f=fixture(),cap=await f.prepare();f.state.source=false;
 assert.equal(await recheckPreparedAssistedClaimTransition(f.tx,cap,selection),false);
 await assert.rejects(sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]),AssistedClaimTransitionUnavailableError);
});

for(const override of [{current:false},{original_transaction_id:"5002"},{actor_role:"seats_worker"},{login_role:"owner"},{isolation:"repeatable read"},
 {checked_at:"2026-10-18T03:01:00.000000Z"},{callerPermission:true}])test(`neutral completion refuses ${JSON.stringify(override)}`,async()=>{
 // what_bug_this_catches: consumed proof from another transaction/role/session or expired source is used after authority loss.
 const f=fixture(),cap=await f.prepare();await sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]);
 f.state.lost=true;f.state.consumed=true;f.state.completionOverride=override;
 await assert.rejects(completeAssistedClaimTransition(f.tx,cap,selection),AssistedClaimTransitionUnavailableError);
 assert.equal(readPreparedAssistedClaimTransition(f.tx,cap,selection,effect),null,"completion attempt consumes the exact private capability");
});

test("same-session different selected human cannot finish prior issued claim",async()=>{
 // what_bug_this_catches: fresh same-generation verification of another human reuses the original confirmation.
 const f=fixture(),cap=await f.prepare();await sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]);
 f.state.lost=true;f.state.consumed=true;f.state.verification=id(99);
 await assert.rejects(completeAssistedClaimTransition(f.tx,cap,selection),AssistedClaimTransitionUnavailableError);
});

test("effect seal is closed single-use constraints and never accepts arbitrary effect permissions",async()=>{
 // what_bug_this_catches: open callback or generic allow/extra selectors widens the frozen postloss mutation constraints.
 const f=fixture(),cap=await f.prepare();
 for(const value of [[],[effect,effect],[{...effect,allow:true}],[{kind:"all-business",sourceDigest:"a".repeat(64)}],Array(1)])
  await assert.rejects(sealPreparedAssistedClaimTransition(f.tx,cap,selection,value as readonly typeof effect[]),AssistedClaimTransitionUnavailableError);
 await sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]);
 await assert.rejects(sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]),AssistedClaimTransitionUnavailableError);
});


test("concurrent native seals cannot replace a frozen effect digest after their awaited source rechecks",async()=>{
 // what_bug_this_catches: two callers both pass unsealed check, then last resumed await replaces the first frozen mutation digest.
 const f=fixture();f.state.fixedClock=true;const cap=await f.prepare(),other={...effect,sourceDigest:"c".repeat(64)};
 const results=await Promise.allSettled([sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]),
  sealPreparedAssistedClaimTransition(f.tx,cap,selection,[other])]);
 assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
 assert.equal(results.filter(x=>x.status==="rejected").length,1);
 const first=readPreparedAssistedClaimTransition(f.tx,cap,selection,effect),second=readPreparedAssistedClaimTransition(f.tx,cap,selection,other);
 assert.equal(Number(!!first)+Number(!!second),1);
});


test("fixed issued-member proof rejects a different current human even though WML role fields are NULL",async()=>{
 // what_bug_this_catches: NULL WML issued-human tuple plus a different current shared human qualifies postloss neutral claim proof.
 const f=fixture();f.state.wml=true;f.state.wmlShared=true;f.state.verification=id(99);
 await assert.rejects(f.prepare(),AssistedClaimTransitionUnavailableError);
});


test("native claim continuation accepts genuine exact full CLAIM scope without caller owner IDs",async()=>{
 // what_bug_this_catches: new route-known claim scope falls back to fake legacy companionship IDs to issue a transition.
 const f=fixture(),full:AssistedClaimTransitionScope={tenantId:tenant,purpose:"assisted-command",action:"claim",subjectId:subject,
  commandId:command,expectedVersion:3,confirmationId:confirmation};
 const grant=await f.grant(full),cap=await prepareAssistedClaimTransition(f.tx,{grant,identity:f.identity,scope:full,selection});
 assert.ok(await recheckPreparedAssistedClaimTransition(f.tx,cap,selection));
 await sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]);
 f.state.lost=true;f.state.consumed=true;await completeAssistedClaimTransition(f.tx,cap,selection);
 const h=fixture(),other={...full,commandId:id(99)},badGrant=await h.grant(other);
 await assert.rejects(prepareAssistedClaimTransition(h.tx,{grant:badGrant,identity:h.identity,scope:other,selection}),AssistedClaimTransitionUnavailableError);
});


test("shared WML claim uses actual issued member basis independently from role-kind NULL fields",async()=>{
 // what_bug_this_catches: a role-kind NULL tuple imposes a blanket individual policy or forgets the original selected human.
 const f=fixture();f.state.wml=true;f.state.wmlShared=true;const cap=await f.prepare();
 await sealPreparedAssistedClaimTransition(f.tx,cap,selection,[effect]);f.state.lost=true;f.state.consumed=true;
 const before=f.log.length;await completeAssistedClaimTransition(f.tx,cap,selection);assert.deepEqual(f.log.slice(before),[ASSISTED_CLAIM_CONSUMED_SQL]);
});

test("claim preparation rejects outer proxy after the exported detector is replaced",async()=>{
 // what_bug_this_catches: restored private claim boundary dynamically trusts a mutable proxy detector and executes caller traps.
 const f=fixture(),grant=await f.grant(),original=nodeTypes.isProxy;let traps=0;
 const input=new Proxy({grant,identity:f.identity,scope,selection},{ownKeys(target){traps++;return Reflect.ownKeys(target);},getOwnPropertyDescriptor(target,key){traps++;return Reflect.getOwnPropertyDescriptor(target,key);}});
 const before=f.log.length;
 try{nodeTypes.isProxy=()=>false;
  await assert.rejects(prepareAssistedClaimTransition(f.tx,input),AssistedClaimTransitionUnavailableError);
  assert.equal(traps,0);assert.equal(f.log.length,before);
 }finally{nodeTypes.isProxy=original;}
});

test("confirmed claim runs the protected merge only with confirmed account and current factor", async () => {
 const {transferConfirmedAssistedClaim} = await import("../src/assisted-claim-transition.ts");
 const commandScope = {tenantId:tenant, purpose:"assisted-command", action:"claim", subjectId:subject,
  commandId:command, expectedVersion:3, confirmationId:confirmation} as const;
 for (const mode of ["confirmed","recycled","failed-factor","same-human","missing-marker","unconsumed"] as const) {
  const f = fixture();
  const steps: string[] = [];
  if (mode === "failed-factor") f.state.metadataOverride = {verification_id:id(99)};
  const attempt = transferConfirmedAssistedClaim(f.tx, f.identity, commandScope, {
   async resolveConfirmed(tx, identity, current) {
    assert.equal(tx,f.tx); assert.deepEqual(identity,f.identity); assert.deepEqual(current,commandScope);
    steps.push("resolve");
    return mode === "recycled" ? null : {accountId:account,linkId:link,claimantUserId:mode === "same-human" ? user : id(81),claimantSessionId:id(82),confirmationId:confirmation};
   },
   async capture(tx, _cap, target) {
    assert.equal(tx,f.tx); assert.deepEqual(target,selection); steps.push("capture"); return mode === "missing-marker" ? [effect] : [effect,{kind:"request-person-control",sourceDigest:"b".repeat(64)}];
   },
   async merge(tx, cap, target) {
    assert.ok(readPreparedAssistedClaimTransition(tx,cap,target,effect));
    steps.push("merge"); f.state.lost=true; f.state.consumed=mode === "confirmed";
   },
  });
  if (mode === "confirmed") await attempt;
  else await assert.rejects(attempt,AssistedClaimTransitionUnavailableError);
  assert.deepEqual(steps, mode === "confirmed" || mode === "unconsumed" ? ["resolve","capture","merge"] : mode === "missing-marker" ? ["resolve","capture"] : ["resolve"]);
 }
});

test("claimant intake and steward finalization use separate sessions and commit before HTTP success", async () => {
 const {registerAssistedClaimRoute} = await import("../../../../apps/api/src/routes/auth/assisted-claim.ts");
 type Handler = (request: unknown, reply: unknown) => Promise<unknown>;
 for (const mode of ["claimant","recycled","finalize","lost-factor","missing-marker","postmerge-denial","commit-lost"] as const) {
  const f = fixture(), events:string[] = [], handlers=new Map<string,Handler>();
  const isClaimant = mode==="claimant" || mode==="recycled";
  const actor = isClaimant ? {userId:id(81),sessionId:id(82)} : f.identity;
  const storeRow = {account_id:account,link_id:link,confirmation_id:confirmation,claimant_user_id:id(81),claimant_session_id:id(82)};
  let committedHistory=0, stagedHistory=0;
  const client = {
   async query(sql:string, args:unknown[]) {
    if (sql==="BEGIN" || sql==="COMMIT" || sql==="ROLLBACK") {
     events.push(sql);
     if (sql==="COMMIT" && mode==="commit-lost") throw new Error("lost commit acknowledgment");
     if (sql==="COMMIT") committedHistory=stagedHistory;
     if (sql==="ROLLBACK") stagedHistory=0;
     return {rows:[]};
    }
    if (sql.includes("seats_request_assisted_claim(")) {
     assert.deepEqual(args,[actor.sessionId,actor.userId,"Jane", mode==="recycled"?"wrong address":"10 Oak"]);
     events.push("private request"); return {rows:[]};
    }
    if (sql.includes("seats_resolve_confirmed_assisted_claim(")) {
     assert.deepEqual(args,[session,user,tenant,subject,confirmation,command,3]); return {rows:[storeRow]};
    }
    if (sql.includes("seats_capture_assisted_claim_markers(")) {
     const rows=[{kind:effect.kind,source_digest:effect.sourceDigest},{kind:"request-person-control",source_digest:"b".repeat(64)}];
     return {rows:mode==="missing-marker"?rows.slice(0,1):rows};
    }
    if (sql.includes("seats_merge_confirmed_assisted_claim(")) {
     const proofs=JSON.parse(String(args[0]));
     assert.deepEqual(proofs.map((p:{effect:{kind:string}})=>p.effect.kind),["assisted-block-control","request-person-control"]);
     events.push("merge"); stagedHistory++; f.state.lost=true; f.state.consumed=mode!=="postmerge-denial";
     return {rows:[{applied:true}]};
    }
    return {rows:await f.tx.query(sql,args)};
   },
   release(){events.push("release");},
  };
  if(mode==="lost-factor") f.state.metadataOverride={verification_id:id(99)};
  registerAssistedClaimRoute({post(path:string,handler:Handler){handlers.set(path,handler);}} as never,
    {connect:async()=>client} as never);
  const path=isClaimant?"/v1/assisted/claims/request":"/v1/assisted/claims/steward-finalize";
  const request={headers:isClaimant?{}:{"x-seats-ward":tenant},server:{seatsAuth:{
   session:async()=>actor,csrfAllows:()=>true,currentSession:async()=>actor,
  }},body:isClaimant?{name:"Jane",address:mode==="recycled"?"wrong address":"10 Oak"}:
    {subjectId:subject,confirmationId:confirmation,commandId:command,expectedVersion:3}};
  let code=0,payload:unknown;
  const reply={header(){return this},code(n:number){code=n;return this},send(v?:unknown){events.push("send");payload=v;return this}};
  const response=handlers.get(path)!(request,reply);
  if(mode==="commit-lost"){await assert.rejects(response,/uncertain/i);assert.equal(code,0);continue;}
  await response;
  if(isClaimant){assert.equal(code,202);assert.deepEqual(payload,{status:"received"});assert.deepEqual(events,["BEGIN","private request","COMMIT","release","send"]);}
  else if(mode==="finalize"){assert.equal(code,204);assert.equal(committedHistory,1);assert.deepEqual(events,["BEGIN","merge","COMMIT","release","send"]);}
  else {assert.equal(code,403);assert.deepEqual(payload,{family:"forbidden"});assert.equal(committedHistory,0);assert.equal(stagedHistory,0);
   assert.deepEqual(events.slice(-3),["ROLLBACK","release","send"]);}
 }
});
