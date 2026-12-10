/** P8: ride texts reach real-format numbers only with SMS_PROVIDER=twilio AND OTP_PROVIDER=twilio-verify.
 * No database and no network: the pool is a scripted recorder and Twilio is a stubbed transport. */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Pool } from "pg";
import type { SmsProvider } from "../../../../packages/domain/messaging/src/support.ts";
import { realDestinationsAllowed, selectSmsProvider } from "../../../../packages/sms/src/twilio-from-config.ts";
import type { TwilioHttpTransport } from "../../../../packages/sms/src/twilio-provider.ts";
import { dispatchLocalEventReminders } from "../jobs/local-event-reminders.ts";

const dbModule = "data:text/javascript,export const withTransaction=async(pool,work)=>work(pool)";
const hook = registerHooks({resolve(specifier, context, next) {
  return specifier === "@seats/db" ? { url: dbModule, shortCircuit: true } : next(specifier, context);
}});
const { createLocalPublicationBinding } = await import("./local-publication-binding.ts");
hook.deregister();

const real = "+12025551234"; // real-format US number (not 555)
const account = `AC${"0".repeat(32)}`, service = `MG${"1".repeat(32)}`, sid = `SM${"c".repeat(32)}`;
const twilio = { SEATS_ENV: "local", SMS_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: "f".repeat(32),
  TWILIO_MESSAGING_SERVICE_SID: service, SMS_SUBMISSION_WITNESS_KEY: "5e".repeat(32) };
const realMode = { ...twilio, OTP_PROVIDER: "twilio-verify" };

/** Stubbed Twilio: records each POST and answers 201 with a resource bound to that request. */
function stubTwilio() {
  const sent: URLSearchParams[] = [];
  const transport: TwilioHttpTransport = async (_url, request) => {
    const form = new URLSearchParams(request.body); sent.push(form);
    return new Response(JSON.stringify({ sid, account_sid: account, status: "accepted", to: form.get("To"), from: null,
      body: form.get("Body"), messaging_service_sid: service, direction: "outbound-api", error_code: null }),
    { status: 201, headers: { "content-type": "application/json" } });
  };
  const selected = selectSmsProvider(twilio, transport);
  if (selected.kind !== "twilio") throw new Error("twilio expected");
  return { sent, selected };
}

const source = { tenantId: "10000000-0000-4000-8000-000000000002", sourceOutboxId: "10000000-0000-4000-8000-000000000001",
  recipientPersonId: "10000000-0000-4000-8000-000000000003" };
const riderRow = { notice_tenant_id: source.tenantId, notice_recipient_id: source.recipientPersonId, notice_audience: "requester",
  notice_destination: real, notice_template: "rider-assignment.v1", notice_template_version: 1, notice_locale: "en",
  notice_params: { driverFirstName: "Dana", vehicle: "Blue Honda", readyWindow: "9:00 AM - 9:15 AM", leg: "outbound" } };

function noticePool() {
  const calls: string[] = [];
  const pool = { async query(sql: string) {
    if (sql.startsWith("SET TRANSACTION")) return [];
    if (sql.includes("seats_read_local_notice_schedule")) return [{ notice_timezone: "UTC", notice_class: "first_assignment",
      notice_state: "pending", database_now: new Date("2026-11-21T15:00:00Z") }];
    for (const name of ["claim_local_notice_dispatch", "end_unsendable_local_notice", "witness_local_notice_dispatch",
      "record_local_notice_provider_outcome", "record_local_notice_outcome"]) {
      if (sql.includes(`seats_${name}`)) {
        calls.push(name);
        return name === "claim_local_notice_dispatch" ? [riderRow] : [{ ended: true, stored: true, recorded: true }];
      }
    }
    assert.fail("unexpected SQL: " + sql);
  }} as unknown as Pool;
  return { pool, calls };
}

test("the policy is on only with SMS_PROVIDER=twilio AND OTP_PROVIDER=twilio-verify", () => {
  assert.equal(realDestinationsAllowed({}), false);
  assert.equal(realDestinationsAllowed({ OTP_PROVIDER: "twilio-verify" }), false); // sink
  assert.equal(realDestinationsAllowed({ ...realMode, SMS_PROVIDER: "sink" }), false);
  assert.equal(realDestinationsAllowed(twilio), false); // OTP_PROVIDER unset = local
  assert.equal(realDestinationsAllowed({ ...twilio, OTP_PROVIDER: "local" }), false);
  assert.equal(realDestinationsAllowed(realMode), true);
});

test("default and sink: a notice to a real-format number is ended unsent", async () => {
  const fake = { calls: 0, prepareSubmission() { return { version: "v1" as const, keyId: "fake-key", mac: "ab".repeat(32) }; },
    async submit() { fake.calls++; return { kind: "lost_response" as const }; }, async lookup() { return null; } };
  // Policy off (default), and policy flag without a real provider (sink): both refuse.
  for (const options of [{}, { realDestinations: true }]) {
    const { pool, calls } = noticePool();
    const binding = createLocalPublicationBinding({ pool, witnessKey: new Uint8Array(32), witnessKeyId: "fake-key",
      publicBaseUrl: "http://127.0.0.1:20950", ...options });
    await binding.dispatchCommitted(source, fake as SmsProvider);
    assert.deepEqual(calls, ["claim_local_notice_dispatch", "end_unsendable_local_notice"], JSON.stringify(options));
  }
  assert.equal(fake.calls, 0);
});

test("twilio + real-phone policy: a notice to a real-format number reaches the Twilio call and is recorded", async () => {
  const { sent, selected } = stubTwilio();
  const { pool, calls } = noticePool();
  const binding = createLocalPublicationBinding({ pool, witnessKey: selected.witnessKey, witnessKeyId: selected.witnessKeyId,
    publicBaseUrl: "http://127.0.0.1:20950", provider: selected.provider, realDestinations: realDestinationsAllowed(realMode) });
  await binding.dispatchCommitted(source, selected.provider);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.get("To"), real);
  assert.deepEqual(calls, ["claim_local_notice_dispatch", "witness_local_notice_dispatch", "record_local_notice_provider_outcome"]);
});

test("reminders: the worker passes its policy to the claim, and a real-format claim reaches the Twilio call", async () => {
  const run = async (realDestinations: boolean | undefined, rows: Record<string, unknown>[]) => {
    const claimArgs: unknown[] = [], finished: unknown[] = [];
    const pool = { async query(sql: string, args: unknown[] = []) {
      if (sql.includes("seats_tick_local_event_reminders")) return { rows: [] };
      if (sql.includes("seats_claim_local_event_reminders")) {
        assert.match(sql, /seats_claim_local_event_reminders\(\$1::boolean\)/);
        claimArgs.push(...args); return { rows };
      }
      if (sql.includes("seats_recover_stale_local_event_reminders")) return { rows: [{ requeued: 0, uncertain: 0, abandoned: 0 }] };
      if (sql.includes("seats_witness_local_event_reminder")) { assert.equal(args[3], real); return { rows: [{ outcome: "stored" }] }; }
      if (sql.includes("seats_finish_local_event_reminder")) { finished.push(args[1]); return { rows: [{ ok: true }] }; }
      assert.fail("unexpected SQL: " + sql);
    }} as unknown as Pool;
    const { sent, selected } = stubTwilio();
    await (realDestinations === undefined ? dispatchLocalEventReminders(pool, selected.provider)
      : dispatchLocalEventReminders(pool, selected.provider, realDestinations));
    return { claimArgs, finished, sent };
  };
  // Default: the 555-only claim (0079 suppresses real numbers in SQL, so none are returned).
  assert.deepEqual((await run(undefined, [])).claimArgs, [false]);
  const on = await run(true, [{ notice: "20000000-0000-4000-8000-000000000001", destination: real, locale: "en" }]);
  assert.deepEqual(on.claimArgs, [true]);
  assert.equal(on.sent.length, 1);
  assert.equal(on.sent[0]!.get("To"), real);
  assert.deepEqual(on.finished, ["sent"]);
});

test("R2: a blocked or no-longer-current reminder is skipped without a send, and the rest of the batch still goes", async () => {
  const notice = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;
  const outcomes: Record<string, string> = { [notice(1)]: "stopped", [notice(2)]: "stale", [notice(3)]: "stored", [notice(4)]: "stored" };
  const finished: unknown[] = [], logs: Record<string, unknown>[] = [];
  const pool = { async query(sql: string, args: unknown[] = []) {
    if (sql.includes("seats_recover_stale_local_event_reminders")) return { rows: [{ requeued: 1, uncertain: 2, abandoned: 0 }] };
    if (sql.includes("seats_tick_local_event_reminders")) return { rows: [] };
    if (sql.includes("seats_claim_local_event_reminders")) return { rows: [1, 2, 3, 4].map(n => ({ notice: notice(n), destination: real, locale: "en" })) };
    if (sql.includes("seats_witness_local_event_reminder")) return { rows: [{ outcome: outcomes[args[0] as string] }] };
    // Recovery closed notice 3 while its send was in flight: finish reports it is no longer current.
    if (sql.includes("seats_finish_local_event_reminder")) { finished.push(args[0]); return { rows: [{ ok: args[0] !== notice(3) }] }; }
    assert.fail("unexpected SQL: " + sql);
  }} as unknown as Pool;
  const { sent, selected } = stubTwilio();
  await dispatchLocalEventReminders(pool, selected.provider, true, e => logs.push(e));
  assert.equal(sent.length, 2, "only the two stored witnesses reach the provider");
  assert.deepEqual(finished, [notice(3), notice(4)]);
  assert.deepEqual(logs, [{ event: "local-event-reminder-stale-claims", requeued: 1, uncertain: 2, abandoned: 0 },
    { event: "local-event-reminder-stopped-after-claim", count: 1 }, { event: "local-event-reminder-claim-not-current", count: 2 }]);
});
