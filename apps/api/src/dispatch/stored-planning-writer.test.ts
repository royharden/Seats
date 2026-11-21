/** Scripted original-Tx protocol tests, not PostgreSQL privilege, concurrency,
 * persistence or rollback evidence. Values below are fictional unit choices;
 * they are never installed or used as production policy defaults. */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {provisionStoredPlanningContext,StoredPlanningProvisioningError,
  STORED_PLANNING_WRITER_IDENTITY_SQL as IDENTITY,STORED_PLANNING_WRITER_AUTHORITY_SQL as AUTHORITY,
  STORED_PLANNING_WRITER_OCCURRENCE_SQL as OCCURRENCE,STORED_PLANNING_WRITER_INPUT_SQL as INPUT,
  STORED_PLANNING_WRITER_POLICY_SQL as POLICY,STORED_PLANNING_WRITER_CONTEXT_SQL as CONTEXT,
  STORED_PLANNING_WRITER_MATRIX_SQL as MATRIX,STORED_PLANNING_WRITER_INSERT_SQL as INSERT,
  STORED_PLANNING_WRITER_UPDATE_SQL as UPDATE,STORED_PLANNING_WRITER_ADVANCE_SQL as ADVANCE,
  type StoredPlanningProvisioningInput,type StoredPlanningWriterQualification} from "./stored-planning-writer.ts";
import {recordedMatrixDigest,planningConfigRevision} from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import {POLICY_V2,policyDigest} from "../../../../packages/policy/src/version.ts";
import type {PublicationTx} from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import type {PlanWrite} from "../../../../packages/domain/dispatch/src/sunday-publication.ts";
import {createSqlPublicationTimingPolicy,PUBLICATION_TIMING_POLICY_SQL,PUBLICATION_TIMING_POLICY_CLOCK_SQL} from "./publication-timing-policy.ts";

type Row=Record<string,unknown>;
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const matrix=(revision:string)=>({matrixRevision:revision,venuePlaceId:"unit venue",venuePlaceRevision:2,matrixProfile:"drive",
  matrixProvenance:"synthetic_external_estimate" as const,matrixEntries:[{
    from:{placeId:"unit origin",revision:1},to:{placeId:"unit venue",revision:2},profile:"drive",departureBucket:"2026-10-18T14",
    result:{provider:"geoapify" as const,profile:"drive",product_version:"fictional unit product",coordinate_revision:1,departure_bucket:"2026-10-18T14",
      generated_at:"2026-10-15T10:00:00.000Z",freshness_expires_at:"2026-10-20T10:00:00.000Z",
      storage_policy_id:"unit only",persistence_allowed:true,attribution:"Fictional estimate",result:{seconds:600,measured:false}}}]});
function setup(existing=false){
  const tenant=id(1),occurrence=id(2),actor=id(3),acceptedBy=id(4),source=matrix("unit matrix new"),old=matrix("unit matrix old");
  const qualification:StoredPlanningWriterQualification={operationAuthorityRef:"fictional operation authorization",loginRole:"unit_existing_owner",
    database:"unit_scratch_planning",databaseOid:"16389",systemIdentifier:"7697015834803978278",serverAddress:"172.20.0.2",serverPort:5432,
    backendPid:83,transactionId:"947"};
  const packet:StoredPlanningProvisioningInput={tenantId:tenant,occurrenceId:occurrence,actorId:actor,expectedOccurrenceRevision:2,expectedInputVersion:7,
    expectedContext:existing?{sourceInputVersion:1,configRevision:"unit config old",configAuthorityRef:"unit old authority",
      policyDigest:policyDigest(POLICY_V2),matrixRevision:old.matrixRevision,matrixDigest:recordedMatrixDigest(old),
      effectiveConfigRevision:planningConfigRevision("unit config old",old),timingPolicyRevision:null}:null,
    sourceInputVersion:8,configRevision:"unit config new",configAuthorityRef:"unit config authority",
    policy:{digest:policyDigest(POLICY_V2),acceptedBy,acceptedAt:"2026-10-15T11:00:00.000Z",authorityRef:"unit stored acceptance"},
    held:false,eventPublishBefore:null,detourThresholdMinutes:17,maxPartiesPerRoute:3,enumerationBudget:12,computeBudgetMs:110,seed:9,
    matrix:{...source,sourceAuthorityRef:"unit matrix authority",digest:recordedMatrixDigest(source)},
    effectiveConfigRevision:planningConfigRevision("unit config new",source),
    timing:{revision:"unit timing 6",sourceRef:"unit timing source",authorityRef:"unit timing authority",qualification:"synthetic-fixture",
      readyBeforeMs:61001,readyAfterMs:62002,validityGraceMs:63003,effectiveFrom:"2026-10-15T00:00:00.000Z",effectiveTo:"2026-10-20T00:00:00.000Z"}};
  const identity:Row={database:qualification.database,database_oid:qualification.databaseOid,system_identifier:qualification.systemIdentifier,
    server_address:qualification.serverAddress,server_port:qualification.serverPort,backend_pid:qualification.backendPid,transaction_id:qualification.transactionId,
    login_role:qualification.loginRole,actor_role:qualification.loginRole,superuser:true,can_login:true,isolation:"read committed",read_only:"off",
    context_tenant:tenant,context_actor:actor,policy_select:true,matrix_write:true,context_write:true,occurrence_write:true,database_now:"2026-10-15T12:00:00.000Z"};
  const occurrenceRow:Row={tenant_id:tenant,occurrence_id:occurrence,revision:2,input_version:7,status:"scheduled",kind:"sunday"};
  const acceptance:Row={tenant_id:tenant,policy_digest:packet.policy.digest,policy_content:structuredClone(POLICY_V2),accepted_by:acceptedBy,
    accepted_at:packet.policy.acceptedAt,acceptance_authority_ref:packet.policy.authorityRef,exact_milliseconds:true};
  const context:Row={source_input_version:1,config_revision:"unit config old",config_authority_ref:"unit old authority",policy_digest:packet.policy.digest,
    matrix_revision:old.matrixRevision,matrix_digest:recordedMatrixDigest(old),source_authority_ref:"unit old matrix authority",
    venue_place_id:old.venuePlaceId,venue_place_revision:old.venuePlaceRevision,matrix_profile:old.matrixProfile,matrix_entries:old.matrixEntries,
    matrix_provenance:old.matrixProvenance,timing_policy_revision:null};
  const calls:{sql:string;args:readonly unknown[]}[]=[],writes:string[]=[];
  let before=(_sql:string,_n:number)=>{},failAt="",missingPolicy=false,contextExists=existing,matrixConflict=false,contextConflict=false,advanceConflict=false;
  const tx:PublicationTx={async query<T extends Row>(sql:string,args:readonly unknown[]=[]):Promise<T[]>{
    assert.equal(this,tx,"every query retains the bound original Tx receiver");
    calls.push({sql,args:structuredClone(args)});before(sql,calls.filter(c=>c.sql===sql).length);
    if(sql===failAt)throw Error("injected transport failure");
    let rows:Row[];
    if(sql===IDENTITY)rows=[identity];
    else if(sql===AUTHORITY)rows=[{locked:true}];
    else if(sql===OCCURRENCE){assert.deepEqual(args,[tenant,occurrence]);rows=[occurrenceRow];}
    else if(sql===INPUT){assert.deepEqual(args,[tenant,occurrence]);rows=[{locked:true}];}
    else if(sql===POLICY){assert.deepEqual(args,[tenant,packet.policy.digest]);rows=missingPolicy?[]:[acceptance];}
    else if(sql===CONTEXT)rows=contextExists?[context]:[];
    else if(sql===MATRIX){writes.push(sql);rows=matrixConflict?[]:[{matrix_revision:"unit matrix new"}];}
    else if(sql===INSERT || sql===UPDATE){writes.push(sql);rows=contextConflict?[]:[{occurrence_id:occurrence}];}
    else {assert.equal(sql,ADVANCE);writes.push(sql);rows=advanceConflict?[]:[{input_version:8}];}
    return structuredClone(rows) as T[];
  }};
  return {tx,qualification,packet,identity,occurrenceRow,acceptance,context,calls,writes,
    set before(fn:typeof before){before=fn;},set failAt(sql:string){failAt=sql;},set missingPolicy(v:boolean){missingPolicy=v;},
    set contextExists(v:boolean){contextExists=v;},set matrixConflict(v:boolean){matrixConflict=v;},set contextConflict(v:boolean){contextConflict=v;},
    set advanceConflict(v:boolean){advanceConflict=v;}};
}
const provision=(h:ReturnType<typeof setup>)=>provisionStoredPlanningContext(h.tx,h.qualification,h.packet);
const writeSql=[MATRIX,INSERT,UPDATE,ADVANCE];

test("new explicit context inserts immutable matrix then context and advances the same original Tx input",async()=>{
  const h=setup(),result=await provision(h);
  assert.deepEqual(h.writes,[MATRIX,INSERT,ADVANCE]);assert.equal(result.inputVersion,8);assert.equal(result.sourceInputVersion,8);
  assert.equal(result.matrixDigest,recordedMatrixDigest(h.packet.matrix));assert.equal(result.effectiveConfigRevision,planningConfigRevision(h.packet.configRevision,h.packet.matrix));
  assert.notEqual(result.effectiveConfigRevision,h.packet.configRevision);assert.ok(Object.isFrozen(result));
  const order=[AUTHORITY,OCCURRENCE,INPUT,POLICY,CONTEXT,MATRIX,INSERT,ADVANCE].map(sql=>h.calls.findIndex(call=>call.sql===sql));
  assert.ok(order.every((value,i)=>value>=0 && (i===0 || value>order[i-1]!)));
  assert.equal(h.calls[0]!.sql,IDENTITY);assert.equal(h.calls.at(-1)!.sql,IDENTITY);
  assert.match(AUTHORITY,/'seats-current-authority-v1'/);assert.match(INPUT,/'seats:occ-input:'/);
  assert.doesNotMatch(h.calls.map(c=>c.sql).join("\n"),/\b(?:BEGIN|COMMIT|ROLLBACK|GRANT|CREATE ROLE|SET ROLE)\b/);
});

test("existing context CAS compares old provenance independently of a newer aggregate input",async()=>{
  const h=setup(true),result=await provision(h);assert.equal(result.inputVersion,8);assert.deepEqual(h.writes,[MATRIX,UPDATE,ADVANCE]);
  assert.deepEqual(h.calls.find(c=>c.sql===UPDATE)!.args.slice(23),[1,"unit config old","unit old authority",policyDigest(POLICY_V2),"unit matrix old",null]);
  assert.deepEqual(h.calls.find(c=>c.sql===ADVANCE)!.args,[id(1),id(2),2,7]);
});

// what_bug_this_catches: partially supplied policy values were defaulted, dropped,
// reordered or cast through float, losing the exact nine-field SQL18 DATA tuple.
test("SQL18 tuple is explicit and every chosen field reaches canonical context exactly",async()=>{
  const h=setup();await provision(h);const args=h.calls.find(c=>c.sql===INSERT)!.args;
  assert.deepEqual(args.slice(14),["unit timing 6","unit timing source","unit timing authority","synthetic-fixture","61001","62002","63003",
    "2026-10-15T00:00:00.000Z","2026-10-20T00:00:00.000Z"]);
  for(const name of ["timing_policy_revision","timing_policy_source_ref","timing_policy_authority_ref","timing_policy_qualification",
    "timing_ready_before_ms","timing_ready_after_ms","timing_validity_grace_ms","timing_effective_from","timing_effective_to"]){
    assert.ok(INSERT.includes(name));assert.ok(UPDATE.includes(name));}
  assert.match(MATRIX,/ON CONFLICT\(tenant_id,matrix_revision\) DO NOTHING/);
  assert.doesNotMatch(MATRIX,/DO UPDATE|DELETE/);assert.match(UPDATE,/timing_policy_revision IS NOT DISTINCT FROM \$29/);
});

test("all missing timing fields and unsafe/foreign values refuse before even the identity query",async()=>{
  const fields=Object.keys(setup().packet.timing);
  for(const field of fields){const h=setup();delete (h.packet.timing as unknown as Row)[field];await assert.rejects(provision(h));assert.equal(h.calls.length,0,field);}
  for(const defect of [{readyBeforeMs:-1},{readyAfterMs:0,readyBeforeMs:0},{readyBeforeMs:Number.MAX_SAFE_INTEGER,readyAfterMs:1},
    {validityGraceMs:1.5},{qualification:"accepted-configuration"},{authorityRef:" "},{effectiveFrom:"infinity"},
    {effectiveTo:"2026-10-15T00:00:00.000Z"},{effectiveFrom:"2026-10-15T00:00:00.000001Z"}]){
    const h=setup();Object.assign(h.packet.timing,defect);await assert.rejects(provision(h));assert.equal(h.calls.length,0);}
});

test("missing packet qualification, identity, source epoch or canonical digest cannot acquire privilege",async()=>{
  for(const defect of [{operationAuthorityRef:""},{loginRole:"seats_app"},{loginRole:"seats_worker"},{systemIdentifier:""},{transactionId:""},
    {databaseOid:""},{backendPid:0},{serverAddress:""}]){const h=setup();Object.assign(h.qualification,defect);
    await assert.rejects(provision(h));assert.equal(h.calls.length,0);}
  for(const defect of [{sourceInputVersion:7},{sourceInputVersion:9},{configAuthorityRef:""},{effectiveConfigRevision:"a".repeat(64)},
    {actorId:id(0).replace("4000","0000")}]){const h=setup();Object.assign(h.packet,defect);await assert.rejects(provision(h));assert.equal(h.writes.length,0);}
  for(const defect of [{sourceAuthorityRef:""},{digest:"f".repeat(64)},{matrixEntries:[]},{matrixProvenance:"provider_record"}]){
    const h=setup();Object.assign(h.packet.matrix,defect);await assert.rejects(provision(h));assert.equal(h.calls.length,0);}
});

// what_bug_this_catches: an asserted owner/qualification flag, copied target,
// autocommit probe or SET ROLE made a member/public pool a provisioning writer.
for(const [field,value] of [["superuser",false],["can_login",false],["login_role","seats_app"],["actor_role","foreign_owner"],
  ["database","foreign"],["database_oid","8"],["system_identifier","9"],["server_address","172.20.0.3"],["server_port",5433],
  ["backend_pid",84],["transaction_id","948"],["isolation","repeatable read"],["read_only","on"],
  ["context_tenant",id(90)],["context_actor",id(91)],["policy_select",false],["matrix_write",false],["context_write",false],["occurrence_write",false]] as const){
  test(`actual Tx privilege/identity refuses ${field}`,async()=>{const h=setup();h.identity[field]=value;
    await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.equal(h.writes.length,0);assert.equal(h.calls.length,1);});
}

test("stored policy acceptance must already exist with exact identity and content",async()=>{
  const absent=setup();absent.missingPolicy=true;await assert.rejects(provision(absent));assert.equal(absent.writes.length,0);
  for(const [field,value] of [["tenant_id",id(80)],["policy_digest","a".repeat(64)],["policy_content",{}],["accepted_by",id(81)],
    ["accepted_at","2026-10-15T11:00:00.001Z"],["acceptance_authority_ref","other"],["exact_milliseconds",false]] as const){
    const h=setup();h.acceptance[field]=value;await assert.rejects(provision(h));assert.equal(h.writes.length,0);}
  assert.doesNotMatch(POLICY,/INSERT|UPDATE|DELETE/);assert.match(POLICY,/FOR SHARE/);
});

test("stale occurrence/input/config/matrix/current policy epochs fail before writes",async()=>{
  for(const [field,value] of [["tenant_id",id(90)],["occurrence_id",id(91)],["revision",3],["input_version",8],["status","cancelled"]] as const){
    const h=setup();h.occurrenceRow[field]=value;await assert.rejects(provision(h));assert.equal(h.writes.length,0);}
  for(const [field,value] of [["source_input_version",2],["config_revision","foreign"],["config_authority_ref","foreign"],
    ["matrix_revision","foreign"],["matrix_digest","a".repeat(64)],["policy_digest","a".repeat(64)],["timing_policy_revision","foreign"]] as const){
    const h=setup(true);h.context[field]=value;await assert.rejects(provision(h));assert.equal(h.writes.length,0);}
  const existing=setup();existing.contextExists=true;await assert.rejects(provision(existing));assert.equal(existing.writes.length,0);
  const absent=setup(true);absent.contextExists=false;await assert.rejects(provision(absent));assert.equal(absent.writes.length,0);
  const mutatedBytes=setup(true);(mutatedBytes.context.matrix_entries as {result:{result:{seconds:number}}}[])[0]!.result.result.seconds++;
  await assert.rejects(provision(mutatedBytes));assert.equal(mutatedBytes.writes.length,0);
});

test("ordinary demand edits cannot repin an unchanged source/config edition",async()=>{
  for(const field of ["configRevision","matrixRevision"] as const){const h=setup(true);
    if(field==="configRevision")Object.assign(h.packet,{configRevision:h.packet.expectedContext!.configRevision,
      effectiveConfigRevision:planningConfigRevision(h.packet.expectedContext!.configRevision,h.packet.matrix)});
    else {Object.assign(h.packet.matrix,{matrixRevision:h.packet.expectedContext!.matrixRevision});
      Object.assign(h.packet.matrix,{digest:recordedMatrixDigest(h.packet.matrix)});Object.assign(h.packet,{effectiveConfigRevision:planningConfigRevision(h.packet.configRevision,h.packet.matrix)});}
    await assert.rejects(provision(h));assert.equal(h.calls.length,0);}
});

test("one-off event requires its separately selected explicit publication deadline",async()=>{
  const absent=setup();absent.occurrenceRow.kind="one_off";await assert.rejects(provision(absent));assert.equal(absent.writes.length,0);
  const explicit=setup();explicit.occurrenceRow.kind="one_off";Object.assign(explicit.packet,{eventPublishBefore:"2026-10-18T12:30:00.000Z"});
  await provision(explicit);assert.equal(explicit.calls.find(c=>c.sql===INSERT)!.args[7],explicit.packet.eventPublishBefore);
});

// what_bug_this_catches: retaining nested DTO references or reading tx.query
// after an await retargeted provenance/transport in the middle of provisioning.
test("caller nested mutation during identity await cannot replace original query or captured bytes",async()=>{
  const h=setup();let replacements=0;
  h.before=(sql,n)=>{if(sql===IDENTITY && n===1){
    h.tx.query=async()=>{replacements++;throw Error("replacement query");};
    Object.assign(h.qualification,{database:"foreign",transactionId:"999"});Object.assign(h.packet,{tenantId:id(99),sourceInputVersion:99});
    Object.assign(h.packet.policy,{authorityRef:"foreign"});Object.assign(h.packet.timing,{readyBeforeMs:999,sourceRef:"foreign"});
    Object.assign(h.packet.matrix.matrixEntries[0]!.result.result,{seconds:999});
  }};
  const result=await provision(h);assert.equal(replacements,0);assert.equal(result.tenantId,id(1));assert.equal(result.inputVersion,8);
  assert.equal(h.calls.find(c=>c.sql===INSERT)!.args[18],"61001");assert.equal(h.calls.find(c=>c.sql===INSERT)!.args[15],"unit timing source");
  const cells=JSON.parse(h.calls.find(c=>c.sql===MATRIX)!.args[7] as string) as {result:{result:{seconds:number}}}[];
  assert.equal(cells[0]!.result.result.seconds,600);
});

test("identity/transaction/clock/freshness drift across waits is never a success",async()=>{
  for(const [field,value] of [["transaction_id","948"],["context_actor",id(70)],["database_now","2026-10-15T11:59:59.999Z"],
    ["database_now","2026-10-20T00:00:00.000Z"]] as const){const h=setup();h.before=(sql,n)=>{if(sql===IDENTITY && n===2)h.identity[field]=value;};
    await assert.rejects(provision(h));assert.equal(h.writes.length,0);}
  const stale=setup();Object.assign(stale.packet.matrix.matrixEntries[0]!.result,{freshness_expires_at:"2026-10-15T12:00:00.000Z"});
  Object.assign(stale.packet.matrix,{digest:recordedMatrixDigest(stale.packet.matrix)});
  Object.assign(stale.packet,{effectiveConfigRevision:planningConfigRevision(stale.packet.configRevision,stale.packet.matrix)});
  await assert.rejects(provision(stale));assert.equal(stale.writes.length,0);
});

test("immutable edition conflict and context/input CAS failure require owning transaction rollback",async()=>{
  const edition=setup();edition.matrixConflict=true;await assert.rejects(provision(edition),/owning transaction must roll back/);assert.deepEqual(edition.writes,[MATRIX]);
  for(const existing of [false,true]){const h=setup(existing);h.contextConflict=true;await assert.rejects(provision(h));
    assert.deepEqual(h.writes,[MATRIX,existing?UPDATE:INSERT]);}
  const input=setup(true);input.advanceConflict=true;await assert.rejects(provision(input));assert.deepEqual(input.writes,[MATRIX,UPDATE,ADVANCE]);
});

test("transport failures escape at every boundary, including after writes; writer never commits or masks rollback duty",async()=>{
  for(const sql of [IDENTITY,AUTHORITY,OCCURRENCE,INPUT,POLICY,CONTEXT,MATRIX,INSERT,ADVANCE]){
    const h=setup();h.failAt=sql;await assert.rejects(provision(h),/injected transport failure/);
    assert.ok(h.calls.every(c=>!/^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(c.sql)));}
  const late=setup();late.before=(sql,n)=>{if(sql===IDENTITY && n===6)throw Error("lost final observation");};
  await assert.rejects(provision(late),/lost final observation/);assert.deepEqual(late.writes,[MATRIX,INSERT,ADVANCE]);
  // Scripted write attempts above are deliberately retained: no real rollback
  // or absence of durable effects is inferred from an exception or fake Tx.
});

test("writer source contains no fallback policy, nested pool or physical timing-fact provisioning",()=>{
  const source=readFileSync(new URL("./stored-planning-writer.ts",import.meta.url),"utf8");
  assert.doesNotMatch(source,/\?\?|pool\.connect|\b(?:BEGIN|COMMIT|ROLLBACK)\s+["'`]|INSERT\s+INTO\s+(?:public\.)?(?:dispatch_policy_acceptance|supply_fixture_timing_fact)/i);
  assert.match(source,/const query=tx\.query\.bind\(tx\)/);assert.match(source,/structuredClone\(input\)/);
  assert.equal(writeSql.filter(sql=>/dispatch_recorded_matrix/.test(sql)).length,1);
});

// Repair regressions authored by 0356 from RV0347 F1/F2 evidence. The review's
// successful observational probes demonstrate the old defects; these assertions
// require the desired refusal. This is actual reader composition over scripted
// SQL rows built from INSERT arguments, not PostgreSQL apply/rollback evidence.
function approveChangedMatrix(h:ReturnType<typeof setup>):void {
  Object.assign(h.packet.matrix,{digest:recordedMatrixDigest(h.packet.matrix)});
  Object.assign(h.packet,{effectiveConfigRevision:planningConfigRevision(h.packet.configRevision,h.packet.matrix)});
}

function insertedTimingReader(h:ReturnType<typeof setup>,databaseNow="2026-10-15T12:00:00.000000Z",approved=h.packet) {
  const matrixArgs=h.calls.find(call=>call.sql===MATRIX)!.args;
  const contextArgs=h.calls.find(call=>call.sql===INSERT || call.sql===UPDATE)!.args;
  assert.equal(matrixArgs[0],contextArgs[0]);assert.equal(matrixArgs[1],contextArgs[8]);
  const proposal=id(50),readerCalls:string[]=[];
  const auth={context_tenant:approved.tenantId,context_actor:approved.actorId,
    isolation:"read committed",login_role:"seats_app",actor_role:"seats_app"};
  const row:Row={...auth,tenant_id:contextArgs[0],occurrence_id:contextArgs[1],
    source_input_version:String(contextArgs[2]),config_revision:contextArgs[3],config_authority_ref:contextArgs[4],
    policy_digest:contextArgs[5],held:contextArgs[6],context_seed:contextArgs[13],
    matrix_revision:matrixArgs[1],matrix_digest:matrixArgs[2],matrix_authority_ref:matrixArgs[3],
    venue_place_id:matrixArgs[4],venue_place_revision:matrixArgs[5],matrix_profile:matrixArgs[6],
    matrix_entries:JSON.parse(matrixArgs[7] as string),matrix_provenance:matrixArgs[8],
    timing_policy_revision:contextArgs[14],timing_policy_source_ref:contextArgs[15],timing_policy_authority_ref:contextArgs[16],
    timing_policy_qualification:contextArgs[17],timing_ready_before_ms:contextArgs[18],timing_ready_after_ms:contextArgs[19],
    timing_validity_grace_ms:contextArgs[20],timing_effective_from:contextArgs[21],timing_effective_to:contextArgs[22],
    status:"scheduled",occurrence_revision:String(approved.expectedOccurrenceRevision),input_version:String(approved.sourceInputVersion),
    progress_version:"0",publication_revision:"1",tenant_version:"2",plan_id:id(51),plan_revision:"1",published_by:approved.actorId,
    proposal_id:proposal,proposal_tenant_version:"1",proposal_input_version:String(approved.sourceInputVersion),proposal_progress_version:"0",
    proposal_occurrence_revision:String(approved.expectedOccurrenceRevision),previous_plan_revision:"0",proposal_policy_revision:approved.policy.digest,
    proposal_config_revision:approved.effectiveConfigRevision,proposal_seed:approved.seed,database_now:databaseNow};
  const tx:PublicationTx={async query<T extends Row>(sql:string,args:readonly unknown[]=[]):Promise<T[]>{
    assert.equal(this,tx);readerCalls.push(sql);
    if (sql===PUBLICATION_TIMING_POLICY_SQL) {
      assert.deepEqual(args,[approved.tenantId,approved.occurrenceId,proposal]);
      return structuredClone([row]) as T[];
    }
    assert.equal(sql,PUBLICATION_TIMING_POLICY_CLOCK_SQL);
    return structuredClone([{...auth,database_now:row.database_now}]) as unknown as T[];
  }};
  const read=createSqlPublicationTimingPolicy(tx,{tenantId:approved.tenantId,occurrenceId:approved.occurrenceId,
    policyRevision:approved.timing.revision,sourceRef:approved.timing.sourceRef,authorityRef:approved.timing.authorityRef,
    qualification:approved.timing.qualification,configSourceRevision:approved.configRevision,configAuthorityRef:approved.configAuthorityRef,
    matrixRevision:approved.matrix.matrixRevision,matrixAuthorityRef:approved.matrix.sourceAuthorityRef});
  const plan={tenantId:approved.tenantId,occurrenceId:approved.occurrenceId,actorId:approved.actorId,proposalId:proposal,seed:approved.seed,
    revisions:{tenant:"1",input:String(approved.sourceInputVersion),progress:"0",occurrence:String(approved.expectedOccurrenceRevision),
      plan:"0",policy:approved.policy.digest,config:approved.effectiveConfigRevision}} as unknown as PlanWrite;
  return {tx,read,plan,row,readerCalls};
}

// what_bug_this_catches: digesting JS data independently from the SQL JSON
// allowed successful provisioning of an edition the actual reader rejected.
test("actual writer INSERT JSON preserves the approved digest and is accepted by the actual SQL18 reader",async()=>{
  const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{extraMetadata:{note:"exact JSON",values:[null,true,2.5]}});
  approveChangedMatrix(h);const result=await provision(h),stored=insertedTimingReader(h);
  const persisted={...h.packet.matrix,matrixEntries:stored.row.matrix_entries as typeof h.packet.matrix.matrixEntries};
  assert.equal(recordedMatrixDigest(persisted),result.matrixDigest);
  assert.equal(planningConfigRevision(h.packet.configRevision,persisted),result.effectiveConfigRevision);
  const policy=await stored.read(stored.tx,stored.plan);
  assert.equal(policy?.revision,h.packet.timing.revision);assert.equal(policy?.readyWindowBeforeMs,61001);
  assert.deepEqual(stored.readerCalls,[PUBLICATION_TIMING_POLICY_SQL,PUBLICATION_TIMING_POLICY_SQL,PUBLICATION_TIMING_POLICY_CLOCK_SQL]);
  stored.row.matrix_digest="a".repeat(64);
  assert.equal(await stored.read(stored.tx,stored.plan),null,"the actual reader still refuses a corrupted stored identity");
});

test("undefined optional metadata refuses before any SQL even under its approved JS digest",async()=>{
  const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{optionalMetadata:undefined});approveChangedMatrix(h);
  assert.notEqual(recordedMatrixDigest({...h.packet.matrix,matrixEntries:JSON.parse(JSON.stringify(h.packet.matrix.matrixEntries))}),h.packet.matrix.digest);
  await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.deepEqual(h.calls,[]);assert.deepEqual(h.writes,[]);
});

test("Date metadata refuses before any SQL rather than changing approved JSON identity",async()=>{
  const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{optionalMetadata:new Date("2026-10-15T10:00:00.000Z")});
  approveChangedMatrix(h);
  assert.notEqual(recordedMatrixDigest({...h.packet.matrix,matrixEntries:JSON.parse(JSON.stringify(h.packet.matrix.matrixEntries))}),h.packet.matrix.digest);
  await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.deepEqual(h.calls,[]);assert.deepEqual(h.writes,[]);
});

test("required coordinate provenance must survive as a nonnegative safe integer",async()=>{
  for (const value of [undefined,null,-1,1.5,"1",Number.MAX_SAFE_INTEGER+1]) {
    const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{coordinate_revision:value});approveChangedMatrix(h);
    await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.deepEqual(h.calls,[]);assert.deepEqual(h.writes,[]);
  }
  const absent=setup();delete (absent.packet.matrix.matrixEntries[0]!.result as unknown as Row).coordinate_revision;approveChangedMatrix(absent);
  await assert.rejects(provision(absent),StoredPlanningProvisioningError);assert.deepEqual(absent.calls,[]);
});

test("non-JSON metadata and sparse arrays refuse before cloning or SQL",async()=>{
  const sparse:unknown[]=[];sparse.length=2;
  const circular:Row={};circular.self=circular;
  for (const metadata of [NaN,Infinity,-0,1n,new Map(),new Set(),/metadata/,sparse,circular,()=>1,Symbol("metadata")]) {
    const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{optionalMetadata:metadata});
    await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.deepEqual(h.calls,[]);assert.deepEqual(h.writes,[]);
  }
  const symbolKey=setup();Object.assign(symbolKey.packet.matrix.matrixEntries[0]!.result,{[Symbol("metadata")]:"not JSON"});
  await assert.rejects(provision(symbolKey),StoredPlanningProvisioningError);assert.deepEqual(symbolKey.calls,[]);
  const accessor=setup();let reads=0;
  Object.defineProperty(accessor.packet.matrix.matrixEntries[0]!.result,"metadata",{enumerable:true,get(){reads++;return "changed";}});
  await assert.rejects(provision(accessor),StoredPlanningProvisioningError);assert.equal(reads,0);assert.deepEqual(accessor.calls,[]);
});

// what_bug_this_catches: the domain matrix parser accepts up to nine fractional
// digits, while the installed timing reader accepts no more than six.
test("unsupported timestamp precision or malformed zoned instants refuse before any SQL",async()=>{
  for (const field of ["generated_at","freshness_expires_at"] as const) {
    for (const value of ["2026-10-16T10:00:00.000000001Z","2026-10-16T10:00:00.0000000Z"]) {
      const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{[field]:value});approveChangedMatrix(h);
      await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.deepEqual(h.calls,[]);assert.deepEqual(h.writes,[]);
    }
  }
  for (const value of ["2026-02-30T10:00:00.000Z","2026-10-15T10:00:00.000","2026-10-15T24:00:00.000Z"]) {
    const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{generated_at:value});
    // Malformed values need no fabricated approval digest: validation must fail.
    await assert.rejects(provision(h));assert.deepEqual(h.calls,[]);assert.deepEqual(h.writes,[]);
  }
});

test("supported zero-to-six digit and explicit-offset matrix timestamps retain exact JSON through the actual reader",async()=>{
  for (const generated of ["2026-10-15T10:00:00Z","2026-10-15T10:00:00.1Z","2026-10-15T10:00:00.12Z",
    "2026-10-15T10:00:00.123Z","2026-10-15T10:00:00.1234Z","2026-10-15T10:00:00.12345Z",
    "2026-10-15T10:00:00.123456Z","2026-10-15T11:00:00.123456+01:00","2026-10-15T09:00:00.123456-01:00"]) {
    const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{generated_at:generated});approveChangedMatrix(h);
    h.identity.database_now="2026-10-15T12:00:00.000100Z";
    await provision(h);const stored=insertedTimingReader(h,h.identity.database_now as string);
    const entries=stored.row.matrix_entries as typeof h.packet.matrix.matrixEntries;
    assert.equal(entries[0]!.result.generated_at,generated,"approved bytes are never rounded or normalized");
    assert.ok(await stored.read(stored.tx,stored.plan),generated);
  }
  assert.match(IDENTITY,/HH24:MI:SS\.US/);assert.doesNotMatch(IDENTITY,/HH24:MI:SS\.MS/);
});

// what_bug_this_catches: Date.parse truncates both instants to milliseconds and
// admits a future generated_at such as the review's .000999Z case.
test("future microsecond generation refuses at the first actual database observation without partial writes",async()=>{
  for (const fraction of ["000001","000999"]) {
    const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{generated_at:`2026-10-15T12:00:00.${fraction}Z`});
    approveChangedMatrix(h);h.identity.database_now="2026-10-15T12:00:00.000000Z";
    assert.equal(Date.parse(h.packet.matrix.matrixEntries[0]!.result.generated_at),Date.parse(h.identity.database_now as string));
    await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.equal(h.calls.length,1);assert.deepEqual(h.writes,[]);
  }
});

test("microsecond generation equality is accepted and expiry equality or a later microsecond refuses",async()=>{
  const equal=setup();Object.assign(equal.packet.matrix.matrixEntries[0]!.result,{generated_at:"2026-10-15T12:00:00.000100Z"});
  approveChangedMatrix(equal);equal.identity.database_now="2026-10-15T12:00:00.000100Z";await provision(equal);
  const accepted=insertedTimingReader(equal,equal.identity.database_now as string);assert.ok(await accepted.read(accepted.tx,accepted.plan));
  for (const clock of ["2026-10-15T12:00:00.000500Z","2026-10-15T12:00:00.000501Z"]) {
    const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{freshness_expires_at:"2026-10-15T12:00:00.000500Z"});
    approveChangedMatrix(h);h.identity.database_now=clock;
    await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.equal(h.calls.length,1);assert.deepEqual(h.writes,[]);
  }
});

test("one microsecond before expiry remains usable by writer JSON and the actual reader",async()=>{
  const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{freshness_expires_at:"2026-10-15T12:00:00.000500Z"});
  approveChangedMatrix(h);h.identity.database_now="2026-10-15T12:00:00.000499Z";await provision(h);
  const stored=insertedTimingReader(h,h.identity.database_now as string);assert.ok(await stored.read(stored.tx,stored.plan));
  stored.row.database_now="2026-10-15T12:00:00.000500Z";
  assert.equal(await stored.read(stored.tx,stored.plan),null,"the reader independently enforces the same exact expiry boundary");
});

test("microsecond expiry reached at the last prewrite observation refuses before the matrix INSERT",async()=>{
  const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{freshness_expires_at:"2026-10-15T12:00:00.000500Z"});
  approveChangedMatrix(h);h.identity.database_now="2026-10-15T12:00:00.000499Z";
  h.before=(sql,n)=>{if (sql===IDENTITY && n===3) h.identity.database_now="2026-10-15T12:00:00.000500Z";};
  await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.equal(h.calls.filter(call=>call.sql===IDENTITY).length,3);
  assert.deepEqual(h.writes,[]);assert.ok(h.calls.every(call=>!writeSql.includes(call.sql)));
});

test("microsecond clock reversal before writes cannot hide inside one JavaScript millisecond",async()=>{
  const h=setup();h.identity.database_now="2026-10-15T12:00:00.000101Z";
  h.before=(sql,n)=>{if (sql===IDENTITY && n===2) h.identity.database_now="2026-10-15T12:00:00.000100Z";};
  await assert.rejects(provision(h),StoredPlanningProvisioningError);assert.deepEqual(h.writes,[]);
});

test("captured JSON and original query survive caller mutation and remain readable under the original approved identity",async()=>{
  const h=setup();Object.assign(h.packet.matrix.matrixEntries[0]!.result,{metadata:{edition:"approved"}});approveChangedMatrix(h);
  const approved=structuredClone(h.packet);let replacementQueries=0;
  h.before=(sql,n)=>{if (sql===IDENTITY && n===1) {
    h.tx.query=async()=>{replacementQueries++;throw Error("replaced transport");};
    const result=h.packet.matrix.matrixEntries[0]!.result as unknown as Row;
    (result.metadata as Row).edition="caller changed";Object.assign(result,{optionalMetadata:undefined});
    Object.assign(h.packet.matrix,{digest:"a".repeat(64)});Object.assign(h.packet,{effectiveConfigRevision:"b".repeat(64)});
  }};
  const result=await provision(h),stored=insertedTimingReader(h,"2026-10-15T12:00:00.000000Z",approved);
  assert.equal(replacementQueries,0);assert.equal(result.matrixDigest,approved.matrix.digest);
  const persisted=stored.row.matrix_entries as {result:Row}[];
  assert.equal((persisted[0]!.result.metadata as Row).edition,"approved");assert.equal("optionalMetadata" in persisted[0]!.result,false);
  assert.ok(await stored.read(stored.tx,stored.plan));
});
