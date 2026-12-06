/** Pure parts of pnpm local:start only: no Docker, no database, no file outside the repository. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PROVIDER_NAMES, mergeProviderSettings, providerSummary, stackEnvFromTemplate, wardInputFrom, wardMeetinghouseFrom } from "./local-start.ts";
import { parseEnv, reservationFromEnv } from "./reservation.ts";
import { SEED_DEFAULTS } from "./seed-ward.ts";
import { resolveMeetinghouse } from "./ward-meetinghouse.ts";

test("provider summary is all mock by default and prints names, never values", () => {
  assert.equal(providerSummary({}).allMock, true);
  assert.equal(providerSummary({ SMS_PROVIDER: "sink", OTP_PROVIDER: "local", GEO_PROVIDER: "fixture" }).allMock, true);
  const secret = "0123456789abcdef0123456789abcdef", account = "AC" + "0".repeat(32);
  const real = providerSummary({ OTP_PROVIDER: "twilio-verify", TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: secret });
  const text = real.lines.join("\n");
  assert.equal(real.allMock, false);
  assert.match(text, /Sign-in codes: REAL \(OTP_PROVIDER\); MISSING TWILIO_VERIFY_SERVICE_SID/);
  assert.match(text, /Ride texts: mock \(SMS_PROVIDER\)/);
  assert.ok(!text.includes(secret) && !text.includes(account) && !text.includes("twilio-verify"));
  assert.throws(() => providerSummary({ GEO_PROVIDER: "private-typo" }), (error: Error) => /GEO_PROVIDER has an unrecognised setting/.test(error.message) && !error.message.includes("private"));
});

test("one name with two different values is refused by name; the example file lists exactly the provider names", () => {
  assert.deepEqual(mergeProviderSettings({ OTP_PROVIDER: "local", UNRELATED: "x" }, { OTP_PROVIDER: "local", GEO_PROVIDER: "" }), { OTP_PROVIDER: "local" });
  assert.throws(() => mergeProviderSettings({ TWILIO_AUTH_TOKEN: "private-a" }, { TWILIO_AUTH_TOKEN: "private-b" }),
    (error: Error) => error.message.startsWith("TWILIO_AUTH_TOKEN is set to two different values") && !error.message.includes("private"));
  const example = parseEnv(readFileSync(new URL("../../../.env.local.example", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(example).sort(), [...PROVIDER_NAMES].sort());
  assert.ok(Object.values(example).every((value) => value === ""));
});

test("ward.local.json overrides the sample ward field by field and refuses unknown fields", () => {
  assert.deepEqual(wardInputFrom("{}"), SEED_DEFAULTS);
  assert.deepEqual(wardInputFrom('{"wardName":"Maple Ward","leaderPhone":"+12025550142"}'), { ...SEED_DEFAULTS, wardName: "Maple Ward", leaderPhone: "+12025550142" });
  for (const bad of ["[]", "not json", '{"joinCode":"x"}', '{"wardName":5}']) assert.throws(() => wardInputFrom(bad), /ward\.local\.json/);
});

// what_bug_this_catches: an address-only ward file stores the wrong point, geocodes without Geoapify selected,
// or prints the address or key.
test("ward.local.json meetinghouse address is geocoded once through a stubbed Geoapify and stored as the stub's point", async () => {
  const address = "100 Fictional Chapel Road, Sampletown", key = "fake-geoapify-key-0000";
  const json = JSON.stringify({ wardName: "Maple Ward", meetinghouseAddress: address });
  assert.deepEqual(wardInputFrom(json), { ...SEED_DEFAULTS, wardName: "Maple Ward" });
  const spec = wardMeetinghouseFrom(json);
  const calls: string[] = [];
  const fetch = async (url: string) => {
    calls.push(url);
    return { ok: true, status: 200, json: async () => ({ results: [
      { place_id: "gp-1", result_type: "building", housenumber: "100", street: "Fictional Chapel Road", city: "Sampletown", lat: 40.0123, lon: -75.0456, rank: { confidence: 0.97 } },
    ] }) };
  };
  const notKeyed = await resolveMeetinghouse(spec, { GEO_PROVIDER: "geoapify" }, { fetch });
  assert.equal(notKeyed.meetinghouse, null);
  assert.match(notKeyed.note, /meetinghouse not geocoded: set GEOAPIFY_API_KEY or lat\/lon/);
  assert.equal(calls.length, 0);
  const geocoded = await resolveMeetinghouse(spec, { GEO_PROVIDER: "geoapify", GEOAPIFY_API_KEY: key }, { fetch });
  assert.deepEqual(geocoded.meetinghouse, { address, lat: 40.0123, lon: -75.0456 });
  assert.equal(new URL(calls[0]!).searchParams.get("text"), address);
  assert.equal(calls.length, 1);
  assert.ok(!geocoded.note.includes(address) && !geocoded.note.includes(key) && !notKeyed.note.includes(address));
  for (const bad of ['{"lat":40,"lon":-75}', '{"meetinghouseAddress":"x","lat":40}', '{"meetinghouseAddress":"x","lat":91,"lon":0}', '{"meetinghouseAddress":"x","lat":"40","lon":0}']) {
    assert.throws(() => wardMeetinghouseFrom(bad), /ward\.local\.json/);
  }
});

test("a stack env file made from the template is a valid reservation with its own names and ports", () => {
  const template = readFileSync(new URL("../environments/lead.template.env", import.meta.url), "utf8");
  const values = parseEnv(stackEnvFromTemplate(template, "seats-demo-one", { web: 20001, api: 20002, sink: 20003, postgres: 20004 }));
  assert.deepEqual(reservationFromEnv(values), { project: "seats-demo-one", network: "seats-demo-one", volume: "seats-demo-one-pg", database: "seats_demo_one",
    ports: { web: 20001, api: 20002, sink: 20003, postgres: 20004 } });
  for (const key of ["DATABASE_URL", "APP_DATABASE_URL", "WORKER_DATABASE_URL"]) assert.match(values[key]!, /@127\.0\.0\.1:20004\/seats_demo_one$/);
  assert.equal(values.SEATS_ENV, "local"); assert.equal(values.LOCAL_PUBLICATION_PROFILE, "local-compose");
});
