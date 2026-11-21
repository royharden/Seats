/** Actual domain functions with a SQL protocol double. No PG/RLS/role/atomicity
 * or real Twilio verification claim. Driver/target bodies remain separate. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Pool } from "pg";
import type { Tx } from "@seats/db";
import { dispatchDue, reconcileUncertain, recordProviderEvent, recordProviderSubmitResult,
  type DispatchDecision } from "../src/outbound.ts";
import type { SmsProvider, ProviderSubmissionWitness } from "../src/support.ts";

const at = "2026-10-18 12:00:00.123456+00";
const clock = { now: () => new Date("2026-10-18T12:00:00Z") };
const keyId = "00000000-0000-4000-8000-000000000001";
const proof: ProviderSubmissionWitness = { version: "v1", keyId, mac: "a".repeat(64) };
function fixture() {
  const auth = { tenantId: randomUUID(), actorId: randomUUID(), capabilities: ["messaging_worker"] };
  const state = { attemptId: randomUUID() as string, intentId: randomUUID() as string, clientRef: randomUUID() as string, providerSid: null as string | null,
    attempt: "submitting", intent: "submitting", sourceOutboxId: randomUUID() as string, witness: null as ProviderSubmissionWitness | null,
    commits: 0, inTransaction: false, failClaimCommit: false };
  const events = new Map<string, { sid: string; status: string; providerTime: unknown; receivedAt: unknown }>();
  const exceptions: string[] = [], queries: { sql: string; args: readonly unknown[] }[] = [];
  const row = () => ({ attempt_id: state.attemptId, intent_id: state.intentId, client_ref: state.clientRef,
    provider_sid: state.providerSid, state: state.attempt, submission_witness_version: state.witness?.version ?? null,
    submission_witness_key_id: state.witness?.keyId ?? null, submission_witness_mac: state.witness?.mac ?? null });
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, args: readonly unknown[] = []): Promise<T[]> {
    queries.push({ sql, args }); let rows: unknown[] = [];
    if (sql === "BEGIN") state.inTransaction = true;
    else if (sql === "ROLLBACK") state.inTransaction = false;
    else if (sql === "COMMIT") {
      state.commits++; state.inTransaction = false;
      if (state.failClaimCommit && state.commits === 2) throw Error("unknown claim COMMIT");
    } else if (sql.includes("seats_set_context") || sql.includes("pg_advisory_xact_lock")) { /* protocol */ }
    else if (sql === "SELECT clock_timestamp()::text AS at") rows = [{ at }];
    else if (sql.includes("SELECT intent_id::text FROM message_intent")) rows = state.intent === "pending" ? [{ intent_id: state.intentId }] : [];
    else if (sql.includes("FOR UPDATE SKIP LOCKED")) rows = [{ intent_id: state.intentId, logical_key: "synthetic", plan_id: null,
      source_outbox_id: null, supersede_key: null, delivery_class: "cancellation", recipient_person_id: auth.actorId,
      template_id: "cancellation", template_version: 1, purpose: "event.cancelled", params: { sunday: "2026-10-18" },
      subject_revision: 1, expires_at: null, state: state.intent, occurrence_id: null, revision_pins: null, pinned_locale: "en" }];
    else if (sql.includes("SELECT timezone")) rows = [{ timezone: "UTC" }];
    else if (sql.includes("FROM text_suppression")) rows = [];
    else if (sql.includes("SET state = 'submitting'")) { state.intent = "submitting"; rows = [{ intent_id: state.intentId }]; }
    else if (sql.includes("INSERT INTO delivery_attempt")) { state.attemptId = String(args[1]); state.clientRef = String(args[3]); state.attempt = "submitting"; }
    else if (sql.includes("UPDATE delivery_attempt SET submission_witness_version")) {
      assert.equal(args[0], auth.tenantId); assert.equal(args[1], state.attemptId); assert.equal(args[3], state.clientRef);
      state.witness = { version: args[4] as "v1", keyId: String(args[5]), mac: String(args[6]) }; rows = [{ attempt_id: state.attemptId }];
    } else if (sql.includes("SELECT a.attempt_id::text,a.intent_id::text,a.client_ref::text")) {
      rows = (state.attempt === "ambiguous" || (state.attempt === "provider_accepted" && state.providerSid !== null))
        && (args[1] === null || args[1] === state.attemptId) && (args[2] === null || args[2] === state.sourceOutboxId) ? [row()] : [];
    } else if (sql.includes("SELECT client_ref::text")) {
      rows = args[0] === auth.tenantId && args[1] === state.attemptId && args[2] === state.intentId ? [row()] : [];
    } else if (sql.includes("UPDATE delivery_attempt SET provider_sid")) {
      if (state.providerSid === null || state.providerSid === args[2]) { state.providerSid = String(args[2]); rows = [{ attempt_id: state.attemptId }]; }
    } else if (sql.includes("SELECT status FROM provider_event")) {
      rows = [...events.values()].filter(event => event.sid === args[1]).map(event => ({ status: event.status }));
    } else if (sql.includes("INSERT INTO provider_event")) {
      if (!events.has(String(args[1]))) { events.set(String(args[1]), { sid: String(args[2]), status: String(args[3]), providerTime: args[4], receivedAt: args[5] }); rows = [{ event_id: args[1] }]; }
    } else if (sql.includes("AS same_fact FROM provider_event")) {
      const previous = events.get(String(args[1]));
      rows = previous ? [{ same_fact: previous.sid === args[2] && previous.status === args[3] && previous.providerTime === args[4] }] : [];
    } else if (sql.includes("SELECT attempt_id::text, intent_id::text FROM delivery_attempt")) {
      rows = state.providerSid === args[1] ? [{ attempt_id: state.attemptId, intent_id: state.intentId }] : [];
    } else if (sql.includes("SELECT state FROM delivery_attempt")) rows = [{ state: state.attempt }];
    else if (sql.includes("UPDATE delivery_attempt SET state")) state.attempt = String(args[2]);
    else if (sql.includes("UPDATE message_intent SET state")) state.intent = String(args[2]);
    else if (sql.includes("INSERT INTO messaging_exception")) exceptions.push(String(args[2]));
    else throw new Error(`Unexpected synthetic SQL: ${sql}`);
    return rows as T[];
  } };
  const pool = { connect: async () => ({ query: async (sql: string, args?: readonly unknown[]) => ({ rows: await tx.query(sql, args) }), release() {} }) } as unknown as Pool;
  const decision = (): Extract<DispatchDecision, { outcome: "claimed" }> => ({ outcome: "claimed", intentId: state.intentId,
    attemptId: state.attemptId, clientRef: state.clientRef, to: "+15555550123", body: "synthetic submitted body" });
  return { auth, state, events, exceptions, queries, tx, pool, decision };
}

test("what_bug_this_catches: known-created terminal status loses SID/history/call action or becomes provider_accepted", async () => {
  for (const status of ["failed", "undelivered", "delivered", "accepted"] as const) {
    const f = fixture(), sid = `SM${"a".repeat(32)}`;
    const outcome = await recordProviderSubmitResult(f.tx, f.auth, f.decision(), { kind: "created", sid, status, providerTime: null });
    assert.equal(f.state.providerSid, sid);
    assert.equal(outcome, status === "accepted" ? "provider_accepted" : status === "delivered" ? "delivered" : "definite_failure");
    const event = [...f.events.values()][0]!;
    assert.equal(event.status, status); assert.equal(event.providerTime, null); assert.equal(event.receivedAt, at);
    assert.equal(f.exceptions.includes("undelivered"), status === "failed" || status === "undelivered");
    assert.equal(f.state.intent, outcome);
  }
});

test("what_bug_this_catches: unknown known-created status discards SID or fabricated acceptance permits a resend", async () => {
  const f = fixture(), sid = `SM${"b".repeat(32)}`;
  assert.equal(await recordProviderSubmitResult(f.tx, f.auth, f.decision(), { kind: "created", sid, status: "unknown", providerTime: null }), "ambiguous");
  assert.equal(f.state.providerSid, sid); assert.equal(f.events.size, 0);
  assert.ok(f.exceptions.includes("delivery_uncertain")); assert.notEqual(f.state.intent, "pending");
});

for (const [status, expected] of [["delivered", "delivered"], ["accepted", "provider_accepted"],
  ["failed", "definite_failure"], ["undelivered", "definite_failure"]] as const) {
  test(`what_bug_this_catches: earlier verified ${status} plus unknown POST opens false new uncertainty work (RV9 F1)`, async () => {
    const f = fixture(), sid = `SM${"7".repeat(32)}`;
    await recordProviderEvent(f.tx, f.auth, { eventId: `early-${status}`, sid, status, providerTime: null });
    assert.equal(f.state.providerSid, null, "the callback precedes actual SID association");
    assert.equal(await recordProviderSubmitResult(f.tx, f.auth, f.decision(),
      { kind: "created", sid, status: "unknown", providerTime: null }), expected);
    assert.equal(f.state.attempt, expected); assert.equal(f.state.intent, expected);
    assert.equal(f.exceptions.includes("delivery_uncertain"), false);
    assert.equal(f.exceptions.includes("undelivered"), status === "failed" || status === "undelivered");
    assert.equal(f.events.size, 1, "unknown response invents no accepted/delivered event");
  });
}

test("what_bug_this_catches: an already ambiguous saved attempt without call work is missed by a transition-only F1 repair", async () => {
  const f = fixture(), sid = `SM${"8".repeat(32)}`;
  f.state.attempt = f.state.intent = "ambiguous";
  assert.equal(await recordProviderSubmitResult(f.tx, f.auth, f.decision(),
    { kind: "created", sid, status: "unknown", providerTime: null }), "ambiguous");
  assert.ok(f.exceptions.includes("delivery_uncertain")); assert.equal(f.events.size, 0);
  assert.equal(f.state.providerSid, sid); assert.notEqual(f.state.intent, "pending");
});

test("what_bug_this_catches: F1 repair silently resolves or replaces an existing leader action after earlier delivery", async () => {
  const f = fixture(), sid = `SM${"6".repeat(32)}`;
  f.exceptions.push("delivery_uncertain");
  await recordProviderEvent(f.tx, f.auth, { eventId: "earlier-delivered-existing-work", sid, status: "delivered", providerTime: null });
  assert.equal(await recordProviderSubmitResult(f.tx, f.auth, f.decision(),
    { kind: "created", sid, status: "unknown", providerTime: null }), "delivered");
  assert.deepEqual(f.exceptions, ["delivery_uncertain"]);
  assert.equal(f.queries.some(q => q.sql.includes("resolved_at") || q.sql.includes("resolved_by")), false);
});

test("what_bug_this_catches: generic definite rejection is misrecorded as optout/invalid/ambiguous or returns to pending", async () => {
  const f = fixture();
  assert.equal(await recordProviderSubmitResult(f.tx, f.auth, f.decision(), { kind: "rejected", reason: "provider_rejected", httpStatus: 401, providerCode: 20003 }), "definite_failure");
  assert.equal(f.state.providerSid, null); assert.equal(f.events.size, 0); assert.ok(f.exceptions.includes("undelivered"));
  assert.notEqual(f.state.intent, "pending");
});

test("what_bug_this_catches: a caller-selected clientRef/foreign tenant or conflicting SID updates the saved attempt", async () => {
  const f = fixture(), sid = `SM${"c".repeat(32)}`;
  await assert.rejects(recordProviderSubmitResult(f.tx, f.auth, { ...f.decision(), clientRef: randomUUID() }, { kind: "accepted", sid }), /saved attempt/);
  await assert.rejects(recordProviderSubmitResult(f.tx, { ...f.auth, tenantId: randomUUID() }, f.decision(), { kind: "accepted", sid }), /saved attempt/);
  f.state.providerSid = `SM${"d".repeat(32)}`;
  await assert.rejects(recordProviderSubmitResult(f.tx, f.auth, f.decision(), { kind: "accepted", sid }), /saved attempt/);
  assert.equal(f.state.providerSid, `SM${"d".repeat(32)}`); assert.equal(f.events.size, 0);
});

test("what_bug_this_catches: timestamp-free callback invents providerTime, loses DB microseconds or conflicting replay is ignored", async () => {
  const f = fixture(), sid = `SM${"e".repeat(32)}`;
  f.state.providerSid = sid;
  const event = { eventId: "verified-status:synthetic-deterministic-id", sid, status: "delivered" as const, providerTime: null };
  assert.deepEqual(await recordProviderEvent(f.tx, f.auth, event, { now() { throw Error("app clock forbidden"); } }), { duplicate: false, applied: true });
  assert.equal(f.events.get(event.eventId)!.providerTime, null); assert.equal(f.events.get(event.eventId)!.receivedAt, at);
  assert.deepEqual(await recordProviderEvent(f.tx, f.auth, event), { duplicate: true, applied: false });
  await assert.rejects(recordProviderEvent(f.tx, f.auth, { ...event, status: "failed" }), /identity conflict/);
  assert.equal(f.state.attempt, "delivered");
});

test("what_bug_this_catches: earlier/later failure downgrades delivered or provider evidence resolves a leader call action", async () => {
  const f = fixture(), sid = `SM${"f".repeat(32)}`; f.state.providerSid = sid; f.exceptions.push("undelivered");
  await recordProviderEvent(f.tx, f.auth, { eventId: "delivered", sid, status: "delivered", providerTime: new Date("2026-10-17T12:00:00Z") });
  await recordProviderEvent(f.tx, f.auth, { eventId: "late-failed", sid, status: "failed", providerTime: null });
  assert.equal(f.state.attempt, "delivered"); assert.ok(f.exceptions.includes("undelivered"));
  assert.equal(f.queries.some(q => q.sql.includes("resolved_at")), false);
});

test("what_bug_this_catches: known SID reconciliation substitutes current phone, clientRef scan or another saved witness", async () => {
  const f = fixture(), sid = `SM${"1".repeat(32)}`; f.state.providerSid = sid; f.state.attempt = f.state.intent = "ambiguous"; f.state.witness = proof;
  let fetched = 0;
  const provider: SmsProvider = { async submit() { throw Error("must not POST"); }, async lookup() { throw Error("must not scan"); },
    async fetchKnown(input) { fetched++; assert.deepEqual(input, { sid, clientRef: f.state.clientRef, witness: proof });
      assert.equal("to" in input, false); assert.equal("body" in input, false); return { sid, status: "delivered", providerTime: null }; } };
  assert.deepEqual(await reconcileUncertain(f.pool, f.auth, clock, provider), [{ intentId: f.state.intentId, outcome: "delivered" }]);
  assert.equal(fetched, 1); assert.equal(f.state.providerSid, sid); assert.equal(f.events.size, 1);
});

test("what_bug_this_catches: missing witness/no GET evidence becomes no-send or triggers submission", async () => {
  for (const hasSid of [false, true]) {
    const f = fixture(); f.state.attempt = f.state.intent = "ambiguous"; f.state.providerSid = hasSid ? `SM${"2".repeat(32)}` : null;
    let posts = 0, fetches = 0;
    const provider: SmsProvider = { async submit() { posts++; return { kind: "lost_response" }; }, async lookup() { return null; },
      async fetchKnown() { fetches++; return null; } };
    assert.deepEqual(await reconcileUncertain(f.pool, f.auth, clock, provider), [{ intentId: f.state.intentId, outcome: "ambiguous" }]);
    assert.equal(posts, 0); assert.equal(fetches, 0); assert.equal(f.events.size, 0);
  }
});

test("what_bug_this_catches: a live leased reconciliation starts a tenant-wide scan without private exact attempt/source scope", async () => {
  const f = fixture();
  const provider: SmsProvider = { async submit() { throw Error("no POST"); }, async lookup() { throw Error("no scan"); } };
  await assert.rejects(reconcileUncertain(f.pool, f.auth, clock, provider, { async require() {} }), /Source-specific attempt/);
  assert.equal(f.queries.length, 0);
});

test("what_bug_this_catches: foreign attempt/source filters reach the provider despite no saved matching intent", async () => {
  const f = fixture(); f.state.attempt = f.state.intent = "ambiguous"; f.state.providerSid = `SM${"9".repeat(32)}`; f.state.witness = proof;
  let reads = 0;
  const provider: SmsProvider = { async submit() { throw Error("no POST"); }, async lookup() { throw Error("no scan"); },
    async fetchKnown() { reads++; return { sid: f.state.providerSid!, status: "delivered", providerTime: null }; } };
  const access = { async require() {} }; // SQL recorder only, not actual lease/RLS proof.
  assert.deepEqual(await reconcileUncertain(f.pool, f.auth, clock, provider, access,
    { attemptId: randomUUID(), sourceOutboxId: f.state.sourceOutboxId }), []);
  assert.deepEqual(await reconcileUncertain(f.pool, f.auth, clock, provider, access,
    { attemptId: f.state.attemptId, sourceOutboxId: randomUUID() }), []);
  assert.equal(reads, 0);
  assert.deepEqual(await reconcileUncertain(f.pool, f.auth, clock, provider, access,
    { attemptId: f.state.attemptId, sourceOutboxId: f.state.sourceOutboxId }), [{ intentId: f.state.intentId, outcome: "delivered" }]);
  assert.equal(reads, 1);
});

test("what_bug_this_catches: uncertain claim COMMIT submits even though original witness/attempt durability is unknown", async () => {
  for (const fail of [false, true]) {
    const f = fixture(); f.state.intent = "pending"; f.state.failClaimCommit = fail;
    let posts = 0;
    const provider: SmsProvider = { prepareSubmission() { return proof; }, async lookup() { return null; },
      async submit(input) { posts++; assert.equal(f.state.inTransaction, false); assert.ok(f.state.commits >= 2);
        assert.deepEqual(f.state.witness, proof); assert.deepEqual(input.witness, proof); return { kind: "lost_response" }; } };
    const action = dispatchDue(f.pool, f.auth, clock, provider, { async stopAll() { return false; }, contactToken() { return "synthetic"; } },
      { async forPerson() { return { personId: f.auth.actorId, phone: "+15555550123", locale: "en", status: "receiving", companionshipRouted: false }; }, async byPhone() { return []; } });
    if (fail) { await assert.rejects(action, /uncertain/); assert.equal(posts, 0); }
    else { assert.deepEqual(await action, [{ intentId: f.state.intentId, outcome: "ambiguous" }]); assert.equal(posts, 1); }
  }
});
