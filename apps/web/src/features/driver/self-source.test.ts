import assert from "node:assert/strict";
import { test } from "node:test";
import { createDriverSelfSource, driverFormFacts, type DriverSelfView } from "./self-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const view: DriverSelfView = { occurrenceId: id(1), inputVersion: "3", tenantVersion: 7, readiness: "ready",
  rideAlongPeople: [{ personId: id(2), displayName: "Synthetic household adult", missingFacts: [] }],
  vehicle: { vehicleId: id(3), label: "Own minivan", seatCount: 7, restraintPositions: 2, revision: 1, retired: false }, offers: [] };
const source = (fetcher: typeof fetch) => createDriverSelfSource({ currentWard: () => id(4), currentSessionGeneration: () => "own-v1", lifecycleSignal: new AbortController().signal, fetcher });
test("actual v2-shaped self projection passes exact tenant version with no invented rider capacity", async () => {
  const s = source(async (url, options) => { assert.equal(String(url), `/v1/supply/self?occurrenceId=${id(1)}`); assert.equal(options?.cache, "no-store"); return Response.json(view); });
  assert.deepEqual(await s.load(id(1)), { kind: "ready", view });
  const facts = driverFormFacts(view); assert.equal(facts.expectedVersion, 7); assert.equal(facts.readiness.kind, "ready");
  assert.equal(facts.vehicles[0]?.outboundRiderSeats, null); assert.equal(facts.vehicles[0]?.returnRiderSeats, null);
  assert.match(facts.vehicles[0]!.label, /7 total seats including driver; 2 child-restraint positions/);
});
test("picker unavailable stays null; current authorized empty stays empty and never supplies affirmation", () => {
  const unavailable = driverFormFacts({ ...view, rideAlongPeople: null }); assert.equal(unavailable.rideAlongPeople, null); assert.equal(unavailable.readiness.kind, "held");
  const empty = driverFormFacts({ ...view, rideAlongPeople: [] }); assert.deepEqual(empty.rideAlongPeople, []); assert.equal(empty.readiness.kind, "ready");
  assert.equal("rideAlongs" in empty, false, "no GET state initializes a pending driver affirmation");
});
test("current household people with missing facts cannot become selectable declarations", () => {
  const facts = driverFormFacts({ ...view, rideAlongPeople: [...view.rideAlongPeople!, { personId: id(5), displayName: "Synthetic child", missingFacts: ["guardian_link"] }] });
  assert.deepEqual(facts.rideAlongPeople, [{ personId: id(2), displayName: "Synthetic household adult" }]);
});
test("null restraint count or retired vehicle holds UI despite a contradictory ready label", () => {
  for (const vehicle of [{ ...view.vehicle!, restraintPositions: null }, { ...view.vehicle!, retired: true }, null])
    assert.equal(driverFormFacts({ ...view, vehicle }).readiness.kind, "held");
});
test("foreign session, failed current reauthorization and unavailable schema never return old picker", async () => {
  let generation = "own-v1";
  const stale = createDriverSelfSource({ currentWard: () => id(4), currentSessionGeneration: () => generation,
    lifecycleSignal: new AbortController().signal, fetcher: async () => { generation = "foreign-v2"; return Response.json(view); } });
  assert.deepEqual(await stale.load(id(1)), { kind: "denied" });
  for (const status of [401, 403, 404, 503]) assert.deepEqual(await source(async () => Response.json({ family: "unavailable" }, { status })).load(id(1)), { kind: status === 503 ? "unavailable" : "denied" });
});
test("unsafe stream version, absent missing-fact metadata and wrong occurrence fail closed", async () => {
  for (const raw of [{ ...view, tenantVersion: Number.MAX_SAFE_INTEGER + 1 }, { ...view, occurrenceId: id(9) },
    { ...view, rideAlongPeople: [{ personId: id(2), displayName: "Synthetic adult" }] }])
    assert.deepEqual(await source(async () => Response.json(raw)).load(id(1)), { kind: "unavailable" });
});
test("fact snapshot includes input, selected vehicle and full picker missing facts even if visible options do not change", () => {
  const before = driverFormFacts(view).occupancySnapshot;
  for (const updated of [{ ...view, inputVersion: "4" }, { ...view, vehicle: { ...view.vehicle!, revision: 2 } },
    { ...view, rideAlongPeople: [...view.rideAlongPeople!, { personId: id(8), displayName: "Unselectable child", missingFacts: ["guardian_link"] }] }])
    assert.notEqual(driverFormFacts(updated).occupancySnapshot, before);
  const one = { ...view, rideAlongPeople: [{ personId: id(8), displayName: "Unselectable child", missingFacts: ["sex"] }] };
  const two = { ...view, rideAlongPeople: [{ personId: id(8), displayName: "Unselectable child", missingFacts: ["guardian_link"] }] };
  assert.deepEqual(driverFormFacts(one).rideAlongPeople, driverFormFacts(two).rideAlongPeople);
  assert.notEqual(driverFormFacts(one).occupancySnapshot, driverFormFacts(two).occupancySnapshot);
});

const offer = { offerId: id(6), vehicleId: id(3), status: "confirmed", legs: ["outbound", "return"], rideAlongs: null };
const loadJson = (raw: unknown) => source(async () => Response.json(raw)).load(id(1));
const enumFields = [
  { name: "readiness", values: ["ready", "forbidden", "missing_fact", "known_policy_denial"],
    replace: (value: unknown) => ({ ...view, readiness: value }) },
  { name: "offer status", values: ["confirmed", "withdrawn"],
    replace: (value: unknown) => ({ ...view, offers: [{ ...offer, status: value }] }) },
  { name: "offered direction", values: ["outbound", "return"],
    replace: (value: unknown) => ({ ...view, offers: [{ ...offer, legs: [value] }] }) },
];
for (const field of enumFields) {
  // Regression: String([literal]) accepted arrays but returned them unchanged
  // as a typed projection. In particular ["forbidden"] escaped literal denial.
  test(`${field.name} rejects coercible JSON arrays including nested arrays`, async () => {
    for (const literal of field.values) {
      for (const malformed of [[literal], [[literal]]]) {
        assert.deepEqual(await loadJson(field.replace(malformed)), { kind: "unavailable" });
      }
    }
  });
  test(`${field.name} rejects absent, null, other JSON types and unknown strings`, async () => {
    for (const malformed of [undefined, null, [], {}, { value: field.values[0] }, 0, 1, true, false, "", "unknown", ` ${field.values[0]} `]) {
      assert.deepEqual(await loadJson(field.replace(malformed)), { kind: "unavailable" });
    }
  });
}

test("valid primitive enum combinations survive transport and compose with genuine form facts", async () => {
  for (const readiness of ["ready", "forbidden", "missing_fact", "known_policy_denial"] as const) {
    for (const status of ["confirmed", "withdrawn"] as const) {
      for (const legs of [["outbound"], ["return"], ["outbound", "return"], ["return", "outbound"]] as Array<Array<"outbound" | "return">>) {
        for (const rideAlongPeople of [null, [], view.rideAlongPeople]) {
          const raw = { ...view, readiness, rideAlongPeople, offers: [{ ...offer, status, legs }] };
          const result = await loadJson(raw);
          if (readiness === "forbidden") {
            assert.deepEqual(result, { kind: "denied" });
          } else {
            assert.deepEqual(result, { kind: "ready", view: raw });
            assert.equal(result.kind, "ready");
            if (result.kind !== "ready") throw new Error("valid projection unavailable");
            const facts = driverFormFacts(result.view);
            assert.equal(facts.readiness.kind, readiness === "ready" && rideAlongPeople !== null ? "ready" : "held");
            assert.equal(facts.expectedVersion, view.tenantVersion);
            assert.equal(facts.rideAlongPeople === null, rideAlongPeople === null);
            if (rideAlongPeople?.length === 0) assert.deepEqual(facts.rideAlongPeople, []);
            assert.equal(facts.vehicles[0]!.outboundRiderSeats, null);
            assert.equal(facts.vehicles[0]!.returnRiderSeats, null);
            assert.equal("rideAlongs" in facts, false);
          }
        }
      }
    }
  }
});

test("nested, mixed and duplicate directions cannot become offers", async () => {
  for (const legs of [[["outbound"], ["outbound"]], [["outbound"], ["return"]], ["outbound", ["return"]],
    ["return", ["return"]], ["outbound", "outbound"], ["return", "return"], [], ["outbound", "return", "outbound"]]) {
    assert.deepEqual(await loadJson({ ...view, offers: [{ ...offer, legs }] }), { kind: "unavailable" });
  }
});

test("valid ride-along declarations and forward-compatible fields remain unchanged", async () => {
  for (const rideAlongs of [null, {}, { outbound: { confirmed: false, personIds: [] } },
    { outbound: { confirmed: true, personIds: [id(2)] }, return: { confirmed: true, personIds: [] } }]) {
    const raw = { ...view, future: { state: "future" }, vehicle: { ...view.vehicle!, future: true },
      offers: [{ ...offer, rideAlongs, future: ["extra"] }] };
    const result = await loadJson(raw);
    assert.deepEqual(result, { kind: "ready", view: raw });
    if (result.kind !== "ready") throw new Error("valid projection unavailable");
    assert.equal("rideAlongs" in driverFormFacts(result.view), false);
  }
});

test("existing version, UUID and duplicate-person/offer guards remain effective", async () => {
  for (const raw of [{ ...view, inputVersion: "03" }, { ...view, tenantVersion: -1 },
    { ...view, offers: [{ ...offer, offerId: "bad" }] }, { ...view, offers: [offer, { ...offer }] },
    { ...view, rideAlongPeople: [...view.rideAlongPeople!, ...view.rideAlongPeople!] },
    { ...view, offers: [{ ...offer, rideAlongs: { outbound: { confirmed: true, personIds: [id(2), id(2)] } } }] }]) {
    assert.deepEqual(await loadJson(raw), { kind: "unavailable" });
  }
});

test("success followed by malformed or failed reads never returns old picker, vehicle or offers", async () => {
  let response = Response.json({ ...view, offers: [offer] });
  const controller = new AbortController();
  const current = createDriverSelfSource({ currentWard: () => id(4), currentSessionGeneration: () => "own",
    lifecycleSignal: controller.signal, fetcher: async (_url, options) => {
      assert.equal(options?.cache, "no-store"); assert.equal(options?.credentials, "same-origin");
      assert.equal(options?.redirect, "error"); assert.equal(options?.signal, controller.signal);
      assert.equal((options?.headers as Record<string, string>)["x-seats-ward"], id(4));
      return response;
    } });
  assert.equal((await current.load(id(1))).kind, "ready");
  for (const field of enumFields) {
    response = Response.json(field.replace([field.values[0]]));
    assert.deepEqual(await current.load(id(1)), { kind: "unavailable" });
  }
  response = new Response("invalid JSON");
  assert.deepEqual(await current.load(id(1)), { kind: "unavailable" });
  response = Response.json(view, { status: 503 });
  assert.deepEqual(await current.load(id(1)), { kind: "unavailable" });
  response = Response.json({ ...view, readiness: "forbidden" });
  assert.deepEqual(await current.load(id(1)), { kind: "denied" });
});

test("ward, session and abort changes during JSON parsing discard the whole private projection", async () => {
  for (const change of ["ward", "session", "abort"] as const) {
    let ward = id(4), generation = "own";
    const controller = new AbortController();
    const current = createDriverSelfSource({ currentWard: () => ward, currentSessionGeneration: () => generation,
      lifecycleSignal: controller.signal, fetcher: async () => {
        const response = Response.json({ ...view, offers: [offer] });
        const read = response.json.bind(response);
        response.json = async () => {
          const raw: unknown = await read();
          if (change === "ward") ward = id(5);
          else if (change === "session") generation = "other";
          else controller.abort();
          return raw;
        };
        return response;
      } });
    assert.deepEqual(await current.load(id(1)), { kind: "denied" });
  }
});
