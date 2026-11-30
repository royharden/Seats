/** SQL protocol controls, not PostgreSQL execution/ACL/RLS proof. All identities are synthetic. */
import test from "node:test";
import assert from "node:assert/strict";
import type { Tx } from "@seats/db";
import type { AuthorizedContext } from "@seats/shared";
import { createSqlPublicationOriginSource, type PublicationOriginSqlDependencies } from "../src/publication-origin-sql.ts";
import { tokenHash, type WorkerLease } from "../src/worker-lease.ts";
import { enqueuePublicationNotice, type PublicationNoticeInput } from "../src/publication-notice.ts";
import { publicationTemplateVersion } from "../src/publication-render.ts";
const cancellationVersion = String(publicationTemplateVersion("cancellation"));

type Row = Record<string, unknown>;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenant = uuid(1), occurrence = uuid(2), outbox = uuid(3), plan = uuid(4), person = uuid(5), assignment = uuid(6), route = uuid(7);
const driver = uuid(8), rider = uuid(9), clock = "2026-10-15T03:00:00.000Z";
function setup() {
  const lease: WorkerLease = { tenantId: tenant, jobId: outbox, occurrenceId: occurrence, purpose: "messaging.dispatch",
    holderId: "synthetic-worker", leaseId: uuid(10), leaseToken: "synthetic-token", revision: "1",
    permittedPersonIds: [person], leaseUntil: "2026-10-15T03:02:00.000Z" };
  const payload: Row = { tenantId: tenant, occurrenceId: occurrence, occurrenceRevision: "3", planId: plan, planRevision: "2",
    recipientPersonId: person, contactRevision: "4", consentRevision: "5", recipientAuthorityRevision: "6", template: "rider-assignment.v1",
    templateVersion: "1", locale: "en", purpose: "assignment", logicalKey: "synthetic-notice", params: { driverFirstName: "Sam", vehicle: "Blue van", readyWindow: "09:10–09:20", leg: "outbound" },
    expiresAt: null, outboxId: outbox, eventType: "dispatch.publication_notice", messagingPurpose: "messaging.dispatch",
    permittedPersonIds: [person], assignmentIds: [assignment], recipientKind: "member", recipientAudience: "requester", aboutPersonIds: [rider], displayedSubjectIds:[rider] };
  const row: Row = { tenant_id: tenant, outbox_id: outbox, intent: "messaging.dispatch", payload, occurrence_id: occurrence,
    plan_id: plan, logical_key: payload.logicalKey, recipient_person_id: person, contact_revision: "4", consent_revision: "5",
    recipient_authority_revision: "6", template: "rider-assignment.v1", template_version: "1", locale: "en", purpose: "assignment",
    params: { driverFirstName: "Sam", vehicle: "Blue van", readyWindow: "09:10–09:20", leg: "outbound" }, expires_at: null, plan_revision: "2", occurrence_revision: "3", previous_plan_revision: "1",
    current_occurrence_revision: "3", current_plan_revision: "2", occurrence_status: "scheduled", recipient_audience: "requester" };
  const link: Row = { tenant_id: tenant, source_outbox_id: outbox, assignment_id: assignment, route_id: route, plan_id: plan, plan_revision: "2" };
  const events: string[] = [], statements: { sql: string; params: readonly unknown[] }[] = [];
  const state = { rows: [row], links: [link], assignmentRows: [{ assignment_id: assignment, active: true, driver_person_id: driver } as Row],
    people: [{ person_id: rider, active: true } as Row], subjects: [{person_id:rider} as Row], controls: [{ at: clock, stop_all: false, suppressed: false } as Row],
    leaseChecks: 0, failLeaseAt: 0, currentCalls: 0 };
  const current = { personId: person, phone: "+12025550123", locale: "en" as const, contactRevision: "4", consentRevision: "5",
    recipientAuthorityRevision: "6", eligibleAboutPersonIds: [rider] };
  const tx: Tx = { async query<T extends Row>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    statements.push({ sql, params });
    let result: Row[];
    if (sql.includes("FROM messaging_worker_lease")) {
      events.push("lease"); state.leaseChecks++;
      result = state.failLeaseAt === state.leaseChecks ? [] : [{ lease_token_hash: tokenHash(lease.leaseToken) }];
    } else if (sql.includes("FROM domain_outbox b JOIN dispatch_publication_notice")) { events.push("origin"); result = state.rows; }
    else if (sql.includes("FROM dispatch_notice_assignment")) { events.push("links"); result = state.links; }
    else if (sql.includes("FROM people_profile")) { events.push("profiles"); result = (params[1] as string[]).map(person_id=>({person_id,given_name:person_id===rider?"Lee":"Sam"})); }
    else if (sql.includes("FROM dispatch_notice_subject")) { events.push("subjects"); result = state.subjects; }
    else if (sql.includes("FROM dispatch_assignment_leg")) { events.push("assignment"); result = state.assignmentRows; }
    else if (sql.includes("FROM dispatch_assignment_person")) { events.push("people"); result = state.people; }
    else if (sql.includes("FROM ward_messaging_policy")) { events.push("controls"); result = state.controls; }
    else if (sql === "SELECT clock_timestamp()::text AS at") { events.push("clock"); result = [{ at: state.controls[0]?.at }]; }
    else throw new Error(`Unexpected SQL: ${sql}`);
    return structuredClone(result) as T[];
  } };
  const auth = { tenantId: tenant } as AuthorizedContext;
  const deps: PublicationOriginSqlDependencies = { lease, publicBaseUrl:"https://synthetic.seats.example",
    async synchronize(actual) { assert.equal(actual, tx); events.push("synchronize"); },
    async currentRecipient(actual, authorized, scope) {
      events.push("current"); state.currentCalls++;
      assert.equal(actual, tx); assert.equal(authorized.tenantId, tenant);
      assert.deepEqual(scope.aboutPersonIds, [rider]);
      assert.deepEqual(scope.origin.assignmentIds, [assignment]);
      assert.equal(Object.isFrozen(scope.origin.params), true);
      return current;
    },
    contactToken(actualTenant, phone) { assert.equal(actualTenant, tenant); assert.equal(phone, "+12025550123"); return "server-keyed-synthetic-token"; },
  };
  return { deps, lease, payload, row, link, state, current, tx, auth, events, statements,
    run: () => createSqlPublicationOriginSource(deps).lockCurrent(tx, auth, outbox) };
}

test("actual stored many-assignment relation and same-Tx current purpose/recipient/clock are required", async () => {
  const f = setup(); const result = await f.run();
  assert.equal(result?.planId, plan); assert.deepEqual(result?.assignmentIds, [assignment]);
  assert.deepEqual(f.events, ["synchronize", "lease", "origin", "links", "assignment", "people", "subjects", "profiles", "synchronize", "lease", "current", "controls", "synchronize", "lease", "clock"]);
  const originSql = f.statements.find(s => s.sql.includes("JOIN dispatch_publication_notice"))!;
  for (const binding of ["q.proposal_id=p.proposal_id", "o.tenant_id=n.tenant_id", "FOR SHARE OF b,n,p,q,o"]) assert.ok(originSql.sql.includes(binding));
  const assignmentSql = f.statements.find(s => s.sql.includes("FROM dispatch_assignment_leg"))!;
  assert.deepEqual(assignmentSql.params, [tenant, assignment, occurrence, route, plan, 2]);
  assert.ok(assignmentSql.sql.includes("r.direction=a.direction"));
  assert.ok(f.statements.find(s => s.sql.includes("FROM ward_messaging_policy"))!.sql.includes("s.lifted_at IS NULL"));
  assert.equal(f.statements.at(-1)!.sql, "SELECT clock_timestamp()::text AS at");
  assert.equal(Object.isFrozen(result), true);
});

test("cancellation binds inactive older assignment's actual plan and route", async () => {
  const f = setup(); f.row.purpose = f.payload.purpose = "cancellation";
  f.row.template=f.payload.template="cancellation";f.row.params=f.payload.params={};
  f.row.template_version=f.payload.templateVersion=cancellationVersion; // producer writes the current v2 contract
  f.link.plan_id = uuid(20); f.link.plan_revision = "1"; f.state.assignmentRows[0]!.active = false;
  f.state.people[0]!.active = false;
  const result = await f.run(); assert.equal(result?.purpose, "cancellation"); assert.equal(result?.planId, plan);
  assert.deepEqual(f.statements.find(s => s.sql.includes("FROM dispatch_assignment_leg"))!.params, [tenant, assignment, occurrence, route, uuid(20), 1]);
});

test("driver audience requires actual linked driver, separately from rider subjects",async()=>{
 const f=setup();f.row.recipient_audience=f.payload.recipientAudience="driver";
 f.state.assignmentRows[0]!.driver_person_id=person;
 f.row.template=f.payload.template="driver-assignment.v1";f.row.params=f.payload.params={firstNames:JSON.stringify(["Lee"]),stops:JSON.stringify([{label:"Lee",time:"09:10"}]),signInUrl:"https://synthetic.seats.example/app",leg:"outbound"};
 assert.equal((await f.run())?.recipientPersonId,person);
 f.state.assignmentRows[0]!.driver_person_id=driver;
 await assert.rejects(f.run,/unavailable/);
});

test("driver notice cannot silently omit an assigned rider",async()=>{
 const f=setup();f.row.recipient_audience=f.payload.recipientAudience="driver";
 f.state.assignmentRows[0]!.driver_person_id=person;
 f.state.people.push({person_id:uuid(40),active:true});
 await assert.rejects(f.run,/unavailable/);assert.equal(f.state.currentCalls,0);
});

test("cancelled or unknown occurrence suppresses assignment even with unchanged revisions", async () => {
  // what_bug_this_catches: source/revision equality cannot make a cancelled promise sendable.
  for (const status of ["cancelled", undefined, "unknown"]) {
    const f = setup(); f.row.occurrence_status = status;
    await assert.rejects(f.run, /unavailable/); assert.equal(f.state.currentCalls, 0);
  }
  const f = setup(); f.row.occurrence_status = "cancelled";
  f.row.purpose = f.payload.purpose = "cancellation";
  f.row.template=f.payload.template="cancellation";f.row.params=f.payload.params={};
  f.row.template_version=f.payload.templateVersion=cancellationVersion; // producer writes the current v2 contract
  assert.equal((await f.run())?.purpose, "cancellation");
  f.state.controls[0]!.suppressed = true;
  await assert.rejects(f.run, /unavailable/); // cancellation never bypasses STOP
});

for (const active of [true, false]) test(`current assignment requires person activity=${active}`, async () => {
  // what_bug_this_catches: an active assignment leg cannot authorize an inactive
  // historical person row; currentRecipient's eligible IDs do not supply that bit.
  const f = setup(); f.state.people[0]!.active = active;
  if (active) {
    assert.equal((await f.run())?.planId, plan);
    assert.match(f.statements.find(s => s.sql.includes("FROM dispatch_assignment_person"))!.sql,
      /SELECT person_id::text,active/);
  } else {
    await assert.rejects(f.run, /unavailable/);
    assert.equal(f.state.currentCalls, 0);
  }
});

test("current assignment rejects missing activity and a mixed active/inactive person set", async () => {
  // what_bug_this_catches: unknown activity is not true, and one active person
  // cannot hide an inactive person in the same assignment's projected audience.
  for (const missing of [true, false]) {
    const f = setup();
    if (missing) delete f.state.people[0]!.active;
    else f.state.people.push({ person_id: uuid(44), active: false });
    await assert.rejects(f.run, /unavailable/);
    assert.equal(f.state.currentCalls, 0);
  }
});

test("changed notice accepts equal expiry instants with different SQL and producer spellings", async () => {
  const f = setup(); f.row.purpose = f.payload.purpose = "changed_assignment";
  f.row.expires_at = "2026-10-15 03:01:00+00"; f.payload.expiresAt = "2026-10-15T03:01:00.000Z";
  assert.equal((await f.run())?.expiresAt, f.payload.expiresAt);
});

test("many linked assignments remain a relation, including old and new bindings for a change", async () => {
  const f = setup(), second = uuid(30), secondRoute = uuid(31), oldPlan = uuid(32);
  f.row.purpose = f.payload.purpose = "changed_assignment";
  f.state.people[0]!.active = false;
  f.payload.assignmentIds = [assignment, second];
  f.state.links.push({ ...f.link, assignment_id: second, route_id: secondRoute, plan_id: oldPlan, plan_revision: "1" });
  const originalQuery = f.tx.query.bind(f.tx);
  f.tx.query = async <T extends Row>(sql: string, params: readonly unknown[] = []): Promise<T[]> => {
    if (sql.includes("FROM dispatch_assignment_leg") && params[1] === second) {
      assert.deepEqual(params, [tenant, second, occurrence, secondRoute, oldPlan, 1]);
      return [{ assignment_id: second, active: false, driver_person_id: driver }] as unknown as T[];
    }
    return originalQuery<T>(sql, params);
  };
  f.deps.currentRecipient = async (actual, authorized, scope) => {
    assert.equal(actual, f.tx); assert.equal(authorized.tenantId, tenant);
    assert.deepEqual(scope.origin.assignmentIds, [assignment, second]);
    assert.deepEqual(scope.aboutPersonIds, [rider]); return f.current;
  };
  assert.deepEqual((await f.run())?.assignmentIds, [assignment, second]);
});

test("real origin implementation gates enqueue, and a forged caller tuple writes no intent", async () => {
  for (const forged of [false, true]) {
    const f = setup();
    const inserted: unknown[][] = [], originalQuery = f.tx.query.bind(f.tx);
    f.tx.query = async <T extends Row>(sql: string, args: readonly unknown[] = []): Promise<T[]> => {
      if (sql.includes("INSERT INTO message_intent")) {
        inserted.push([...args]); return [{ intent_id: args[1] }] as unknown as T[];
      }
      return originalQuery<T>(sql, args);
    };
    const notice = { ...f.payload, sourceOutboxId: outbox,
      ...(forged ? { planId: uuid(99) } : {}) } as unknown as PublicationNoticeInput;
    const run = () => enqueuePublicationNotice(f.tx, f.auth, notice, { now: () => new Date(clock) }, createSqlPublicationOriginSource(f.deps));
    if (forged) { await assert.rejects(run, /origin mismatch/); assert.equal(inserted.length, 0); }
    else { assert.equal((await run()).created, true); assert.equal(inserted.length, 1);
      assert.equal(inserted[0]![17], outbox); assert.equal(inserted[0]![18], plan); assert.equal(inserted[0]![19], null); }
  }
});

const invalid: Record<string, (f: ReturnType<typeof setup>) => void> = {
  "unproved displayed subjects": f=>{delete f.payload.displayedSubjectIds;},
  "extra displayed subject": f=>{f.payload.displayedSubjectIds=[rider,driver];},
  "requester source with driver template": f=>{
    f.row.template=f.payload.template="driver-assignment.v1";f.row.params=f.payload.params={firstNames:JSON.stringify(["Lee"]),stops:JSON.stringify([{label:"Lee",time:"09:10"}]),signInUrl:"https://synthetic.seats.example/app",leg:"outbound"};},
  "missing stored subject relation": f=>{f.state.subjects=[];},
  "foreign stored subject": f=>{f.state.subjects=[{person_id:uuid(99)}];f.payload.aboutPersonIds=[uuid(99)];},
  "duplicate stored subject": f=>{f.state.subjects.push(f.state.subjects[0]!);},
  "payload about scope differs from storage": f=>{f.payload.aboutPersonIds=[driver];},
  "payload audience differs from storage": f=>{f.payload.recipientAudience="driver";},
  "unproved companionship authority": f=>{f.row.recipient_audience=f.payload.recipientAudience="companionship";},
  "missing source": f => { f.state.rows = []; },
  "ambiguous source": f => { f.state.rows.push(f.row); },
  "foreign source tenant": f => { f.row.tenant_id = uuid(99); },
  "foreign source outbox": f => { f.row.outbox_id = uuid(99); },
  "wrong dispatch layer": f => { f.row.intent = "dispatch.publication"; },
  "wrong event layer": f => { f.payload.eventType = "dispatch.publication"; },
  "wrong purpose layer": f => { f.payload.messagingPurpose = "messaging.ingress"; },
  "foreign payload recipient": f => { f.payload.recipientPersonId = uuid(99); },
  "foreign permitted person": f => { f.payload.permittedPersonIds = [uuid(99)]; },
  "malformed payload params": f => { f.payload.params = { firstName: 2 }; },
  "payload params mismatch": f => { f.payload.params = { firstName: "SomeoneElse" }; },
  "payload extra param": f => { f.payload.params = { firstName: "Example", extra: "bad" }; },
  "payload missing consent": f => { delete f.payload.consentRevision; },
  "malformed stored revision": f => { f.row.contact_revision = "04"; },
  "unsafe stored revision": f => { f.row.contact_revision = "9007199254740992"; },
  "stale occurrence": f => { f.row.current_occurrence_revision = "4"; },
  "stale publication": f => { f.row.current_plan_revision = "3"; },
  "wrong proposal predecessor": f => { f.row.previous_plan_revision = "0"; },
  "missing relation": f => { f.state.links = []; },
  "duplicate relation": f => { f.state.links.push(f.link); },
  "foreign relation tenant": f => { f.link.tenant_id = uuid(99); },
  "foreign relation source": f => { f.link.source_outbox_id = uuid(99); },
  "future relation plan": f => { f.link.plan_revision = "3"; },
  "same revision foreign plan": f => { f.link.plan_id = uuid(99); },
  "payload infers different assignment": f => { f.payload.assignmentIds = [uuid(99)]; },
  "payload duplicates assignment": f => { f.payload.assignmentIds = [assignment, assignment]; },
  "missing actual assignment join": f => { f.state.assignmentRows = []; },
  "ambiguous actual assignment join": f => { f.state.assignmentRows.push(f.state.assignmentRows[0]!); },
  "first assignment inactive": f => { f.state.assignmentRows[0]!.active = false; },
  "first assignment old plan": f => { f.link.plan_id = uuid(20); f.link.plan_revision = "1"; },
  "missing actual riders": f => { f.state.people = []; },
  "current contact changed": f => { f.current.contactRevision = "7"; },
  "current consent changed": f => { f.current.consentRevision = "7"; },
  "current authority changed": f => { f.current.recipientAuthorityRevision = "7"; },
  "current subject authorization missing": f => { f.current.eligibleAboutPersonIds = [driver]; },
  "current locale changed": f => { f.current.locale = "es" as "en"; },
  "missing ward policy": f => { f.state.controls = []; },
  "stop all": f => { f.state.controls[0]!.stop_all = true; },
  "suppression": f => { f.state.controls[0]!.suppressed = true; },
  "clock after lease": f => { f.state.controls[0]!.at = f.lease.leaseUntil; },
  "expiry elapsed after waits": f => { f.row.purpose = f.payload.purpose = "changed_assignment"; f.row.expires_at = f.payload.expiresAt = clock; },
  "lease revoked before source rows": f => { f.state.failLeaseAt = 1; },
  "lease revoked after current reader": f => { f.state.failLeaseAt = 3; },
  "wrong job lease": f => { f.lease.jobId = uuid(99); },
  "wrong purpose lease": f => { f.lease.purpose = "messaging.ingress"; },
};
for (const [bug, mutate] of Object.entries(invalid)) test(`rejects ${bug}`, async () => {
  const f = setup(); mutate(f); await assert.rejects(f.run());
  assert.equal(f.statements.some(s => /\b(INSERT|UPDATE|DELETE)\s+(INTO\s+)?(message_intent|domain_outbox|dispatch_notice_assignment)\b/.test(s.sql)), false);
});

test("missing canonical mutex fails before any row access", async () => {
  const f = setup(); f.deps.synchronize = undefined as unknown as PublicationOriginSqlDependencies["synchronize"];
  await assert.rejects(async () => f.run()); assert.deepEqual(f.statements, []);
});
test("canonical mutex rejection escapes to caller rollback before rows", async () => {
  const f = setup(); f.deps.synchronize = async () => { throw new Error("SQL helper denied worker"); };
  await assert.rejects(f.run(), /denied worker/); assert.deepEqual(f.statements, []);
});
test("missing current-recipient binding fails closed", async () => {
  const f = setup(); f.deps.currentRecipient = undefined as unknown as PublicationOriginSqlDependencies["currentRecipient"];
  await assert.rejects(async () => f.run()); assert.deepEqual(f.statements, []);
});
