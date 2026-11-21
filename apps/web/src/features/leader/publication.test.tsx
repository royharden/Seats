/** Construction controls: scripted HTTP + React server render, no browser/SQL acceptance. */
import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createLeaderPublicationClient, type LeaderPublicationClient, type LeaderCurrent, type PreparedPublication, type LeaderResponse } from "./publication-client.ts";
import { createLeaderPublicationController } from "./publication-controller.ts";
import { LeaderPublicationView } from "./publication-board.tsx";
import { signIn,signOut } from "../../shell/session.ts";

const id = "10000000-0000-4000-8000-000000000001";
const prepared: PreparedPublication = { proposalId: id, mode: "weekly_automatic", expected: { tenant: "8", input: "4", progress: "0", occurrence: "1", plan: "1", policy: "v2", config: "cfg1" }, coveredLegs: 1, unmetLegs: 1 };
const current: LeaderCurrent = { tenantVersion: "8", publication: { kind: "published", inputVersion: "4", planRevision: "1", planId: id,
  legs: [{ requestId: id, direction: "outbound", driverPersonId: id, routeId: id, assignmentId: id, planRevision: "1", ackStatus: "not_acknowledged" }],
  unmet: [{ legId: `${id}:return`, reason: "insufficient_capacity", owner: "leader" }] } };
function fixture() {
  let reads = 0, writes = 0;
  const client: LeaderPublicationClient = { async current() { reads++; return { status: 200, body: structuredClone(current) }; },
    async prepare(version) { assert.equal(version, "8"); return { status: 200, body: structuredClone(prepared) }; },
    async publish(value, commandId) { writes++; assert.deepEqual(value, prepared); assert.equal(commandId, id); return { status: 200, body: { family: "committed", planId: id } }; } };
  const c = createLeaderPublicationController(client, () => {}, () => id);
  return { c, client, get reads() { return reads; }, get writes() { return writes; } };
}
const html = (c: ReturnType<typeof createLeaderPublicationController>) => renderToStaticMarkup(createElement(LeaderPublicationView, { state: c.state, refresh() {}, prepare() {}, publish() {} }));
test("leader sees independent outbound, unmet return and acknowledgement; save never claims delivered", async () => {
  const f = fixture(); await f.c.refresh();
  assert.match(html(f.c), /Outbound.*Assigned.*not acknowledged/); assert.match(html(f.c), /Return.*With leaders/);
  assert.doesNotMatch(html(f.c), /insufficient_capacity|10000000/);
  await f.c.prepare(); assert.match(html(f.c), /1 legs covered; 1 legs with leaders/);
  await f.c.publish(); assert.equal(f.writes, 1); assert.match(f.c.state.message, /Text delivery is not confirmed/);
  assert.equal(f.c.state.current, undefined); assert.equal(f.c.state.prepared, undefined);
});
test("uncertain commit or lost response is never automatically retried or cleared by read", async () => {
  for (const kind of ["lost", "503"] as const) {
    const f = fixture(); let writes = 0;
    f.client.publish = async () => { writes++; if (kind === "lost") throw Error("network lost"); return { status: 503, body: { family: "transaction_uncertain" } }; };
    await f.c.refresh(); await f.c.prepare(); await f.c.publish();
    assert.equal(f.c.state.phase, "uncertain"); await f.c.publish(); await f.c.prepare();
    await f.c.refresh(); await f.c.prepare(); await f.c.publish(); assert.equal(writes, 1); assert.equal(f.c.state.phase, "uncertain");
    assert.match(html(f.c), /uncertain command still needs reconciliation/);
  }
});
test("revocation, network error and malformed current state erase private data and preview", async () => {
  for (const response of [{ status: 403, body: { family: "forbidden" } }, { status: 503, body: null }, { status: 200, body: { ...current, tenantVersion: "garbage" } }]) {
    const f = fixture(); await f.c.refresh(); f.client.current = async () => response;
    await f.c.refresh(); assert.equal(f.c.state.current, undefined); assert.equal(f.c.state.prepared, undefined);
    assert.doesNotMatch(html(f.c), /Assignment 1|Return —/);
  }
});
test("clear aborts pending authorization and discards a late response", async () => {
  const f = fixture(); let finish!: (r: LeaderResponse) => void; let signal!: AbortSignal;
  f.client.current = s => { signal = s!; return new Promise(resolve => { finish = resolve; }); };
  const pending = f.c.refresh(); f.c.clear(); assert.equal(signal.aborted, true);
  finish({ status: 200, body: current }); await pending; assert.equal(f.c.state.current, undefined); assert.equal(f.c.state.phase, "denied");
});
test("duplicate click cannot submit a second command; revision conflict requires reload", async () => {
  const f = fixture(); await f.c.refresh(); await f.c.prepare(); let finish!: (r: LeaderResponse) => void; let writes = 0;
  f.client.publish = () => { writes++; return new Promise(resolve => { finish = resolve; }); };
  const pending = f.c.publish(); await f.c.publish(); assert.equal(writes, 1);
  finish({ status: 409, body: { family: "version_conflict" } }); await pending;
  assert.equal(f.c.state.prepared, undefined); await f.c.publish(); assert.equal(writes, 1);
});
test("HTTP sends same-origin no-store CSRF/envelope once and aborts between CSRF and mutation", async () => {
  signIn(id);
  const calls: { path: string; init: RequestInit }[] = []; const abort = new AbortController();
  let abortInCsrf = false;
  const client = createLeaderPublicationClient(id, id, async (input, init) => {
    calls.push({ path: String(input), init: init! });
    if (String(input) === "/v1/auth/csrf") { if (abortInCsrf) abort.abort(); return new Response(JSON.stringify({ csrfToken: "synthetic" })); }
    return new Response(JSON.stringify({ family: "committed", planId: id }));
  });
  await client.publish(prepared, id);
  assert.equal(calls.length, 2); assert.equal(calls[1]!.init.credentials, "same-origin"); assert.equal(calls[1]!.init.cache, "no-store");
  assert.equal((calls[1]!.init.headers as Record<string, string>)["x-seats-csrf"], "synthetic");
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { command_id: id, expected_version: 8, tenant_context: id, payload: { mode: "weekly_automatic", proposalId: id, expected: prepared.expected } });
  abortInCsrf = true; await assert.rejects(client.publish(prepared, id, abort.signal)); assert.equal(calls.length, 3);
  signOut();
});
test("same-ward new session during CSRF cannot submit using the new cookie or render old response",async()=>{
  for(const nextWard of [id,"10000000-0000-4000-8000-000000000099"]){signIn(id);let calls=0;
    const client=createLeaderPublicationClient(id,id,async()=>{calls++;signIn(nextWard);return new Response(JSON.stringify({csrfToken:"new-session"}));});
    const response=await client.publish(prepared,id);assert.equal(response.status,0);assert.equal(calls,1);signOut();
  }
});
test("private read from old session is discarded after same-ward session replacement",async()=>{
  signIn(id);
  const client=createLeaderPublicationClient(id,id,async()=>{signIn(id);return Response.json(current);});
  const response=await client.current();assert.equal(response.status,0);assert.deepEqual(response.body,{family:"stale_session"});signOut();
});
