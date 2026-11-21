import assert from "node:assert/strict";
import { test } from "node:test";
import { createOfferSource, type OfferInput, type OfferTransportOptions } from "./offer-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const input: OfferInput = { occurrenceId: id(1), vehicleId: id(2), outbound: true, return: false,
  startPoint: "Fictional home", earliestLeave: "09:30", showPhoneOnDay: false, rideAlongs: { outbound: { confirmed: true, personIds: [] } } };
const both: OfferInput = { ...input, return: true, rideAlongs: { ...input.rideAlongs, return: { confirmed: true, personIds: [] } } };
function source(extra: Partial<OfferTransportOptions>) {
  return createOfferSource({ currentWard: () => id(3), currentSessionGeneration: () => "self-v1",
    lifecycleSignal: new AbortController().signal, csrf: async () => "csrf", newCommandId: () => id(4), ...extra });
}
const saved = () => Response.json({ family: "already_applied", offerId: id(5), committedVersion: 1 });
test("offer timeout/refused retry retains exact body and single key until receipt resolves", async () => {
  const bodies: string[] = []; let keys = 0;
  const s = source({ newCommandId: () => id(10 + ++keys), fetcher: async (_url, options) => {
    assert.equal(options?.cache, "no-store"); assert.equal(options?.credentials, "same-origin");
    bodies.push(String(options?.body));
    if (bodies.length === 1) throw Error("response lost after possible commit");
    if (bodies.length === 2) return Response.json({ family: "forbidden" }, { status: 403 });
    return saved();
  } });
  assert.deepEqual(await s.submit(input, 0), { kind: "uncertain" });
  assert.deepEqual(await s.submit(input, 0), { kind: "uncertain" });
  assert.deepEqual(await s.submit(both, 0), { kind: "refused", family: "resolve_previous_offer" });
  assert.equal((await s.submit(input, 0)).kind, "saved");
  assert.equal(keys, 1); assert.equal(bodies.length, 3); assert.equal(new Set(bodies).size, 1);
  assert.deepEqual(JSON.parse(bodies[0]!).payload.legs, ["outbound"]);
  assert.equal(JSON.parse(bodies[0]!).payload.show_phone_on_day, false); assert.equal(s.hasUncertainIntent(), false);
});
for (const change of ["ward", "session", "abort"] as const) test(`offer ${change} during CSRF prevents dispatch`, async () => {
  let ward = id(3), generation = "self-v1", sends = 0; const abort = new AbortController();
  const s = source({ currentWard: () => ward, currentSessionGeneration: () => generation, lifecycleSignal: abort.signal,
    csrf: async () => { await Promise.resolve(); if (change === "ward") ward = id(6); if (change === "session") generation = "foreign-v2"; if (change === "abort") abort.abort(); return "csrf"; },
    fetcher: async () => { sends++; return saved(); } });
  assert.deepEqual(await s.submit(input, 0), { kind: "refused", family: "forbidden" });
  assert.equal(sends, 0); assert.equal(s.hasUncertainIntent(), false);
});
test("foreign session response cannot navigate or release unresolved original offer", async () => {
  let generation = "own-v1";
  const s = source({ currentSessionGeneration: () => generation, fetcher: async () => { generation = "other-v2"; return saved(); } });
  assert.deepEqual(await s.submit(input, 0), { kind: "refused", family: "forbidden" });
  assert.equal(s.hasUncertainIntent(), true);
  assert.equal((await s.submit(input, 0)).kind, "refused");
});
test("mutating caller input during CSRF cannot change saved command", async () => {
  const draft = { ...input }; let body = "";
  const s = source({ csrf: async () => { draft.return = true; draft.startPoint = "changed"; return "csrf"; },
    fetcher: async (_url, options) => { body = String(options?.body); return saved(); } });
  assert.equal((await s.submit(draft, 0)).kind, "saved");
  assert.deepEqual(JSON.parse(body).payload.legs, ["outbound"]); assert.equal(JSON.parse(body).payload.start_point, "Fictional home");
});
test("unknown/malformed success remains uncertain; definite first denial permits correction", async () => {
  for (const body of [{ family: "committed", offerId: "sensitive-text", committedVersion: 1 }, { family: "committed", offerId: id(5), committedVersion: 0 }]) {
    const s = source({ fetcher: async () => Response.json(body) });
    assert.deepEqual(await s.submit(input, 0), { kind: "uncertain" }); assert.equal(s.hasUncertainIntent(), true);
  }
  let calls = 0;
  const s = source({ fetcher: async () => ++calls === 1 ? Response.json({ family: "capacity_unavailable" }, { status: 409 }) : saved() });
  assert.deepEqual(await s.submit(input, 0), { kind: "refused", family: "capacity_unavailable" });
  assert.equal(s.hasUncertainIntent(), false); assert.equal((await s.submit(both, 0)).kind, "saved");
});
test("empty legs, missing facts, invalid local time and no CSRF send no offer", async () => {
  let sends = 0; const s = source({ fetcher: async () => { sends++; return saved(); } });
  for (const draft of [{ ...input, outbound: false }, { ...input, earliestLeave: "29:00" }, { ...input, startPoint: " " }])
    assert.deepEqual(await s.submit(draft, 0), { kind: "refused", family: "invalid_request" });
  const noToken = source({ csrf: async () => null, fetcher: async () => { sends++; return saved(); } });
  assert.deepEqual(await noToken.submit(input, 0), { kind: "refused", family: "csrf_unavailable" }); assert.equal(sends, 0);
});

test("absent or unconfirmed per-leg declarations cannot silently create empty spare seats", async () => {
  let sends = 0, keys = 0;
  const s = source({ newCommandId: () => { keys++; return id(4); }, fetcher: async () => { sends++; return saved(); } });
  for (const rideAlongs of [undefined, {}, { outbound: { confirmed: false, personIds: [] } }])
    assert.deepEqual(await s.submit({ ...input, rideAlongs } as OfferInput, 0), { kind: "refused", family: "missing_fact" });
  assert.deepEqual(await s.submit({ ...both, rideAlongs: input.rideAlongs }, 0), { kind: "refused", family: "missing_fact" });
  assert.equal(sends, 0); assert.equal(keys, 0);
});
test("per-leg named and explicitly empty declarations survive same-key uncertain retries", async () => {
  const bodies: string[] = [];
  const named: OfferInput = { ...both, rideAlongs: { outbound: { confirmed: true, personIds: [id(8)] }, return: { confirmed: true, personIds: [] } } };
  const s = source({ fetcher: async (_url, options) => { bodies.push(String(options?.body)); if (bodies.length === 1) throw Error("possible commit"); return saved(); } });
  assert.deepEqual(await s.submit(named, 0), { kind: "uncertain" });
  assert.deepEqual(await s.submit(both, 0), { kind: "refused", family: "resolve_previous_offer" });
  assert.equal((await s.submit(named, 0)).kind, "saved"); assert.equal(bodies[0], bodies[1]);
  assert.deepEqual(JSON.parse(bodies[0]!).payload.ride_alongs, { outbound: { confirmed: true, person_ids: [id(8)] }, return: { confirmed: true, person_ids: [] } });
  assert.doesNotMatch(bodies[0]!, /riderSeats|restraintPositions|driverAuthority/);
});
test("caller mutation during CSRF cannot replace the captured per-leg people", async () => {
  const draft = structuredClone(input); const people = [id(8)]; draft.rideAlongs.outbound = { confirmed: true, personIds: people };
  let body = "";
  const s = source({ csrf: async () => { people.splice(0, 1, id(9)); return "csrf"; },
    fetcher: async (_url, options) => { body = String(options?.body); return saved(); } });
  assert.equal((await s.submit(draft, 0)).kind, "saved");
  assert.deepEqual(JSON.parse(body).payload.ride_alongs.outbound.person_ids, [id(8)]);
});
const heldWindow = { from: "2026-10-18T13:00:00Z", to: "2026-10-18T14:00:00Z" };
const overlapWindow = { from: "2026-10-18T13:30:00Z", to: "2026-10-18T15:00:00Z" };
const adjacentWindow = { from: "2026-10-18T14:00:00Z", to: "2026-10-18T15:00:00Z" };
test("an overlapping held driver or vehicle commitment is refused before fetch", async () => {
  let sends = 0;
  const held = { driverId: id(7), vehicleId: id(9), direction: "return" as const, commitmentWindow: heldWindow };
  const driverHit = source({ driverId: id(7), heldCommitments: [held], fetcher: async () => { sends++; return saved(); } });
  const refused = await driverHit.submit({ ...input, vehicleId: id(2), commitmentWindow: overlapWindow }, 0);
  assert.deepEqual(refused, { kind: "refused", family: "capacity_unavailable" });
  const vehicleHit = source({ driverId: id(8), heldCommitments: [{ ...held, vehicleId: id(2) }], fetcher: async () => { sends++; return saved(); } });
  assert.deepEqual(await vehicleHit.submit({ ...input, commitmentWindow: overlapWindow }, 0), { kind: "refused", family: "capacity_unavailable" });
  assert.equal(sends, 0);
  assert.equal(JSON.stringify(refused).includes(id(7)), false);
});
test("a missing window is not invented and a shared endpoint is not an overlap", async () => {
  let sends = 0;
  const held = [{ driverId: id(7), vehicleId: id(2), direction: "outbound" as const, commitmentWindow: heldWindow }];
  const missing = source({ driverId: id(7), heldCommitments: held, fetcher: async () => { sends++; return saved(); } });
  assert.equal((await missing.submit(input, 0)).kind, "saved");
  const blankHeld = source({ driverId: id(7), heldCommitments: [{ ...held[0]!, commitmentWindow: null }],
    fetcher: async () => { sends++; return saved(); } });
  assert.equal((await blankHeld.submit({ ...input, commitmentWindow: overlapWindow }, 0)).kind, "saved");
  let body = "";
  const adjacent = source({ driverId: id(7), heldCommitments: held, fetcher: async (_url, options) => {
    sends++; body = String(options?.body); return saved();
  } });
  assert.equal((await adjacent.submit({ ...input, commitmentWindow: adjacentWindow }, 0)).kind, "saved");
  assert.doesNotMatch(body, /restraint|riderSeats|commitmentWindow|2026-10-18T14:00:00Z/);
  assert.equal(sends, 3);
});
test("unoffered-leg declarations, invalid and duplicate identities are refused before dispatch", async () => {
  let sends = 0; const s = source({ fetcher: async () => { sends++; return saved(); } });
  for (const rideAlongs of [both.rideAlongs, { outbound: { confirmed: true, personIds: ["typed-private-name"] } }, { outbound: { confirmed: true, personIds: [id(8), id(8)] } }])
    assert.deepEqual(await s.submit({ ...input, rideAlongs } as OfferInput, 0), { kind: "refused", family: "invalid_request" });
  assert.equal(sends, 0);
});

test("a revised-event response resolves only the matching uncertain command and never reports saved", async () => {
  let attempts=0;
  const s=source({fetcher:async()=>{
    attempts++;
    if(attempts===1)throw new Error("first response lost");
    return Response.json({family:"event_revised",commandId:attempts===2?id(8):id(4)},{status:409});
  }});
  assert.deepEqual(await s.submit(input,0),{kind:"uncertain"});
  assert.deepEqual(await s.submit(input,0),{kind:"uncertain"});
  assert.equal(s.hasUncertainIntent(),true);
  assert.deepEqual(await s.submit(input,0),{kind:"refused",family:"event_revised"});
  assert.equal(s.hasUncertainIntent(),false);
});

test("an uncorrelated first event revision reply retains the exact command for retry", async () => {
  for (const [status, commandId] of [[409, id(8)], [409, undefined], [200, id(4)]] as const) {
    const bodies: string[] = [];
    const transport = source({ fetcher: async (_url, init) => {
      bodies.push(String(init?.body));
      return bodies.length === 1
        ? Response.json({ family: "event_revised", commandId }, { status })
        : Response.json({ family: "event_revised", commandId: id(4) }, { status: 409 });
    } });
    assert.deepEqual(await transport.submit(input, 0), { kind: "uncertain" });
    assert.equal(transport.hasUncertainIntent(), true);
    assert.deepEqual(await transport.submit(input, 0), { kind: "refused", family: "event_revised" });
    assert.equal(bodies.length, 2);
    assert.equal(JSON.parse(bodies[0]!).command_id, id(4));
    assert.equal(bodies[1], bodies[0]);
    assert.equal(transport.hasUncertainIntent(), false);
  }
});
