import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Pool } from "pg";
import type { LocalHttpProvider } from "../../../../packages/sms/src/local-http-provider.ts";

// No database and no listener: the pool is a recorder and the provider is a fake.
const dbModule = "data:text/javascript,export const withTransaction=async(pool,work)=>{const value=await work(pool);pool.commit();return value}";
const hook = registerHooks({resolve(specifier, context, next) {
  return specifier === "@seats/db" ? { url: dbModule, shortCircuit: true } : next(specifier, context);
}});
const { createLocalPublicationBinding, localPublicationBindingFromEnv, loopbackSinkUrl, SYNTHETIC_DESTINATION } =
  await import("./local-publication-binding.ts");
hook.deregister();

const source = { tenantId: "10000000-0000-4000-8000-000000000002", sourceOutboxId: "10000000-0000-4000-8000-000000000001",
  recipientPersonId: "10000000-0000-4000-8000-000000000003" };
const sid = "10000000-0000-4000-8000-0000000000aa";
const riderRow = { notice_tenant_id: source.tenantId, notice_recipient_id: source.recipientPersonId, notice_audience: "requester",
  notice_destination: "+15550000011", notice_template: "rider-assignment.v1", notice_template_version: 1, notice_locale: "en",
  notice_params: { driverFirstName: "Dana", vehicle: "Blue Honda", readyWindow: "9:00 AM - 9:15 AM", leg: "outbound" } };

function harness(claim: Record<string, unknown>[], outcome: { kind: "accepted"; sid: string } | { kind: "lost_response" }, databaseNow = "2026-11-21T15:00:00Z", held = true, ended = true) {
  const calls: string[] = [], submitted: Record<string, unknown>[] = [], recorded: unknown[][] = [];
  let attempt: unknown;
  const pool = { commit() { calls.push("commit"); }, async query(sql: string, args: unknown[]) {
    if (sql.startsWith("SET TRANSACTION")) return [];
    // 15:00 UTC is outside quiet hours (21:00-07:30) in the UTC ward.
    if (sql.includes("seats_read_local_notice_schedule")) return [{ notice_timezone: "UTC", notice_class: "first_assignment", notice_state: "pending", database_now: new Date(databaseNow) }];
    if (sql.includes("seats_hold_local_notice_quiet")) { calls.push(`hold ${String(args[1])}`); assert.equal(args[0], source.sourceOutboxId); return [{ held }]; }
    if (sql.includes("seats_claim_local_notice_dispatch")) { calls.push("claim"); attempt = args[1]; assert.equal(args[0], source.sourceOutboxId); return claim; }
    if (sql.includes("seats_witness_local_notice_dispatch")) {
      calls.push("witness"); assert.deepEqual(args, [source.sourceOutboxId, attempt, "fake-key", "ab".repeat(32)]); return [{ stored: true }];
    }
    if (sql.includes("seats_record_local_notice_outcome")) { calls.push("record"); recorded.push(args); return [{ recorded: true }]; }
    if (sql.includes("seats_end_unsendable_local_notice")) { calls.push("end"); assert.deepEqual(args, [source.sourceOutboxId, attempt]); return [{ ended }]; }
    assert.fail("unexpected SQL: " + sql);
  }} as unknown as Pool;
  const provider = {
    prepareSubmission() { return { version: "v1" as const, keyId: "fake-key", mac: "ab".repeat(32) }; },
    async submit(message: Record<string, unknown>) { calls.push("submit"); submitted.push(message); return outcome; },
  } as unknown as LocalHttpProvider;
  const binding = createLocalPublicationBinding({ pool, witnessKey: new Uint8Array(32), witnessKeyId: "fake-key",
    publicBaseUrl: "http://127.0.0.1:20950" });
  return { binding, provider, calls, submitted, recorded, attempt: () => attempt };
}

test("a claimed notice is rendered, witnessed in the claim transaction, submitted once and recorded", async () => {
  const h = harness([riderRow], { kind: "accepted", sid });
  await h.binding.dispatchCommitted(source, h.provider);
  assert.deepEqual(h.calls, ["claim", "witness", "commit", "submit", "record", "commit"]);
  assert.equal(h.submitted.length, 1);
  const message = h.submitted[0]!;
  assert.equal(message.to, "+15550000011");
  assert.equal(message.clientRef, h.attempt());
  assert.equal(typeof message.body, "string");
  assert.match(String(message.body), /Dana/);
  assert.deepEqual(message.witness, { version: "v1", keyId: "fake-key", mac: "ab".repeat(32) });
  assert.deepEqual(h.recorded, [[source.sourceOutboxId, h.attempt(), sid]]);
});

test("zero claim rows (stopped texts, ended membership, replay) submits nothing", async () => {
  const h = harness([], { kind: "accepted", sid });
  await h.binding.dispatchCommitted(source, h.provider);
  assert.deepEqual(h.calls, ["claim", "commit"]);
  assert.equal(h.submitted.length, 0);
});

test("a foreign claim is an error; nothing is witnessed, committed or submitted", async () => {
  for (const row of [{ ...riderRow, notice_recipient_id: source.tenantId }, { ...riderRow, notice_tenant_id: source.recipientPersonId }]) {
    const h = harness([row], { kind: "accepted", sid });
    await assert.rejects(h.binding.dispatchCommitted(source, h.provider));
    assert.deepEqual(h.calls, ["claim"]); // no witness, no commit, no submit
  }
});

test("a notice that cannot be sent as stored is ended in the claim transaction, not retried: never submitted", async () => {
  for (const row of [{ ...riderRow, notice_destination: "+12025551234" }, { ...riderRow, notice_params: { leg: "outbound" } },
    { ...riderRow, notice_params: { ...riderRow.notice_params, driverFirstName: "Dana 5551234567" } }, // R2: "Dana2" is a name now; a number in a name is not
    { ...riderRow, notice_locale: "fr" }, { ...riderRow, notice_template_version: 2 }]) {
    const h = harness([row], { kind: "accepted", sid });
    await h.binding.dispatchCommitted(source, h.provider); // resolves: the job completes
    assert.deepEqual(h.calls, ["claim", "end", "commit"], JSON.stringify(row)); // no witness, no submit
    assert.equal(h.submitted.length, 0);
  }
  // If the database does not end it, the claim rolls back and the job fails, as before.
  const h = harness([{ ...riderRow, notice_locale: "fr" }], { kind: "accepted", sid }, undefined, true, false);
  await assert.rejects(h.binding.dispatchCommitted(source, h.provider), /was not ended/);
  assert.deepEqual(h.calls, ["claim", "end"]);
  for (const number of ["+15550000011", "+12025550123"]) assert.ok(SYNTHETIC_DESTINATION.test(number), number);
  for (const number of ["+12025551234", "+447700900123", "15550000011", "+1555000001"]) assert.equal(SYNTHETIC_DESTINATION.test(number), false, number);
});

test("an unknown submission outcome is recorded without a sid and fails the job; nothing is resubmitted", async () => {
  const h = harness([riderRow], { kind: "lost_response" });
  await assert.rejects(h.binding.dispatchCommitted(source, h.provider), /retained for reconciliation/);
  assert.deepEqual(h.calls, ["claim", "witness", "commit", "submit", "record", "commit"]);
  assert.deepEqual(h.recorded, [[source.sourceOutboxId, h.attempt(), null]]);
});

test("finalizePrepared sends the purpose from the stored origin and the latest lease clock as the prior floor", async () => {
  const h = harness([], { kind: "accepted", sid });
  const lease = { validUntil: "2026-11-20 12:02:00.000001+00", databaseNow: "2026-11-20 12:00:00+00" };
  const current = { validUntil: lease.validUntil, databaseNow: "2026-11-20 12:00:01.5+00" };
  const seen: unknown[] = [];
  const rpc = (purpose: unknown) => ({
    async readOrigin(value: unknown) { assert.equal(value, lease); return { notice: { purpose } }; },
    async require(value: unknown) { assert.equal(value, lease); return current; },
    async finalizeCurrent(value: unknown, input: unknown) { seen.push(value, input); return { intentId: sid, created: true, intentState: "pending", outcome: "enqueued" }; },
  }) as unknown as Parameters<typeof h.binding.finalizePrepared>[0];
  const result = await h.binding.finalizePrepared(rpc("assignment"), lease as never, sid);
  assert.equal(result?.outcome, "enqueued");
  assert.equal(seen[0], current);
  const input = seen[1] as Record<string, string>;
  assert.equal(input.noticePurpose, "assignment");
  assert.equal(input.attemptId, sid);
  assert.equal(input.priorObservedMicros, String(BigInt(Date.parse("2026-11-20T12:00:01.500Z")) * 1000n));
  assert.equal(input.expiresMicros, String(BigInt(Date.parse("2026-11-20T12:02:00.000Z")) * 1000n + 1n));
  for (const key of ["originFingerprint", "recipientFingerprint", "proof", "currentSafetyFingerprint"]) assert.match(input[key]!, /^[0-9a-f]{64}$/);
  seen.length = 0;
  assert.equal(await h.binding.finalizePrepared(rpc("cancellation"), lease as never, sid), null);
  assert.equal(seen.length, 0);
});

test("the normal entry stays unsubscribed without the local key and refuses production and bad configuration", async () => {
  const key = "5e".repeat(32);
  const local = { SEATS_ENV: "local", WORKER_DATABASE_URL: "postgres://seats_worker:x@postgres:5432/seats", PUBLIC_BASE_URL: "http://127.0.0.1:20950" };
  assert.equal(await localPublicationBindingFromEnv(local), undefined);
  assert.equal(await localPublicationBindingFromEnv({ ...local, LOCAL_PUBLICATION_WITNESS_KEY: "" }), undefined);
  await assert.rejects(localPublicationBindingFromEnv({ ...local, LOCAL_PUBLICATION_WITNESS_KEY: key }), /requires SINK_URL/);
  await assert.rejects(localPublicationBindingFromEnv({ ...local, SINK_URL: "http://sink:3202", LOCAL_PUBLICATION_WITNESS_KEY: "short" }), /64 lowercase hex/);
  const production = { SEATS_ENV: "production", PUBLIC_BASE_URL: "https://rides.riverside-rides.org",
    WORKER_DATABASE_URL: "postgres://seats_worker:k8Vq2nW7pLx4Rz9T@db.internal.riverside-rides.org:5432/seats" };
  await assert.rejects(localPublicationBindingFromEnv({ ...production, LOCAL_PUBLICATION_WITNESS_KEY: key }), /refused in production/);
  await assert.rejects(localPublicationBindingFromEnv({ ...production, SINK_URL: "http://sink:3202", LOCAL_PUBLICATION_WITNESS_KEY: key }),
    /refused in production/);
});

test("the loopback relay accepts only stack-local http origins and passes a loopback sink through", async () => {
  for (const url of ["https://sink:3202", "http://sink.example.org:3202", "http://192.0.2.1:3202", "http://user@sink:3202",
    "http://sink:3202/other", "http://sink:3202/?forward=1", "http://localhost.:3202"]) {
    await assert.rejects(loopbackSinkUrl(url, 20990), /stack-local/, url);
  }
  await assert.rejects(loopbackSinkUrl("http://sink:3202", 3202), /loopback port/);
  const direct = await loopbackSinkUrl("http://127.0.0.1:20952", 20990);
  assert.equal(direct.url, "http://127.0.0.1:20952");
  await direct.close();
});

// Scripted SQL. The real hold, release and STOP are shown by infra/local/journeys/rd4b-quiet-hours.journey.ts.
test("a pending notice due at 23:00 ward time is held until the next 07:30 and nothing is claimed or submitted", async () => {
  const h = harness([riderRow], { kind: "accepted", sid }, "2026-11-21T23:00:00Z");
  await h.binding.dispatchCommitted(source, h.provider);
  assert.deepEqual(h.calls, ["hold 2026-11-22T07:30:00.000Z", "commit"]);
  assert.deepEqual(h.submitted, []);
});

test("a hold that the database does not store is an error, and nothing is claimed or submitted", async () => {
  const h = harness([riderRow], { kind: "accepted", sid }, "2026-11-21T23:00:00Z", false);
  await assert.rejects(h.binding.dispatchCommitted(source, h.provider), /quiet hold was not stored/);
  assert.equal(h.calls.includes("claim"), false);
  assert.deepEqual(h.submitted, []);
});