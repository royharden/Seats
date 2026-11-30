import assert from "node:assert/strict";
import test from "node:test";
import type { Tx } from "@seats/db";
import { createPublicationWorkerRpc, PublicationWorkerRpcUnavailable } from "./publication-worker-rpc.ts";
import { createPublicationWorkerOrigin, PublicationWorkerOriginUnavailable } from "./publication-worker-origin.ts";
import { enqueuePublicationNotice } from "../../../../packages/domain/messaging/src/publication-notice.ts";

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = { tenantId: id(1), sourceOutboxId: id(2), holderId: "origin-worker" };
type Row = Record<string, unknown>;
function originFrame() {
  const notice = { tenantId: id(1), sourceOutboxId: id(2), occurrenceId: id(3), occurrenceRevision: "4", planId: id(5), planRevision: "6",
    recipientPersonId: id(7), recipientAudience: "requester", contactRevision: "8", consentRevision: "9", recipientAuthorityRevision: "10",
    template: "rider-assignment.v1", templateVersion: "1", locale: "en", purpose: "assignment",
    params: { driverFirstName: "Alex", vehicle: "Blue van", readyWindow: "09:00–09:10", leg: "outbound" } as Record<string, string>,
    logicalKey: "stored-publication-notice", expiresAt: null as string | null, changeClass: null as string | null };
  return { notice, outboxNotice: structuredClone(notice), eventType: "dispatch.publication_notice", messagingPurpose: "messaging.dispatch",
    permittedPersonIds: [id(7)], recipientKind: "member", currentOccurrenceRevision: "4", currentPlanRevision: "6", previousPlanRevision: "5",
    occurrenceStatus: "scheduled", assignments: [{ assignmentId: id(11), routeId: id(12), requestId: id(13), direction: "outbound",
      linkedPlanId: id(5), linkedPlanRevision: "6", driverId: id(14), active: true, people: [{ personId: id(15), active: true }] }],
    aboutPersonIds: [id(15)], displayedSubjectIds: [id(15)], outboxAssignmentIds: [id(11)], outboxAboutPersonIds: [id(15)],
    outboxDisplayedSubjectIds: [id(15)], profiles: [{ personId: id(14), givenName: "Alex" }, { personId: id(15), givenName: "Sam" }],
    validUntil: "2026-10-17T12:02:00.000000Z", databaseNow: "2026-10-17T12:00:00.123456Z" };
}
function fixture() {
  const frame = originFrame(), calls: string[] = [];
  let current: Row = {}, requireClock = frame.databaseNow;
  let override: ((sql: string) => Promise<Row[] | undefined> | Row[] | undefined) | undefined;
  const tx: Tx = { async query<T extends Row>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    calls.push(sql);
    if (sql.includes("seats_claim")) current = { tenant_id: params[0], job_id: params[1], lease_id: params[3], occurrence_id: id(3),
      purpose: "messaging.dispatch", holder_id: params[2], revision: "9007199254740993", permitted_person_ids: [...frame.permittedPersonIds],
      recipient_person_id: frame.notice.recipientPersonId, recipient_audience: frame.notice.recipientAudience,
      about_person_ids: [...frame.aboutPersonIds], valid_until: frame.validUntil, database_now: "2026-10-17T12:00:00.000000Z",
      change_class: frame.notice.changeClass };
    const selected = await override?.(sql);
    if (selected !== undefined) return selected as T[];
    if (sql.includes("seats_read_publication_origin")) return [{ origin: frame }] as unknown as T[];
    if (sql.includes("seats_require")) return [{ ...current, database_now: requireClock }] as unknown as T[];
    if (sql.includes("seats_claim")) return [{ ...current }] as T[];
    throw new Error("Unexpected non-fixed SQL");
  } };
  const rpc = createPublicationWorkerRpc(tx), options = { publicBaseUrl: "https://seats.localhost/" };
  return { frame, tx, rpc, options, calls,
    reader: createPublicationWorkerOrigin(rpc, options),
    syncNotice() { frame.outboxNotice = structuredClone(frame.notice); },
    override(fn: typeof override) { override = fn; },
    clock(value: string) { requireClock = value; },
    get current() { return current; } };
}
type Fixture = ReturnType<typeof fixture>;
async function read(f: Fixture) { const lease = await f.rpc.claim(scope); assert.ok(lease); return f.reader(lease); }

test("actual RPC factory composes a selected immutable canonical origin and stored recipient tuple", async () => {
  const f = fixture(), data = await read(f); assert.ok(data);
  assert.equal(data.origin.planId, id(5)); assert.deepEqual(data.origin.assignmentIds, [id(11)]);
  assert.deepEqual(data.expectedRecipient, { tenantId: id(1), sourceOutboxId: id(2), occurrenceId: id(3), recipientPersonId: id(7),
    recipientAudience: "requester", aboutPersonIds: [id(15)], contactRevision: "8", consentRevision: "9", recipientAuthorityRevision: "10", locale: "en" });
  assert.ok(Object.isFrozen(data) && Object.isFrozen(data.origin) && Object.isFrozen(data.origin.params)
    && Object.isFrozen(data.origin.disclosure.subjectFirstNames) && Object.isFrozen(data.expectedRecipient.aboutPersonIds));
  assert.equal(Object.hasOwn(data.origin, "currentRecipient"), false);
  assert.doesNotMatch(JSON.stringify(data), /phone|facts|token|outboxNotice|profiles|permittedPersonIds/);
  assert.equal(f.calls.length, 4); // claim, DATA, RPC final require, parser final require
  for (const sql of f.calls) assert.match(sql, /FROM public\.seats_(claim_publication_worker_lease|read_publication_origin|require_publication_worker_lease)\(/);
});

test("historical inactive cancellation people require profiles, not active assignment/member fallback", async () => {
  const f = fixture(), n = f.frame.notice;
  n.purpose = "cancellation"; n.template = "cancellation"; n.templateVersion = "2"; n.params = {}; f.syncNotice();
  f.frame.occurrenceStatus = "cancelled";
  f.frame.assignments[0]!.active = false; f.frame.assignments[0]!.people[0]!.active = false;
  f.frame.assignments[0]!.linkedPlanRevision = "5"; f.frame.assignments[0]!.linkedPlanId = id(30);
  const data = await read(f); assert.ok(data); assert.deepEqual(data.origin.params, {});
  assert.deepEqual(data.expectedRecipient.aboutPersonIds, [id(15)]);
  assert.deepEqual(data.origin.disclosure.subjectFirstNames, ["Sam"]);
});

test("driver uses exact canonical subject-name and stop renderer", async () => {
  const f = fixture(), n = f.frame.notice;
  n.recipientPersonId = id(14); n.recipientAudience = "driver"; n.template = "driver-assignment.v1";
  n.params = { firstNames: '["Sam"]', stops: '[{"label":"Sam","time":"09:00"}]', signInUrl: "https://seats.localhost/app", leg: "outbound" };
  f.frame.permittedPersonIds = [id(14)]; f.syncNotice(); const data = await read(f); assert.ok(data);
  assert.equal(data.origin.disclosure.recipientAudience, "driver");
});

for (const changeClass of ["changed_pickup", "other_plan_change"]) test(`actual changed assignment preserves ${changeClass} and expiry`, async () => {
  const f = fixture(); f.frame.notice.purpose = "changed_assignment"; f.frame.notice.changeClass = changeClass;
  f.frame.notice.expiresAt = "2026-10-17T12:01:00Z"; f.syncNotice();
  f.frame.assignments[0]!.active = false; f.frame.assignments[0]!.people[0]!.active = false;
  const data = await read(f); assert.ok(data); assert.equal(data.changeClass, changeClass);
});

const mutations: [string, (f: Fixture) => void][] = [
  ["notice-only source", f => { f.frame.notice.sourceOutboxId = id(99); }],
  ["outbox-only revision", f => { f.frame.outboxNotice.occurrenceRevision = "3"; }],
  ["outbox-only class", f => { f.frame.outboxNotice.changeClass = "other_plan_change"; }],
  ["coupled foreign tenant", f => { f.frame.notice.tenantId = id(99); f.syncNotice(); }],
  ["coupled foreign source", f => { f.frame.notice.sourceOutboxId = id(99); f.syncNotice(); }],
  ["coupled foreign occurrence", f => { f.frame.notice.occurrenceId = id(99); f.syncNotice(); }],
  ["coupled foreign recipient", f => { f.frame.notice.recipientPersonId = id(99); f.syncNotice(); }],
  ["coupled foreign audience", f => { f.frame.notice.recipientAudience = "driver"; f.syncNotice(); }],
  ["extra private frame field", f => { Object.assign(f.frame, { phone: "+12025550123" }); }],
  ["extra notice field", f => { Object.assign(f.frame.notice, { opaqueAllow: true }); }],
  ["missing notice witness", f => { delete (f.frame as Partial<typeof f.frame>).notice; }],
  ["null params", f => { Object.assign(f.frame.notice, { params: null }); f.syncNotice(); }],
  ["numeric revision", f => { Object.assign(f.frame.notice, { contactRevision: 8 }); f.syncNotice(); }],
  ["unknown legacy occurrence revision", f => { Object.assign(f.frame.notice, { occurrenceRevision: null }); f.syncNotice(); }],
  ["noncanonical revision", f => { f.frame.notice.planRevision = "06"; f.syncNotice(); }],
  ["unsafe enqueue revision", f => { f.frame.notice.contactRevision = "9007199254740992"; f.syncNotice(); }],
  ["unknown template version", f => { f.frame.notice.templateVersion = "2"; f.syncNotice(); }],
  ["cause event", f => { f.frame.eventType = "dispatch.preview"; }],
  ["purpose", f => { f.frame.messagingPurpose = "messaging.ingress"; }],
  ["unimplemented companionship", f => { f.frame.recipientKind = "companionship"; }],
  ["forged permitted people", f => { f.frame.permittedPersonIds.push(id(98)); }],
  ["duplicate permitted people", f => { f.frame.permittedPersonIds.push(id(7)); }],
  ["current occurrence rotation", f => { f.frame.currentOccurrenceRevision = "5"; }],
  ["current plan rotation", f => { f.frame.currentPlanRevision = "7"; }],
  ["nonpredecessor plan", f => { f.frame.previousPlanRevision = "4"; }],
  ["cancelled assignment", f => { f.frame.occurrenceStatus = "cancelled"; }],
  ["unknown occurrence status", f => { f.frame.occurrenceStatus = "draft"; }],
  ["assignment expiry", f => { f.frame.notice.expiresAt = "2026-10-17T12:01:00Z"; f.syncNotice(); }],
  ["legacy null class", f => { f.frame.notice.purpose = "changed_assignment"; f.frame.notice.expiresAt = "2026-10-17T12:01:00Z"; f.syncNotice(); }],
  ["legacy null expiry", f => { f.frame.notice.purpose = "changed_assignment"; f.frame.notice.changeClass = "changed_pickup"; f.syncNotice(); }],
  ["class differing from authentic lease", f => { f.frame.notice.purpose = "changed_assignment"; f.frame.notice.changeClass = "changed_pickup"; f.frame.notice.expiresAt = "2026-10-17T12:01:00Z"; f.syncNotice(); }],
  ["duplicate subjects", f => { f.frame.aboutPersonIds.push(id(15)); }],
  ["foreign displayed subjects", f => { f.frame.displayedSubjectIds = [id(99)]; }],
  ["foreign outbox subjects", f => { f.frame.outboxAboutPersonIds = [id(99)]; }],
  ["foreign outbox display", f => { f.frame.outboxDisplayedSubjectIds = [id(99)]; }],
  ["duplicate assignment", f => { f.frame.assignments.push(structuredClone(f.frame.assignments[0]!)); }],
  ["no assignment", f => { f.frame.assignments = []; }],
  ["foreign assignment witness", f => { f.frame.outboxAssignmentIds = [id(99)]; }],
  ["future linked revision", f => { f.frame.assignments[0]!.linkedPlanRevision = "7"; }],
  ["same revision foreign plan", f => { f.frame.assignments[0]!.linkedPlanId = id(99); }],
  ["inactive assignment", f => { f.frame.assignments[0]!.active = false; }],
  ["inactive assigned person", f => { f.frame.assignments[0]!.people[0]!.active = false; }],
  ["invalid activity", f => { Object.assign(f.frame.assignments[0]!, { active: "true" }); }],
  ["extra assignment field", f => { Object.assign(f.frame.assignments[0]!, { phone: "+12025550123" }); }],
  ["invalid person activity", f => { Object.assign(f.frame.assignments[0]!.people[0]!, { active: null }); }],
  ["duplicate assignment person", f => { f.frame.assignments[0]!.people.push({ personId: id(15), active: true }); }],
  ["missing assignment people", f => { f.frame.assignments[0]!.people = []; }],
  ["foreign subject lineage", f => { f.frame.assignments[0]!.people[0]!.personId = id(99); }],
  ["direction mismatch", f => { f.frame.assignments[0]!.direction = "return"; }],
  ["missing profile", f => { f.frame.profiles.pop(); }],
  ["extra profile", f => { f.frame.profiles.push({ personId: id(99), givenName: "Else" }); }],
  ["duplicate profile", f => { f.frame.profiles.push(structuredClone(f.frame.profiles[0]!)); }],
  ["whole profile exposure", f => { Object.assign(f.frame.profiles[0]!, { address: "private" }); }],
  ["wrong current driver name", f => { f.frame.profiles[0]!.givenName = "Other"; }],
  ["unsafe rendered vehicle", f => { f.frame.notice.params.vehicle = "+12025550123"; f.syncNotice(); }],
  ["extra rendered param", f => { f.frame.notice.params.address = "private"; f.syncNotice(); }],
  ["unexpected template", f => { f.frame.notice.template = "routine"; f.syncNotice(); }],
  ["invalid locale", f => { f.frame.notice.locale = "fr"; f.syncNotice(); }],
  ["invalid UUID", f => { f.frame.assignments[0]!.routeId = "not-a-uuid"; }],
  ["legacy date-only clock", f => { f.frame.databaseNow = "2026-10-17"; }],
  ["invalid calendar clock", f => { f.frame.databaseNow = "2026-02-31T12:00:00Z"; }],
  ["clock preceding original lease", f => { f.frame.databaseNow = "2026-10-17T11:59:59.999999Z"; }],
  ["DATA at lease expiry", f => { f.frame.databaseNow = f.frame.validUntil; }],
  ["DATA changing lease deadline", f => { f.frame.validUntil = "2026-10-17T12:02:00.000001Z"; }],
];
for (const [label, mutate] of mutations) test(`closed witness refuses ${label}`, async () => {
  const f = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease); mutate(f);
  await assert.rejects(f.reader(lease), e => e instanceof PublicationWorkerOriginUnavailable || e instanceof PublicationWorkerRpcUnavailable);
});

test("safe integer boundary remains exact; lease revision stays bigint independently", async () => {
  const f = fixture(); f.frame.notice.contactRevision = String(Number.MAX_SAFE_INTEGER); f.syncNotice();
  const data = await read(f); assert.ok(data); assert.equal(data.expectedRecipient.contactRevision, "9007199254740991");
});
test("requester subjects may be a selected subset of actual historical/assignment people", async () => {
  const f = fixture(); f.frame.assignments[0]!.people.push({ personId: id(90), active: true });
  const data = await read(f); assert.ok(data); assert.deepEqual(data.origin.disclosure.aboutPersonIds, [id(15)]);
});
test("driver cannot silently omit one actual assignment person", async () => {
  const f = fixture(); f.frame.notice.recipientPersonId = id(14); f.frame.notice.recipientAudience = "driver";
  f.frame.permittedPersonIds = [id(14)]; f.frame.assignments[0]!.people.push({ personId: id(90), active: true }); f.syncNotice();
  await assert.rejects(read(f), PublicationWorkerOriginUnavailable);
});
test("named cancellation v2 is exactly the empty parameter projection", async () => {
  const f = fixture(); f.frame.notice.purpose = "cancellation"; f.frame.notice.template = "cancellation";
  f.frame.notice.templateVersion = "2"; f.frame.notice.params = { leg: "outbound" }; f.syncNotice();
  await assert.rejects(read(f), PublicationWorkerOriginUnavailable);
});
test("driver link must use the server-owned base with no credentials/query/path injection", async () => {
  const f = fixture(); f.options.publicBaseUrl = "https://seats.localhost/private";
  const reader = createPublicationWorkerOrigin(f.rpc, f.options);
  f.frame.notice.recipientPersonId = id(14); f.frame.notice.recipientAudience = "driver"; f.frame.notice.template = "driver-assignment.v1";
  f.frame.notice.params = { firstNames: '["Sam"]', stops: '[{"label":"Sam","time":"09:00"}]', signInUrl: "https://seats.localhost/app", leg: "outbound" };
  f.frame.permittedPersonIds = [id(14)]; f.syncNotice(); const lease = await f.rpc.claim(scope); assert.ok(lease);
  await assert.rejects(reader(lease), PublicationWorkerOriginUnavailable);
});
test("forged and foreign-Tx handles fail in real RPC before any origin query", async () => {
  const f = fixture(), other = fixture(), lease = await f.rpc.claim(scope); assert.ok(lease);
  await assert.rejects(f.reader({ ...lease }), PublicationWorkerRpcUnavailable);
  await assert.rejects(other.reader(lease), PublicationWorkerRpcUnavailable);
  assert.equal(f.calls.length, 1); assert.equal(other.calls.length, 0);
});
test("revocation after DATA and revocation at parser final check return unavailable", async () => {
  for (const deniedAt of [1, 2]) {
    const f = fixture(); let requireCount = 0;
    f.override(sql => sql.includes("seats_require") && ++requireCount === deniedAt ? [] : undefined);
    assert.equal(await read(f), null);
  }
});
test("final clock cannot precede origin DATA by one PostgreSQL microsecond", async () => {
  const f = fixture(); f.clock("2026-10-17T12:00:00.123455Z");
  // The RPC records the origin clock before it requires the lease again.
  await assert.rejects(read(f), PublicationWorkerRpcUnavailable);
});
test("final clock using equivalent PG offset spelling preserves precise equality", async () => {
  const f = fixture(); f.clock("2026-10-17 08:00:00.123456-04"); assert.ok(await read(f));
});
test("changed notice expires during final awaited require", async () => {
  const f = fixture(); f.frame.notice.purpose = "changed_assignment"; f.frame.notice.changeClass = "changed_pickup";
  f.frame.notice.expiresAt = "2026-10-17T12:01:00Z"; f.syncNotice(); let requires = 0;
  f.override(sql => { if (sql.includes("seats_require") && ++requires === 2) f.clock("2026-10-17T12:01:00Z"); return undefined; });
  await assert.rejects(read(f), PublicationWorkerOriginUnavailable);
});
test("lease expiry and source rotation at final check cannot produce selected DATA", async () => {
  for (const patch of [{ database_now: "2026-10-17T12:02:00Z" }, { revision: "9007199254740994" }, { change_class: "changed_pickup" }]) {
    const f = fixture(); let requires = 0;
    f.override(sql => sql.includes("seats_require") && ++requires === 2 ? [{ ...f.current, database_now: f.frame.databaseNow, ...patch }] : undefined);
    await assert.rejects(read(f), PublicationWorkerRpcUnavailable);
  }
});
test("capture real RPC methods, private Tx query, options and frame across awaited mutation", async () => {
  const f = fixture(); f.frame.notice.recipientPersonId = id(14); f.frame.notice.recipientAudience = "driver";
  f.frame.notice.template = "driver-assignment.v1"; f.frame.permittedPersonIds = [id(14)];
  f.frame.notice.params = { firstNames: '["Sam"]', stops: '[{"label":"Sam","time":"09:00"}]', signInUrl: "https://seats.localhost/app", leg: "outbound" };
  f.syncNotice(); const methods = { ...f.rpc }, reader = createPublicationWorkerOrigin(methods, f.options);
  const lease = await f.rpc.claim(scope); assert.ok(lease); let requires = 0;
  f.override(sql => {
    if (sql.includes("seats_require") && ++requires === 1) {
      f.frame.notice.params.firstNames = '["Changed"]'; f.options.publicBaseUrl = "javascript:alert(1)";
      methods.require = async () => { throw new Error("replacement"); };
      f.tx.query = async () => { throw new Error("replacement Tx"); };
    }
    return undefined;
  });
  const data = await reader(lease); assert.ok(data); assert.equal(data.origin.params.firstNames, '["Sam"]');
});
test("actual SQL/uncertain transaction errors escape unchanged without retry", async () => {
  const f = fixture(), failure = new Error("synthetic uncertain DB result");
  const lease = await f.rpc.claim(scope); assert.ok(lease);
  f.override(() => { throw failure; }); await assert.rejects(f.reader(lease), e => e === failure); assert.equal(f.calls.length, 2);
});
test("zero-row origin does not fabricate fallback or final success", async () => {
  const f = fixture(); f.override(sql => sql.includes("seats_read_publication_origin") ? [] : undefined);
  assert.equal(await read(f), null); assert.equal(f.calls.length, 2);
});

for (const [currentPlan, currentOccurrence] of [["7", "4"], ["6", "5"], ["7", "5"]]) {
  test(`historical changed DATA plan6/current${currentPlan} occurrence4/current${currentOccurrence} remains data only`, async () => {
    // Regression: origin001 rejected SQL14/17's historical causing-notice envelope.
    const f = fixture();
    f.frame.notice.purpose = "changed_assignment";
    f.frame.notice.changeClass = "changed_pickup";
    f.frame.notice.expiresAt = "2026-10-17T12:01:00Z";
    f.frame.currentPlanRevision = currentPlan!;
    f.frame.currentOccurrenceRevision = currentOccurrence!;
    f.syncNotice();
    const data = await read(f); assert.ok(data);
    assert.equal(data.origin.planRevision, "6");
    assert.equal(data.origin.occurrenceRevision, "4");
    assert.equal(Object.hasOwn(data.origin, "currentRecipient"), false);
  });
}

function historical(f: Fixture, purpose: "changed_assignment" | "cancellation") {
  f.frame.notice.purpose = purpose;
  f.frame.currentPlanRevision = "7";
  f.frame.currentOccurrenceRevision = "5";
  if (purpose === "cancellation") {
    f.frame.notice.template = "cancellation";
    f.frame.notice.templateVersion = "2";
    f.frame.notice.params = {};
    f.frame.assignments[0]!.active = false;
    f.frame.assignments[0]!.people[0]!.active = false;
  } else {
    f.frame.notice.changeClass = "changed_pickup";
    f.frame.notice.expiresAt = "2026-10-17T12:01:00Z";
  }
  f.syncNotice();
}

for (const purpose of ["changed_assignment", "cancellation"] as const) {
  for (const status of ["scheduled", "cancelled"]) {
    test(`${purpose} historical DATA on ${status} occurrence retains causing revisions without send permission`, async () => {
      const f = fixture(); historical(f, purpose); f.frame.occurrenceStatus = status;
      const data = await read(f); assert.ok(data);
      assert.equal(data.origin.planRevision, "6");
      assert.equal(data.origin.occurrenceRevision, "4");
      assert.equal(Object.hasOwn(data.origin, "currentRecipient"), false);
    });
  }
  const deny: [string, (f: Fixture) => void][] = [
    ["future plan", f => { f.frame.currentPlanRevision = "5"; }],
    ["future occurrence", f => { f.frame.currentOccurrenceRevision = "3"; }],
    ["incoherent proposal predecessor", f => { f.frame.previousPlanRevision = "6"; }],
    ["unknown occurrence status", f => { f.frame.occurrenceStatus = "draft"; }],
    ["outbox notice revision mismatch", f => { f.frame.outboxNotice.planRevision = "5"; }],
    ["foreign linked plan at causing revision", f => { f.frame.assignments[0]!.linkedPlanId = id(99); }],
    ["linked revision newer than cause", f => { f.frame.assignments[0]!.linkedPlanRevision = "7"; }],
    ["foreign stored subject", f => { f.frame.outboxDisplayedSubjectIds = [id(99)]; }],
    ["foreign assignment witness", f => { f.frame.outboxAssignmentIds = [id(99)]; }],
    ["missing historical profile", f => { f.frame.profiles.pop(); }],
    ["version drift", f => { f.frame.notice.templateVersion = "99"; f.syncNotice(); }],
  ];
  for (const [label, mutate] of deny) {
    test(`${purpose} historical DATA refuses ${label}`, async () => {
      const f = fixture(); historical(f, purpose); mutate(f);
      await assert.rejects(read(f), e => e instanceof PublicationWorkerOriginUnavailable || e instanceof PublicationWorkerRpcUnavailable);
    });
  }
  test(`${purpose} decoded historical DATA cannot bypass final enqueue currentness denial`, async () => {
    const f = fixture(); historical(f, purpose);
    const data = await read(f); assert.ok(data);
    let writes = 0, finalChecks = 0;
    const tx: Tx = { async query() { writes++; throw new Error("unexpected durable write"); } };
    const authorized = { tenantId: id(1), actorId: id(60), capabilities: [] as string[] };
    await assert.rejects(enqueuePublicationNotice(tx, authorized, data.origin,
      { now: () => new Date("2026-10-17T12:00:00Z") },
      { async lockCurrent() { finalChecks++; return null; } }, data.changeClass ?? undefined), /Canonical publication origin mismatch/);
    assert.equal(finalChecks, 1);
    assert.equal(writes, 0);
  });
}

for (const version of ["1", "3", "99"]) {
  test(`stored publication cancellation version ${version} is denied without normalization`, async () => {
    const f = fixture(); historical(f, "cancellation");
    f.frame.notice.templateVersion = version; f.syncNotice();
    await assert.rejects(read(f), PublicationWorkerOriginUnavailable);
    assert.equal(f.frame.notice.templateVersion, version);
    assert.equal(f.frame.outboxNotice.templateVersion, version);
  });
}

test("generic dated meeting cancellation v1 cannot become a publication invalidation", async () => {
  const f = fixture(); historical(f, "cancellation");
  f.frame.notice.templateVersion = "1"; f.frame.notice.params = { sunday: "Sunday" }; f.syncNotice();
  await assert.rejects(read(f), PublicationWorkerOriginUnavailable);
});
