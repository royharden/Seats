// Construction tests against actual PostgreSQL handlers. MockSmsSink is explicitly mock delivery;
// provisional recipient/switch tables do not establish real dependency or SMS integration acceptance.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test, { after, before } from "node:test";
import { asTx, setTransactionContext } from "@seats/db";
import { dispatchDue as dispatchDueSql, enqueueIntent, readExceptions, reconcileUncertain, recordProviderEvent } from "../src/outbound.ts";
import { MockSmsSink, recipientPlaceholder, contactHash, type SmsProvider } from "../src/support.ts";
import type { DeliverySafety } from "../src/delivery-policy.ts";
// Legacy SQL fixture explicitly supplies its placeholder recipient and unkeyed test identity.
// These are NOT readiness bootstrap dependencies. ActualSQL successor requires the readiness delta.
const fixtureSafety: DeliverySafety = {
  contactToken: contactHash,
  async stopAll(tx, auth) {
    const rows = await tx.query<{ stop_all: boolean }>(
      "SELECT stop_all FROM ward_text_switch_placeholder WHERE tenant_id=$1::uuid", [auth.tenantId]);
    return rows.length !== 1 || rows[0]?.stop_all !== false;
  },
};
const dispatchDue = (pool: Parameters<typeof dispatchDueSql>[0], auth: Parameters<typeof dispatchDueSql>[1],
  clock: Parameters<typeof dispatchDueSql>[2], provider: SmsProvider) =>
  dispatchDueSql(pool,auth,clock,provider,fixtureSafety,recipientPlaceholder);
import { clock, setupMessagingDatabase, type MessagingDatabase } from "./support.ts";

let db: MessagingDatabase;
const sink = new MockSmsSink(); // One SID sequence per disposable database; no provider-SID collisions between tests.
const phone = "+15555550122";
before(async () => { db = await setupMessagingDatabase(); });
after(async () => { await db?.close(); });

async function intent() {
  const result = await db.tx((tx) => enqueueIntent(tx, db.context, {
    logicalKey: randomUUID(), purpose: "D22 synthetic cancellation", deliveryClass: "cancellation",
    recipientPersonId: db.context.actorId, templateId: "cancellation", params: { sunday: "Sunday October 11" },
    subjectRevision: 1, dueAt: clock.now(),
  }, clock));
  assert.equal(result.created, true);
  return result.intentId;
}

function event(sid: string, status: "accepted" | "delivered" | "failed" = "delivered", eventId = randomUUID()) {
  return { eventId, sid, status, providerTime: clock.now() };
}

async function status(intentId: string) {
  const rows = await db.tx((tx) => tx.query<{ intent_state: string; attempt_state: string; attempt_id: string; provider_sid: string | null }>(
    `SELECT i.state AS intent_state, a.state AS attempt_state, a.attempt_id::text, a.provider_sid
     FROM message_intent i JOIN delivery_attempt a USING (tenant_id, intent_id)
     WHERE i.tenant_id = $1::uuid AND i.intent_id = $2::uuid`, [db.context.tenantId, intentId]));
  assert.equal(rows.length, 1);
  return rows[0]!;
}

async function assertOpenException(intentId: string, kind: string) {
  const visible = await db.tx((tx) => readExceptions(tx, db.context));
  assert.equal(visible.filter((row) => row.intentId === intentId && row.kind === kind).length, 1);
  const rows = await db.tx((tx) => tx.query<{ resolved_at: Date | null; resolved_by: string | null }>(
    "SELECT resolved_at, resolved_by::text FROM messaging_exception WHERE tenant_id = $1::uuid AND intent_id = $2::uuid AND kind = $3",
    [db.context.tenantId, intentId, kind]));
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { resolved_at: null, resolved_by: null });
}

test("duplicate and older callbacks cannot downgrade delivered [what_bug_this_catches: delivery overwritten or callback replay applied twice]", async () => {
  const id = await intent();
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, sink), [{ intentId: id, outcome: "provider_accepted" }]);
  const sid = (await status(id)).provider_sid!;
  const delivered = event(sid);
  assert.deepEqual(await db.tx((tx) => recordProviderEvent(tx, db.context, delivered, clock)), { duplicate: false, applied: true });
  assert.deepEqual(await db.tx((tx) => recordProviderEvent(tx, db.context, delivered, clock)), { duplicate: true, applied: false });
  for (const older of ["accepted", "failed"] as const) {
    assert.deepEqual(await db.tx((tx) => recordProviderEvent(tx, db.context, event(sid, older), clock)), { duplicate: false, applied: false });
  }
  assert.equal((await status(id)).intent_state, "delivered");
  assert.equal((await status(id)).attempt_state, "delivered");
});

test("callback before submit response is replayed and returned as delivered [what_bug_this_catches: a true delivered state reported as merely accepted]", async () => {
  const id = await intent();
  const provider: SmsProvider = {
    async submit(message) {
      const result = await sink.submit(message);
      assert.equal(result.kind, "accepted");
      if (result.kind !== "accepted") throw new Error("fixture expected acceptance");
      assert.deepEqual(await db.tx((tx) => recordProviderEvent(tx, db.context, event(result.sid), clock)), { duplicate: false, applied: false });
      return result;
    },
    lookup: (ref) => sink.lookup(ref),
  };
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, provider), [{ intentId: id, outcome: "delivered" }]);
  assert.equal((await status(id)).attempt_state, "delivered");
});

test("uncommitted early callback serializes SID association [what_bug_this_catches: read-committed race permanently misses an early callback]", async () => {
  const id = await intent();
  const callbackClient = await db.pool.connect();
  let entered!: () => void;
  const callbackStored = new Promise<void>((resolve) => { entered = resolve; });
  const provider: SmsProvider = {
    async submit(message) {
      const result = await sink.submit(message);
      if (result.kind !== "accepted") throw new Error("fixture expected acceptance");
      await callbackClient.query("BEGIN");
      const tx = asTx(callbackClient);
      await setTransactionContext(tx, db.context);
      await recordProviderEvent(tx, db.context, event(result.sid), clock);
      entered();
      return result;
    },
    lookup: (ref) => sink.lookup(ref),
  };
  const dispatch = dispatchDue(db.pool, db.context, clock, provider);
  // Attach rejection immediately; cleanup must not leave a failed concurrent task unobserved.
  const observed = dispatch.then((value) => ({ value }), (error: unknown) => ({ error }));
  try {
    await Promise.race([callbackStored, observed.then(() => { throw new Error("dispatch finished before the callback fixture was stored"); })]);
    let waiting = false;
    for (let n = 0; n < 100; n += 1) {
      const rows = await db.tx((tx) => tx.query<{ waiting: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = 'd22_323_regression'
         AND wait_event = 'advisory' AND query LIKE 'SELECT pg_advisory_xact_lock%') AS waiting`));
      if (rows[0]?.waiting) { waiting = true; break; }
      await delay(10);
    }
    assert.equal(waiting, true, "SID association must wait for the callback transaction; deleting the lock must fail here");
    await callbackClient.query("COMMIT");
    const result = await observed;
    if ("error" in result) throw result.error;
    assert.deepEqual(result.value, [{ intentId: id, outcome: "delivered" }]);
    assert.equal((await status(id)).intent_state, "delivered");
  } finally {
    await callbackClient.query("ROLLBACK");
    callbackClient.release();
    await observed;
  }
});

test("lost response reconciles early delivered callback without resending or resolving call work [what_bug_this_catches: lost-response lookup misses callback, resends, or fakes leader resolution]", async () => {
  const id = await intent();
  const beforeSends = sink.sent.length;
  sink.failNext(phone, "lose_response");
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, sink), [{ intentId: id, outcome: "ambiguous" }]);
  await assertOpenException(id, "delivery_uncertain");
  const sid = sink.sent.at(-1)!.sid;
  assert.deepEqual(await db.tx((tx) => recordProviderEvent(tx, db.context, event(sid), clock)), { duplicate: false, applied: false });
  assert.deepEqual(await reconcileUncertain(db.pool, db.context, clock, sink), [{ intentId: id, outcome: "delivered" }]);
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, sink), []);
  assert.deepEqual(await reconcileUncertain(db.pool, db.context, clock, sink), []);
  assert.equal(sink.sent.length, beforeSends + 1);
  await assertOpenException(id, "delivery_uncertain");
});

test("no lookup evidence leaves delivery uncertain and never retries [what_bug_this_catches: missing lookup result falsely treated as confirmed failure or permits a duplicate send]", async () => {
  const id = await intent();
  const beforeSends = sink.sent.length;
  sink.failNext(phone, "drop");
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, sink), [{ intentId: id, outcome: "ambiguous" }]);
  assert.ok((await reconcileUncertain(db.pool, db.context, clock, sink)).some((row) => row.intentId === id && row.outcome === "ambiguous"));
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, sink), []);
  assert.equal((await status(id)).attempt_state, "ambiguous");
  assert.equal(sink.sent.length, beforeSends);
  await assertOpenException(id, "delivery_uncertain");
});

test("transport exception after acceptance is uncertain, never a second submit [what_bug_this_catches: thrown timeout strands submitting or is blindly retried]", async () => {
  const id = await intent();
  const beforeSends = sink.sent.length;
  const provider: SmsProvider = {
    async submit(message) { await sink.submit(message); throw new Error("synthetic lost transport response"); },
    lookup: (ref) => sink.lookup(ref),
  };
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, provider), [{ intentId: id, outcome: "ambiguous" }]);
  const results = await reconcileUncertain(db.pool, db.context, clock, sink);
  assert.ok(results.some((row) => row.intentId === id && row.outcome === "provider_accepted"));
  assert.equal((await status(id)).attempt_state, "provider_accepted");
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, provider), []);
  assert.equal(sink.sent.length, beforeSends + 1);
  await assertOpenException(id, "delivery_uncertain");
});

test("definite provider rejection remains visible open call work [what_bug_this_catches: failure hidden or resolved without an authorized actor]", async () => {
  const id = await intent();
  sink.failNext(phone, "reject_opted_out");
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, sink), [{ intentId: id, outcome: "definite_failure" }]);
  await assertOpenException(id, "undelivered");
  assert.deepEqual(await dispatchDue(db.pool, db.context, clock, sink), []);
});

test("other ward cannot read, apply a callback to, or reconcile this ward's attempt [what_bug_this_catches: callback SID leaks tenant authority or RLS is bypassed]", async () => {
  const id = await intent();
  await dispatchDue(db.pool, db.context, clock, sink);
  const sid = (await status(id)).provider_sid!;
  assert.deepEqual(await db.tx((tx) => tx.query("SELECT * FROM delivery_attempt WHERE intent_id = $1::uuid", [id]), db.other), []);
  assert.deepEqual(await db.tx((tx) => recordProviderEvent(tx, db.other, event(sid), clock), db.other), { duplicate: false, applied: false });
  assert.deepEqual(await reconcileUncertain(db.pool, db.other, clock, sink), []);
  assert.equal((await status(id)).attempt_state, "provider_accepted");
  assert.deepEqual(await db.tx((tx) => tx.query("UPDATE message_intent SET state = 'delivered' WHERE tenant_id = $1::uuid AND intent_id = $2::uuid RETURNING intent_id",
    [db.context.tenantId, id]), db.other), []);
});
