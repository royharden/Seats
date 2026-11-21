/** Canonical module over scripted SQL, not PostgreSQL function/RLS evidence. */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import test from "node:test";
import {types as nodeTypes} from "node:util";
import type { Tx } from "@seats/db";
import { authorizeCurrentPurpose, recheckCurrentPurpose, recheckCurrentPurposeSourceIdentity, captureAssistedCommandAuthority, reauthorizeRetainedAssistedPurpose, CurrentAuthorityUnavailableError, type PurposeScope } from "../src/current-purpose.ts";
import { normalizeScopedPurposeScope, readScopedPurposeAuthority, ASSISTED_PURPOSE_AUTHORITY_SQL, STANDING_PURPOSE_AUTHORITY_SQL, REQUEST_PERSON_CONTROL_AUTHORITY_SQL, SCOPED_PURPOSE_CLOCK_SQL, GOVERNANCE_WORK_AUTHORITY_SQL, GOVERNANCE_SEAT_AUTHORITY_SQL, RIDE_OUTCOME_AUTHORITY_SQL } from "../src/scoped-purpose.ts";
const id = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// New F2 regression supplements the preserved current-purpose invocation tests.
test("recovered extended scoped reader ignores function-owned invocation hooks after revocation",async()=>{
 // what_bug_this_catches: restoring richer scopes accidentally restores query.call and permits fabricated current authority.
 const f=fixture(),selected=scopes[0]!;
 const grant=await authorizeCurrentPurpose(f.tx,{userId,sessionId},selected);assert.ok(grant.ok);
 f.state.source=false;let hooks=0;
 Object.defineProperty(f.tx.query,"call",{configurable:true,value:()=>{hooks++;throw Error("owned call");}});
 assert.equal(await recheckCurrentPurpose(f.tx,grant.grant,selected),false);assert.equal(hooks,0);
});
test("personal request controller source identity needs exact genuine private original request-person-leg grant",async()=>{
 // what_bug_this_catches: consumers cast an OWN-only helper or invent another session identity when SQL35 needs original provenance.
 const f=fixture(),selected={tenantId:tenant,purpose:"request-person-control" as const,requestId:id(30),personId:id(31),direction:"outbound" as const};
 const issued=await authorizeCurrentPurpose(f.tx,{userId,sessionId},selected);assert.ok(issued.ok);
 const identity=await recheckCurrentPurposeSourceIdentity(f.tx,issued.grant,selected);
 assert.deepEqual(identity,{userId,sessionId});assert.ok(Object.isFrozen(identity));
 assert.equal(await recheckCurrentPurposeSourceIdentity(f.tx,{...issued.grant},selected),null);
 assert.equal(await recheckCurrentPurposeSourceIdentity({query:f.tx.query},issued.grant,selected),null);
 assert.equal(await recheckCurrentPurposeSourceIdentity(f.tx,issued.grant,{...selected,direction:"return"}),null);
 assert.equal(await recheckCurrentPurposeSourceIdentity(f.tx,issued.grant,{...selected,personId:id(99)}),null);
 f.state.sourceRevision="changed-source";assert.equal(await recheckCurrentPurposeSourceIdentity(f.tx,issued.grant,selected),null);
});
const tenant = id(1), person = id(2), userId = id(3), sessionId = id(4), standingId = id(5), subjectId = id(6);
const scopes: readonly PurposeScope[] = [
  { tenantId: tenant, purpose: "assisted-read", subjectId, companionshipIds: [id(7)], projection: "caseload" },
  { tenantId: tenant, purpose: "assisted-command", subjectId, companionshipIds: [id(7)] },
  { tenantId: tenant, purpose: "standing-read", standingId },
  { tenantId: tenant, purpose: "standing-contact", standingId },
  { tenantId: tenant, purpose: "standing-enroll", seriesId: id(8), participantId: id(9), namedContactId: id(10), contactPointId: id(11) },
  { tenantId: tenant, purpose: "standing-phoned-answer", standingId, namedContactId: id(10) },
  { tenantId: tenant, purpose: "standing-list" },
  { tenantId: tenant, purpose: "request-person-control", requestId: id(30), personId: id(31), direction: "outbound" },
  { tenantId: tenant, purpose: "assisted-factor-command", companionshipId:id(7), enrollmentId:id(41), operation:"review" },
  { tenantId: tenant, purpose: "assisted-factor-command", companionshipId:id(7), enrollmentId:id(41), expectedRevision:3, pendingRosterDigest:"b".repeat(64), operation:"approve", commandId:id(42),commandDigest:"c".repeat(64) },
  { tenantId: tenant, purpose: "assisted-factor-command", companionshipId:id(7), enrollmentId:id(41), operation:"receipt", commandId:id(42) },
  { tenantId:tenant,purpose:"companionship-own-request",companionshipId:id(7),occurrenceId:id(43),rosterGeneration:"2",rosterDigest:"d".repeat(64) },
  {tenantId:tenant,purpose:"governance-work",operation:"read",seatId:"actual-seat-A",workId:null,expectedRevision:null},
  {tenantId:tenant,purpose:"governance-work",operation:"close",seatId:"actual-seat-A",workId:id(50),expectedRevision:3},
  {tenantId:tenant,purpose:"governance-work",operation:"route",seatId:null,workId:id(50),expectedRevision:3},
  {tenantId:tenant,purpose:"governance-seat",operation:"read",seatId:null,handoverId:null,targetPersonId:null,expectedRevision:null},
  {tenantId:tenant,purpose:"governance-seat",operation:"seat-person",seatId:"actual-seat-A",handoverId:null,targetPersonId:id(51),expectedRevision:0},
  {tenantId:tenant,purpose:"governance-seat",operation:"remove-holder",seatId:"actual-seat-A",handoverId:null,targetPersonId:null,expectedRevision:3},
  {tenantId:tenant,purpose:"governance-seat",operation:"propose-handover",seatId:"actual-seat-A",handoverId:null,targetPersonId:id(51),expectedRevision:3},
  {tenantId:tenant,purpose:"governance-seat",operation:"confirm-handover",seatId:null,handoverId:"actual-handover-A",targetPersonId:null,expectedRevision:3},
  {tenantId:tenant,purpose:"governance-seat",operation:"decline-handover",seatId:null,handoverId:"actual-handover-A",targetPersonId:null,expectedRevision:3},
  {tenantId:tenant,purpose:"ride-outcome-command",operation:"record",assignmentId:id(52),sourceEventId:null,expectedRevision:0},
  {tenantId:tenant,purpose:"ride-outcome-command",operation:"correct",assignmentId:id(52),sourceEventId:id(53),expectedRevision:3},
  {tenantId:tenant,purpose:"ride-outcome-command",operation:"resolve-no-show",assignmentId:id(52),sourceEventId:id(53),expectedRevision:3},
  {tenantId:tenant,purpose:"assisted-command",action:"transfer",subjectId,commandId:id(70),expectedVersion:7,toCompanionshipId:id(71)},
  {tenantId:tenant,purpose:"assisted-command",action:"pull-transfer",subjectId,commandId:id(70),expectedVersion:7,fromCompanionshipId:id(72)},
  {tenantId:tenant,purpose:"assisted-command",action:"undo-transfer",subjectId,commandId:id(70),expectedVersion:7,transferId:"Transfer-A1"},
  {tenantId:tenant,purpose:"assisted-command",action:"claim",subjectId,commandId:id(70),expectedVersion:7,confirmationId:id(73)},
  {tenantId:tenant,purpose:"assisted-command",action:"confirm-claim",subjectId,commandId:id(70),expectedVersion:7,linkId:id(74)},
  {tenantId:tenant,purpose:"assisted-command",action:"create-household",subjectId:null,commandId:id(70)},
];
function fixture() {
  const state = { live: true, member: true, source: true, duplicate: false, throws: false, queryMutation: false,
    sourceRevision: "actual-source-7", authorityEpoch: "current-role-contact-session-epoch-3", factor: "2",
    tenantVersion:7,membershipRevision:"3",shared:false,memberSource:true,verificationId:id(44),occupant:id(12), clock: 0, override: {} as Record<string, unknown> };
  const log: Array<{ sql: string; params: readonly unknown[] }> = [];
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    log.push({ sql, params });
    let rows: Record<string, unknown>[];
    if (sql.includes("seats_lock_current_authority")) rows = [{ locked: true }];
    else if (sql.includes("FROM identity_session")) rows = state.live ? [{ id: params[0], user_id: params[1], expires_at: "2026-10-19T00:00:00.000000Z" }] : [];
    else if (sql.includes("seats_authorize")) rows = [{ person_id: person, tenant_id: params[1], capabilities: state.member ? ["member"] : [] }];
    else if (sql.includes("seats_set_context")) rows = [];
    else if (sql.includes("FROM occurrence")) rows=[{occurrence_id:params[0]}];
    else if (sql.includes("membership_revision")) rows = [{ capabilities: ["member"], version: state.tenantVersion, membership_revision: state.membershipRevision }];
    else if(sql.includes("member-session:source-start"))rows=[{observed_at:`2026-10-18T03:00:00.${String(state.clock+=2).padStart(6,"0")}Z`}];
    else if(sql.includes("seats_read_member_session_factor")){const at=`2026-10-18T03:00:00.${String(state.clock+=2).padStart(6,"0")}Z`;rows=[{session_id:sessionId,user_id:userId,tenant_id:tenant,principal_id:person,session_kind:state.shared?"companionship":"individual",companionship_id:state.shared?id(7):null,factor_generation:state.shared?state.factor:null,verification_id:state.shared?state.verificationId:null,acting_occupant_id:state.shared?state.occupant:null,credential_version:state.shared?"e".repeat(64):null,authority_revision:"a".repeat(64),observed_at:at,valid_until:"2026-10-18T03:01:00.000000Z",source_ref:state.shared?"assisted24:member-session:companionship:"+id(7):"assisted24:member-session:individual:"+person,checked_at:at,actor_role:"seats_app",login_role:"seats_app",isolation:"read committed"}];if(!state.memberSource)rows=[];}
    else if (sql === SCOPED_PURPOSE_CLOCK_SQL) rows = [{ observed_at: `2026-10-18T03:00:00.${String(state.clock += 2).padStart(6, "0")}Z` }];
    else if (sql === ASSISTED_PURPOSE_AUTHORITY_SQL || sql === STANDING_PURPOSE_AUTHORITY_SQL || sql === REQUEST_PERSON_CONTROL_AUTHORITY_SQL || sql === GOVERNANCE_WORK_AUTHORITY_SQL || sql === GOVERNANCE_SEAT_AUTHORITY_SQL || sql === RIDE_OUTCOME_AUTHORITY_SQL) {
      if (state.throws) throw new Error("function/table unavailable");
      const purpose = params[3] as string;
      const scope = JSON.parse(params[4] as string) as Record<string, unknown>;
      const own=purpose==="companionship-own-request",wml=purpose==="assisted-factor-command";
      const full=purpose==="assisted-command"&&typeof scope.action==="string";
      const assisted = purpose.startsWith("assisted-");
      const authenticate=purpose==="assisted-authenticate";
      const personControl=purpose==="request-person-control";
      const roleWork=purpose==="governance-work",roleSeat=purpose==="governance-seat",outcome=purpose==="ride-outcome-command";
      const kind = full?"acting-companionship":roleWork?(scope.seatId===null?"super-leader":"seat-holder"):roleSeat?(["seat-person","remove-holder","confirm-handover"].includes(String(scope.operation))?"super-leader":"seat-holder"):outcome?"configured-seat":wml?"ward-mission-leader":own?"owning-companionship":personControl?"claimed-person-controller":authenticate?"companionship-authentication":assisted ? scope.projection==="pull-preview"?"pull-preview":"owning-companionship" : purpose === "standing-enroll" ? "enrollment-coordinator"
        : purpose === "standing-phoned-answer" ? "chase-coordinator" : purpose === "standing-list" ? "self-list" : "named-contact";
      const micros = (state.clock += 2);
      const stamp = (v: number) => `2026-10-18T03:00:00.${String(v).padStart(6, "0")}Z`;
      const row = { session_id: sessionId, user_id: userId, principal_id: person, tenant_id: tenant, purpose, scope,
        source_ref: full?"assisted24:command-factor:"+id(7):roleWork?"governance37:work:"+"f".repeat(64):roleSeat?"governance37:seat:"+"f".repeat(64):wml?"governance25:assignment:actual-WML-assignment":own?"assisted24:own-party:"+id(7):personControl?`request35:person-control:${scope.requestId}:${scope.personId}:${scope.direction}:${id(32)}`:purpose === "standing-list" ? "standing26:self-list:" + person : "current actual source rows", source_revision: roleWork||roleSeat?createHash("sha256").update(state.sourceRevision).digest("hex"):state.sourceRevision, authority_epoch: roleWork||roleSeat?"3":state.authorityEpoch,
        observed_at: stamp(micros), checked_at: stamp(micros + 1), valid_until: "2026-10-18T03:01:00.000000Z", authority_kind: kind,
        acting_occupant_id: own||((personControl||wml)&&state.shared)||(assisted&&!authenticate&&!wml) ? state.occupant : null, second_factor_generation: own||((personControl||wml)&&state.shared)||(assisted&&!authenticate&&!wml) ? state.factor : null, ...state.override };
      rows = state.source&&(!full||scope.action==="create-household"||scope.expectedVersion===7) ? [row] : [];
      if (state.duplicate && state.source) rows.push({ ...row });
      if (state.queryMutation) tx.query = async () => [];
    } else throw new Error("unexpected scripted source SQL");
    return rows as T[];
  } };
  return { state, log, tx, identity: { userId, sessionId } };
}

test("pre-factor assisted authentication binds exactly one live shared account scope and grants no caseload",async()=>{
  // what_bug_this_catches: factor issuance requires an existing factor, or pre-factor login becomes caseload/occupant permission.
  const scope:PurposeScope={tenantId:tenant,purpose:"assisted-authenticate",companionshipIds:[id(7)]},f=fixture();
  const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);assert.ok(await recheckCurrentPurpose(f.tx,a.grant,scope));
  assert.equal(await recheckCurrentPurpose(f.tx,a.grant,{tenantId:tenant,purpose:"assisted-read",subjectId:null,companionshipIds:[id(7)],projection:"caseload"}),false);
  for(const companionshipIds of [[],[id(7),id(8)],Array(1)])assert.equal(normalizeScopedPurposeScope({...scope,companionshipIds}),null);
  assert.equal(normalizeScopedPurposeScope({...scope,subjectId:null}),null);
  for(const override of [{authority_kind:"owning-companionship"},{acting_occupant_id:id(12)},{second_factor_generation:"verified"}]){
    const h=fixture();h.state.override=override;assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,scope)).ok,false);}
  f.state.authorityEpoch="actual-current-companion-or-credential-epoch";assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
});

test("verified recipient pull preview remains a distinct one-companionship projection",async()=>{
  // what_bug_this_catches: limited unrelated-person chooser inherits full caseload or accepts pre-factor authentication.
  const scope:PurposeScope={tenantId:tenant,purpose:"assisted-read",subjectId:null,companionshipIds:[id(7)],projection:"pull-preview"},f=fixture();
  const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);assert.ok(await recheckCurrentPurpose(f.tx,a.grant,scope));
  assert.equal(await recheckCurrentPurpose(f.tx,a.grant,{...scope,projection:"caseload"}),false);
  assert.equal(normalizeScopedPurposeScope({...scope,companionshipIds:[id(7),id(8)]}),null);
  for(const override of [{authority_kind:"owning-companionship"},{authority_kind:"companionship-authentication"},
    {acting_occupant_id:null},{second_factor_generation:null}]){const h=fixture();h.state.override=override;
    assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,scope)).ok,false);}
  const h=fixture();h.state.override={authority_kind:"pull-preview"};assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,{...scope,projection:"caseload"})).ok,false);
});

// what_bug_this_catches: recognized names quietly use member/calendar authority
// without the exact current fixed source and original-session lock order.
for (const scope of scopes) test(`${scope.purpose}${"operation" in scope?":"+scope.operation:""} requires fixed current DATA after original session authority lock`, async () => {
  const f = fixture();if(scope.purpose==="companionship-own-request"||(scope.purpose==="assisted-command"&&scope.action!==undefined))f.state.shared=true;
  const result = await authorizeCurrentPurpose(f.tx, f.identity, scope);
  assert.ok(result.ok); assert.equal(result.grant.scope?.purpose, scope.purpose);
  const source = f.log.findIndex(v => v.sql === ASSISTED_PURPOSE_AUTHORITY_SQL || v.sql === STANDING_PURPOSE_AUTHORITY_SQL || v.sql === REQUEST_PERSON_CONTROL_AUTHORITY_SQL || v.sql === GOVERNANCE_WORK_AUTHORITY_SQL || v.sql === GOVERNANCE_SEAT_AUTHORITY_SQL || v.sql === RIDE_OUTCOME_AUTHORITY_SQL);
  const lock = f.log.findIndex(v => v.sql.includes("seats_lock_current_authority"));
  assert.ok(lock >= 0 && source > lock);
  assert.deepEqual(f.log[source]!.params.slice(0, 4), [sessionId, userId, tenant, scope.purpose]);
  assert.ok(await recheckCurrentPurpose(f.tx, result.grant, scope));
  f.state.source = false; assert.equal(await recheckCurrentPurpose(f.tx, result.grant, scope), false);
});

test("new scopes normalize UUIDs and sorted dense IDs; all required keys and exact scope remain bound", async () => {
  const f = fixture();
  const scope: PurposeScope = { tenantId: tenant.toUpperCase(), purpose: "assisted-read", subjectId: subjectId.toUpperCase(),
    companionshipIds: [id(9).toUpperCase(), id(7)], projection: "caseload" };
  const a = await authorizeCurrentPurpose(f.tx, f.identity, scope);
  const b = await authorizeCurrentPurpose(f.tx, f.identity, { projection: "caseload", companionshipIds: [id(7), id(9)],
    subjectId, purpose: "assisted-read", tenantId: tenant });
  assert.ok(a.ok && b.ok); assert.equal(a.grant.authorityRevision, b.grant.authorityRevision);
  assert.ok(Object.isFrozen(a.grant.scope));
  assert.ok(Object.isFrozen(a.grant.scope && "companionshipIds" in a.grant.scope ? a.grant.scope.companionshipIds : undefined));
  assert.equal(await recheckCurrentPurpose(f.tx, a.grant, { ...scope, subjectId: id(13) }), false);
  assert.equal(await recheckCurrentPurpose(f.tx, a.grant, { ...scope, companionshipIds: [id(14)] }), false);
  const sparse: string[] = []; sparse.length = 1;
  for (const invalid of [
    { tenantId: tenant, purpose: "assisted-read" }, { ...scope, companionshipIds: sparse },
    { ...scope, companionshipIds: [id(7), id(7).toUpperCase()] }, { ...scope, subjectId: undefined },
    { ...scope, role: "super-leader" }, { ...scope, permission: true }, { ...scope, occurrenceId: undefined },
    { ...scope, projection: "placement", subjectId: null },
  ]) {
    const before = f.log.length;
    assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, invalid as unknown as PurposeScope)).ok, false);
    assert.equal(f.log.length, before);
  }
});

// what_bug_this_catches: copied/foreign-Tx grants or a replaceable SQL callback
// substitute for current canonical source authority.
test("private scoped grants reject copies, JSON, foreign Tx and changed query before source read", async () => {
  const f = fixture(), scope = scopes[0]!;
  const a = await authorizeCurrentPurpose(f.tx, f.identity, scope); assert.ok(a.ok);
  const before = f.log.length;
  assert.equal(await recheckCurrentPurpose(f.tx, { ...a.grant }, scope), false);
  assert.equal(await recheckCurrentPurpose(f.tx, JSON.parse(JSON.stringify(a.grant)), scope), false);
  assert.equal(await recheckCurrentPurpose({ query: f.tx.query }, a.grant, scope), false);
  assert.equal(f.log.length, before);
  f.tx.query = async () => [];
  assert.equal(await recheckCurrentPurpose(f.tx, a.grant, scope), false);
});

for (const [name, override] of Object.entries({
  principal: { principal_id: id(20) }, session: { session_id: id(20) }, user: { user_id: id(20) }, tenant: { tenant_id: id(20) },
  purpose: { purpose: "calendar-read" }, scope: { scope: { tenantId: tenant, purpose: "standing-read", standingId: id(20) } },
  unknownScopeField: { scope: { tenantId: tenant, purpose: "standing-read", standingId, role: "member" } },
  sourceRef: { source_ref: "" }, sourceRevision: { source_revision: "" }, authorityEpoch: { authority_epoch: "" },
  expired: { valid_until: "2026-10-18T03:00:00.000004Z" }, equalExpiry: { valid_until: "2026-10-18T03:00:00.000005Z" },
  futureObservation: { observed_at: "2026-10-18T03:00:01.000000Z" }, invalidZone: { observed_at: "2026-10-18T03:00:00+24:00" },
  oldButUnexpired: { observed_at: "2026-10-18T03:00:00.000001Z" },
  unsupportedPrecision: { observed_at: "2026-10-18T03:00:00.0000001Z" },
  lostMicroseconds: { observed_at: new Date("2026-10-18T03:00:00Z") }, tooLongExpiry: { valid_until: "2026-10-20T00:00:00Z" },
  wrongAudience: { authority_kind: "super-leader" }, extraRowField: { callerPermission: true },
})) test(`fixed source refuses ${name} DATA`, async () => {
  const f = fixture(); f.state.override = override;
  assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, scopes[2]!)).ok, false);
});

test("absent/duplicate source or original session/member fails; missing function throws rollback-required error", async () => {
  for (const state of [{ source: false }, { duplicate: true }, { live: false }, { member: false }, { queryMutation: true }]) {
    const f = fixture(); Object.assign(f.state, state);
    assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, scopes[2]!)).ok, false);
  }
  const f = fixture(); f.state.throws = true;
  await assert.rejects(authorizeCurrentPurpose(f.tx, f.identity, scopes[2]!), CurrentAuthorityUnavailableError);
});

test("source revision, actual authority epoch and verified factor generation revoke genuine old grants", async () => {
  for (const field of ["sourceRevision", "authorityEpoch", "factor"] as const) {
    const f = fixture(), scope = scopes[0]!;
    const a = await authorizeCurrentPurpose(f.tx, f.identity, scope); assert.ok(a.ok);
    f.state[field] = "actual-current-generation-changed";
    assert.equal(await recheckCurrentPurpose(f.tx, a.grant, scope), false);
    const final = await authorizeCurrentPurpose(f.tx, f.identity, scope); assert.ok(final.ok);
    assert.ok(await recheckCurrentPurpose(f.tx, final.grant, scope));
  }
});

test("microsecond backward current clock poisons shared original-Tx history and never passes a later recheck", async () => {
  const f = fixture(), scope = scopes[2]!;
  const a = await authorizeCurrentPurpose(f.tx, f.identity, scope); assert.ok(a.ok);
  f.state.override = { observed_at: "2026-10-18T03:00:00.000002Z", checked_at: "2026-10-18T03:00:00.000004Z" };
  assert.equal(await recheckCurrentPurpose(f.tx, a.grant, scope), false);
  f.state.override = {};
  assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, scope)).ok, false);
});

test("owning companionship requires actual acting occupant and current second-factor generation", async () => {
  for (const override of [{ acting_occupant_id: null }, { second_factor_generation: null }, { second_factor_generation: "" }]) {
    const f = fixture(); f.state.override = override;
    assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, scopes[0]!)).ok, false);
  }
  const f = fixture();
  assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, { tenantId: tenant, purpose: "assisted-read", subjectId: null,
    companionshipIds: [], projection: "caseload" })).ok, false);
});

test("assigned placement receives only explicit subject projection; current WML ward scope requires real source", async () => {
  const f = fixture(); f.state.override = { authority_kind: "assigned-placement", acting_occupant_id: null, second_factor_generation: null };
  assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, scopes[0]!)).ok, false);
  assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, scopes[1]!)).ok, false);
  const placement: PurposeScope = { tenantId: tenant, purpose: "assisted-read", subjectId, companionshipIds: [], projection: "placement" };
  assert.ok((await authorizeCurrentPurpose(f.tx, f.identity, placement)).ok);
  f.state.override = { authority_kind: "ward-mission-leader", acting_occupant_id: null, second_factor_generation: null };
  const ward: PurposeScope = { tenantId: tenant, purpose: "assisted-read", subjectId: null, companionshipIds: [], projection: "caseload" };
  assert.ok((await authorizeCurrentPurpose(f.tx, f.identity, ward)).ok);
  f.state.source = false; assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, ward)).ok, false);
});

test("standing audience distinction preserves participant reads and named-contact restrictive final reauthorization", async () => {
  const f = fixture(); f.state.override = { authority_kind: "participant" };
  assert.ok((await authorizeCurrentPurpose(f.tx, f.identity, scopes[2]!)).ok);
  assert.equal((await authorizeCurrentPurpose(f.tx, f.identity, scopes[3]!)).ok, false);
  f.state.override = {};
  const initial = await authorizeCurrentPurpose(f.tx, f.identity, scopes[3]!); assert.ok(initial.ok);
  // Domain stop/decline advances source version while retaining actual named-contact
  // relationship. No SMS consent field confers or removes this web authority.
  f.state.sourceRevision = "standing-version-after-own-restrictive-stop";
  assert.equal(await recheckCurrentPurpose(f.tx, initial.grant, scopes[3]!), false);
  const final = await authorizeCurrentPurpose(f.tx, f.identity, scopes[3]!); assert.ok(final.ok);
  assert.ok(await recheckCurrentPurpose(f.tx, final.grant, scopes[3]!));
});

test("every standing enrollment subject/contact/source key is required and bound", () => {
  const enrollment = scopes[4]!;
  for (const key of ["seriesId", "participantId", "namedContactId", "contactPointId"]) {
    const missing = { ...enrollment } as Record<string, unknown>; delete missing[key];
    assert.equal(normalizeScopedPurposeScope(missing), null);
  }
  assert.equal(normalizeScopedPurposeScope({ ...scopes[5], namedContactId: undefined }), null);
});

test("standing own-list has a closed principal-bound directory grant, never a record or contact grant", async () => {
  // what_bug_this_catches: fake standing IDs or an ordinary participant witness
  // authorizing a directory before real source26 own-relationship enumeration.
  const scope: PurposeScope = { tenantId: tenant, purpose: "standing-list" }, f = fixture();
  const a = await authorizeCurrentPurpose(f.tx, f.identity, scope); assert.ok(a.ok);
  assert.equal(await recheckCurrentPurpose(f.tx, a.grant, {tenantId:tenant,purpose:"standing-read",standingId}), false);
  assert.equal(await recheckCurrentPurpose(f.tx, a.grant, {tenantId:tenant,purpose:"standing-contact",standingId}), false);
  for (const extra of [{standingId}, {occurrenceId:id(8)}, {principalId:person}, {role:"member"}, {companionshipIds:[]}])
    assert.equal(normalizeScopedPurposeScope({...scope,...extra}), null);
  for (const override of [{authority_kind:"participant"}, {authority_kind:"named-contact"},
    {source_ref:"standing26:self-list:"+id(99)}, {acting_occupant_id:id(12)}, {second_factor_generation:"2"}]) {
    const h = fixture(); h.state.override=override; assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,scope)).ok,false);
  }
  f.state.sourceRevision="actual-own-relationship-set-changed";
  assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope), false);
  const h=fixture();h.state.source=false;assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,scope)).ok,false);
});

// what_bug_this_catches: request-own or historical claim XID grants later per-person/leg control.
test("claimed person controller is a distinct current request/person/leg source and never an alias",async()=>{
 const scope:PurposeScope={tenantId:tenant,purpose:"request-person-control",requestId:id(30),personId:id(31),direction:"outbound"};
 const f=fixture(),a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 for(const other of [{...scope,requestId:id(39)},{...scope,personId:id(39)},{...scope,direction:"return" as const},
  {tenantId:tenant,purpose:"request-own" as const},{tenantId:tenant,purpose:"household-request" as const}])
  assert.equal(await recheckCurrentPurpose(f.tx,a.grant,other),false);
 for(const override of [{authority_kind:"owning-companionship"},{authority_kind:"participant"},
  {acting_occupant_id:id(40)},{second_factor_generation:"1"},{source_ref:"request35:person-control:copied"},
  {source_ref:`request35:person-control:${id(30)}:${id(31)}:return:${id(32)}`}]){
  const h=fixture();h.state.override=override;assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,scope)).ok,false);
 }
 f.state.sourceRevision="actual35-current-control-incarnation-or-revision-changed";
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
 const fresh=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(fresh.ok);
 assert.equal(await recheckCurrentPurpose(f.tx,{...fresh.grant},scope),false);
 assert.equal(await recheckCurrentPurpose({query:f.tx.query},fresh.grant,scope),false);
});

test("request person control normalizer rejects missing/extra and unsupported leg scope before SQL",async()=>{
 // what_bug_this_catches: whole-party or caller-controller data enters the narrow source35 scope.
 const scope={tenantId:tenant,purpose:"request-person-control",requestId:id(30),personId:id(31),direction:"outbound"};
 for(const invalid of [{...scope,direction:"both"},{...scope,personId:null},{...scope,requestId:undefined},
  {...scope,controllerId:person},{...scope,claimTransactionId:"1234"},{...scope,occurrenceId:id(9)},
  {...scope,allow:true},{...scope,scope:{kind:"ward"}}]){
  const f=fixture();assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,invalid as unknown as PurposeScope)).ok,false);assert.equal(f.log.length,0);
 }
});


test("WML enrollment operations pin pending version/digest and exact command without broad governance privilege",async()=>{
 // what_bug_this_catches: flat super-leader or review/receipt grant silently authorizes create-only approval.
 const review=scopes[8]!,approve=scopes[9]!,receipt=scopes[10]!;
 const f=fixture(),a=await authorizeCurrentPurpose(f.tx,f.identity,approve);assert.ok(a.ok);
 assert.equal(a.actor.capabilities.includes("super-leader"),false);
 for(const other of [review,receipt,{...approve,expectedRevision:4},{...approve,pendingRosterDigest:"f".repeat(64)},
  {...approve,commandId:id(45)},{...approve,commandDigest:"f".repeat(64)},{tenantId:tenant,purpose:"governance-manage" as const}])
  assert.equal(await recheckCurrentPurpose(f.tx,a.grant,other),false);
 for(const override of [{authority_kind:"super-leader"},{authority_kind:"owning-companionship"},{acting_occupant_id:id(12)},
  {second_factor_generation:"2"},{source_ref:"flat membership super-leader"}]){
  const h=fixture();h.state.override=override;assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,approve)).ok,false);
 }
 f.state.sourceRevision="actualpendingapprovalowntransition-or-role-revision";
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,approve),false);
 const current=await authorizeCurrentPurpose(f.tx,f.identity,approve);assert.ok(current.ok);
 assert.ok(await recheckCurrentPurpose(f.tx,current.grant,approve));
 const missing=fixture();missing.state.memberSource=false;
 assert.equal((await authorizeCurrentPurpose(missing.tx,missing.identity,approve)).ok,false);
});

test("exact enrollment scope has distinct closed review approve receipt shapes and actual canonical revision integers",()=>{
 // what_bug_this_catches: review callbacks/extra actor/forged write operation and lossy numeric version enter authority.
 const review=scopes[8]!,approve=scopes[9]!;
 for(const invalid of [{...scopes[10],expectedRevision:3},{...scopes[10],pendingRosterDigest:"b".repeat(64)},{...scopes[10],commandDigest:"c".repeat(64)},{...scopes[10],commandId:undefined},{...review,commandId:id(42)},{...review,commandDigest:"c".repeat(64)},
  {...approve,commandId:undefined},{...approve,commandDigest:"short"},{...approve,operation:"write"},
  {...approve,expectedRevision:"3"},{...approve,expectedRevision:3.5},
  {...approve,expectedRevision:0},{...approve,expectedRevision:2147483648},
  {...approve,expectedRevision:NaN},{...approve,allow:true},{...approve,role:"ward-mission-leader"}])
  assert.equal(normalizeScopedPurposeScope(invalid),null);
});

test("OWN roster purpose requires same actual shared classification selected human and generation",async()=>{
 // what_bug_this_catches: ordinary member or other shared human manufactures a mapped-roster party witness.
 const scope=scopes[11]! as Extract<PurposeScope,{purpose:"companionship-own-request"}>,f=fixture();f.state.shared=true;
 const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 for(const other of [{...scope,occurrenceId:id(45)},{...scope,companionshipId:id(45)},
  {...scope,rosterDigest:"f".repeat(64)},{...scope,rosterGeneration:"3"},{tenantId:tenant,purpose:"household-request" as const}])
  assert.equal(await recheckCurrentPurpose(f.tx,a.grant,other),false);
 for(const override of [{authority_kind:"ward-mission-leader"},{acting_occupant_id:id(45)},
  {second_factor_generation:"3"},{source_ref:"assisted24:own-party:"+id(45)}]){
  const h=fixture();h.state.shared=true;h.state.override=override;
  assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,scope)).ok,false);
 }
 const individual=fixture();assert.equal((await authorizeCurrentPurpose(individual.tx,individual.identity,scope)).ok,false);
 const missing=fixture();missing.state.shared=true;missing.state.memberSource=false;
 assert.equal((await authorizeCurrentPurpose(missing.tx,missing.identity,scope)).ok,false);
 f.state.verificationId=id(46);assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
 const fresh=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(fresh.ok);
 assert.equal(await recheckCurrentPurpose(f.tx,{...fresh.grant},scope),false);
});

test("source35 shared controller witness agrees with actual24 classification without individual fallback",async()=>{
 // what_bug_this_catches: source35 drops or substitutes actual selected human for a real shared controller.
 const scope=scopes[7]!,f=fixture();f.state.shared=true;
 const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 for(const override of [{acting_occupant_id:null,second_factor_generation:null},{acting_occupant_id:id(45)},
  {second_factor_generation:"3"},{acting_occupant_id:null},{second_factor_generation:null}]){
  const h=fixture();h.state.shared=true;h.state.override=override;
  assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,scope)).ok,false);
 }
 f.state.occupant=id(45);assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
});

test("closed scoped input rejects accessor symbol and inherited fields without evaluating callbacks",()=>{
 // what_bug_this_catches: descriptor getters or prototype authority fields become normalized SQL source facts.
 const scope=scopes[9]!,accessor={...scope};let calls=0;
 Object.defineProperty(accessor,"commandId",{enumerable:true,get(){calls++;return id(42);}});
 assert.equal(normalizeScopedPurposeScope(accessor),null);assert.equal(calls,0);
 assert.equal(normalizeScopedPurposeScope({...scope,[Symbol("allow")]:true}),null);
 const inherited=Object.create(scope) as unknown;assert.equal(normalizeScopedPurposeScope(inherited),null);
});


test("current grant entry captures own DATA selectors without invoking accessor identity or scope",async()=>{
 // what_bug_this_catches: a JS getter substitutes different original identity/scope values around authorization awaits.
 const f=fixture(),scope=scopes[9]!,accessor={...scope};let calls=0;
 Object.defineProperty(accessor,"purpose",{enumerable:true,get(){calls++;return "assisted-factor-command";}});
 assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,accessor as PurposeScope)).ok,false);assert.equal(calls,0);assert.equal(f.log.length,0);
 const identity={...f.identity};Object.defineProperty(identity,"userId",{enumerable:true,get(){calls++;return userId;}});
 assert.equal((await authorizeCurrentPurpose(f.tx,identity,scope)).ok,false);assert.equal(calls,0);assert.equal(f.log.length,0);
 const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 const expected={...scope};Object.defineProperty(expected,"commandId",{enumerable:true,get(){calls++;return id(42);}});
 const before=f.log.length;assert.equal(await recheckCurrentPurpose(f.tx,a.grant,expected as PurposeScope),false);
 assert.equal(calls,0);assert.equal(f.log.length,before);
});

test("malformed source does not hide a backwards database clock from a later fresh grant",async()=>{
 // what_bug_this_catches: bad source identity rows discard clock evidence and allow a future grant in the poisoned original Tx.
 const f=fixture(),scope=scopes[7]!,a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 f.state.override={principal_id:id(99),observed_at:"2026-10-18T03:00:00.000001Z",checked_at:"2026-10-18T03:00:00.000002Z"};
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
 f.state.override={};assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,scope)).ok,false);
});


for(const scope of scopes.slice(12,24))test(`${scope.purpose}:${"operation" in scope?scope.operation:""} rejects ordinary membership or copied role grant`,async()=>{
 // what_bug_this_catches: caller role labels/flat member capability or real shared account bypass exact configured source37/36 permission.
 const f=fixture(),a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 assert.equal(a.actor.capabilities.includes("super-leader"),false);
 assert.equal(await recheckCurrentPurpose(f.tx,{...a.grant},scope),false);
 assert.equal(await recheckCurrentPurpose({query:f.tx.query},a.grant,scope),false);
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,{tenantId:tenant,purpose:"governance-manage"}),false);
 const missing=fixture();missing.state.source=false;assert.equal((await authorizeCurrentPurpose(missing.tx,missing.identity,scope)).ok,false);
 const absent=fixture();absent.state.throws=true;await assert.rejects(authorizeCurrentPurpose(absent.tx,absent.identity,scope),CurrentAuthorityUnavailableError);
 const shared=fixture();shared.state.shared=true;assert.equal((await authorizeCurrentPurpose(shared.tx,shared.identity,scope)).ok,false);
 const wrong=fixture();wrong.state.override={authority_kind:"named-contact"};assert.equal((await authorizeCurrentPurpose(wrong.tx,wrong.identity,scope)).ok,false);
 f.state.sourceRevision="current role-term permission-work-source CAS changed";
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
});

test("governance and outcome scopes reject unselected directory rights and mismatched mutation selectors",()=>{
 // what_bug_this_catches: one configured role grants arbitrary other seat/person/work/outcome mutation.
 const work=scopes[12]!,seat=scopes[16]!,outcome=scopes[21]!;
 const invalid=[{...work,workId:id(50)},{...work,expectedRevision:0},{...work,seatId:" padded "},
  {...work,seatId:"x".repeat(201)},{...scopes[13],workId:null},{...scopes[13],expectedRevision:0},
  {...seat,handoverId:"other"},{...seat,targetPersonId:null},{...seat,expectedRevision:-1},
  {...scopes[15],seatId:"actual-seat-A"},{...scopes[17],targetPersonId:id(51)},
  {...scopes[19],seatId:"actual-seat-A"},{...scopes[20],handoverId:null},
  {...outcome,sourceEventId:id(53)},{...scopes[22],sourceEventId:null},{...outcome,expectedRevision:1.5},
  {...outcome,personIds:[id(99)]},{...outcome,capability:"ride-outcome-record"},{...work,permission:true}];
 for(const scope of invalid)assert.equal(normalizeScopedPurposeScope(scope),null,JSON.stringify(scope));
});

test("source37 audience separation enforces exact superleader mutations and fallback route",async()=>{
 // what_bug_this_catches: own-seat holder can seat/remove/confirm or read arbitrary fallback work.
 for(const scope of [scopes[14]!,scopes[16]!,scopes[17]!,scopes[19]!]){
  const f=fixture();f.state.override={authority_kind:"seat-holder"};assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,scope)).ok,false);
 }
 const f=fixture(),scope=scopes[22]!,a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,{...scope,assignmentId:id(60)} as PurposeScope),false);
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,{...scope,sourceEventId:id(60)} as PurposeScope),false);
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,{...scope,expectedRevision:4} as PurposeScope),false);
});


test("OWN source identity accessor requires actual current private roster grant and returns only frozen original identity",async()=>{
 // what_bug_this_catches: caller-provided session/user or stale/copied grant becomes mapped-roster source permission.
 const f=fixture(),scope=scopes[11]! as Extract<PurposeScope,{purpose:"companionship-own-request"}>;f.state.shared=true;
 const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 const identity=await recheckCurrentPurposeSourceIdentity(f.tx,a.grant,scope);assert.deepEqual(identity,f.identity);assert.ok(Object.isFrozen(identity));
 assert.equal(await recheckCurrentPurposeSourceIdentity(f.tx,{...a.grant},scope),null);
 assert.equal(await recheckCurrentPurposeSourceIdentity({query:f.tx.query},a.grant,scope),null);
 assert.equal(await recheckCurrentPurposeSourceIdentity(f.tx,a.grant,{...scope,rosterDigest:"f".repeat(64)}),null);
 f.state.sourceRevision="actual-roster-current-source-changed";
 assert.equal(await recheckCurrentPurposeSourceIdentity(f.tx,a.grant,scope),null);
});


test("WML factor scope mirrors actual24 shared selected human without an individual fallback",async()=>{
 // what_bug_this_catches: shared WML role drops or changes the current selected-human classification at protected approval.
 const scope=scopes[9]!,f=fixture();f.state.shared=true;
 const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 for(const override of [{acting_occupant_id:null,second_factor_generation:null},{acting_occupant_id:id(99)},{second_factor_generation:"3"}]){
  const h=fixture();h.state.shared=true;h.state.override=override;assert.equal((await authorizeCurrentPurpose(h.tx,h.identity,scope)).ok,false);
 }
 f.state.verificationId=id(99);assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
});


for(const scope of scopes.slice(24))test(`full assisted action ${"action" in scope?scope.action:""} binds only exact route-known selectors`,async()=>{
 // what_bug_this_catches: affected owner lookup or caller companionship DTO becomes command permission before real full source.
 const f=fixture();f.state.shared=true;const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 assert.equal(await recheckCurrentPurpose(f.tx,{...a.grant},scope),false);
 assert.equal(await recheckCurrentPurpose({query:f.tx.query},a.grant,scope),false);
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,{tenantId:tenant,purpose:"assisted-command",subjectId,companionshipIds:[id(7)]}),false);
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,{...scope,commandId:id(99)} as PurposeScope),false);
 const individual=fixture();assert.equal((await authorizeCurrentPurpose(individual.tx,individual.identity,scope)).ok,false);
 const missing=fixture();missing.state.shared=true;missing.state.source=false;assert.equal((await authorizeCurrentPurpose(missing.tx,missing.identity,scope)).ok,false);
 const oldOwnerLabel=fixture();oldOwnerLabel.state.shared=true;oldOwnerLabel.state.override={authority_kind:"owning-companionship"};
 assert.equal((await authorizeCurrentPurpose(oldOwnerLabel.tx,oldOwnerLabel.identity,scope)).ok,false,"original sender is not mislabeled current owner");
 f.state.sourceRevision="actualcurrent fullaction owner-transfer revision changed";
 assert.equal(await recheckCurrentPurpose(f.tx,a.grant,scope),false);
});

test("full action normalizer admits actual household envelope without fake version and denies owner/context selectors",()=>{
 // what_bug_this_catches: dummy household version or an extra owner/actingcomp selector widens a full command source.
 const transfer=scopes[24]!,pull=scopes[25]!,undo=scopes[26]!,claim=scopes[27]!,confirm=scopes[28]!,household=scopes[29]!;
 for(const invalid of [{...transfer,companionshipIds:[id(7)]},{...transfer,ownerId:id(7)},{...transfer,reason:"not authority"},
  {...transfer,expectedVersion:0},{...transfer,expectedVersion:"7"},{...transfer,expectedVersion:Infinity},{...transfer,expectedVersion:Number.MAX_SAFE_INTEGER+1},{...transfer,commandDigest:undefined},
  {...transfer,toCompanionshipId:undefined},{...pull,fromCompanionshipId:null},{...undo,transferId:"not:id"},
  {...undo,transferId:"x".repeat(101)},{...claim,confirmationId:undefined},{...confirm,linkId:undefined},
  {...household,commandDigest:"e".repeat(64)},{...household,expectedVersion:1},{...household,subjectId:id(99)},{...household,companionshipIds:[]},
  {...claim,accountId:id(99)},{...claim,scope:{allow:true}},{...claim,action:"arbitrary"}])
  assert.equal(normalizeScopedPurposeScope(invalid),null,JSON.stringify(invalid));
 const normalized=normalizeScopedPurposeScope(undo);assert.ok(normalized&&normalized.purpose==="assisted-command"&&normalized.action==="undo-transfer");
 assert.equal(normalized.transferId,"Transfer-A1","actual opaque transfer IDs preserve case");
});

test("full action source cannot substitute another selected human or a privilege label",async()=>{
 // what_bug_this_catches: pulling recipient/original undo sender gets a general member role or another shared occupant.
 const scope=scopes[25]!;
 for(const override of [{acting_occupant_id:id(99)},{second_factor_generation:"3"},{source_ref:"assisted24:command-factor:"+id(99)},
  {authority_kind:"pull-preview"},{authority_kind:"assigned-placement"},{authority_kind:"member"}]){
  const f=fixture();f.state.shared=true;f.state.override=override;assert.equal((await authorizeCurrentPurpose(f.tx,f.identity,scope)).ok,false);
 }
 const stale=fixture();stale.state.shared=true;assert.equal((await authorizeCurrentPurpose(stale.tx,stale.identity,{...scope,expectedVersion:8} as PurposeScope)).ok,false);
});


for(const scope of [scopes[9]!,scopes[28]!,scopes[29]!])test(`retained assisted ${"operation" in scope?scope.operation:"action" in scope?scope.action:""} issues fresh actual source after own tenant receipt advance`,async()=>{
 // what_bug_this_catches: all writes fail on stale aggregate version, or a blanket refresh adopts another human/member incarnation.
 const f=fixture();if(scope.purpose==="assisted-command")f.state.shared=true;
 const original=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(original.ok);
 f.state.tenantVersion++;f.state.sourceRevision="actual qualified owntransition source after receipt";
 assert.equal(await recheckCurrentPurpose(f.tx,original.grant,scope),false);
 const fresh=await reauthorizeRetainedAssistedPurpose(f.tx,original.grant,scope as Exclude<PurposeScope,{purpose:import("../src/current-purpose.ts").LegacyMemberPurpose}>);
 assert.ok(fresh.ok);assert.notEqual(fresh.grant,original.grant);assert.equal(fresh.grant.tenantVersion,"8");
 assert.ok(await recheckCurrentPurpose(f.tx,fresh.grant,scope));
 f.state.membershipRevision="4";assert.equal((await reauthorizeRetainedAssistedPurpose(f.tx,original.grant,scope as never)).ok,false);
});

test("retained assisted helper does not refresh lost-authority actions or copied actor/session metadata",async()=>{
 // what_bug_this_catches: generic stale-grant waiver permits transfer/claim after ownership loss or changes selected human.
 for(const scope of [scopes[24]!,scopes[25]!,scopes[26]!,scopes[27]!,scopes[10]!,scopes[12]!]){
  const f=fixture();if(scope.purpose==="assisted-command")f.state.shared=true;
  const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
  assert.equal((await reauthorizeRetainedAssistedPurpose(f.tx,a.grant,scope as never)).ok,false);
 }
 const f=fixture(),scope=scopes[29]!;f.state.shared=true;const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 assert.equal((await reauthorizeRetainedAssistedPurpose(f.tx,{...a.grant},scope as never)).ok,false);
 assert.equal((await reauthorizeRetainedAssistedPurpose({query:f.tx.query},a.grant,scope as never)).ok,false);
 f.state.verificationId=id(99);assert.equal((await reauthorizeRetainedAssistedPurpose(f.tx,a.grant,scope as never)).ok,false);
});

test("full command authority capture returns only real frozen auth metadata and refuses forged grants",async()=>{
 // what_bug_this_catches: a caller identity/owner DTO masquerades as the prepared original command authority basis.
 const f=fixture(),scope=scopes[24]! as import("../src/current-purpose.ts").AssistedFullCommandScope;f.state.shared=true;
 const a=await authorizeCurrentPurpose(f.tx,f.identity,scope);assert.ok(a.ok);
 const snapshot=await captureAssistedCommandAuthority(f.tx,a.grant,scope);assert.ok(snapshot);
 assert.deepEqual(snapshot.identity,f.identity);assert.equal(snapshot.member.verificationId,f.state.verificationId);
 assert.equal(snapshot.authorityKind,"acting-companionship");assert.ok(Object.isFrozen(snapshot)&&Object.isFrozen(snapshot.member));
 assert.equal(Object.hasOwn(snapshot,"ownerId"),false);assert.equal(Object.hasOwn(snapshot,"query"),false);
 assert.equal(await captureAssistedCommandAuthority(f.tx,{...a.grant},scope),null);
});


test("scope snapshots reject Proxy traps and getter array selectors without invoking caller code",async()=>{
 // what_bug_this_catches: an ownKeys/descriptor/index trap temporarily substitutes authority transport before genuine issuance.
 const f=fixture();let calls=0;const traps={ownKeys(){calls++;throw Error("untrusted trap");},getOwnPropertyDescriptor(){calls++;throw Error("untrusted trap");},get(){calls++;throw Error("untrusted trap");}};
 const outer=new Proxy(scopes[24]!,traps);assert.equal(normalizeScopedPurposeScope(outer),null);
 assert.equal((await authorizeCurrentPurpose(f.tx,{userId,sessionId},outer)).ok,false);
 const identity=new Proxy({userId,sessionId},traps);assert.equal((await authorizeCurrentPurpose(f.tx,identity,scopes[24]!)).ok,false);
 const array=new Proxy([id(7)],traps);assert.equal(normalizeScopedPurposeScope({tenantId:tenant,purpose:"assisted-command",subjectId,companionshipIds:array}),null);
 const getter=[id(7)];Object.defineProperty(getter,"0",{get(){calls++;return id(7);},enumerable:true});
 assert.equal(normalizeScopedPurposeScope({tenantId:tenant,purpose:"assisted-authenticate",companionshipIds:getter}),null);
 assert.equal(normalizeScopedPurposeScope({tenantId:tenant,purpose:"assisted-command",subjectId,companionshipIds:getter}),null);
 assert.equal(calls,0);assert.equal(f.log.length,0);
});

test("scoped selectors reject nested proxy after the exported detector is replaced",()=>{
 // what_bug_this_catches: postimport util mutation bypasses nested scope proxy rejection and evaluates hostile traps.
 const original=nodeTypes.isProxy;let traps=0;
 const ids=new Proxy([id(7)],{get(target,key,receiver){traps++;return Reflect.get(target,key,receiver);},ownKeys(target){traps++;return Reflect.ownKeys(target);}});
 try{nodeTypes.isProxy=()=>false;
  assert.equal(normalizeScopedPurposeScope({tenantId:tenant,purpose:"assisted-command",subjectId,companionshipIds:ids}),null);
  assert.equal(traps,0);
 }finally{nodeTypes.isProxy=original;}
});
test("direct scoped reader rejects proxy query after the exported detector is replaced",async()=>{
 // what_bug_this_catches: a changed exported predicate lets an apply-trapped query supply fabricated current DATA.
 const original=nodeTypes.isProxy;const f=fixture();let applies=0;
 f.tx.query=new Proxy(f.tx.query,{apply(target,thisArg,args){applies++;return Reflect.apply(target,thisArg,args);}});
 try{nodeTypes.isProxy=()=>false;
  assert.equal(await readScopedPurposeAuthority(f.tx,f.identity,person,scopes[0]! as import("../src/scoped-purpose.ts").ScopedPurposeScope,"2026-10-19T00:00:00.000000Z"),null);
  assert.equal(applies,0);
 }finally{nodeTypes.isProxy=original;}
});
