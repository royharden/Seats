/** Pure DATA encoding regressions, never original-session/SQL/permission proof. */
import assert from "node:assert/strict";
import test from "node:test";
import { contactTimestampScalar, deriveContactScopeRevisions, type ContactScopeRevisionFacts } from "../src/contact-scope-revision.ts";
const id=(n:number)=>`10000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
function facts():ContactScopeRevisionFacts{return{
  tenantId:id(1),occurrenceId:id(2),occurrenceRevision:"1",planId:id(3),planRevision:"1",assignmentId:id(4),driverPersonId:id(5),onDate:"2026-10-18",routeKind:"direct",
  subject:{personId:id(6),givenName:"Synthetic",birthDate:"1990-01-01",accountState:"record",revision:"3"},
  owner:{personId:id(6),givenName:"Synthetic",birthDate:"1990-01-01",accountState:"record",revision:"3"},
  contact:{contactId:id(7),personId:id(6),revision:"8",value:"+15555550123",state:"unverified",signIn:false,createdAt:"2026-10-01T00:00:00Z"},
  driverMembership:{personId:id(5),revision:"2",capabilities:["member"]},ownerMembership:null,guardians:[],households:[],acceptedLeader:null,configurationIdentity:"a".repeat(64),
};}
test("explicit adult record direct-contact witness uses actual contact revision and derived tagged hashes without SMS consent",()=>{
  // what_bug_this_catches: an assisted record is incorrectly required to hold
  // membership or SMS consent before its assigned driver can receive contact.
  const f=facts(),r=deriveContactScopeRevisions(f);assert.ok(r);assert.equal(r.contactRevision,"8");
  assert.match(r.authorityRevision,/^[0-9a-f]{64}$/);assert.match(r.sourceRevision,/^[0-9a-f]{64}$/);
  assert.equal(r.sourceRef,"canonical:assignment-contact-scope.v1");assert.equal(JSON.stringify(r).includes(f.contact.value),false);
});
test("minor own phone never becomes direct-contact authority",()=>{const f=facts();f.subject.birthDate=f.owner.birthDate="2010-01-01";assert.equal(deriveContactScopeRevisions(f),null);});
function guardian():ContactScopeRevisionFacts{const f=facts();f.subject.birthDate="2010-01-01";f.owner={personId:id(8),givenName:"Guardian",birthDate:"1980-01-01",accountState:"claimed",revision:"4"};f.contact.personId=id(8);f.routeKind="guardian";
  f.guardians=[{linkId:id(9),adultId:id(8),minorId:id(6),state:"accepted",acceptedAt:"2026-09-01T00:00:00Z",endedAt:null}];return f;}
test("current accepted guardian supplies minor contact without own number or household inference",()=>{assert.ok(deriveContactScopeRevisions(guardian()));});
for(const state of ["proposed","disputed","removed"] as const)test(`guardian ${state} cannot produce contact witness`,()=>{const f=guardian();f.guardians[0]!.state=state;assert.equal(deriveContactScopeRevisions(f),null);});
test("unlinked minor needs exact accepted designated current leader; arbitrary roster capability fails",()=>{
  const f=guardian();f.guardians=[];f.routeKind="leader";f.ownerMembership={personId:f.owner.personId,revision:"2",capabilities:["member","super-leader"]};
  assert.equal(deriveContactScopeRevisions(f),null);
  f.acceptedLeader={subjectPersonId:f.subject.personId,contactOwnerPersonId:f.owner.personId,contactId:f.contact.contactId,configurationIdentity:f.configurationIdentity,policyDigest:"b".repeat(64)};
  assert.ok(deriveContactScopeRevisions(f));f.acceptedLeader.contactId=id(99);assert.equal(deriveContactScopeRevisions(f),null);
});
test("canonical raw-fact ordering is stable across capabilities/relationship/household SQL order",()=>{
  const f=guardian();f.driverMembership.capabilities=["member","super-leader"];
  f.guardians=[...f.guardians,{linkId:id(10),adultId:id(11),minorId:f.subject.personId,state:"removed",acceptedAt:"2026-08-01T00:00:00Z",endedAt:"2026-09-01T00:00:00Z"}];
  f.households=[{personId:f.subject.personId,householdId:id(20),joinedOn:"2026-01-01",leftOn:null,householdRevision:"1"},{personId:f.owner.personId,householdId:id(20),joinedOn:"2026-01-01",leftOn:null,householdRevision:"1"}];
  const a=deriveContactScopeRevisions(f);f.guardians=[...f.guardians].reverse();f.households=[...f.households].reverse();f.driverMembership.capabilities=[...f.driverMembership.capabilities].reverse();assert.deepEqual(deriveContactScopeRevisions(f),a);
});
for(const change of ["profile","contact","driver role","household","guardian history","config"] as const)test(`actual ${change} change invalidates canonical authority/source witness`,()=>{
  const f=guardian(),a=deriveContactScopeRevisions(f);assert.ok(a);
  if(change==="profile")f.subject.revision="4";
  if(change==="contact")f.contact.value="+15555550124";
  if(change==="driver role")f.driverMembership.revision="3";
  if(change==="household")f.households=[{personId:f.subject.personId,householdId:id(20),joinedOn:"2026-01-01",leftOn:null,householdRevision:"1"}];
  if(change==="guardian history")f.guardians=[...f.guardians,{linkId:id(10),adultId:id(11),minorId:f.subject.personId,state:"removed",acceptedAt:"2026-08-01T00:00:00Z",endedAt:"2026-09-01T00:00:00Z"}];
  if(change==="config")f.configurationIdentity="b".repeat(64);
  const b=deriveContactScopeRevisions(f);assert.ok(b);assert.notEqual(b.authorityRevision,a.authorityRevision);assert.notEqual(b.sourceRevision,a.sourceRevision);
});
test("unknown age, malformed/duplicate source rows and invented numeric revisions refuse",()=>{
  for(const mutate of [(f:ContactScopeRevisionFacts)=>{f.subject.birthDate=null;},(f:ContactScopeRevisionFacts)=>{f.contact.revision="derived";},(f:ContactScopeRevisionFacts)=>{f.guardians=[...f.guardians,...f.guardians];},(f:ContactScopeRevisionFacts)=>{f.driverMembership.capabilities=["super-leader"];},(f:ContactScopeRevisionFacts)=>{f.owner.birthDate="2026-02-30";}]){
    const f=guardian();mutate(f);assert.equal(deriveContactScopeRevisions(f),null);
  }
});

for (const field of ["createdAt", "acceptedAt", "endedAt"] as const) {
  test(`each database microsecond in ${field} changes the authority and source witnesses`, () => {
    // what_bug_this_catches: Date/toISOString collapses distinct raw timestamp
    // facts to milliseconds, especially relationship rows without revisions.
    const f = guardian();
    const set = (value: string) => {
      if (field === "createdAt") f.contact.createdAt = value;
      else if (field === "acceptedAt") f.guardians[0]!.acceptedAt = value;
      else f.guardians = [...guardian().guardians, {
        linkId:id(10),adultId:id(11),minorId:f.subject.personId,state:"removed",acceptedAt:null,endedAt:value,
      }];
    };
    set("2026-09-01T00:00:00.000001Z");
    const before = deriveContactScopeRevisions(f); assert.ok(before);
    set("2026-09-01T00:00:00.000002Z");
    const after = deriveContactScopeRevisions(f); assert.ok(after);
    assert.equal(after.contactRevision, before.contactRevision);
    assert.notEqual(after.authorityRevision, before.authorityRevision);
    assert.notEqual(after.sourceRevision, before.sourceRevision);
  });
}

test("explicit SQL/ISO zone and fraction spellings of the same precise instant agree", () => {
  // what_bug_this_catches: SQL and JS consumers disagree about equivalent
  // offset/precision spellings, or canonicalization silently drops fractions.
  const f = guardian();
  f.contact.createdAt = f.guardians[0]!.acceptedAt = "2026-09-01T00:00:00.123456Z";
  f.guardians = [...f.guardians, {
    linkId:id(10),adultId:id(11),minorId:f.subject.personId,state:"removed",acceptedAt:null,endedAt:"2026-09-01T00:00:00.123456Z",
  }];
  const expected = deriveContactScopeRevisions(f); assert.ok(expected);
  f.contact.createdAt = "2026-08-31T20:00:00.123456-04:00";
  f.guardians[0]!.acceptedAt = "2026-09-01 00:00:00.123456+00";
  f.guardians[1]!.endedAt = "2026-09-01T05:30:00.123456+0530";
  assert.deepEqual(deriveContactScopeRevisions(f), expected);
  assert.equal(contactTimestampScalar("1970-01-01T00:00:00Z"), "0");
  assert.equal(contactTimestampScalar("1970-01-01T00:00:00.000001Z"), "1");
  assert.equal(contactTimestampScalar("1969-12-31T23:59:59.999999Z"), "-1");
  assert.equal(contactTimestampScalar("1970-01-01T01:00:00.000001+01"), "1");
  assert.equal(contactTimestampScalar("2000-02-29T00:00:00.1Z"), contactTimestampScalar("2000-02-29T00:00:00.100000Z"));
});

const invalidInstants = [
  "2026-10-01T00:00:00", "2026-10-01 00:00:00", "2026-10-01", "October 1, 2026 UTC",
  "2026-02-30T00:00:00Z", "2026-04-31T00:00:00Z", "1900-02-29T00:00:00Z",
  "2026-13-01T00:00:00Z", "2026-00-01T00:00:00Z", "2026-01-00T00:00:00Z",
  "2026-10-01T24:00:00Z", "2026-10-01T00:60:00Z", "2026-10-01T00:00:60Z",
  "2026-10-01T00:00:00+24", "2026-10-01T00:00:00-04:60", "2026-10-01T00:00:00.1234567Z",
  "2026-10-01T00:00:00.Z", "2026-10-01T00:00:00Z ", "0000-01-01T00:00:00Z",
];
for (const field of ["createdAt", "acceptedAt", "endedAt"] as const) {
  test(`${field} rejects ambiguous, impossible and unsupported source timestamps`, () => {
    // what_bug_this_catches: Date.parse normalizes malformed calendars, accepts
    // local-time input, or truncates precision rather than refusing the frame.
    for (const value of invalidInstants) {
      const f = guardian();
      if (field === "createdAt") f.contact.createdAt = value;
      else if (field === "acceptedAt") f.guardians[0]!.acceptedAt = value;
      else f.guardians = [...f.guardians, {
        linkId:id(10),adultId:id(11),minorId:f.subject.personId,state:"removed",acceptedAt:null,endedAt:value,
      }];
      assert.equal(deriveContactScopeRevisions(f), null, `${field}=${value}`);
    }
  });
}

for (const field of ["joinedOn", "leftOn"] as const) {
  test(`household ${field} must be a real calendar date`, () => {
    // what_bug_this_catches: a YYYY-MM-DD regex accepts impossible household
    // facts which actual SQL date columns could never have returned.
    for (const value of ["2026-02-30", "2026-04-31", "1900-02-29", "2026-13-01", "2026-01-00", "0000-01-01"]) {
      const f = guardian();
      f.households = [{personId:f.subject.personId,householdId:id(20),joinedOn:"2000-02-29",leftOn:null,householdRevision:"1"}];
      f.households[0]![field] = value;
      assert.equal(deriveContactScopeRevisions(f), null, `${field}=${value}`);
    }
    const valid = guardian();
    valid.households = [{personId:valid.subject.personId,householdId:id(20),joinedOn:"2000-02-29",leftOn:"2024-02-29",householdRevision:"1"}];
    assert.ok(deriveContactScopeRevisions(valid));
  });
}

function designatedLeader(): ContactScopeRevisionFacts {
  const f = guardian(); f.guardians = []; f.routeKind = "leader";
  f.ownerMembership = {personId:f.owner.personId,revision:"2",capabilities:["member","super-leader"]};
  f.acceptedLeader = {subjectPersonId:f.subject.personId,contactOwnerPersonId:f.owner.personId,
    contactId:f.contact.contactId,configurationIdentity:f.configurationIdentity,policyDigest:"b".repeat(64)};
  return f;
}
for (const route of ["direct", "guardian", "leader"] as const) {
  for (const field of ["guardians", "households"] as const) {
    test(`${route} refuses one missing ${field} row instead of encoding no rows`, () => {
      // what_bug_this_catches: some/map/filter skip a one-hole array and the
      // resulting digest equals [] (including zero-guardian leader routing).
      const f = route === "direct" ? facts() : route === "guardian" ? guardian() : designatedLeader();
      assert.ok(deriveContactScopeRevisions(f));
      f[field] = new Array(1);
      assert.equal(deriveContactScopeRevisions(f), null);
    });
  }
}

test("capability holes and explicit missing source rows fail closed", () => {
  // what_bug_this_catches: sparse capability arrays pass every(text), while
  // explicitly undefined relationship rows crash or become JSON omissions.
  const f = facts();
  const capabilities = new Array<string>(2); capabilities[0] = "member";
  f.driverMembership.capabilities = capabilities;
  assert.equal(deriveContactScopeRevisions(f), null);
  for (const field of ["guardians", "households"] as const) {
    const missing = facts();
    (missing as unknown as Record<string, unknown>)[field] = [undefined];
    assert.equal(deriveContactScopeRevisions(missing), null);
  }
});

test("closed captured DATA ignores non-authority extras and refuses boxed scalar impostors", () => {
  // what_bug_this_catches: caller metadata/SMS preferences enter the authority
  // fingerprint, or coercible object values escape into canonical JSON.
  const f = facts(), expected = deriveContactScopeRevisions(f); assert.ok(expected);
  const extra = f as ContactScopeRevisionFacts & Record<string, unknown>;
  extra.smsConsent = false; extra.noticeEnabled = false;
  extra.observationClock = "2030-01-01T00:00:00Z"; extra.unusedBigint = 1n;
  extra.unusedCycle = extra;
  assert.deepEqual(deriveContactScopeRevisions(f), expected);
  const invalidDate = facts();
  (invalidDate as unknown as Record<string, unknown>).onDate = new String(invalidDate.onDate);
  assert.equal(deriveContactScopeRevisions(invalidDate), null);
  const invalidPhone = facts();
  (invalidPhone.contact as unknown as Record<string, unknown>).value = new String(invalidPhone.contact.value);
  assert.equal(deriveContactScopeRevisions(invalidPhone), null);
});

test("shared phone contract retains inclusive seven and fifteen digit boundaries", () => {
  // what_bug_this_catches: a unilateral contact helper change breaks exact
  // publication/card/worker phone matching or conflates it with SMS consent.
  for (const phone of ["+1234567", "+123456789012345"]) {
    const f = facts(); f.contact.value = phone; assert.ok(deriveContactScopeRevisions(f));
  }
  for (const phone of ["+123456", "+1234567890123456", "+0123456", "1234567"]) {
    const f = facts(); f.contact.value = phone; assert.equal(deriveContactScopeRevisions(f), null);
  }
});
