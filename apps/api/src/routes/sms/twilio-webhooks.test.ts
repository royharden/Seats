/**
 * P4 exits 1-5: the Twilio webhooks against real PostgreSQL through Fastify inject. Every payload is
 * synthetic and signed here with an obviously fake auth token; the expected signature comes from
 * Twilio's own library, so the route's check is proved against their algorithm and not against
 * itself. No network, no account.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import pg from "pg";
import twilio from "twilio";
import { fixedClock } from "@seats/shared";
import { RIVERSIDE, openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { NEUTRAL_REPLY, render } from "../../../../../packages/i18n/src/index.ts";
import { openTestApp, type TestApp } from "../people/test-app.ts";
import { TWILIO_INBOUND_PATH, TWILIO_STATUS_PATH, registerTwilioWebhookRoutes } from "./twilio-webhooks.ts";
import { admitLocalMockDelivery } from "../../../../../packages/db/src/migrate.ts";
import { passwords } from "../../../../../packages/db/test/support.ts";
import type { SmsProvider } from "../../../../../packages/domain/messaging/src/support.ts";
import { dispatchLocalEventReminders } from "../../../../worker/src/jobs/local-event-reminders.ts";

const TOKEN = "0".repeat(32); // fake
const BASE = "https://seats-webhooks.invalid/tunnel";
const ANA = "+15550126001";
const sid = (n: number) => `SM${n.toString(16).padStart(32, "0")}`;

let h: Harness;
let t: TestApp; // the production app, built with no Twilio configuration
let hooks: FastifyInstance; // the same routes with a webhook configuration

/** A form POST as Twilio sends it, signed for the public URL with `token`. */
function post(app: FastifyInstance, path: string, fields: Record<string, string>, token: string | null = TOKEN) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (token !== null) headers["x-twilio-signature"] = twilio.getExpectedTwilioSignature(token, `${BASE}${path}`, fields);
  return app.inject({ method: "POST", url: path, headers, payload: new URLSearchParams(fields).toString() });
}
const consent = () => ownerRows<{ state: string; route: string }>(h, "SELECT state, route FROM text_consent WHERE phone = $1", [ANA]);
const stopEvents = () => ownerRows(h, "SELECT 1 FROM consent_event WHERE phone = $1 AND kind = 'stop'", [ANA]);

before(async () => {
  h = await openHarness();
  t = await openTestApp(h, fixedClock("2026-12-05T15:00:00.000Z"));
  hooks = Fastify();
  registerTwilioWebhookRoutes(hooks, { pool: h.appPool, config: { authToken: TOKEN, publicUrl: BASE } });
  await hooks.ready();
  const ana = await seedMember(h, { givenName: "Ana", birthDate: "1980-01-01", phone: ANA, messageLanguage: "es" });
  const session = await t.signIn(ANA, ana.tenantId);
  assert.equal((await t.call("POST", "/v1/consent/web", session, {})).status, 200);
});

after(async () => {
  await hooks.close();
  await t.close();
  await h.close();
});

test("exit 5: with no Twilio configuration both routes refuse a correctly signed request", async () => {
  for (const [path, fields] of [[TWILIO_INBOUND_PATH, { From: ANA, Body: "STOP", MessageSid: sid(1) }], [TWILIO_STATUS_PATH, { MessageSid: sid(1), MessageStatus: "delivered" }]] as const) {
    const refused = await post(t.app, path, fields);
    assert.equal(refused.statusCode, 403, refused.body);
  }
  assert.deepEqual(await consent(), [{ state: "given", route: "web" }]);
});

test("exit 2: a bad or missing signature is 403 and consent is unchanged", async () => {
  const fields = { From: ANA, Body: "STOP", MessageSid: sid(2) };
  assert.equal((await post(hooks, TWILIO_INBOUND_PATH, fields, "f".repeat(32))).statusCode, 403);
  assert.equal((await post(hooks, TWILIO_INBOUND_PATH, fields, null)).statusCode, 403);
  assert.deepEqual(await consent(), [{ state: "given", route: "web" }]);
  assert.equal((await stopEvents()).length, 0);
});

test("exit 1: a signed STOP stops that number once; START restores the earlier consent", async () => {
  const fields = { From: ANA, Body: "Stop", MessageSid: sid(3) };
  const stopped = await post(hooks, TWILIO_INBOUND_PATH, fields);
  assert.equal(stopped.statusCode, 200, stopped.body);
  assert.match(String(stopped.headers["content-type"]), /text\/xml/);
  assert.doesNotMatch(stopped.body, /<Message>/, "the carrier confirms STOP; Seats sends no second text");
  assert.deepEqual(await consent(), [{ state: "stopped", route: "stop" }]);
  assert.equal((await post(hooks, TWILIO_INBOUND_PATH, fields)).statusCode, 200, "Twilio's retry of the same message");
  assert.equal((await stopEvents()).length, 1, "the same message SID is recorded once");
  assert.equal((await post(hooks, TWILIO_INBOUND_PATH, { From: ANA, Body: "START", MessageSid: sid(4) })).statusCode, 200);
  assert.deepEqual(await consent(), [{ state: "given", route: "reply-yes" }]);
});

test("exit 3: a signed HELP gets the help_reply text; an unknown number gets the neutral reply", async () => {
  const help = await post(hooks, TWILIO_INBOUND_PATH, { From: ANA, Body: "HELP", MessageSid: sid(5) });
  assert.equal(help.statusCode, 200, help.body);
  assert.ok(help.body.includes(render("help_reply", "es", {})!.text), help.body);
  const stranger = await post(hooks, TWILIO_INBOUND_PATH, { From: "+15550126999", Body: "who is this", MessageSid: sid(6) });
  assert.ok(stranger.body.includes(NEUTRAL_REPLY), stranger.body);
  assert.deepEqual(await consent(), [{ state: "given", route: "reply-yes" }], "neither text changed consent");
});

test("exit 4: a signed status callback updates the matching delivery_attempt, and only forward", async () => {
  const seed = async (provider: string) => {
    const [intentId, attemptId] = [randomUUID(), randomUUID()];
    await ownerRows(h,
      `INSERT INTO message_intent (tenant_id, intent_id, state, source_outbox_id, plan_id, occurrence_id, recipient_person_id, logical_key,
         purpose, delivery_class, template_id, template_version, params, revision_pins, subject_revision)
       VALUES ($1::uuid, $2::uuid, 'provider_accepted', gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), $3,
         'assignment', 'first_assignment', 'rider_assignment', 1, '{}'::jsonb, '{}'::jsonb, 1)`, [RIVERSIDE, intentId, `p4-${provider}`]);
    await ownerRows(h, "INSERT INTO delivery_attempt (tenant_id, attempt_id, intent_id, client_ref, provider_sid, state) VALUES ($1::uuid, $2::uuid, $3::uuid, $2::text, $4, 'provider_accepted')",
      [RIVERSIDE, attemptId, intentId, provider]);
    return async () => (await ownerRows<{ attempt: string; intent: string }>(h,
      "SELECT a.state AS attempt, m.state AS intent FROM delivery_attempt a JOIN message_intent m USING (tenant_id, intent_id) WHERE a.attempt_id = $1::uuid", [attemptId]))[0];
  };
  const [arrived, lost] = [await seed(sid(7)), await seed(sid(8))];
  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(7), MessageStatus: "delivered" }, "f".repeat(32))).statusCode, 403);
  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(7), MessageStatus: "sent" })).statusCode, 200);
  assert.deepEqual(await arrived(), { attempt: "provider_accepted", intent: "provider_accepted" }, "a bad signature and an in-flight status change nothing");
  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(7), MessageStatus: "delivered" })).statusCode, 200);
  assert.deepEqual(await arrived(), { attempt: "delivered", intent: "delivered" });
  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(7), MessageStatus: "failed" })).statusCode, 200);
  assert.deepEqual(await arrived(), { attempt: "delivered", intent: "delivered" }, "a late callback never downgrades a delivered text");
  // A failed text marks the attempt only. The intent stays as submitted, so the two states disagree and
  // prior-publication-submission.ts reads it as an unconfirmed submission, not as a known one.
  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(8), MessageStatus: "undelivered" })).statusCode, 200);
  assert.deepEqual(await lost(), { attempt: "definite_failure", intent: "provider_accepted" });
});

test("P11: a reminder sent through a stubbed Twilio keeps its SID, and its status callbacks move it forward only", async () => {
  await admitLocalMockDelivery(h.ownerUrl, "test");
  const [bea, cy] = [await seedMember(h, { givenName: "Bea", birthDate: "1981-01-01", phone: "+15550126002" }),
    await seedMember(h, { givenName: "Cy", birthDate: "1982-01-01", phone: "+15550126003" })];
  // The smallest event a reminder row can point at: a revision, its timer, and one claimed recipient each.
  const event = randomUUID(), series = randomUUID(), outbox = randomUUID();
  await ownerRows(h, `INSERT INTO event_series (tenant_id, series_id, label, start_local, duration_minutes, venue, effective_from, version, kind)
    VALUES ($1::uuid, $2::uuid, 'P11 social', '18:00', 60, 'Hall', '2027-01-03', 1, 'one_off')`, [RIVERSIDE, series]);
  await ownerRows(h, `INSERT INTO occurrence (tenant_id, occurrence_id, series_id, local_date, start_local, venue, status, revision, input_version, progress_version, kind)
    VALUES ($1::uuid, $2::uuid, $3::uuid, '2027-01-03', '18:00', 'Hall', 'scheduled', 1, 1, 0, 'one_off')`, [RIVERSIDE, event, series]);
  await ownerRows(h, `INSERT INTO one_off_event (tenant_id, occurrence_id, timezone, starts_at, ends_at, destination_place_id, destination_revision, draft, preview_digest,
      request_opens_at, confirmation_closes_at, publish_at, request_closes_at, driver_offer_opens_at, driver_offer_closes_at)
    VALUES ($1::uuid, $2::uuid, 'America/New_York', '2027-01-03T23:00Z', '2027-01-04T00:00Z', 'hall', 1, '{}', $3,
      '2027-01-01T12:00Z', '2027-01-02T12:00Z', '2027-01-02T12:00Z', '2027-01-03T12:00Z', '2027-01-01T12:00Z', '2027-01-02T12:00Z')`, [RIVERSIDE, event, "a".repeat(64)]);
  await ownerRows(h, `INSERT INTO one_off_event_revision (tenant_id, occurrence_id, revision, draft, preview_digest, status, recorded_by, recorded_at)
    VALUES ($1::uuid, $2::uuid, 1, '{}', $3, 'scheduled', $4::uuid, '2026-12-05T15:00Z')`, [RIVERSIDE, event, "a".repeat(64), bea.actorId]);
  await ownerRows(h, `INSERT INTO domain_outbox (tenant_id, outbox_id, command_id, intent, payload, created_at)
    VALUES ($1::uuid, $2::uuid, gen_random_uuid(), 'p11.fixture', '{}', now())`, [RIVERSIDE, outbox]);
  await ownerRows(h, `INSERT INTO local_event_reminder (tenant_id, occurrence_id, revision, source_outbox_id, scheduled_at, due_at, expires_at, state)
    VALUES ($1::uuid, $2::uuid, 1, $3::uuid, '2026-12-05T15:00Z', '2027-01-02T12:00Z', '2027-01-03T23:00Z', 'completed')`, [RIVERSIDE, event, outbox]);
  const notices = await ownerRows<{ notice: string; person: string }>(h, `INSERT INTO local_event_reminder_recipient (tenant_id, occurrence_id, revision, person_id, state)
    SELECT $1::uuid, $2::uuid, 1, p, 'claimed' FROM unnest($3::uuid[]) p RETURNING notice_id::text AS notice, person_id::text AS person`, [RIVERSIDE, event, [bea.actorId, cy.actorId]]);
  const noticeOf = (person: string) => notices.find((n) => n.person === person)!.notice;
  // 0081: the witness step re-reads consent for the claimed phone, so each rider needs their own.
  const phoneOf = new Map([[bea.actorId, "+15550126002"], [cy.actorId, "+15550126003"]]);
  for (const [person, phone] of phoneOf) {
    await ownerRows(h, `INSERT INTO text_consent(tenant_id,person_id,phone,state,route,recorded_by,recorded_at)
      VALUES($1::uuid,$2::uuid,$3,'given','web',$2::uuid,now())`, [RIVERSIDE, person, phone]);
  }
  const sidOf = new Map([[noticeOf(bea.actorId), sid(9)], [noticeOf(cy.actorId), sid(10)]]);

  // The real worker job and finish function, as seats_worker; only the tick and claim are replaced by the two claimed rows.
  const { worker } = await passwords();
  const workerUrl = new URL(h.ownerUrl);
  workerUrl.username = "seats_worker";
  workerUrl.password = worker;
  const workerPool = new pg.Pool({ connectionString: workerUrl.toString(), max: 1 });
  try {
    const pool = {
      query: (sql: string, params?: unknown[]) => sql.includes("seats_tick_local_event_reminders") ? Promise.resolve({ rows: [] })
        : sql.includes("seats_claim_local_event_reminders") ? Promise.resolve({ rows: notices.map((n) => ({ notice: n.notice, destination: phoneOf.get(n.person)!, locale: "en" })) })
        : workerPool.query(sql, params),
    } as unknown as pg.Pool;
    const twilioStub: SmsProvider = {
      prepareSubmission: () => ({ version: "v1", keyId: "local-fixture-v1", mac: "b".repeat(64) }),
      submit: async (message) => ({ kind: "created", sid: sidOf.get(message.clientRef)!, status: "accepted", providerTime: null }),
      lookup: async () => null,
    };
    await dispatchLocalEventReminders(pool, twilioStub);
  } finally {
    await workerPool.end();
  }
  const reminder = async (person: string) => (await ownerRows<{ state: string; provider_sid: string | null }>(h,
    "SELECT state, provider_sid FROM local_event_reminder_recipient WHERE notice_id = $1::uuid", [noticeOf(person)]))[0];
  assert.deepEqual(await reminder(bea.actorId), { state: "sent", provider_sid: sid(9) }, "the SID is recorded with the send");
  assert.deepEqual(await reminder(cy.actorId), { state: "sent", provider_sid: sid(10) });

  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(9), MessageStatus: "sent" })).statusCode, 200);
  assert.deepEqual(await reminder(bea.actorId), { state: "sent", provider_sid: sid(9) }, "an in-flight status changes nothing");
  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(9), MessageStatus: "delivered" })).statusCode, 200);
  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(10), MessageStatus: "undelivered" })).statusCode, 200);
  assert.deepEqual(await reminder(bea.actorId), { state: "delivered", provider_sid: sid(9) });
  assert.deepEqual(await reminder(cy.actorId), { state: "definite_failure", provider_sid: sid(10) });
  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(9), MessageStatus: "failed" })).statusCode, 200);
  assert.equal((await post(hooks, TWILIO_STATUS_PATH, { MessageSid: sid(10), MessageStatus: "delivered" })).statusCode, 200);
  assert.deepEqual(await reminder(bea.actorId), { state: "delivered", provider_sid: sid(9) }, "a late callback never downgrades");
  assert.deepEqual(await reminder(cy.actorId), { state: "definite_failure", provider_sid: sid(10) }, "a final failure stays final");
});
