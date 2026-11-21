/** Historical submission source protocol doubles, not PostgreSQL/provider/actual send evidence. */
import test from "node:test";
import assert from "node:assert/strict";
import type { Tx } from "@seats/db";
import { readPriorPublicationSubmission, type PriorPublicationNoticeKey } from "../src/prior-publication-submission.ts";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function fixture() {
  const key: PriorPublicationNoticeKey = { tenantId: id(1), occurrenceId: id(2), sourceOutboxId: id(3), planId: id(4), planRevision: "2",
    occurrenceRevision: "3", recipientPersonId: id(5), recipientAudience: "requester", direction: "outbound", aboutPersonIds: [id(6)], assignmentIds: [id(7)] };
  const params = { driverFirstName: "Sam", vehicle: "Blue van", readyWindow: "09:10–09:20", leg: "outbound" };
  const row: Record<string, unknown> = { tenant_id: key.tenantId, occurrence_id: key.occurrenceId, outbox_id: key.sourceOutboxId, plan_id: key.planId,
    recipient_person_id: key.recipientPersonId, recipient_audience: key.recipientAudience, logical_key: "prior-source", purpose: "assignment",
    template: "rider-assignment.v1", template_version: "1", locale: "en", notice_params: params, contact_revision: "4", consent_revision: "5", recipient_authority_revision: "6",
    plan_revision: key.planRevision, occurrence_revision: key.occurrenceRevision, previous_plan_revision: "1", intent_subject_revision: 2,
    outbox_intent: "messaging.dispatch", event_type: "dispatch.publication_notice",
    messaging_purpose: "messaging.dispatch", payload_tenant: key.tenantId, payload_outbox: key.sourceOutboxId, payload_occurrence: key.occurrenceId,
    payload_plan: key.planId, payload_plan_revision: key.planRevision, payload_occurrence_revision: key.occurrenceRevision,
    payload_recipient: key.recipientPersonId, payload_audience: key.recipientAudience, payload_recipient_kind: "member", payload_assignments: [id(7)], payload_assignment: null,
    payload_recipients: [key.recipientPersonId], payload_subjects: [id(6)], payload_displayed_subjects: [id(6)], payload_params: params,
    payload_logical_key: "prior-source", payload_template: "rider-assignment.v1", payload_template_version: "1", payload_locale: "en",
    payload_contact_revision: "4", payload_consent_revision: "5", payload_recipient_authority_revision: "6", payload_purpose: "assignment", change_class: null,
    intent_id: id(8), intent_state: "provider_accepted", intent_source: key.sourceOutboxId, intent_plan: key.planId, intent_occurrence: key.occurrenceId,
    intent_recipient: key.recipientPersonId, intent_logical_key: "prior-source", intent_purpose: "assignment", delivery_class: "first_assignment",
    template_id: "rider-assignment.v1", intent_template_version: 1, intent_params: params,
    revision_pins: { occurrence: 3, plan: 2, contact: 4, consent: 5, recipientAuthority: 6 }, pinned_locale: "en",
    attempt_id: id(9), attempt_intent: id(8), client_ref: id(10), provider_sid: "synthetic-submission-sid", attempt_state: "provider_accepted",
    context_tenant: key.tenantId, isolation: "read committed" };
  const links: Record<string, unknown>[] = [{ assignment_id: id(7), plan_id: key.planId, plan_revision: "2", actual_plan_revision: "2", direction: "outbound", driver_person_id: id(11) }];
  const subjects = [{ person_id: id(6) }];
  const state = { count: 1, authCalls: 0, revokeOnRecheck: false, sqlDenied: false };
  const events: string[] = [], argsSeen: readonly unknown[][] = [];
  const tx: Tx = { async query(sql, args = []) {
    events.push(sql); (argsSeen as unknown[][]).push([...args]);
    if (state.sqlDenied) throw Object.assign(Error("permission denied"), { code: "42501" });
    if (sql.includes("FROM dispatch_publication_notice")) return Array.from({ length: state.count }, () => structuredClone(row)) as never;
    if (sql.includes("FROM dispatch_notice_assignment")) return structuredClone(links) as never;
    if (sql.includes("FROM dispatch_notice_subject")) return structuredClone(subjects) as never;
    if (sql === "SELECT clock_timestamp()::text AS at") return [{ at: "2026-10-18T12:00:00.000Z" }] as never;
    throw Error("unexpected query");
  } };
  const authority = { async requireCurrentProducer(actualTx: Tx, selection: Readonly<PriorPublicationNoticeKey>) {
    assert.equal(actualTx, tx); assert.equal(selection.sourceOutboxId, id(3)); assert.ok(Object.isFrozen(selection));
    events.push("actual-original-producer-check"); state.authCalls++;
    if (state.revokeOnRecheck && state.authCalls > 1) throw Error("producer current purpose revoked");
  } };
  return { key, row, links, subjects, state, events, argsSeen, tx, authority, run: () => readPriorPublicationSubmission(tx, key, authority) };
}
test("actual correlated accepted submission returns source/attempt references and old epochs, never delivered/read or new authority", async () => {
  const f = fixture(), result = await f.run(); assert.equal(result.kind, "known_submission");
  if (result.kind !== "known_submission") return;
  assert.equal(result.status, "provider_accepted"); assert.equal(result.intentId, id(8)); assert.equal(result.attemptId, id(9));
  assert.equal(result.contactRevision, "4"); assert.equal(result.consentRevision, "5");
  assert.equal(result.observedAt, "2026-10-18T12:00:00.000Z"); assert.equal(f.state.authCalls, 2);
  assert.equal(f.events[0], "actual-original-producer-check"); assert.equal(f.events.at(-2), "SELECT clock_timestamp()::text AS at");
  assert.equal(f.events.at(-1), "actual-original-producer-check");
  assert.equal(JSON.stringify(result).includes("phone"), false); assert.equal(JSON.stringify(result).includes("params"), false);
  assert.ok(f.events[1]!.includes("FOR SHARE OF i,a"));
});
test("delivered is retained as distinct provider status; later deactivation does not erase historical source identity", async () => {
  const f = fixture(); f.row.intent_state = f.row.attempt_state = "delivered"; f.links[0]!.active = false;
  const r = await f.run(); assert.equal(r.kind === "known_submission" && r.status, "delivered");
});
for (const changeClass of ["changed_pickup", "other_plan_change"]) test(`a previously submitted ${changeClass} notice retains actual class/source history`, async () => {
  const f = fixture(); f.row.purpose = f.row.payload_purpose = f.row.intent_purpose = "changed_assignment";
  f.row.change_class = f.row.delivery_class = changeClass;
  assert.equal((await f.run()).kind, "known_submission");
  f.row.change_class = null; assert.deepEqual(await f.run(), { kind: "unknown", reason: "lineage_mismatch" });
});
test("driver prior proof requires the actual linked driver, independent of rider subject scope", async () => {
  const f = fixture(); f.key.recipientAudience = "driver"; f.row.recipient_audience = f.row.payload_audience = "driver";
  f.row.template = f.row.template_id = f.row.payload_template = "driver-assignment.v1";
  f.row.notice_params = f.row.intent_params = f.row.payload_params = {
    firstNames: '["Lee"]', stops: '[{"label":"Lee","time":"09:10"}]', signInUrl: "https://seats.invalid/app", leg: "outbound",
  };
  f.links[0]!.driver_person_id = f.key.recipientPersonId;
  assert.equal((await f.run()).kind, "known_submission");
  f.links[0]!.driver_person_id = id(90); assert.deepEqual(await f.run(), { kind: "unknown", reason: "lineage_mismatch" });
});
for (const status of ["pending", "held_quiet", "submitting", "ambiguous", "definite_failure", "superseded", "suppressed_stop_all", "unknown"])
  test(`${status} never becomes prior-announcement proof or a new first-assignment default`, async () => {
    // what_bug_this_catches: handed/pending/possibly sent/failed states are collapsed into already-announced.
    const f = fixture(); f.row.intent_state = f.row.attempt_state = status;
    assert.deepEqual(await f.run(), { kind: "unknown", reason: "unconfirmed_submission" });
  });
test("missing source/attempt and multiple matching histories stay unknown", async () => {
  const f = fixture(); f.state.count = 0; assert.deepEqual(await f.run(), { kind: "unknown", reason: "missing_or_ambiguous" });
  f.state.count = 2; assert.equal((await f.run()).kind, "unknown");
});
for (const [field, value] of Object.entries({ tenant_id: id(90), intent_source: id(90), attempt_intent: id(90), intent_recipient: id(90),
  payload_outbox: id(90), payload_plan_revision: "1", payload_recipients: [id(5), id(6)], payload_subjects: [id(90)],
  payload_displayed_subjects: [id(6), id(90)], payload_assignments: [id(90)], payload_recipient_kind: "companionship",
  template_id: "generic", intent_params: { leg: "outbound" }, intent_template_version: 2, payload_contact_revision: "99",
  revision_pins: { occurrence: 3, plan: 2, contact: 4, consent: 5, recipientAuthority: 90 }, isolation: "repeatable read", context_tenant: id(90),
  previous_plan_revision: "0", intent_subject_revision: 1 }))
  test(`prior proof holds on changed ${field}`, async () => {
    const f = fixture(); f.row[field] = value; assert.deepEqual(await f.run(), { kind: "unknown", reason: "lineage_mismatch" });
  });
test("unassociated SID or mismatched attempt status cannot claim a submission", async () => {
  const f = fixture(); f.row.provider_sid = null; assert.equal((await f.run()).kind, "unknown");
  f.row.provider_sid = "synthetic"; f.row.attempt_state = "ambiguous"; assert.equal((await f.run()).kind, "unknown");
});
test("linked assignments, leg direction and stored subjects must be exact; no inferred household expansion", async () => {
  for (const mutate of [(f: ReturnType<typeof fixture>) => { f.links[0]!.assignment_id = id(90); },
    (f: ReturnType<typeof fixture>) => { f.links[0]!.direction = "return"; },
    (f: ReturnType<typeof fixture>) => { f.subjects[0]!.person_id = id(90); },
    (f: ReturnType<typeof fixture>) => { f.links.push({ ...f.links[0]!, assignment_id: id(90) }); }]) {
    const f = fixture(); mutate(f); assert.equal((await f.run()).kind, "unknown");
  }
});
test("recheck revocation and SQL42501 escape, never return prior grant from failed/aborted transaction", async () => {
  const f = fixture(); f.state.revokeOnRecheck = true; await assert.rejects(f.run, /revoked/);
  const g = fixture(); g.state.sqlDenied = true; await assert.rejects(g.run, (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === "42501");
});
test("producer selection is snapshotted before first awaited authority check", async () => {
  const f = fixture(); const a = { async requireCurrentProducer(tx: Tx, key: Readonly<PriorPublicationNoticeKey>) {
    await f.authority.requireCurrentProducer(tx, key); f.key.recipientPersonId = id(90); (f.key.aboutPersonIds as string[]).push(id(90));
  } };
  const result = await readPriorPublicationSubmission(f.tx, f.key, a); assert.equal(result.kind, "known_submission");
  if (result.kind === "known_submission") assert.deepEqual(result.key.aboutPersonIds, [id(6)]);
});

test("successful prior proof strips undeclared caller fields at authority and result boundaries", async () => {
  // what_bug_this_catches: spreading a structurally typed selector leaks extra sensitive/mutable properties.
  const f = fixture(), seen: Readonly<PriorPublicationNoticeKey>[] = [];
  const submitted = { ...f.key, phone: "synthetic-phone", body: "synthetic-body", templateParams: { nested: { text: "synthetic" } } };
  const result = await readPriorPublicationSubmission(f.tx, submitted, {
    async requireCurrentProducer(tx, key) { seen.push(key); await f.authority.requireCurrentProducer(tx, key); },
  });
  assert.equal(result.kind, "known_submission");
  if (result.kind !== "known_submission") return;
  assert.equal(seen.length, 2);
  for (const key of [...seen, result.key]) {
    assert.deepEqual(Object.keys(key).sort(), Object.keys(f.key).sort());
    assert.ok(Object.isFrozen(key)); assert.ok(Object.isFrozen(key.aboutPersonIds)); assert.ok(Object.isFrozen(key.assignmentIds));
    assert.notEqual(key.aboutPersonIds, submitted.aboutPersonIds); assert.notEqual(key.assignmentIds, submitted.assignmentIds);
  }
  submitted.templateParams.nested.text = "changed";
  assert.equal(JSON.stringify(result).includes("synthetic-body"), false);
});

const unknownCases: [string, (f: ReturnType<typeof fixture>) => void][] = [
  ["missing", f => { f.state.count = 0; }],
  ["ambiguous", f => { f.state.count = 2; }],
  ["unconfirmed", f => { f.row.intent_state = f.row.attempt_state = "pending"; }],
  ["malformed payload assignments", f => { f.row.payload_assignments = "invalid"; }],
  ["mismatched source", f => { f.row.intent_source = id(90); }],
  ["mismatched linked assignment", f => { f.links[0]!.assignment_id = id(90); }],
  ["mismatched stored subject", f => { f.subjects[0]!.person_id = id(90); }],
];
for (const [name, mutate] of unknownCases) test(`producer revocation after ${name} read escapes instead of returning unknown`, async () => {
  // what_bug_this_catches: conservative unknown exits bypass the same-Tx post-wait authority boundary.
  const f = fixture(); mutate(f); f.state.revokeOnRecheck = true;
  await assert.rejects(f.run, /producer current purpose revoked/);
  assert.equal(f.state.authCalls, 2);
});

test("successful proof rechecks producer authority after the final clock read", async () => {
  // what_bug_this_catches: a final awaited read after authorization leaves a revocation window.
  const f = fixture();
  await assert.rejects(readPriorPublicationSubmission(f.tx, f.key, {
    async requireCurrentProducer(tx, key) {
      if (f.events.at(-1) === "SELECT clock_timestamp()::text AS at") throw Error("producer revoked during final clock read");
      await f.authority.requireCurrentProducer(tx, key);
    },
  }), /revoked during final clock read/);
});

for (const queryIndex of [1, 2, 3, 4]) test(`SQL failure at read ${queryIndex} propagates unchanged without querying aborted Tx`, async () => {
  // what_bug_this_catches: a common-return/finally repair converts SQL errors or masks them with another authority query.
  const f = fixture(), failure = Object.assign(Error("original SQL failure"), { code: "42501" });
  let reads = 0, checks = 0;
  const tx: Tx = { async query(sql, args) { if (++reads === queryIndex) throw failure; return f.tx.query(sql, args); } };
  await assert.rejects(readPriorPublicationSubmission(tx, f.key, { async requireCurrentProducer(actual) { assert.equal(actual, tx); checks++; } }), e => e === failure);
  assert.equal(reads, queryIndex); assert.equal(checks, 1);
});

test("assignment purpose rejects an older linked plan even when assignment and driver match", async () => {
  // what_bug_this_catches: changed-assignment history rules accidentally accept the wrong original assignment plan.
  const f = fixture(); f.links[0]!.plan_id = id(91); f.links[0]!.plan_revision = f.links[0]!.actual_plan_revision = "1";
  assert.deepEqual(await f.run(), { kind: "unknown", reason: "lineage_mismatch" });
});

for (const actual of ["1", "3", undefined]) test(`linked stored revision must match actual dispatch plan revision ${String(actual)}`, async () => {
  // what_bug_this_catches: a link claims a revision that is never resolved against its route's actual dispatch_plan.
  const f = fixture(); f.links[0]!.actual_plan_revision = actual;
  assert.deepEqual(await f.run(), { kind: "unknown", reason: "lineage_mismatch" });
});

test("changed assignment permits legitimate older inactive links and resolves their actual plan revision", async () => {
  // what_bug_this_catches: repairing original-plan identity erases legitimate changed-assignment history.
  const f = fixture(); f.row.purpose = f.row.payload_purpose = f.row.intent_purpose = "changed_assignment";
  f.row.change_class = f.row.delivery_class = "changed_pickup";
  f.links[0]!.plan_id = id(91); f.links[0]!.plan_revision = f.links[0]!.actual_plan_revision = "1"; f.links[0]!.active = false;
  assert.equal((await f.run()).kind, "known_submission");
  const query = f.events.find(sql => sql.includes("FROM dispatch_notice_assignment"))!;
  assert.match(query, /JOIN dispatch_plan p ON p\.tenant_id=r\.tenant_id AND p\.occurrence_id=r\.occurrence_id AND p\.plan_id=r\.plan_id/);
  assert.match(query, /p\.plan_revision::text AS actual_plan_revision/);
  assert.doesNotMatch(query, /active\s*=\s*true/);
  f.links[0]!.actual_plan_revision = "2";
  assert.deepEqual(await f.run(), { kind: "unknown", reason: "lineage_mismatch" });
});
