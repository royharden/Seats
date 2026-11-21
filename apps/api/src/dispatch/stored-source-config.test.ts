import test from "node:test";
import assert from "node:assert/strict";
import { createCanonicalStoredSourceOptions } from "./stored-source-config.ts";
import { recordedMatrixDigest, planningConfigRevision } from "../../../../packages/domain/dispatch/src/recorded-matrix-source.ts";
import { createSqlStoredProducerConfiguration, contactGrantExpiresAt, provisionStoredProducerConfiguration,
  STORED_PRODUCER_CONFIGURATION_SQL as READ, STORED_PRODUCER_CONFIGURATION_CLOCK_SQL as CLOCK,
  STORED_PRODUCER_CONFIGURATION_PROVISION_CONTEXT_SQL as CONTEXT,
  STORED_PRODUCER_CONFIGURATION_PROVISION_POLICY_SQL as POLICY, STORED_PRODUCER_CONFIGURATION_INSERT_SQL as INSERT,
  STORED_PRODUCER_DESIGNATION_BINDINGS_SQL as DESIGNATIONS,
  type QualifiedProducerConfigurationSelection, type ProducerConfigurationScope,
  type StoredProducerConfigurationProvisioningInput } from "./stored-source-config.ts";
import { STORED_PLANNING_WRITER_IDENTITY_SQL as IDENTITY, STORED_PLANNING_WRITER_AUTHORITY_SQL as AUTHORITY,
  STORED_PLANNING_WRITER_OCCURRENCE_SQL as OCCURRENCE, STORED_PLANNING_WRITER_INPUT_SQL as INPUT,
  type StoredPlanningWriterQualification } from "./stored-planning-writer.ts";
import { canonicalDigest } from "../../../../packages/shared/src/digest.ts";
import { POLICY_V2, policyDigest } from "../../../../packages/policy/src/version.ts";
import type { PublicationTx } from "../../../../packages/domain/dispatch/src/publication-sql.ts";
import { authorizeCurrentPurpose, type LegacyMemberPurpose } from "../../../../packages/domain/auth/src/current-purpose.ts";
import type { NormalizedAssignmentTiming } from "../../../../packages/domain/dispatch/src/assignment-timing.ts";
import { attestLocalSyntheticRuntime } from "../../../../packages/db/src/local-synthetic-runtime.ts";
import { storedTimingFixture } from "./test-support/timing-data-fixture.ts";
import { MEMBER_SESSION_START_SQL, MEMBER_SESSION_FACTOR_SQL } from "../../../../packages/domain/auth/src/member-session-factor.ts";
import { readFirstSundayCoverage } from "./first-sunday-coverage.ts";
import { createFirstSundayDisclosure } from "./first-sunday-disclosure.ts";
import type { PlanWrite } from "../../../../packages/domain/dispatch/src/sunday-publication.ts";

test("actual canonical matrix exports cannot be replaced by caller functions or later source repinning", () => {
  // what_bug_this_catches: bootstrap accidentally accepts a callback that returns
  // a plausible digest, or keeps a mutable source selection across requests.
  let fakeCalls = 0;
  const source = { fixtureRef: "provisioned-source", authorityRef: "reviewed-source-authority", sourceRevision: 3,
    matrixIdentity: { recordedMatrixDigest() { fakeCalls++; return "fake"; }, planningConfigRevision() { fakeCalls++; return "fake"; } } };
  const options = createCanonicalStoredSourceOptions(source);
  source.fixtureRef = "replacement"; source.authorityRef = "replacement"; source.sourceRevision = 99;
  assert.equal(options.fixtureRef, "provisioned-source"); assert.equal(options.authorityRef, "reviewed-source-authority"); assert.equal(options.sourceRevision, 3);
  assert.equal(options.matrixIdentity.recordedMatrixDigest, recordedMatrixDigest);
  assert.equal(options.matrixIdentity.planningConfigRevision, planningConfigRevision);
  assert.equal(fakeCalls, 0); assert.ok(Object.isFrozen(options)); assert.ok(Object.isFrozen(options.matrixIdentity));
  assert.throws(() => Object.assign(options.matrixIdentity, { recordedMatrixDigest: () => "fake" }));
});

test("missing or invalid provisioned source identity never receives default options", () => {
  for (const defect of [{ fixtureRef: "" }, { authorityRef: " " }, { sourceRevision: 0 }, { sourceRevision: -1 },
    { sourceRevision: 1.5 }, { sourceRevision: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.throws(() => createCanonicalStoredSourceOptions({ fixtureRef: "source", authorityRef: "authority", sourceRevision: 1, ...defect }));
  }
});

type Row=Record<string,unknown>;
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
/** Explicitly accepted fictional three-hour test setting ONLY. This is neither
 * live acceptance nor a fabricated existing stored value. Roy's Oct9 working
 * default and build-contract provisional launch label both remain unchanged. */
async function configFixture(options:{purpose?:LegacyMemberPurpose;capabilities?:string[];contactContent?:Record<string,unknown>;
  firstSundayRows?:(sql:string,args:readonly unknown[])=>Row[]|undefined}={}){
  const f=storedTimingFixture().rows[0]!,now="2026-10-16T15:00:00.000Z";
  const contactContent:Record<string,unknown>=options.contactContent??{policy_id:"seats.assignment-contact",version:1,post_last_promised_leg_ms:3*60*60*1000};
  const version=Number(contactContent.version),capabilities=options.capabilities??["member","super-leader"];
  const designationRows:Row[]=Array.isArray(contactContent.minor_leader_designations)?contactContent.minor_leader_designations.map((d:Row)=>({
    subject_person_id:d?.subjectPersonId,contact_owner_person_id:d?.contactOwnerPersonId,contact_id:d?.contactId}))
    .sort((a,b)=>String(a.subject_person_id).localeCompare(String(b.subject_person_id))):[];
  const selection:QualifiedProducerConfigurationSelection={tenantId:id(1),occurrenceId:id(2),configurationRevision:"fictional-contact-config1",
    configSourceRevision:f.config_revision,configAuthorityRef:f.config_authority_ref,matrixRevision:f.matrix_revision,
    matrixAuthorityRef:f.matrix_source_authority_ref,fixtureRef:f.fixture_ref,authorityRef:f.authority_ref,sourceRevision:1,qualification:"synthetic-fixture",
    contactPolicy:{digest:canonicalDigest(contactContent),version,acceptedBy:id(4),acceptedAt:"2026-10-15T00:00:00.000Z",authorityRef:"explicit test-only contact acceptance"}};
  const matrix={matrixRevision:f.matrix_revision,venuePlaceId:f.venue_place_id,venuePlaceRevision:f.venue_place_revision,
    matrixProfile:f.matrix_profile,matrixEntries:f.matrix_entries,matrixProvenance:"synthetic_external_estimate" as const};
  const scope:ProducerConfigurationScope={tenantId:id(1),occurrenceId:id(2),actorId:id(3),occurrenceRevision:"1",inputVersion:"2",
    policyRevision:policyDigest(POLICY_V2),configRevision:planningConfigRevision(selection.configSourceRevision,matrix)};
  const row:Row={tenant_id:id(1),occurrence_id:id(2),configuration_revision:selection.configurationRevision,
    config_revision:selection.configSourceRevision,actual_config_revision:selection.configSourceRevision,
    config_authority_ref:selection.configAuthorityRef,actual_config_authority_ref:selection.configAuthorityRef,
    source_input_version:"2",actual_source_input_version:"2",fixture_ref:selection.fixtureRef,source_authority_ref:selection.authorityRef,
    source_revision:1,qualification:"synthetic-fixture",matrix_revision:selection.matrixRevision,actual_matrix_revision:selection.matrixRevision,
    matrix_authority_ref:selection.matrixAuthorityRef,matrix_digest:recordedMatrixDigest(matrix),venue_place_id:matrix.venuePlaceId,
    venue_place_revision:matrix.venuePlaceRevision,matrix_profile:matrix.matrixProfile,matrix_entries:matrix.matrixEntries,matrix_provenance:matrix.matrixProvenance,
    policy_digest:scope.policyRevision,held:false,status:"scheduled",occurrence_revision:"1",input_version:"2",
    contact_policy_id:contactContent.policy_id,contact_policy_digest:selection.contactPolicy.digest,contact_policy_version:version,contact_content:contactContent,
    contact_accepted_by:selection.contactPolicy.acceptedBy,contact_accepted_at:selection.contactPolicy.acceptedAt,
    contact_acceptance_authority_ref:selection.contactPolicy.authorityRef,exact_contact_acceptance:true,
    planning_policy_content:structuredClone(POLICY_V2),planning_accepted_by:id(4),planning_accepted_at:"2026-10-14T00:00:00.000Z",
    planning_acceptance_authority_ref:"fictional ride policy acceptance",effective_from:"2026-10-15T00:00:00.000Z",effective_to:"2026-10-20T00:00:00.000Z",
    context_tenant:id(1),context_actor:id(3),isolation:"read committed",actor_role:"seats_app",login_role:"seats_app",database_now:now};
  const clock:Row={context_tenant:id(1),context_actor:id(3),isolation:"read committed",actor_role:"seats_app",login_role:"seats_app",database_now:now};
  const calls:string[]=[],runtimeRow:Row={database:"unit_scratch_contact",login:"seats_app",effective:"seats_app",oid:"16389",
    address:"172.20.0.2",port:5432,superuser:false,bypass:false,now_ms:Date.parse(now)};
  let before=(_sql:string,_count:number)=>{},missing=false,duplicate=false,guards=0,failSql="",revoked=false;
  const tx:PublicationTx={async query<T extends Row>(sql:string,args:readonly unknown[]=[]):Promise<T[]>{
    assert.equal(this,tx);calls.push(sql);before(sql,calls.filter(c=>c===sql).length);
    if(sql===failSql)throw Error("explicit database failure");
    let rows:Row[];
    const selected=options.firstSundayRows?.(sql,args);
    if(selected)rows=selected;
    else if(sql===MEMBER_SESSION_START_SQL)rows=[{observed_at:clock.database_now}];
    else if(sql===MEMBER_SESSION_FACTOR_SQL)rows=[{session_id:id(6),user_id:id(5),tenant_id:id(1),principal_id:id(3),
      session_kind:"individual",companionship_id:null,factor_generation:null,verification_id:null,acting_occupant_id:null,
      credential_version:null,authority_revision:"a".repeat(64),source_ref:"assisted24:member-session:individual:"+id(3),
      observed_at:clock.database_now,checked_at:clock.database_now,valid_until:"2026-10-20T00:00:00.000Z",
      actor_role:"seats_app",login_role:"seats_app",isolation:"read committed"}];
    else if(sql===READ)rows=missing?[]:duplicate?[row,row]:[row];
    else if(sql===CLOCK)rows=[clock];
    else if(sql===DESIGNATIONS){assert.deepEqual(args,[id(1),JSON.stringify(contactContent.minor_leader_designations)]);rows=designationRows;}
    else if(sql.includes("seats_lock_current_authority")){guards++;rows=[{locked:!revoked}];}
    else if(sql.includes("FROM identity_session"))rows=[{id:id(6),user_id:id(5),expires_at:"2026-10-20T00:00:00.000Z"}];
    else if(sql.includes("seats_authorize"))rows=[{person_id:id(3),tenant_id:id(1),capabilities}];
    else if(sql.includes("seats_set_context"))rows=[];
    else if(sql.includes("FROM membership m JOIN tenant_stream"))rows=[{capabilities,version:8,membership_revision:"4"}];
    else if(sql.includes("SELECT occurrence_id::text FROM occurrence"))rows=[{occurrence_id:id(2)}];
    else rows=[runtimeRow];
    return structuredClone(rows) as T[];
  }};
  const local=await attestLocalSyntheticRuntime({environment:"test",databaseURL:"postgres://seats_app:fictional@127.0.0.1:20200/unit_scratch_contact",
    target:{database:"unit_scratch_contact",databaseOid:"16389",systemIdentifier:"123",login:"seats_app"},scope:selection,
    validFrom:"2026-10-15T00:00:00.000Z",validUntil:"2026-10-20T00:00:00.000Z",
    ownerProbe:{async query(){return{rows:[{...runtimeRow,login:"seats_t6_owner",effective:"seats_t6_owner",superuser:true,system_identifier:"123"}]};}},
    applicationProbe:{async query(){return{rows:[runtimeRow]};}}});
  const authorized=await authorizeCurrentPurpose(tx,{userId:id(5),sessionId:id(6)},
    {tenantId:id(1),occurrenceId:id(2),purpose:options.purpose??"publish-plan"});
  assert.ok(authorized.ok);const access=authorized.grant;calls.length=0;
  const read=createSqlStoredProducerConfiguration(tx,selection,{localSyntheticContext:local});
  const timing=(n:number,end:string):NormalizedAssignmentTiming=>({assignmentId:id(n),stopPosition:0,departureAt:"2026-10-18T13:00:00.000Z",
    pickupOffsetMinutes:0,dropoffOffsetMinutes:10,readyFromAt:"2026-10-18T12:59:00.000Z",readyUntilAt:"2026-10-18T13:01:00.000Z",
    promisedLegEndAt:end,timeZone:"America/New_York",factId:id(9),sourceRevision:1,matrixRevision:matrix.matrixRevision,
    matrixDigest:row.matrix_digest as string,effectiveConfigRevision:scope.configRevision,policyRevision:"fictional-ready-policy",
    policySourceRef:"fictional-ready-source",qualification:"synthetic-fixture",projectionRevision:"a".repeat(64)});
  return{tx,selection,scope,row,clock,calls,local,access,read,timing,runtimeRow,matrix,contactContent,designationRows,capabilities,
    get guards(){return guards;},set before(fn:typeof before){before=fn;},set missing(v:boolean){missing=v;},set duplicate(v:boolean){duplicate=v;},
    set failSql(v:string){failSql=v;},set revoked(v:boolean){revoked=v;}};
}
test("first Sunday requires complete pair coverage and a current, selected adult contact",async()=>{
  const selected={coverageId:id(20),requestId:id(21),offerId:id(22),riderId:id(23),driverId:id(24),inputVersion:"2"};
  const serviceDate="2026-10-18",contactId=id(25),planId=id(26);
  const pair={aId:selected.riderId,bId:selected.driverId};
  const coverage={service_date:serviceDate,rider_birth:"1990-05-10",driver_birth:"1980-04-03",spouses:false,
    blocked:false,contact_id:contactId as string|null,contact_decision:"direct"};
  let coverageCount=1,contacts=1;
  const contact={contactId,personId:selected.riderId,revision:"5",value:"+12025550101",state:"verified",signIn:false,
    createdAt:"2026-09-01T10:00:00Z"};
  const h=await configFixture({firstSundayRows(sql,args) {
    if(sql.includes("pg_advisory_xact_lock_shared")) return [{locked:true}];
    if(sql.includes("FROM dispatch_first_sunday_coverage")) {
      assert.deepEqual(args.slice(7,11),[selected.requestId,selected.offerId,selected.riderId,selected.driverId]);
      return Array.from({length:coverageCount},()=>coverage);
    }
    if(sql.includes('AS "driverMembership"')) {
      assert.deepEqual(args.slice(5,11),[id(10),id(27),selected.requestId,selected.driverId,contactId,selected.riderId]);
      return Array.from({length:contacts},()=>({subject:{personId:selected.riderId,givenName:"Rider",birthDate:coverage.rider_birth,
        accountState:"claimed",revision:"1"},driverMembership:{personId:selected.driverId,revision:"2",capabilities:["member"]},
        ownerMembership:{personId:selected.riderId,revision:"3",capabilities:["member"]},contact,guardians:[],households:[]}));
    }
  }});
  const readGraph=()=>readFirstSundayCoverage(h.tx,h.scope,h.scope.actorId,selected,h.selection,0);
  assert.deepEqual((await readGraph())?.relationships,{guardianLinks:[],spouses:[],blocks:[]});
  coverage.spouses=true;coverage.blocked=true;
  assert.deepEqual((await readGraph())?.relationships,{guardianLinks:[],spouses:[pair],blocks:[pair]});
  const plan={tenantId:h.scope.tenantId,occurrenceId:h.scope.occurrenceId,actorId:h.scope.actorId,proposalId:id(28),
    revisions:{input:"2",occurrence:"1",plan:"0",policy:h.scope.policyRevision,config:h.scope.configRevision}} as PlanWrite;
  const assignment={assignmentId:id(10),routeId:id(27),requestId:selected.requestId,driverId:selected.driverId,
    direction:"outbound" as const,personIds:[selected.riderId]};
  const read=createFirstSundayDisclosure(planId,h.selection,selected,h.selection,h.local,
    async()=>[h.timing(10,"2026-10-18T13:30:00.000Z")],async()=>h.access);
  const disclosure=()=>read(h.tx,plan,[assignment]);
  assert.equal(await disclosure(),null);
  coverage.blocked=false;
  const grants=await disclosure();
  assert.equal(grants?.length,1);
  assert.deepEqual(grants?.map(g=>[g.subjectPersonId,g.driverPersonId,g.contactRevision,g.expiresAt]),
    [[selected.riderId,selected.driverId,"5","2026-10-18T16:30:00.000Z"]]);
  assert.match(grants![0]!.authorityRevision,/^[0-9a-f]{64}$/);
  assert.equal(await read(h.tx,plan,[{...assignment,driverId:id(30)}]),null);
  contacts=0;assert.equal(await disclosure(),null);
  contacts=2;assert.equal(await disclosure(),null);
  coverage.contact_decision="withheld";coverage.contact_id=null;assert.deepEqual(await disclosure(),[]);
  coverageCount=0;assert.equal(await readGraph(),null);assert.equal(await disclosure(),null);
  coverageCount=2;assert.equal(await readGraph(),null);
  coverageCount=1;coverage.rider_birth="2012-01-01";assert.equal(await readGraph(),null);
  assert.equal(await readFirstSundayCoverage(h.tx,{...h.scope,inputVersion:"3"},h.scope.actorId,selected,h.selection,0),null);
});

test("explicit accepted synthetic3h contact setting produces expiry after LAST normalized promised leg",async()=>{
  // what_bug_this_catches: grace/ready width or first-leg time becomes contact retention.
  const h=await configFixture(),config=await h.read(h.tx,h.scope,h.access);assert.ok(config);assert.equal(config.contactWindowMs,10800000);
  assert.equal(config.minorLeaderDesignations,null,"legacy content contains no accepted designation list");
  assert.ok(Object.isFrozen(config));assert.ok(h.guards>=10);
  const timings=[h.timing(10,"2026-10-18T13:30:00.000Z"),h.timing(11,"2026-10-18T17:30:00.000Z")];
  assert.equal(contactGrantExpiresAt(config,timings),"2026-10-18T20:30:00.000Z");
  assert.equal(contactGrantExpiresAt({...config},timings),null,"copied DATA is not an issued configuration result");
  assert.equal(contactGrantExpiresAt(config,[]),null);assert.equal(contactGrantExpiresAt(config,[timings[0]!,timings[0]!]),null);
  assert.equal(contactGrantExpiresAt(config,[{...timings[0]!,effectiveConfigRevision:"b".repeat(64)}]),null);
  assert.equal(contactGrantExpiresAt(config,[{...timings[0]!,sourceRevision:2}]),null);
});
test("absent/ambiguous config and separately unaccepted contact content receive no defaults",async()=>{
  // what_bug_this_catches: ride-policy acceptance gets promoted into contact retention authority.
  for(const defect of ["missing","duplicate","content","acceptance","version","hash"]){
    const h=await configFixture();
    if(defect==="missing")h.missing=true;
    if(defect==="duplicate")h.duplicate=true;
    if(defect==="content")h.row.contact_content={...h.contactContent,extra:true};
    if(defect==="acceptance")h.row.contact_accepted_by=null;
    if(defect==="version")h.row.contact_policy_version=2;
    if(defect==="hash")h.row.contact_content={...h.contactContent,post_last_promised_leg_ms:60000};
    assert.equal(await h.read(h.tx,h.scope,h.access),null,defect);
  }
});
test("all selected source/config/current tenant/role/occurrence/acceptance pins fail closed",async()=>{
  // what_bug_this_catches: a plausible accepted row from another source, actor, epoch or role is reused.
  const defects:readonly [string,unknown][]=[["context_tenant",id(8)],["context_actor",id(8)],["tenant_id",id(8)],["occurrence_id",id(8)],
    ["actor_role","seats_worker"],["login_role","owner"],["isolation","repeatable read"],["source_input_version","3"],
    ["actual_source_input_version","1"],["input_version","3"],["occurrence_revision","2"],["config_revision","foreign"],
    ["actual_config_revision","foreign"],["config_authority_ref","foreign"],["actual_config_authority_ref","foreign"],
    ["fixture_ref","foreign"],["source_authority_ref","foreign"],["source_revision",2],["configuration_revision","foreign"],
    ["matrix_authority_ref","foreign"],["actual_matrix_revision","foreign"],["policy_digest","b".repeat(64)],
    ["planning_policy_content",null],["planning_accepted_at","2026-10-21T00:00:00Z"],["held",true],["status","cancelled"],
    ["contact_acceptance_authority_ref","foreign"],["exact_contact_acceptance",false],["effective_from",null],
    ["effective_to","2026-10-16T15:00:00.000Z"]];
  for(const[field,value]of defects){const h=await configFixture();h.row[field]=value;assert.equal(await h.read(h.tx,h.scope,h.access),null,field);}
});
test("same original Tx/capability and synthetic seal are required before SQL data reads",async()=>{
  // what_bug_this_catches: serialized grants/target labels or another Tx supplies publication authority.
  const h=await configFixture();assert.equal(await h.read({query:h.tx.query},h.scope,h.access),null);assert.equal(h.calls.length,0);
  assert.equal(await h.read(h.tx,h.scope,{...h.access}),null);assert.equal(h.calls.length,0,"copied grant is rejected by canonical WeakMap before SQL");
  const invalid=createSqlStoredProducerConfiguration(h.tx,h.selection,{localSyntheticContext:{}});
  assert.equal(await invalid(h.tx,h.scope,h.access),null);assert.equal(h.calls.filter(s=>s===READ).length,0);
});
test("source changes, expiry and backward clocks during awaited steps cannot return a config",async()=>{
  // what_bug_this_catches: config is checked only once or final authority/clock crosses expiry.
  for(const defect of ["source-drift","acceptance-drift","clock-back","clock-expiry","source-expiry","authority"]){
    const h=await configFixture();h.before=(sql,n)=>{
      if(sql===READ && n===2){if(defect==="source-drift")h.row.source_revision=2;
        if(defect==="acceptance-drift")h.row.contact_accepted_at="2026-10-14T00:00:00.000Z";
        if(defect==="clock-back")h.row.database_now="2026-10-16T14:59:59.999Z";}
      if(sql===CLOCK){if(defect==="clock-expiry")h.clock.database_now="2026-10-20T00:00:00.000Z";
        if(defect==="source-expiry")h.clock.database_now="2026-10-19T15:00:00.000Z";
        if(defect==="authority")h.revoked=true;}
    };
    assert.equal(await h.read(h.tx,h.scope,h.access),null,defect);
  }
});
test("selection and query receiver are captured before any await; DB errors propagate",async()=>{
  // what_bug_this_catches: mutable caller selection or swapped query redirects the original transaction.
  const h=await configFixture();Object.assign(h.selection.contactPolicy,{digest:"b".repeat(64)});h.selection.fixtureRef="later mutation";
  assert.ok(await h.read(h.tx,h.scope,h.access));
  const swapped=await configFixture();swapped.before=(sql)=>{if(sql===READ)swapped.tx.query=async()=>[];};
  assert.equal(await swapped.read(swapped.tx,swapped.scope,swapped.access),null,"swapped original transport cannot perform a new purpose/source read");
  const failed=await configFixture();failed.failSql=READ;await assert.rejects(failed.read(failed.tx,failed.scope,failed.access),/explicit database failure/);
});

const designationContent=(list:unknown= [{subjectPersonId:id(20),contactOwnerPersonId:id(21),contactId:id(22)}]):Record<string,unknown>=>({
  policy_id:"seats.assignment-contact",version:2,post_last_promised_leg_ms:10800000,
  content_version:"minor-leader-designations-v1",minor_leader_designations:list});
test("only actual accepted extended content supplies immutable designation DATA, including explicit empty",async()=>{
  // what_bug_this_catches: empty legacy defaults or an unaccepted second list authorizes a minor's leader contact.
  for(const list of [[{subjectPersonId:id(20),contactOwnerPersonId:id(21),contactId:id(22)}],
    [{subjectPersonId:id(25),contactOwnerPersonId:id(21),contactId:id(22)},
      {subjectPersonId:id(20),contactOwnerPersonId:id(21),contactId:id(22)}],[]]){
    const h=await configFixture({contactContent:designationContent(list)}),config=await h.read(h.tx,h.scope,h.access);
    assert.ok(config);assert.deepEqual(config.minorLeaderDesignations,list);assert.ok(Object.isFrozen(config.minorLeaderDesignations));
    for(const d of config.minorLeaderDesignations!)assert.ok(Object.isFrozen(d));
    assert.equal(config.contactPolicyDigest,h.selection.contactPolicy.digest);assert.equal(config.contactPolicyVersion,2);
    assert.equal(h.calls.filter(s=>s===DESIGNATIONS).length,2,"referential data read before and after source requalification");
    assert.doesNotMatch(DESIGNATIONS,/\.value\b|birth_date|guardian_link|text_consent|super-leader|FOR (?:SHARE|UPDATE)/);
  }
});
test("invalid/ambiguous designation content, foreign owner/contact and changed bindings refuse",async()=>{
  // what_bug_this_catches: a plausible UUID from another tenant, duplicate subject, or stale accepted designation is reused.
  const d={subjectPersonId:id(20),contactOwnerPersonId:id(21),contactId:id(22)};
  for(const list of [[{...d,subjectPersonId:"bad"}],[{...d,contactOwnerPersonId:id(20)}],
    [{...d,contactId:id(22).toUpperCase().replace("00000000","ABCDEFAB")}],[d,d],[d,{...d,contactId:id(23)}],
    [{...d,phone:"fictional must not be stored"}],null]){
    const h=await configFixture({contactContent:designationContent(list)});
    assert.equal(await h.read(h.tx,h.scope,h.access),null);
  }
  for(const defect of ["foreign-subject","foreign-owner","foreign-contact","duplicate-binding","changed-binding","unaccepted-list","unknown-edition"]){
    const content=designationContent();if(defect==="unknown-edition")content.content_version="unknown";
    const h=await configFixture({contactContent:content});
    if(defect.startsWith("foreign-"))h.designationRows.splice(0,1);
    if(defect==="duplicate-binding")h.designationRows.push({...h.designationRows[0]!});
    if(defect==="changed-binding")h.before=(sql,n)=>{if(sql===DESIGNATIONS && n===2)h.designationRows[0]!.contact_owner_person_id=id(23);};
    if(defect==="unaccepted-list")h.row.contact_content=designationContent([]);
    assert.equal(await h.read(h.tx,h.scope,h.access),null,defect);
  }
});
test("calendar-read member grant qualifies configuration DATA with original Tx and current purpose only",async()=>{
  // what_bug_this_catches: calendar driver reads require an invented publish grant, or a copied/wrong-purpose grant bypasses recheck.
  const h=await configFixture({purpose:"calendar-read",capabilities:["member"],contactContent:designationContent()});
  assert.ok(await h.read(h.tx,h.scope,h.access));assert.ok(h.guards>=10);
  h.calls.length=0;
  assert.equal(await h.read(h.tx,h.scope,{...h.access}),null);assert.equal(h.calls.length,0);
  assert.equal(await h.read({query:h.tx.query},h.scope,h.access),null);assert.equal(h.calls.length,0);
  assert.equal(await h.read(h.tx,{...h.scope,actorId:id(99)},h.access),null);assert.equal(h.calls.length,0);
  const other=await configFixture({purpose:"offer-own",capabilities:["member"]});
  assert.equal(await other.read(other.tx,other.scope,other.access),null);assert.equal(other.calls.length,0);
  // Config does not return a phone, driver assignment, contact grant or entitlement.
  const config=await h.read(h.tx,h.scope,h.access);assert.ok(config);
  assert.doesNotMatch(JSON.stringify(config),/phone|driverId|assignmentId|contactGrant/);
});
test("calendar DATA refuses changed membership/SQL role/source and expired configuration during await",async()=>{
  // what_bug_this_catches: initial calendar authority or source data remains usable after a relevant wait/revocation.
  for(const defect of ["membership","actor-role","login-role","source","expired","owner-contact"]){
    const h=await configFixture({purpose:"calendar-read",capabilities:["member"],contactContent:designationContent()});
    h.before=(sql,n)=>{
      if(sql===READ && n===1){
        if(defect==="membership")h.capabilities.splice(0,1);
        if(defect==="actor-role")h.row.actor_role="seats_worker";
        if(defect==="login-role")h.row.login_role="privileged_owner";
      }
      if(sql===READ && n===2 && defect==="source")h.row.config_revision="changed";
      if(sql===DESIGNATIONS && n===2 && defect==="owner-contact")h.designationRows[0]!.contact_id=id(23);
      if(sql===CLOCK && defect==="expired")h.clock.database_now="2026-10-20T00:00:00.000Z";
    };
    assert.equal(await h.read(h.tx,h.scope,h.access),null,defect);
  }
});

async function provisioningFixture(options:{contactContent?:Record<string,unknown>}={}){
  const h=await configFixture(options);
  const qualification:StoredPlanningWriterQualification={operationAuthorityRef:"fictional separately authorized owner operation",loginRole:"unit_owner",
    database:"unit_scratch_contact",databaseOid:"16389",systemIdentifier:"123",serverAddress:"172.20.0.2",serverPort:5432,backendPid:83,transactionId:"947"};
  const input:StoredProducerConfigurationProvisioningInput={selection:h.selection,actorId:id(3),occurrenceRevision:1,inputVersion:2,
    policyRevision:h.scope.policyRevision,effectiveConfigRevision:h.scope.configRevision,effectiveFrom:"2026-10-15T00:00:00.000Z",effectiveTo:"2026-10-20T00:00:00.000Z"};
  const identity:Row={database:qualification.database,database_oid:qualification.databaseOid,system_identifier:qualification.systemIdentifier,
    server_address:qualification.serverAddress,server_port:5432,backend_pid:83,transaction_id:"947",login_role:"unit_owner",actor_role:"unit_owner",
    superuser:true,can_login:true,isolation:"read committed",read_only:"off",context_tenant:id(1),context_actor:id(3),policy_select:true,context_write:true,
    database_now:"2026-10-16T15:00:00.000Z"};
  const context:Row={tenant_id:id(1),occurrence_id:id(2),source_input_version:2,config_revision:h.selection.configSourceRevision,
    config_authority_ref:h.selection.configAuthorityRef,policy_digest:input.policyRevision,context_written_in_this_transaction:true,
    matrix_revision:h.matrix.matrixRevision,source_authority_ref:h.selection.matrixAuthorityRef,matrix_digest:recordedMatrixDigest(h.matrix),
    venue_place_id:h.matrix.venuePlaceId,venue_place_revision:h.matrix.venuePlaceRevision,matrix_profile:h.matrix.matrixProfile,
    matrix_entries:h.matrix.matrixEntries,matrix_provenance:h.matrix.matrixProvenance};
  const policies:Row[]=[{tenant_id:id(1),policy_digest:h.selection.contactPolicy.digest,policy_content:h.contactContent,
    accepted_by:id(4),accepted_at:h.selection.contactPolicy.acceptedAt,acceptance_authority_ref:h.selection.contactPolicy.authorityRef,exact_milliseconds:true},
  {tenant_id:id(1),policy_digest:input.policyRevision,policy_content:POLICY_V2,accepted_by:id(4),accepted_at:"2026-10-14T00:00:00.000Z",acceptance_authority_ref:"explicit unit ride acceptance"}];
  const occurrence:Row={tenant_id:id(1),occurrence_id:id(2),revision:1,input_version:2,status:"scheduled",kind:"sunday"};
  const calls:string[]=[],writes:unknown[][]=[];let before=(_sql:string)=>{},conflict=false;
  const tx:PublicationTx={async query<T extends Row>(sql:string,args:readonly unknown[]=[]):Promise<T[]>{
    assert.equal(this,tx);calls.push(sql);before(sql);
    let rows:Row[]=[];
    if(sql===IDENTITY)rows=[identity];else if(sql===OCCURRENCE)rows=[occurrence];else if(sql===CONTEXT)rows=[context];
    else if(sql===POLICY)rows=policies;else if(sql===INSERT){writes.push(structuredClone([...args]));rows=conflict?[]:[{configuration_revision:h.selection.configurationRevision}];}
    else if(sql===DESIGNATIONS)rows=h.designationRows;
    else assert.ok(sql===AUTHORITY || sql===INPUT);
    return structuredClone(rows) as T[];
  }};
  return{tx,qualification,input,identity,context,policies,occurrence,calls,writes,designationRows:h.designationRows,
    set before(fn:typeof before){before=fn;},set conflict(v:boolean){conflict=v;}};
}
test("provisioning21 continues same owner Tx/new context epoch and never creates acceptance",async()=>{
  // what_bug_this_catches: new config is retrofitted into an old epoch or acceptance is fabricated by a source writer.
  const h=await provisioningFixture();await provisionStoredProducerConfiguration(h.tx,h.qualification,h.input);
  assert.equal(h.writes.length,1);assert.ok(h.calls.indexOf(AUTHORITY)<h.calls.indexOf(OCCURRENCE));
  assert.ok(h.calls.indexOf(OCCURRENCE)<h.calls.indexOf(INPUT));assert.ok(h.calls.indexOf(POLICY)<h.calls.indexOf(INSERT));
  assert.equal(h.writes[0]![5],2);assert.equal(h.writes[0]![11],h.input.selection.contactPolicy.digest);
  assert.doesNotMatch(h.calls.join("\n"),/INSERT INTO public\.dispatch_policy_acceptance|BEGIN|COMMIT|SET ROLE/);
});
test("owner provisioner qualifies actual accepted designation references before immutable config insertion",async()=>{
  // what_bug_this_catches: owner writer accepts an approved-looking JSON list from a foreign tenant/contact owner.
  const h=await provisioningFixture({contactContent:designationContent()});
  await provisionStoredProducerConfiguration(h.tx,h.qualification,h.input);
  assert.ok(h.calls.indexOf(POLICY)<h.calls.indexOf(DESIGNATIONS));assert.ok(h.calls.indexOf(DESIGNATIONS)<h.calls.indexOf(INSERT));
  const foreign=await provisioningFixture({contactContent:designationContent()});foreign.designationRows.splice(0,1);
  await assert.rejects(provisionStoredProducerConfiguration(foreign.tx,foreign.qualification,foreign.input),/owning transaction must roll back/);
  assert.equal(foreign.writes.length,0);
});
test("old context, target/Tx/role drift, absent contact acceptance and duplicate edition require whole rollback",async()=>{
  // what_bug_this_catches: target DTO authorizes an unrelated Tx or config succeeds without actual accepted policy.
  for(const defect of ["old-context","transaction","target","role","epoch","missing-policy","unaccepted","duplicate"]){
    const h=await provisioningFixture();
    if(defect==="old-context")h.context.context_written_in_this_transaction=false;
    if(defect==="transaction")h.identity.transaction_id="948";
    if(defect==="target")h.identity.database_oid="99999";
    if(defect==="role")h.identity.superuser=false;
    if(defect==="epoch")h.context.source_input_version=1;
    if(defect==="missing-policy")h.policies.splice(0,1);
    if(defect==="unaccepted")h.policies[0]!.accepted_by=null;
    if(defect==="duplicate")h.conflict=true;
    await assert.rejects(provisionStoredProducerConfiguration(h.tx,h.qualification,h.input),/owning transaction must roll back/,defect);
    assert.equal(h.writes.length,defect==="duplicate"?1:0,defect);
  }
});

// what_bug_this_catches: writer identity changed to actual PostgreSQL US but config continuation still required MS.
test("owner config continuation accepts actual microsecond clock and rejects a sub-ms reversal",async()=>{
 const good=await provisioningFixture();good.identity.database_now="2026-10-16T15:00:00.000900Z";
 await provisionStoredProducerConfiguration(good.tx,good.qualification,good.input);
 const bad=await provisioningFixture();let reads=0;bad.before=(sql)=>{if(sql===IDENTITY)bad.identity.database_now=++reads===1?"2026-10-16T15:00:00.000900Z":"2026-10-16T15:00:00.000100Z";};
 await assert.rejects(provisionStoredProducerConfiguration(bad.tx,bad.qualification,bad.input));
});
