import assert from "node:assert/strict";
import { test } from "node:test";
import { createFirstVehicleSource } from "./first-vehicle-source.ts";

function declaration() {
  const data = new FormData();
  for (const [name, value] of Object.entries({ seats: "4", positions: "0", volunteering: "yes", license: "yes",
    label: "Volunteer sedan", tier: "ask_others_first" })) data.set(name, value);
  return data;
}

test("lost declaration response retries identical command, including explicit zero positions", async () => {
  const calls: string[] = [];
  let ward = "ward-a";
  const source = createFirstVehicleSource({ currentWard: () => ward, currentSessionGeneration: () => "session-a",
    lifecycleSignal: new AbortController().signal, csrf: async () => "synthetic",
    fetcher: async (_url, init) => {
      calls.push(String(init?.body));
      if (calls.length === 1) throw new Error("response lost");
      return Response.json({ family: "already_applied", vehicleId: "fde8a663-a3ff-4083-9e63-c64daaadd78c", committedVersion: 4 });
    } });
  assert.equal(await source.submit("occurrence", 3, declaration()), "uncertain");
  ward = "ward-b";
  assert.equal(await source.submit("occurrence", 3, declaration()), "unavailable");
  ward = "ward-a";
  assert.equal(await source.submit("occurrence", 3, new FormData()), "saved");
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  assert.deepEqual(JSON.parse(calls[0]!).payload, { occurrence_id: "occurrence", label: "Volunteer sedan", seat_count: 4,
    restraint_positions: 0, tier: "ask_others_first", volunteering: "driving", license_attested: true });
  assert.equal(source.hasIntent(), false);
});

test("undeclared restraint positions and missing license confirmation do not submit", async () => {
  let calls = 0;
  const source = createFirstVehicleSource({ currentWard: () => "ward-a", currentSessionGeneration: () => "session",
    lifecycleSignal: new AbortController().signal, csrf: async () => "synthetic",
    fetcher: async () => { calls++; return Response.json({}); } });
  for (const missing of ["positions", "license", "volunteering", "seats"]) {
    const data = declaration();
    data.delete(missing);
    assert.equal(await source.submit("occurrence", 3, data), "invalid_request");
    assert.equal(source.hasIntent(), false);
  }
  assert.equal(calls, 0);
});

test("only explicit household consent travels with a first vehicle declaration", async () => {
  for (const consent of [false, true]) {
    const data = declaration();
    if (consent) data.set("createHousehold", "yes");
    const source = createFirstVehicleSource({ currentWard: () => "ward", currentSessionGeneration: () => "session",
      lifecycleSignal: new AbortController().signal, csrf: async () => "synthetic",
      fetcher: async (_url, init) => {
        const payload = JSON.parse(String(init?.body)).payload;
        assert.equal(payload.create_own_household_if_missing, consent ? true : undefined);
        assert.equal("household_id" in payload, false);
        return Response.json({ family: "committed", vehicleId:"fde8a663-a3ff-4083-9e63-c64daaadd78c", committedVersion: 2 });
      } });
    assert.equal(await source.submit("occurrence", 1, data), "saved");
  }
});

test("message language is sent only when chosen, preserving Brazilian Portuguese", async () => {
  for (const language of [undefined, "en", "es", "pt-BR"]) {
    const data = declaration();
    if (language) data.set("messageLanguage", language);
    const source = createFirstVehicleSource({ currentWard: () => "ward", currentSessionGeneration: () => "session",
      lifecycleSignal: new AbortController().signal, csrf: async () => "synthetic",
      fetcher: async (_url, init) => {
        const payload = JSON.parse(String(init?.body)).payload;
        assert.equal(payload.message_language, language);
        assert.equal("spoken" in payload, false);
        return Response.json({family:"committed", vehicleId:"fde8a663-a3ff-4083-9e63-c64daaadd78c", committedVersion:2});
      } });
    assert.equal(await source.submit("occurrence", 1, data), "saved");
  }
});
