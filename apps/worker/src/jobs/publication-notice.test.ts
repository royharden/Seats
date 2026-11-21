/** Scripted SQL/transaction protocol controls. No PostgreSQL, RLS or sink observation. */
import test from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { TransactionUncertainError } from "../../../../packages/db/src/tx.ts";
import { createPublicationNoticeJob, type PublicationNoticeRuntime } from "./publication-notice.ts";

type Row = Record<string, unknown>;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenant = id(1), occurrence = id(2), outbox = id(3), plan = id(4), person = id(5);
const driver = id(8), rider = id(9), at = "2026-10-18T12:00:00.000Z";
function fixture() {
  const events: string[] = [], inserted: unknown[][] = [];
  const payload: Row = { tenantId: tenant, occurrenceId: occurrence, occurrenceRevision: "3", planId: plan,
    planRevision: "2", recipientPersonId: person, contactRevision: "4", consentRevision: "5",
    recipientAuthorityRevision: "6", template: "rider-assignment.v1", templateVersion: "1", locale: "en",
    purpose: "assignment", logicalKey: "two-independent-legs", params: { driverFirstName: "Sam", vehicle: "Blue van", readyWindow: "09:10–09:20", leg: "outbound" }, expiresAt: null,
    outboxId: outbox, eventType: "dispatch.publication_notice", messagingPurpose: "messaging.dispatch",
    permittedPersonIds: [person], assignmentIds: [id(6), id(16)], recipientKind: "member", recipientAudience: "requester", aboutPersonIds: [rider],displayedSubjectIds:[rider] };
  const row: Row = { tenant_id: tenant, outbox_id: outbox, intent: "messaging.dispatch", payload,
    occurrence_id: occurrence, plan_id: plan, logical_key: payload.logicalKey, recipient_person_id: person,
    contact_revision: "4", consent_revision: "5", recipient_authority_revision: "6", template: "rider-assignment.v1",
    template_version: "1", locale: "en", purpose: "assignment", params: payload.params, expires_at: null,
    plan_revision: "2", occurrence_revision: "3", previous_plan_revision: "1",
    current_occurrence_revision: "3", current_plan_revision: "2", occurrence_status: "scheduled", recipient_audience: "requester" };
  const state = { busy: false, role: "seats_worker", missingSource: false, stopped: false, suppressed: false,
    recipient: true, originReads: 0, staleOnSecondRead: false, commitUncertain: false,
    committed: null as string | null, pending: null as string | null, heldTokenHash: "", released: false };
  const current = { personId: person, phone: "+15555550101", locale: "en" as const, contactRevision: "4",
    consentRevision: "5", recipientAuthorityRevision: "6", eligibleAboutPersonIds: [rider] };
  const client = {
    async query(sql: string, args: readonly unknown[] = []) {
      events.push(sql);
      let rows: Row[] = [];
      if (sql === "BEGIN") state.pending = null;
      else if (sql === "COMMIT") {
        state.committed = state.pending ?? state.committed;
        if (state.commitUncertain) throw Error("response lost after possible commit");
      } else if (sql === "ROLLBACK") state.pending = null;
      else if (sql.startsWith("SET TRANSACTION") || sql.includes("seats_set_context")) { /* protocol setup */ }
      else if (sql === "SELECT intent,payload FROM domain_outbox WHERE tenant_id=$1::uuid AND outbox_id=$2::uuid FOR SHARE")
        rows = state.missingSource ? [] : [{ intent: row.intent, payload }];
      else if (sql.includes("current_user AS actor")) rows = [{ actor: state.role }];
      else if (sql.includes("INSERT INTO messaging_worker_lease")) {
        assert.deepEqual(args[7], [person]); // recipient scope never inflated to driver/riders
        assert.equal(args[2], outbox);
        state.heldTokenHash = String(args[6]);
        rows = state.busy ? [] : [{ lease_id: args[1], revision: "1", lease_until: "2026-10-18T12:02:00.000Z" }];
      } else if (sql.includes("FROM messaging_worker_lease")) rows = [{ lease_token_hash: state.heldTokenHash }];
      else if (sql.includes("FROM domain_outbox b JOIN dispatch_publication_notice")) {
        state.originReads++;
        rows = [{ ...row, ...(state.staleOnSecondRead && state.originReads > 1 ? { current_plan_revision: "3" } : {}) }];
      } else if (sql.includes("FROM dispatch_notice_assignment")) rows = [id(6), id(16)].map((assignment, index) => ({
        tenant_id: tenant, source_outbox_id: outbox, assignment_id: assignment, route_id: id(7 + index * 10),
        plan_id: plan, plan_revision: "2" }));
      else if (sql.includes("FROM people_profile")) rows = (args[1] as string[]).map(person_id=>({person_id,given_name:person_id===rider?"Lee":"Sam"}));
      else if (sql.includes("FROM dispatch_notice_subject")) rows = [{ person_id: rider }];
      else if (sql.includes("FROM dispatch_assignment_leg")) rows = [{ assignment_id: args[1], active: true, driver_person_id: driver }];
      else if (sql.includes("FROM dispatch_assignment_person")) rows = [{ person_id: rider, active: true }];
      else if (sql.includes("FROM ward_messaging_policy")) rows = [{ stop_all: state.stopped, suppressed: state.suppressed }];
      else if (sql === "SELECT clock_timestamp()::text AS at") rows = [{ at }];
      else if (sql.includes("INSERT INTO message_intent")) {
        inserted.push([...args]);
        if (!state.committed && !state.pending) { state.pending = String(args[1]); rows = [{ intent_id: state.pending }]; }
      } else if (sql.includes("SELECT intent_id::text FROM message_intent")) rows = state.committed ? [{ intent_id: state.committed }] : [];
      else throw Error(`Unexpected SQL: ${sql}`);
      return { rows: structuredClone(rows) };
    },
    release(discard?: boolean) { state.released = true; events.push(`release:${discard === true}`); },
  };
  const runtime: PublicationNoticeRuntime = { pool: { connect: async () => client } as unknown as Pool,
    authorized: { tenantId: tenant, actorId: id(10), capabilities: ["messaging_worker"] },
    clock: { now: () => new Date(at) }, holderId: "synthetic-worker",
    async synchronize() { events.push("canonical-sync"); },
    async currentRecipient(_tx, auth, scope) {
      assert.equal(auth.tenantId, tenant); assert.deepEqual(scope.aboutPersonIds, [rider]);
      assert.deepEqual(scope.origin.assignmentIds, [id(6), id(16)]);
      return state.recipient ? current : null;
    }, contactToken: () => "synthetic-keyed-contact-token" };
  return { runtime, state, current, payload, row, events, inserted, run: () => createPublicationNoticeJob(runtime)(outbox) };
}

test("stored outbox produces one committed intent retaining both independent leg relations", async () => {
  const f = fixture(), result = await f.run();
  assert.equal(result.created, true); assert.equal(f.state.committed, result.intentId);
  assert.equal(f.state.originReads, 2); assert.equal(f.inserted.length, 1);
  assert.equal(f.inserted[0]![17], outbox); assert.equal(f.inserted[0]![18], plan);
  assert.equal(f.events[0], "BEGIN"); assert.equal(f.events.at(-2), "COMMIT"); assert.equal(f.state.released, true);
  const sync = f.events.indexOf("canonical-sync"), source = f.events.findIndex(e => e.startsWith("SELECT intent,payload"));
  assert.ok(sync < source);
});

test("replayed source returns original intent without second commitment", async () => {
  const f = fixture(), first = await f.run(), second = await f.run();
  assert.equal(second.intentId,first.intentId);assert.equal(second.created,false);
  assert.equal(f.state.committed, first.intentId);
});

test("busy lease retains job for retry and never acknowledges consumption", async () => {
  const f = fixture(); f.state.busy = true;
  await assert.rejects(f.run, /unavailable/); assert.equal(f.inserted.length, 0);
  assert.equal(f.state.committed, null); assert.ok(f.events.includes("ROLLBACK"));
});

test("uncertain COMMIT escapes without an automatic repeat or provider effect", async () => {
  // what_bug_this_catches: a lost commit response auto-replays a job or starts sending.
  const f = fixture(); f.state.commitUncertain = true;
  await assert.rejects(f.run, TransactionUncertainError);
  assert.equal(f.inserted.length, 1); assert.equal(f.events.filter(e => e === "BEGIN").length, 1);
  assert.equal(f.events.at(-1), "release:true");
});

const denied: Record<string, (f: ReturnType<typeof fixture>) => void> = {
  "wrong worker SQL role": f => { f.state.role = "seats_app"; },
  "missing stored source": f => { f.state.missingSource = true; },
  "foreign tenant": f => { f.payload.tenantId = id(99); },
  "wrong source": f => { f.payload.outboxId = id(99); },
  "inflated recipient grant": f => { f.payload.permittedPersonIds = [person, rider]; },
  "wrong event type": f => { f.payload.eventType = "dispatch.publication"; },
  "cancelled occurrence assignment": f => { f.row.occurrence_status = "cancelled"; },
  "stale immediately before insert": f => { f.state.staleOnSecondRead = true; },
  "current recipient unavailable": f => { f.state.recipient = false; },
  "changed member/contact epoch": f => { f.current.recipientAuthorityRevision = "7"; },
  "changed consent epoch": f => { f.current.consentRevision = "7"; },
  "ward stop all": f => { f.state.stopped = true; },
  "carrier STOP suppression": f => { f.state.suppressed = true; },
  "missing changed-pickup class": f => {
    f.row.purpose = f.payload.purpose = "changed_assignment";
    f.row.expires_at = f.payload.expiresAt = "2026-10-18T12:01:00.000Z";
  },
};
for (const [reason, mutate] of Object.entries(denied)) test(`worker rolls back ${reason}`, async () => {
  const f = fixture(); mutate(f);
  await assert.rejects(f.run); assert.equal(f.inserted.length, 0); assert.equal(f.state.committed, null);
  assert.ok(f.events.includes("ROLLBACK")); assert.equal(f.events.includes("COMMIT"), false);
});
