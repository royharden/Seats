/** Pure controller + actual client, injected fetch only: no HTTP/browser/SQL effects. */
import test from "node:test";
import assert from "node:assert/strict";
import { createLeaderPublicationController } from "./publication-controller.ts";
import { createLeaderPublicationClient, type LeaderPublicationClient, type LeaderCurrent, type LeaderResponse, type PreparedPublication } from "./publication-client.ts";
import { signIn, signOut } from "../../shell/session.ts";

const id = "10000000-0000-4000-8000-000000000001";
const prepared: PreparedPublication = { proposalId: id, mode: "weekly_automatic", expected: { tenant: "8", input: "4", progress: "0", occurrence: "1", plan: "1", policy: "v2", config: "cfg1" }, coveredLegs: 1, unmetLegs: 1 };
const current: LeaderCurrent = { tenantVersion: "8", publication: { kind: "published", inputVersion: "4", planRevision: "1", planId: id,
  legs: [{ requestId: id, direction: "outbound", driverPersonId: id, routeId: id, assignmentId: id, planRevision: "1", ackStatus: "not_acknowledged" }],
  unmet: [{ legId: `${id}:return`, reason: "insufficient_capacity", owner: "leader" }] } };
const success: LeaderResponse = { status: 200, body: { family: "committed", planId: id } };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture() {
  const commands: string[] = [];
  const emissions: unknown[] = [];
  let ids = 0, prepares = 0;
  const client: LeaderPublicationClient = {
    async current() { return { status: 200, body: structuredClone(current) }; },
    async prepare() { prepares++; return { status: 200, body: structuredClone(prepared) }; },
    async publish(_value, command) { commands.push(command); return success; },
  };
  const controller = createLeaderPublicationController(client, state => emissions.push(state), () => `command-${++ids}`);
  return { controller, client, commands, emissions, get ids() { return ids; }, get prepares() { return prepares; } };
}
async function ready(c: ReturnType<typeof createLeaderPublicationController>) { await c.refresh(); await c.prepare(); }
async function remainsLocked(c: ReturnType<typeof createLeaderPublicationController>) {
  await c.publish(); await c.prepare(); await c.refresh(); await c.prepare(); await c.publish();
  assert.equal(c.state.phase, "uncertain");
  assert.equal(c.state.prepared, undefined);
  assert.match(c.state.message, /uncertain|reconcil/i);
}

// Regression: real client converts invalid JSON to null; a possibly committed command must not be replaced.
for (const [label, makeResponse] of [
  ["invalid JSON", () => new Response("{broken", { status: 200 })],
  ["null", () => Response.json(null)],
  ["empty object", () => Response.json({})],
  ["array", () => Response.json([{ family: "committed", planId: id }])],
  ["unknown family", () => Response.json({ family: "new_result", planId: id })],
  ["missing plan id", () => Response.json({ family: "committed" })],
  ["empty plan id", () => Response.json({ family: "already_applied", planId: "" })],
  ["whitespace plan id", () => Response.json({ family: "committed", planId: "   " })],
  ["202 pending", () => Response.json({ family: "committed", planId: id }, { status: 202 })],
  ["204 empty", () => new Response(null, { status: 204 })],
  ["200 refusal-shaped body", () => Response.json({ family: "version_conflict" })],
] as const) {
  test(`actual client retains ${label} publish uncertainty across reads`, async () => {
    signIn(id);
    const commands: unknown[] = [];
    let ids = 0;
    const client = createLeaderPublicationClient(id, id, async (input, init) => {
      const path = String(input);
      if (path === "/v1/auth/csrf") return Response.json({ csrfToken: "synthetic" });
      if (path.endsWith("/prepare")) return Response.json(prepared);
      if (path.endsWith("/publish")) { commands.push(JSON.parse(String(init!.body))); return makeResponse(); }
      return Response.json(current);
    });
    const c = createLeaderPublicationController(client, () => {}, () => `publish-${++ids}`);
    try {
      await ready(c); await c.publish();
      assert.equal(c.state.phase, "uncertain");
      assert.equal(c.state.current, undefined); assert.equal(c.state.prepared, undefined);
      await remainsLocked(c);
      assert.equal(ids, 1); assert.equal(commands.length, 1);
      assert.equal((commands[0] as { command_id: string }).command_id, "publish-1");
    } finally { c.dispose(); signOut(); }
  });
}

for (const family of ["committed", "already_applied"] as const) {
  test(`${family} receipt saves without claiming delivery or driver acknowledgement`, async () => {
    const f = fixture();
    f.client.publish = async (_p, command) => { f.commands.push(command); return { status: 200, body: { family, planId: id } }; };
    await ready(f.controller); await f.controller.publish();
    assert.equal(f.controller.state.phase, "saved");
    assert.match(f.controller.state.message, /Text delivery is not confirmed/);
    assert.doesNotMatch(f.controller.state.message, /driver confirmed|delivered|acknowledged/i);
    assert.equal(f.controller.state.current, undefined); assert.equal(f.controller.state.prepared, undefined);
    await f.controller.publish(); assert.equal(f.commands.length, 1);
    await ready(f.controller); assert.equal(f.controller.state.phase, "prepared");
  });
}

for (const [status, body] of [
  [200, { family: "committed", planId: id }], [200, { family: "already_applied", planId: id }],
  [409, { family: "version_conflict" }], [403, { family: "forbidden" }],
] as const) {
  test(`actual client preserves ${status}/${body.family} receipt and exact command envelope`, async () => {
    signIn(id); const envelopes: unknown[] = [];
    const client = createLeaderPublicationClient(id, id, async (input, init) => {
      if (String(input) === "/v1/auth/csrf") return Response.json({ csrfToken: "synthetic" });
      if (String(input).endsWith("/prepare")) return Response.json(prepared);
      if (String(input).endsWith("/publish")) { envelopes.push(JSON.parse(String(init!.body))); return Response.json(body, { status }); }
      return Response.json(current);
    });
    const c = createLeaderPublicationController(client, () => {}, () => "exact-command");
    try {
      await ready(c); await c.publish();
      assert.equal(c.state.phase, status === 200 ? "saved" : status === 403 ? "denied" : "unavailable");
      assert.deepEqual(envelopes, [{ command_id: "exact-command", expected_version: 8, tenant_context: id,
        payload: { mode: prepared.mode, proposalId: id, expected: prepared.expected } }]);
      await c.publish(); assert.equal(envelopes.length, 1);
      await ready(c); assert.equal(c.state.phase, "prepared");
    } finally { c.dispose(); signOut(); }
  });
}

for (const stage of ["current", "prepare"] as const) {
  test(`failed ${stage} before any publication erases data without creating an uncertain command`, async () => {
    const f = fixture(); await f.controller.refresh();
    const originalCurrent = f.client.current, originalPrepare = f.client.prepare;
    f.client[stage] = async () => { throw Error("read/preview failed"); };
    await f.controller[stage === "current" ? "refresh" : "prepare"]();
    assert.equal(f.controller.state.phase, "unavailable");
    assert.equal(f.controller.state.current, undefined); assert.equal(f.controller.state.prepared, undefined);
    f.client.current = originalCurrent; f.client.prepare = originalPrepare;
    await ready(f.controller); await f.controller.publish();
    assert.equal(f.commands.length, 1); assert.equal(f.controller.state.phase, "saved");
  });
}

// Definitive refusals allow an explicit fresh attempt; an unrecognized error must not fabricate no-commit.
for (const [status, family] of [[409, "version_conflict"], [409, "idempotency_conflict"], [403, "forbidden"], [422, "cutoff_closed"], [422, "pairing_unavailable"], [422, "time_unverified"]] as const) {
  test(`definitive ${status}/${family} requires reload before another command`, async () => {
    const f = fixture();
    f.client.publish = async (_p, command) => { f.commands.push(command); return { status, body: { family } }; };
    await ready(f.controller); await f.controller.publish();
    assert.equal(f.controller.state.phase, status === 403 ? "denied" : "unavailable");
    assert.equal(f.controller.state.current, undefined); assert.equal(f.controller.state.prepared, undefined);
    await f.controller.prepare(); await f.controller.publish(); assert.equal(f.commands.length, 1);
    await ready(f.controller); f.client.publish = async (_p, command) => { f.commands.push(command); return success; };
    await f.controller.publish(); assert.equal(f.commands.length, 2); assert.equal(f.controller.state.phase, "saved");
  });
}
for (const response of [
  { status: 409, body: null }, { status: 403, body: {} }, { status: 408, body: null },
  { status: 0, body: { family: "stale_session" } }, { status: 500, body: { family: "version_conflict" } },
  { status: 503, body: { family: "transaction_uncertain" } }, { status: 503, body: { family: "temporarily_unavailable" } },
]) {
  test(`ambiguous ${response.status}/${JSON.stringify(response.body)} blocks replacement`, async () => {
    const f = fixture(); f.client.publish = async () => { f.commands.push("sent"); return response; };
    await ready(f.controller); await f.controller.publish(); await remainsLocked(f.controller);
    assert.equal(f.commands.length, 1); assert.equal(f.ids, 1);
  });
}

test("lost publication response remains uncertain through denied, malformed and failed refresh", async () => {
  const f = fixture(); f.client.publish = async () => { f.commands.push("sent"); throw Error("lost"); };
  await ready(f.controller); await f.controller.publish();
  for (const result of [{ status: 403, body: { family: "forbidden" } }, { status: 200, body: {} }, null]) {
    f.client.current = async () => { if (result === null) throw Error("read failed"); return result; };
    await f.controller.refresh(); assert.equal(f.controller.state.phase, "uncertain");
    assert.equal(f.controller.state.current, undefined); assert.equal(f.controller.state.prepared, undefined);
    await f.controller.prepare(); await f.controller.publish();
  }
  f.client.current = async () => ({ status: 200, body: current }); await remainsLocked(f.controller);
  assert.equal(f.commands.length, 1);
});

for (const outcome of ["committed", "refused", "rejected"] as const) {
  test(`clear fences late ${outcome} publication without erasing uncertain custody`, async () => {
    const f = fixture(); const later = deferred<LeaderResponse>(); let signal!: AbortSignal;
    f.client.publish = async (_p, command, s) => { f.commands.push(command); signal = s!; return later.promise; };
    await ready(f.controller); const pending = f.controller.publish();
    await f.controller.publish(); await f.controller.prepare(); await f.controller.refresh();
    assert.equal(f.commands.length, 1); assert.equal(f.ids, 1);
    f.controller.clear(); assert.equal(signal.aborted, true);
    assert.equal(f.controller.state.phase, "uncertain");
    assert.equal(f.controller.state.current, undefined); assert.equal(f.controller.state.prepared, undefined);
    await f.controller.refresh();
    if (outcome === "rejected") later.reject(Error("aborted response"));
    else later.resolve(outcome === "committed" ? success : { status: 409, body: { family: "version_conflict" } });
    await pending; await remainsLocked(f.controller);
    assert.equal(f.commands.length, 1);
  });
}

test("dispose erases state and fences late publication and future actions", async () => {
  const f = fixture(); const later = deferred<LeaderResponse>();
  f.client.publish = async (_p, command) => { f.commands.push(command); return later.promise; };
  await ready(f.controller); const pending = f.controller.publish(); f.controller.dispose();
  const count = f.emissions.length;
  later.resolve(success); await pending;
  await f.controller.refresh(); await f.controller.prepare(); await f.controller.publish();
  assert.deepEqual(f.controller.state, { busy: false, phase: "denied", message: "" });
  assert.equal(f.emissions.length, count); assert.equal(f.commands.length, 1);
});

test("clear of a pending read erases private data without creating publication uncertainty", async () => {
  const f = fixture(); const later = deferred<LeaderResponse>(); let signal!: AbortSignal;
  f.client.current = async s => { signal = s!; return later.promise; };
  const pending = f.controller.refresh(); f.controller.clear();
  assert.equal(signal.aborted, true); later.resolve({ status: 200, body: current }); await pending;
  assert.equal(f.controller.state.phase, "denied"); assert.equal(f.controller.state.current, undefined);
  f.client.current = async () => ({ status: 200, body: current }); await ready(f.controller);
  assert.equal(f.controller.state.phase, "prepared");
});

test("reentrant clear during loading notification cannot dispatch a publication", async () => {
  const f = fixture(); let c!: ReturnType<typeof createLeaderPublicationController>;
  c = createLeaderPublicationController(f.client, state => { if (state.message.startsWith("Saving")) c.clear(); });
  await ready(c); await c.publish();
  assert.equal(f.commands.length, 0); assert.equal(c.state.phase, "denied");
});

for (const nextWard of [id, "other-ward", null]) {
  test(`actual client session change during publish erases late data and holds old command (${nextWard})`, async () => {
    signIn(id); const later = deferred<Response>(); let publishCalls = 0;
    const client = createLeaderPublicationClient(id, id, async input => {
      if (String(input) === "/v1/auth/csrf") return Response.json({ csrfToken: "synthetic" });
      if (String(input).endsWith("/prepare")) return Response.json(prepared);
      if (String(input).endsWith("/publish")) { publishCalls++; return later.promise; }
      return Response.json(current);
    });
    const c = createLeaderPublicationController(client, () => {});
    try {
      await ready(c); const pending = c.publish();
      // Allow the client's CSRF read and mutation dispatch to run before session replacement.
      while (publishCalls === 0) await new Promise<void>(resolve => setImmediate(resolve));
      if (nextWard === null) signOut(); else signIn(nextWard);
      c.clear();
      later.resolve(Response.json({ family: "committed", planId: id })); await pending;
      assert.equal(c.state.phase, "uncertain"); assert.equal(c.state.current, undefined); assert.equal(c.state.prepared, undefined);
      signIn(id); await remainsLocked(c); assert.equal(publishCalls, 1);
    } finally { c.dispose(); signOut(); }
  });
}
