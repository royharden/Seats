import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptInsertion } from "./acceptance.ts";
import { postgresAcceptanceStore, withConfirmedLateTransaction, writeLateNotices, lateTransaction, type LateSql, type LatePool } from "./postgres.ts";
import { authorizeCurrentPurpose, recheckCurrentPurpose } from "../../auth/src/current-purpose.ts";
import { changePublishedRide, type PublishedChange } from "./changes-postgres.ts";
import { scriptedDb, ids, scope, source, input, before, cutoff, notice } from "./postgres.fixture.ts";

// what_bug_this_catches: a transaction adapter must preserve capability identity
// inside the actual Tx, yet refuse raw connections, closed scopes and cross-Tx grants.
test("late Tx bridge preserves genuine grants only in their live transaction", async () => {
  const f = scriptedDb();
  assert.throws(() => lateTransaction(f.db), /not active/);
  const purpose = { ...scope, purpose: "offer-own" as const };
  const first = await withConfirmedLateTransaction(f.pool, async db => {
    const tx = lateTransaction(db);
    const authorized = await authorizeCurrentPurpose(tx, { userId: ids.actor, sessionId: ids.session }, purpose);
    assert.equal(authorized.ok, true);
    if (!authorized.ok) throw new Error("fixture authority missing");
    assert.equal(await recheckCurrentPurpose(lateTransaction(db), authorized.grant, purpose), true);
    return { db, tx, grant: authorized.grant };
  });
  const queriesBefore = f.calls.length;
  assert.throws(() => lateTransaction(first.db), /not active/);
  await assert.rejects(first.tx.query("SELECT 1"), /not active/);
  await assert.rejects(first.db.query("SELECT 1"), /not active/);
  assert.equal(f.calls.length, queriesBefore, "closed capabilities cannot touch the acquired connection");
  await withConfirmedLateTransaction(f.pool, async db => {
    assert.equal(await recheckCurrentPurpose(lateTransaction(db), first.grant, purpose), false);
  });
});

// what_bug_this_catches: retained capabilities must be revoked when work settles,
// before COMMIT/ROLLBACK is submitted. Waiting for the terminal response leaves
// a window for queued SQL to execute outside the intended transaction (RV2 F1).
// This deliberately pauses synthetic terminal responses; no PostgreSQL is used.
for (const mode of ["commit", "commit-uncertain", "rollback", "rollback-uncertain"] as const) {
  test(`late capabilities cannot forward SQL during pending ${mode}`, async () => {
    const f = scriptedDb();
    const terminal = mode.startsWith("commit") ? "COMMIT" : "ROLLBACK";
    const workError = new Error("synthetic-work-failure");
    f.state.commitFails = mode === "commit-uncertain";
    f.state.rollbackFails = mode === "rollback-uncertain";
    let reached!: () => void, resume!: () => void;
    const atTerminal = new Promise<void>(resolve => { reached = resolve; });
    const wait = new Promise<void>(resolve => { resume = resolve; });
    const pool: LatePool = { async connect() {
      const connection = await f.pool.connect();
      return { ...connection, async query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
        let result: { rows: T[] } | undefined;
        let failed = false, failure: unknown;
        try { result = await connection.query<T>(sql, args); }
        catch (error) { failed = true; failure = error; }
        if (sql === terminal) { reached(); await wait; }
        if (failed) throw failure;
        return result!;
      } };
    } };
    let retained!: { db: LateSql; tx: ReturnType<typeof lateTransaction> };
    const pending = withConfirmedLateTransaction(pool, async db => {
      retained = { db, tx: lateTransaction(db) };
      if (terminal === "ROLLBACK") throw workError;
      return "committed-value";
    }).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    await atTerminal;
    let outcome: Awaited<typeof pending>;
    try {
      let accessorRejected = false;
      try { lateTransaction(retained.db); } catch { accessorRejected = true; }
      const calls = f.calls.length;
      const queries = await Promise.allSettled([
        retained.db.query("SELECT 'retained-late-sql'"),
        retained.tx.query("SELECT 'retained-shared-tx'"),
      ]);
      assert.deepEqual({ accessorRejected, queries: queries.map(q => q.status), forwarded: f.calls.length - calls },
        { accessorRejected: true, queries: ["rejected", "rejected"], forwarded: 0 });
    } finally { resume(); outcome = await pending; }
    if (mode === "commit") assert.equal(outcome.value, "committed-value");
    if (mode === "rollback") assert.equal(outcome.error, workError);
    if (mode === "commit-uncertain") assert.match(String(outcome.error), /commit uncertain/);
    if (mode === "rollback-uncertain") assert.match(String(outcome.error), /rollback unconfirmed/);
    assert.equal(f.state.releases, 1);
    assert.equal(f.state.discarded, mode.endsWith("uncertain"));
  });
}

// what_bug_this_catches: current authority may expire while canonical request or
// occurrence-input locks wait. Never bypass that writer serialization or commit
// from the sender snapshot read before the wait. Scripted waits, not PG locking proof.
for (const operation of ["accept", "change"] as const) {
  test(`late ${operation} reauthorizes after the canonical ${operation === "accept" ? "request" : "occurrence-input"} wait`, async () => {
    const f = scriptedDb();
    let waited = false;
    const pool: LatePool = { async connect() {
      const connection = await f.pool.connect();
      return { ...connection, async query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
        const rows = await connection.query<T>(sql, args);
        if (operation === "accept" ? sql.includes("late:request-locks") : sql.includes("seats:occ-input:")) {
          await Promise.resolve();
          waited = true;
          f.state.sourceCurrent = false;
        }
        return rows;
      } };
    } };
    const result = operation === "accept"
      ? await acceptInsertion(postgresAcceptanceStore(pool, scope, f.validator, f.publication, f.ingress), source, input)
      : await changePublishedRide(pool, scope, source, { commandId: ids.command, kind: "cancel_request",
          requestId: ids.request, direction: "return", expectedInputVersion: 7, expectedOccurrenceRevision: 4 }, f.changes);
    assert.equal(result.code, "forbidden");
    assert.equal(waited, true);
    assert.equal(f.data().wins, 0);
    assert.equal(f.data().cancelled, false);
    assert.deepEqual(f.data().outboxes, []);
    assert.deepEqual(f.data().revoked, []);
    assert.deepEqual(f.data().receipts, {});
  });
}

// what_bug_this_catches: the COMPLETE authorized batch, including caller-owned
// array entries and nested assignment/parameter containers, must be captured
// before the first SQL await. Scripted transport only, not PostgreSQL execution.
for (const mutation of ["none", "later-tuple", "collection"] as const) {
  test(`notice batch snapshot caller ${mutation} retains both authorized tuples`, async () => {
    const f = scriptedDb();
    const first = { ...notice(), logicalKey: "authorized-first", params: { label: "first" } };
    const second = { ...notice(), logicalKey: "authorized-second", params: { label: "second" },
      assignmentIds: [ids.assignment, ids.otherAssignment] };
    const batch = [first, second];
    const expected = structuredClone(batch);
    let arrived!: () => void; let resume!: () => void;
    const atAwait = new Promise<void>(resolve => { arrived = resolve; });
    const wait = new Promise<void>(resolve => { resume = resolve; });
    let paused = false;
    const db: LateSql = { async query<T extends Record<string, unknown>>(sql: string, args?: readonly unknown[]) {
      if (!paused) { paused = true; arrived(); await wait; }
      return f.db.query<T>(sql, args);
    } };
    const pending = writeLateNotices(db, scope, 4, ids.plan, ids.command, batch);
    await atAwait;
    try {
      if (mutation === "later-tuple") {
        second.recipientPersonId = ids.otherRequest;
        second.contactRevision = "999"; second.template = "changed-after-policy";
        second.params.label = "mutated-in-place";
        second.assignmentIds.splice(0, 2, ids.otherRequest);
        second.params = { label: "replacement-map" };
      } else if (mutation === "collection") {
        batch.reverse(); batch.push({ ...notice(), logicalKey: "unauthorized-added", params: { label: "extra" } });
      }
    } finally { resume(); }
    await pending;
    const payloads = f.data().outboxes as Record<string, unknown>[];
    assert.equal(payloads.length, 2);
    for (const [i, n] of expected.entries()) {
      assert.equal(payloads[i]!.logicalKey, n.logicalKey);
      assert.equal(payloads[i]!.recipientPersonId, n.recipientPersonId);
      assert.equal(payloads[i]!.contactRevision, n.contactRevision);
      assert.equal(payloads[i]!.template, n.template);
      assert.deepEqual(payloads[i]!.params, n.params);
      assert.deepEqual(payloads[i]!.assignmentIds, n.assignmentIds);
    }
    const links = f.calls.filter(c => c.sql.includes("late:notice-assignment"));
    assert.equal(links.length, 3);
    assert.deepEqual(links.map(c => c.args[2]), [ids.assignment, ids.assignment, ids.otherAssignment]);
  });
}

test("scripted SQL late acceptance writes exact lineage, stored pickup and one receipt; duplicate YES replays", async () => {
  const f = scriptedDb(); const store = postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress);
  const first = await acceptInsertion(store, source, input);
  assert.equal(first.code, "committed"); assert.equal(first.visible.pickupWindow, "13:00–13:10");
  assert.deepEqual(await acceptInsertion(store, source, input), first);
  assert.equal(f.data().wins, 1); assert.equal(f.data().outboxes.length, 1);
  assert.equal(f.state.publications, 1); assert.equal(f.data().inputVersion, 8); assert.equal(f.data().tenantVersion, 20);
  assert.equal(f.data().acceptedEvents.length, 1);
  assert.ok(f.calls.some((c) => c.sql.includes("dispatch_notice_assignment")));
  const occurrence = f.calls.find((c) => c.sql.includes("late:occurrence"))!;
  assert.ok(occurrence.sql.includes("FOR UPDATE OF o,t")); // Clock/open-window check follows shared locks.
  assert.deepEqual(occurrence.args, [ids.tenant, ids.occurrence]);
  const offers = f.calls.find((c) => c.sql.includes("late:offers"))!;
  assert.ok(offers.sql.includes("l.direction=(SELECT direction")); // Opposite leg cannot be lost as a sibling.
  assert.ok(offers.sql.includes("r.state IN ('confirmed','late_pending','assigned','unmet')"));
});

for (const context of ["foreign-sender", "revoked-session", "foreign-prompt", "wrong-occurrence", "missing-progress", "purpose-denied"] as const) {
  test(`scripted SQL ${context} never publishes`, async () => {
    const f = scriptedDb();
    if (context === "foreign-sender") f.state.actor = ids.otherRequest;
    if (context === "revoked-session") f.state.sourceCurrent = false;
    if (context === "foreign-prompt") f.state.prompt = ids.otherRequest;
    if (context === "wrong-occurrence") f.state.promptOccurrence = ids.otherRequest;
    if (context === "missing-progress") f.state.progress = "unknown";
    if (context === "purpose-denied") f.state.validatorAllowed = false;
    const result = await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input);
    assert.notEqual(result.code, "committed"); assert.equal(f.data().wins, 0); assert.equal(f.data().outboxes.length, 0);
    assert.equal(f.state.publications, 0);
  });
}

test("scripted SQL changed-event retry preserves final refusal after confirmed rollback and receipt-only finalization", async () => {
  const f = scriptedDb(); f.state.clocks = [before, cutoff];
  const store = postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress);
  const original = await acceptInsertion(store, source, input);
  assert.equal(original.code, "cutoff_closed"); assert.equal(f.data().wins, 0); assert.equal(f.data().outboxes.length, 0);
  assert.equal(f.data().inputVersion, 7);
  f.state.revision = 5;
  assert.deepEqual(await acceptInsertion(store, source, input), original);
  assert.equal(Object.keys(f.data().receipts).length, 1);
  assert.equal((await acceptInsertion(store, source, { ...input, expectedOccurrenceRevision: 5 })).code, "idempotency_conflict");
});

test("scripted SQL losing addressed YES sees covered despite winner's revision advance; no winner identity or extra notice", async () => {
  const f = scriptedDb(); f.state.covered = true; f.data().inputVersion = 8; f.data().tenantVersion = 20;
  const result = await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input);
  assert.equal(result.code, "already_covered"); assert.deepEqual(result.visible, { driverText: "covered" });
  assert.equal(f.state.publications, 0); assert.equal(f.data().wins, 0); assert.deepEqual(f.data().outboxes, []);
  const winner = f.calls.find((c) => c.sql.includes("late:winner"))!;
  assert.ok(winner.sql.includes("AND a.active"));
});

for (const failure of ["rollback", "commit"] as const) {
  test(`scripted SQL uncertain ${failure} propagates infrastructure error, never definite success/refusal`, async () => {
    const f = scriptedDb();
    if (failure === "rollback") { f.state.rollbackFails = true; f.state.failTag = "late:win"; }
    else f.state.commitFails = true;
    await assert.rejects(acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input),
      new RegExp(failure === "rollback" ? "rollback unconfirmed" : "commit uncertain"));
    assert.equal(f.state.releases, 1);
    assert.equal(f.state.discarded, true);
  });
}

test("scripted SQL failed notice persistence rolls back winner, revision and receipt", async () => {
  const f = scriptedDb(); f.state.failTag = "late:notice-lineage";
  await assert.rejects(acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input));
  assert.equal(f.data().wins, 0); assert.deepEqual(f.data().outboxes, []);
  assert.equal(Object.keys(f.data().receipts).length, 0); assert.equal(f.data().inputVersion, 7);
});

test("scripted SQL absent explicit insertion window disables automation rather than borrowing request/Sunday cutoffs", async () => {
  const f = scriptedDb(); f.state.windowPresent = false;
  const result = await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input);
  assert.equal(result.code, "forbidden"); assert.equal(f.data().wins, 0); assert.equal(f.state.publications, 0);
});

test("scripted SQL automatic return acceptance cannot cross canonical meeting start even with a later configured cutoff", async () => {
  for (const timing of ["at-start", "cross-after-stage", "unknown-start"] as const) {
    const f = scriptedDb(); f.state.direction = "return"; f.state.acceptsBefore = "2026-10-15T19:00:00Z";
    f.state.startsAt = timing === "unknown-start" ? "unverified" : cutoff;
    f.state.clocks = timing === "at-start" ? [cutoff] : [before, cutoff];
    const result = await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input);
    // Invalid canonical SQL source metadata cannot establish the D31 clock tuple.
    // Fail before an authorized offer/receipt exists; valid starts still exercise
    // the automatic return guard, including rollback when staging crosses start.
    assert.equal(result.code, timing === "unknown-start" ? "forbidden" : "known_policy_denial");
    assert.equal(f.data().wins, 0); assert.deepEqual(f.data().outboxes, []); assert.deepEqual(f.data().acceptedEvents, []);
    assert.equal(Object.keys(f.data().receipts).length, timing === "unknown-start" ? 0 : 1);
  }
});

test("scripted SQL late purpose revoked at final validator cannot persist a promise", async () => {
  const f = scriptedDb(); let checks = 0;
  f.validator.check = async () => ({ mayAcceptOwnInsertion: ++checks === 1, routeVerdict: "allow", announcedUnchanged: true });
  await assert.rejects(acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input), /before persistence/);
  assert.equal(f.data().wins, 0); assert.equal(f.state.publications, 0); assert.deepEqual(f.data().outboxes, []);
});

test("scripted SQL session lost during publication rolls back all staged effects instead of acknowledging stale authority", async () => {
  const f = scriptedDb(); const original = f.publication.insert;
  f.publication.insert = async (...args) => { const result = await original(...args); f.state.actor = null; return result; };
  await assert.rejects(acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input), /source changed/);
  assert.equal(f.data().wins, 0); assert.deepEqual(f.data().acceptedEvents, []); assert.deepEqual(f.data().outboxes, []);
  assert.equal(Object.keys(f.data().receipts).length, 0);
});

test("scripted SQL rejects foreign occurrence notice linkage before persisting an outbox", async () => {
  const f = scriptedDb(); f.state.noticeScopeValid = false;
  await assert.rejects(acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input), /outside occurrence/);
  assert.equal(f.data().wins, 0); assert.deepEqual(f.data().outboxes, []);
});

test("scripted SQL PRE-command ingress checks signature/current binding/STOP and does not join future acceptance", async () => {
  const f = scriptedDb();
  await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), { kind: "inbound-message", key: ids.session }, input);
  const query = f.calls.find((c) => c.sql.includes("late:ingress"))!;
  assert.ok(query.sql.includes("signature_verified")); assert.ok(query.sql.includes("stop_precedence_allows_command"));
  assert.ok(query.sql.includes("sender_binding_current")); assert.equal(query.sql.includes("command_receipt"), false);
  assert.deepEqual(query.args, [ids.session, ids.tenant]);
  const payload = f.data().outboxes[0] as { smsIntake: { inboundId: string; promptId: string; promptRevision: number; bodyDigest: string } };
  assert.equal(payload.smsIntake.inboundId, ids.session); assert.equal(payload.smsIntake.promptId, ids.prompt);
  assert.equal(payload.smsIntake.promptRevision, 9); assert.equal(payload.smsIntake.bodyDigest, "a".repeat(64));
  assert.equal(f.state.acceptedHistoryCalls, 1);
  const event = f.data().acceptedEvents[0] as { action: string; commandDigest: string; commandId: string;
    offerVersion: number; promptRevision: number; smsIntake: { promptId: string } };
  assert.equal(event.action, "late.accept"); assert.equal(event.commandId, ids.command); assert.equal(event.smsIntake.promptId, ids.prompt);
  assert.equal(event.commandDigest, f.data().receipts[ids.command]!.payload_digest);
  assert.equal(event.offerVersion, 3); assert.equal(event.promptRevision, 9);
  const receiptWrite = f.calls.findIndex((c) => c.sql.includes("late:receipt-write"));
  assert.ok(receiptWrite > f.calls.findIndex((c) => c.sql.includes("late:accepted-event")));
});

test("scripted SQL signed YES from another original prompt cannot acquire this command's acceptance lineage", async () => {
  const f = scriptedDb(); f.state.originPrompt = ids.otherRequest;
  const result = await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress),
    { kind: "inbound-message", key: ids.session }, input);
  assert.equal(result.code, "forbidden"); assert.equal(f.state.publications, 0); assert.deepEqual(f.data().outboxes, []);
});

test("scripted SQL original ingress ambiguity remains blocked even when only one prompt is currently actionable", async () => {
  const f = scriptedDb(); f.state.originPrompt = null;
  const result = await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress),
    { kind: "inbound-message", key: ids.session }, input);
  assert.equal(result.code, "forbidden"); assert.deepEqual(f.data().outboxes, []);
});

test("scripted SQL multiple original ingress rows never pick rows[0] as authority", async () => {
  const f = scriptedDb(); f.state.ingressMultipleRows = true;
  const result = await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress),
    { kind: "inbound-message", key: ids.session }, input);
  assert.equal(result.code, "forbidden"); assert.equal(f.state.publications, 0);
  assert.deepEqual(f.data().acceptedEvents, []); assert.deepEqual(f.data().outboxes, []);
});

test("scripted SQL no verified server ingress context means no forced-RLS origin read or fabricated actor", async () => {
  const f = scriptedDb();
  const result = await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication),
    { kind: "inbound-message", key: ids.session }, input);
  assert.equal(result.code, "forbidden"); assert.equal(f.calls.some((c) => c.sql.includes("late:ingress")), false);
  assert.deepEqual(f.data().acceptedEvents, []);
});

test("scripted SQL changing an ingress action or payload cannot attach a new accepted outbox", async () => {
  for (const mode of ["action", "payload"] as const) {
    const f = scriptedDb();
    if (mode === "action") f.state.originReplyKind = "NO";
    else f.state.originChangesDuringWork = true;
    const pending = acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress),
      { kind: "inbound-message", key: ids.session }, input);
    if (mode === "action") assert.equal((await pending).code, "forbidden");
    else await assert.rejects(pending, /ingress origin changed/);
    assert.equal(f.data().wins, 0); assert.deepEqual(f.data().outboxes, []);
  }
});

test("scripted SQL SMS acceptance cannot succeed without a bound exact accepted-history recorder", async () => {
  const f = scriptedDb(); delete f.publication.recordAcceptedIntake;
  await assert.rejects(acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress),
    { kind: "inbound-message", key: ids.session }, input), /recorder not bound/);
  assert.equal(f.state.publications, 0); assert.deepEqual(f.data().acceptedEvents, []);
});

test("scripted SQL publication objects cannot inject trusted smsIntake on a web command", async () => {
  const f = scriptedDb(); const original = f.publication.insert;
  f.publication.insert = async (...args) => { const result = await original(...args);
    return { ...result, notices: result.notices.map((n) => ({ ...n, outboxId: "spoof", smsIntake: { inboundId: "spoof" } })) }; };
  assert.equal((await acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress), source, input)).code, "committed");
  const payload = f.data().outboxes[0] as Record<string, unknown>;
  const generatedOutboxId = f.calls.find((c) => c.sql.includes("late:notice */"))!.args[1];
  assert.equal(payload.smsIntake, undefined);
  assert.equal(payload.outboxId, generatedOutboxId);
  assert.notEqual(payload.outboxId, "spoof");
  assert.notEqual(generatedOutboxId, "spoof");
});

test("scripted SQL a changed normalized command conflicts instead of creating another accepted outbox", async () => {
  const f = scriptedDb(); const store = postgresAcceptanceStore(f.pool, scope, f.validator, f.publication, f.ingress);
  assert.equal((await acceptInsertion(store, source, input)).code, "committed");
  assert.equal((await acceptInsertion(store, source, { ...input, expectedProgressVersion: 3 })).code, "idempotency_conflict");
  assert.equal(f.data().outboxes.length, 1); assert.equal(f.data().wins, 1);
});

const cancel: PublishedChange = { kind: "cancel_request", requestId: ids.request, direction: "outbound",
  commandId: ids.command, expectedInputVersion: 7, expectedOccurrenceRevision: 4, expectedTenantVersion: 19 };
test("scripted SQL cancellation revokes only affected disclosure and exact held notices, then duplicate replays", async () => {
  const f = scriptedDb();
  const first = await changePublishedRide(f.pool, scope, source, cancel, f.changes);
  assert.equal(first.code, "committed"); assert.equal(f.data().cancelled, true);
  assert.deepEqual(f.data().revoked, [ids.assignment]); assert.deepEqual(f.data().held, [ids.assignment]);
  assert.equal(f.data().revoked.includes(ids.otherAssignment), false);
  assert.deepEqual(await changePublishedRide(f.pool, scope, source, cancel, f.changes), first);
  assert.equal(f.data().outboxes.length, 1);
  const held = f.calls.find((c) => c.sql.includes("late-change:hold"))!;
  assert.ok(held.sql.includes("dispatch_notice_assignment")); assert.equal(held.sql.includes("recipient_person_id"), false);
  const cancelQuery = f.calls.find((c) => c.sql.includes("late-change:cancel"))!;
  assert.equal(cancelQuery.args[3], "outbound"); // Return is not cancelled.
});

test("scripted SQL cancellation with unknown remaining composition escalates all affected route promises", async () => {
  const f = scriptedDb(); f.state.changeVerdict = "missing_fact";
  assert.equal((await changePublishedRide(f.pool, scope, source, cancel, f.changes)).code, "committed");
  assert.deepEqual(f.data().revoked, [ids.assignment, ids.otherAssignment]);
  assert.ok(f.calls.some((c) => c.sql.includes("state='unmet'")));
});

test("scripted SQL foreign/unauthorized/stale event changes have no cancellation effects", async () => {
  for (const mode of ["unauthorized", "missing", "revision"] as const) {
    const f = scriptedDb();
    if (mode === "unauthorized") f.state.authorized = false;
    if (mode === "missing") f.state.target = false;
    if (mode === "revision") f.state.revision = 5;
    assert.notEqual((await changePublishedRide(f.pool, scope, source, cancel, f.changes)).code, "committed");
    assert.equal(f.data().cancelled, false); assert.deepEqual(f.data().revoked, []); assert.deepEqual(f.data().outboxes, []);
  }
});

test("scripted SQL change authorization revoked after resource waits performs no stale actor write", async () => {
  const f = scriptedDb(); let checks = 0;
  f.changes.authorize = async () => ++checks === 1;
  const result = await changePublishedRide(f.pool, scope, source, cancel, f.changes);
  assert.equal(result.code, "forbidden"); assert.equal(f.data().cancelled, false);
  assert.equal(Object.keys(f.data().receipts).length, 0); assert.deepEqual(f.data().revoked, []);
});

test("scripted SQL withdrawal releases only that offer's driver/vehicle reservations", async () => {
  const f = scriptedDb();
  assert.equal((await changePublishedRide(f.pool, scope, source, { commandId: ids.command, kind: "withdraw_offer",
    supplyOfferId: ids.supply, expectedInputVersion: 7, expectedOccurrenceRevision: 4 }, f.changes)).code, "committed");
  const release = f.calls.find((c) => c.sql.includes("late-change:release-resources"))!;
  assert.deepEqual(release.args, [ids.tenant, ids.occurrence, ids.supply]);
  assert.ok(release.sql.includes("c.resource_id=s.driver_person_id")); assert.ok(release.sql.includes("c.resource_id=s.vehicle_id"));
});

test("scripted SQL pickup revision requires current validator and versioned writer; original snapshot never overwritten", async () => {
  for (const allowed of [false, true]) {
    const f = scriptedDb(); f.state.otherPromisesUnchanged = allowed;
    const result = await changePublishedRide(f.pool, scope, source, { kind: "revise_pickup", requestId: ids.request,
      pickupSnapshotId: ids.otherRequest, commandId: ids.command, expectedInputVersion: 7, expectedOccurrenceRevision: 4 }, f.changes);
    assert.equal(result.code, allowed ? "committed" : "missing_fact");
    assert.equal(f.state.pickupCalled, allowed ? 1 : 0);
    assert.equal(f.calls.some((c) => c.sql.includes("SET pickup_snapshot_id")), false);
  }
});

test("scripted SQL hold persistence failure rolls back cancellation and revocation", async () => {
  const f = scriptedDb(); f.state.failTag = "late-change:hold";
  await assert.rejects(changePublishedRide(f.pool, scope, source, cancel, f.changes));
  assert.equal(f.data().cancelled, false); assert.deepEqual(f.data().revoked, []); assert.deepEqual(f.data().held, []);
  assert.equal(Object.keys(f.data().receipts).length, 0);
});

test("scripted SQL rejects cancellation notice coverage that would silently drop another promise", async () => {
  const f = scriptedDb(); f.state.changeVerdict = "missing_fact";
  const original = f.changes.validate;
  f.changes.validate = async (...args) => ({ ...await original(...args), notices: [] });
  await assert.rejects(changePublishedRide(f.pool, scope, source, cancel, f.changes), /missing notice lineage/);
  assert.equal(f.data().cancelled, false); assert.deepEqual(f.data().revoked, []);
});

test("scripted SQL transaction releases the connection even if BEGIN fails", async () => {
  let released = false;
  await assert.rejects(withConfirmedLateTransaction({ async connect() { return {
    async query() { throw new Error("cannot begin"); }, release() { released = true; },
  }; } }, async () => undefined), /cannot begin/);
  assert.equal(released, true);
});

test("same cutoff clock retry replays the refusal after a rolled-back late YES", async () => {
  const f = scriptedDb();
  f.state.clocks = [before, cutoff];
  const store = postgresAcceptanceStore(f.pool, scope, f.validator, f.publication);
  const result = await acceptInsertion(store, source, input);
  assert.equal(result.code, "cutoff_closed");
  assert.ok(f.calls.some(c => c.sql.includes("late:win")));
  assert.ok(f.calls.some(c => c.sql.trim() === "ROLLBACK"));
  const beforeRetry = structuredClone(f.data());
  assert.equal(beforeRetry.wins, 0);
  assert.equal(beforeRetry.outboxes.length, 0);
  assert.equal(beforeRetry.acceptedEvents.length, 0);
  assert.equal(Object.keys(beforeRetry.receipts).length, 1);
  f.state.clocks = [cutoff];
  const start = f.calls.length;
  assert.deepEqual(await acceptInsertion(store, source, input), result);
  assert.deepEqual(f.data(), beforeRetry);
  assert.equal(f.calls.slice(start).some(c => /late:(win |receipt-write|advance|accepted-event)/.test(c.sql)), false);
});

test("writer returning an unrelated assignment rolls the publication back before recording a winner", async () => {
  const f = scriptedDb();
  const publication = { ...f.publication, async insert(...args: Parameters<typeof f.publication.insert>) {
    const written = await f.publication.insert(...args);
    return { ...written, assignmentId: ids.otherAssignment };
  } };
  const original = structuredClone(f.data());
  await assert.rejects(acceptInsertion(postgresAcceptanceStore(f.pool, scope, f.validator, publication), source, input),
    /does not match the locked offer/);
  assert.deepEqual(f.data(), original);
});
