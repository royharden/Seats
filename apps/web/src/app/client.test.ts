import assert from "node:assert/strict";
import { test } from "node:test";
import { communityQuestion, createAppClient, validRange } from "./client.ts";
const ward = "10000000-0000-4000-8000-000000000001", other = "10000000-0000-4000-8000-000000000002";
test("calendar and own-request reads call the injected browser fetch without an options receiver", async () => {
  const occurrence = { occurrenceId: ward, label: "Community gathering", kind: "sunday", localDate: "2026-10-18",
    startLocal: "10:00", timezone: "America/New_York", destination: "Community hall", status: "scheduled", revision: 1, inputVersion: "0" };
  const signal = new AbortController().signal;
  const paths: string[] = [];
  // What bug this catches: native Window.fetch rejects an arbitrary object receiver;
  // arrow-function mocks hid options.fetcher(...) failing before any API request.
  const fetcher: typeof fetch = async function (this: unknown, path, init) {
    assert.equal(this, undefined, "fetch must be invoked as a bare function, as supported by the browser");
    assert.equal(init?.signal, signal);
    assert.equal(init?.credentials, "same-origin"); assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("accept"), "application/json");
    assert.equal(new Headers(init?.headers).get("x-seats-ward"), ward);
    paths.push(String(path));
    return Response.json({ value: paths.length === 1 ? [occurrence] : { requestIds: [ward, other], openRequestIds: [ward] } });
  };
  const client = createAppClient({ wardId: ward, generation: () => 1, current: () => true, fetcher });
  assert.deepEqual(await client.occurrences("2026-10-18", "2026-10-18", signal), { kind: "ready", value: [occurrence] });
  assert.deepEqual(await client.ownRequests(ward, signal), { kind: "ready", value: { open: [ward], withdrawn: 1 } });
  assert.deepEqual(paths, ["/v1/demand/occurrences?from=2026-10-18&to=2026-10-18", `/v1/demand/own-requests?occurrenceId=${ward}`]);
});
test("community links are one explicit UUID question; malformed/duplicate links and invalid date ranges refuse", () => {
  assert.equal(communityQuestion(new URL(`https://seats.test/?community=${ward}`)), ward);
  for (const query of ["", "community=leader", `community=${ward}&community=${ward}`]) assert.equal(communityQuestion(new URL(`https://seats.test/?${query}`)), null);
  assert.equal(validRange("2026-02-30", "2026-03-01"), false); assert.equal(validRange("2026-10-16", "2026-10-15"), false);
});
test("missing/malformed own-request endpoint never becomes no existing requests; only actual authorized empty is ready", async () => {
  for (const response of [new Response("", { status: 404 }), Response.json({}), Response.json({ value: { requestIds: ["private diagnostic"] } }),
    // No open list, an open id that is not listed, or a repeated one is not an answer either.
    Response.json({ value: { requestIds: [ward] } }), Response.json({ value: { requestIds: [ward], openRequestIds: [other] } }),
    Response.json({ value: { requestIds: [ward], openRequestIds: [ward, ward] } })]) {
    const client = createAppClient({ wardId: ward, generation: () => 1, current: () => true, fetcher: async () => response });
    assert.deepEqual(await client.ownRequests(ward, new AbortController().signal), { kind: "unavailable" });
  }
  const client = createAppClient({ wardId: ward, generation: () => 1, current: () => true, fetcher: async (path, init) => {
    assert.equal(path, `/v1/demand/own-requests?occurrenceId=${ward}`); assert.equal(init?.credentials, "same-origin");
    assert.equal(init?.cache, "no-store"); assert.equal(new Headers(init?.headers).get("x-seats-ward"), ward);
    return Response.json({ value: { requestIds: [], openRequestIds: [] } });
  } }); assert.deepEqual(await client.ownRequests(ward, new AbortController().signal), { kind: "ready", value: { open: [], withdrawn: 0 } });
});
test("late calendar answer after a session change releases no occurrence data", async () => {
  let generation = 1;
  const client = createAppClient({ wardId: ward, generation: () => generation, current: () => true,
    fetcher: async () => { generation++; return Response.json({ value: [] }); } });
  assert.deepEqual(await client.occurrences("2026-10-15", "2026-10-18", new AbortController().signal), { kind: "denied" });
});
