/** P2 selection tests. Fake values and an injected transport only: no network, no account. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { selectSmsProvider } from "../src/twilio-from-config.ts";
import type { TwilioHttpRequest, TwilioHttpTransport } from "../src/twilio-provider.ts";

const account = `AC${"0".repeat(32)}`;
const service = `MG${"1".repeat(32)}`;
const token = "f".repeat(32); // fake; real tokens are 32 hex characters
const witnessKey = "5e".repeat(32);
const twilio = { SEATS_ENV: "local", SMS_PROVIDER: "twilio", TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: token,
  TWILIO_MESSAGING_SERVICE_SID: service, SMS_SUBMISSION_WITNESS_KEY: witnessKey };

test("the sink is selected when SMS_PROVIDER is unset, empty or sink, whatever else is present", () => {
  assert.deepEqual(selectSmsProvider({}), { kind: "sink" });
  assert.deepEqual(selectSmsProvider({ SMS_PROVIDER: "" }), { kind: "sink" });
  assert.deepEqual(selectSmsProvider({ ...twilio, SMS_PROVIDER: "sink" }), { kind: "sink" });
  const { SMS_PROVIDER: _unset, ...rest } = twilio;
  assert.deepEqual(selectSmsProvider(rest), { kind: "sink" });
});

test("SMS_PROVIDER=twilio posts the form to the account's Messages endpoint with Basic auth", async () => {
  const calls: { url: string; request: TwilioHttpRequest }[] = [];
  const to = "+15555550123", body = "Synthetic test: your ride is set.";
  const transport: TwilioHttpTransport = async (url, request) => {
    calls.push({ url, request });
    return new Response(JSON.stringify({ sid: `SM${"c".repeat(32)}`, account_sid: account, status: "accepted", to, from: null,
      body, messaging_service_sid: service, direction: "outbound-api", error_code: null }),
    { status: 201, headers: { "content-type": "application/json" } });
  };
  const selected = selectSmsProvider(twilio, transport);
  assert.equal(selected.kind, "twilio");
  if (selected.kind !== "twilio") return;
  const message = { clientRef: randomUUID(), to, body };
  const witness = selected.provider.prepareSubmission!(message);
  assert.ok(witness);
  assert.equal(witness.keyId, selected.witnessKeyId);
  const outcome = await selected.provider.submit({ ...message, witness });
  assert.deepEqual(outcome, { kind: "created", sid: `SM${"c".repeat(32)}`, status: "accepted", providerTime: null });
  assert.equal(calls.length, 1);
  const { url, request } = calls[0]!;
  assert.equal(url, `https://api.twilio.com/2010-04-01/Accounts/${account}/Messages.json`);
  assert.equal(request.method, "POST");
  assert.equal(request.headers.Authorization, `Basic ${Buffer.from(`${account}:${token}`).toString("base64")}`);
  const form = new URLSearchParams(request.body);
  assert.deepEqual([...form.keys()].sort(), ["Body", "MessagingServiceSid", "To"]); // no StatusCallback by default
  assert.equal(form.get("MessagingServiceSid"), service);
  assert.equal(form.get("To"), to);
  assert.equal(form.get("Body"), body);
});

test("SMS_PROVIDER=twilio fails closed on a missing or malformed value, naming the variable and no value", () => {
  const values = [account, token, service, witnessKey];
  for (const key of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID", "SMS_SUBMISSION_WITNESS_KEY"] as const) {
    for (const env of [{ ...twilio, [key]: undefined }, { ...twilio, [key]: "" }]) {
      assert.throws(() => selectSmsProvider(env), (error: Error) => {
        assert.equal(error.name, "ConfigError");
        assert.equal(error.message, `${key} is required when SMS_PROVIDER=twilio`);
        for (const value of values) assert.equal(error.message.includes(value), false);
        return true;
      });
    }
  }
  const malformed = { TWILIO_ACCOUNT_SID: `MG${"0".repeat(32)}`, TWILIO_AUTH_TOKEN: "has a space",
    TWILIO_MESSAGING_SERVICE_SID: `AC${"1".repeat(32)}`, SMS_SUBMISSION_WITNESS_KEY: "5E".repeat(32) };
  for (const [key, bad] of Object.entries(malformed)) {
    assert.throws(() => selectSmsProvider({ ...twilio, [key]: bad }), (error: Error) => {
      assert.equal(error.name, "ConfigError");
      assert.ok(error.message.startsWith(`${key} must`), error.message);
      for (const value of [...values, bad]) assert.equal(error.message.includes(value), false);
      return true;
    });
  }
  assert.throws(() => selectSmsProvider({ ...twilio, SMS_PROVIDER: "twillio" }), /^ConfigError: SMS_PROVIDER must be sink or twilio$/);
  assert.throws(() => selectSmsProvider({ ...twilio, SEATS_ENV: "production" }), /refused in production/);
});
