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
import twilio from "twilio";
import { fixedClock } from "@seats/shared";
import { RIVERSIDE, openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { NEUTRAL_REPLY, render } from "../../../../../packages/i18n/src/index.ts";
import { openTestApp, type TestApp } from "../people/test-app.ts";
import { TWILIO_INBOUND_PATH, TWILIO_STATUS_PATH, registerTwilioWebhookRoutes } from "./twilio-webhooks.ts";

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
