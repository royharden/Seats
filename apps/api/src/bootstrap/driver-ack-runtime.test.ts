import assert from "node:assert/strict";
import test from "node:test";
import { ackFixture, ids } from "./driver-ack-runtime.fixture.ts";
import { createDriverAckSource } from "../../../web/src/features/driver/ack-source.ts";

for (const direction of ["outbound", "return"] as const) test(`actual ${direction} read never acknowledges; explicit original driver command does once`, async t => {
  const f = ackFixture(direction); t.after(() => f.app.close());
  const first = await f.get(); assert.equal(first.statusCode, 200, first.body); assert.equal(first.json().acknowledged, false);
  assert.equal(first.json().context.tenantVersion, 19); assert.equal(f.inserts(), 0); assert.equal(f.version(), 19);
  const post = await f.post(); assert.equal(post.statusCode, 201, post.body); assert.equal(post.json().direction, direction);
  assert.equal(f.inserts(), 1); assert.equal(f.version(), 20); assert.equal(f.state.commandRollbacks, 0);
  const read = await f.get(); assert.equal(read.statusCode, 200, read.body); assert.equal(read.json().acknowledged, true);
  assert.equal(read.json().context.tenantVersion, 20); assert.equal(read.headers["cache-control"], "no-store");
  assert.ok(!read.body.includes("synthetic-original") && !read.body.includes(ids.actor));
});
test("ack exact replay retains original expected tenant version and timestamp; changed envelope conflicts", async t => {
  const f = ackFixture(); t.after(() => f.app.close()); const original = await f.post(); assert.equal(original.statusCode, 201, original.body);
  const retry = await f.post(); assert.equal(retry.statusCode, 200, retry.body); assert.equal(retry.json().replay, true);
  assert.equal(retry.json().acknowledgedAt, original.json().acknowledgedAt); assert.equal(f.inserts(), 1); assert.equal(f.version(), 20);
  const changed = f.body(); changed.expected_version = 20;
  const conflict = await f.post(changed); assert.equal(conflict.statusCode, 409, conflict.body); assert.equal(conflict.json().family, "idempotency_conflict");
});
test("new explicit command for already acknowledged route preserves original observation", async t => {
  const f = ackFixture(); t.after(() => f.app.close()); const first = await f.post(); assert.equal(first.statusCode, 201, first.body);
  const other = f.body(); other.command_id = ids.otherRequest; other.expected_version = 20;
  const second = await f.post(other); assert.equal(second.statusCode, 200, second.body); assert.equal(second.json().alreadyAcknowledged, true);
  assert.equal(second.json().acknowledgedAt, first.json().acknowledgedAt); assert.equal(f.inserts(), 1);
});
for (const problem of ["anonymous", "bearer", "csrf", "origin", "host", "ward-header", "foreign-tenant", "foreign-occurrence", "foreign-assignment", "wrong-direction", "wrong-driver", "inactive", "stale-tenant", "stale-plan", "stale-input"] as const)
test(`actual ack authority/version refuses ${problem}`, async t => {
  const f = ackFixture(); t.after(() => f.app.close());
  const baseline = await f.get(); assert.equal(baseline.statusCode, 200, baseline.body);
  f.calls.length = 0;
  const body = f.body(), extra: Record<string, string> = {}; let url = f.url;
  if (problem === "anonymous") f.state.anonymous = true;
  if (problem === "bearer") { extra.cookie = ""; extra.authorization = "Bearer synthetic-original"; }
  if (problem === "csrf") extra["x-seats-csrf"] = "wrong";
  if (problem === "origin") extra.origin = "https://other.test";
  if (problem === "host") extra.host = "other.test";
  if (problem === "ward-header") extra["x-seats-ward"] = ids.otherRequest;
  if (problem === "foreign-tenant") { body.tenant_context = ids.otherRequest; extra["x-seats-ward"] = ids.otherRequest; }
  if (problem === "foreign-occurrence") url = url.replace(ids.occurrence, ids.otherRequest);
  if (problem === "foreign-assignment") url = url.replace(ids.assignment, ids.otherAssignment);
  if (problem === "wrong-direction") body.payload.direction = "return";
  if (problem === "wrong-driver") f.base.state.actor = ids.otherRequest;
  if (problem === "inactive") f.state.active = false;
  if (problem === "stale-tenant") body.expected_version--;
  if (problem === "stale-plan") body.payload.plan_revision++;
  if (problem === "stale-input") body.payload.input_version++;
  const response = await f.post(body, extra, url); assert.ok([401, 403, 409].includes(response.statusCode), response.body);
  const storeBoundary = ["foreign-assignment", "wrong-direction", "wrong-driver", "inactive", "stale-tenant", "stale-plan", "stale-input"].includes(problem);
  assert.equal(f.calls.some(c => c.sql.includes("/* driver-ack:source */")), storeBoundary,
    `${problem} must reach its intended root or ACK source boundary`);
  assert.equal(f.inserts(), 0); assert.equal(f.version(), 19); assert.equal(Object.keys(f.receipts()).length, 0);
});
for (const change of ["token", "phone", "session", "expiry", "assignment", "actor"] as const) test(`ack rolls back if ${change} changes after receipt write`, async t => {
  const f = ackFixture(); t.after(() => f.app.close());
  const baseline = await f.get(); assert.equal(baseline.statusCode, 200, baseline.body);
  f.calls.length = 0; let reached = false;
  f.hook(sql => { if (!sql.includes("driver-ack:receipt-write")) return;
    reached = true;
    if (change === "token") f.base.state.sessionToken = "rotated";
    if (change === "phone") f.base.state.verifiedPhone = false;
    if (change === "session") f.base.state.sourceCurrent = false;
    if (change === "expiry") f.state.now = f.state.expires;
    if (change === "assignment") f.state.active = false;
    if (change === "actor") f.base.state.actor = ids.otherRequest;
  });
  const response = await f.post(); assert.ok([401, 403, 503].includes(response.statusCode), response.body);
  assert.equal(reached, true, "must mutate after the receipt write is entered");
  assert.ok(f.calls.some(c => c.sql.includes("/* driver-ack:insert */")), "must enter write path before mutation");
  assert.equal(f.state.commandRollbacks, 1, "late refusal must roll back the attempted command");
  assert.equal(f.state.commandCommits, 1, "only the baseline read committed"); assert.equal(f.inserts(), 0); assert.equal(f.version(), 19); assert.equal(Object.keys(f.receipts()).length, 0);
});
for (const tag of ["driver-ack:insert", "driver-ack:advance", "driver-ack:receipt-write"]) test(`ack storage failure ${tag} never leaks committed success`, async t => {
  const f = ackFixture(); t.after(() => f.app.close());
  const baseline = await f.get(); assert.equal(baseline.statusCode, 200, baseline.body);
  f.calls.length = 0; f.state.failTag = tag;
  const response = await f.post(); assert.equal(response.statusCode, 503, response.body); assert.equal(f.inserts(), 0); assert.equal(f.version(), 19);
  assert.ok(f.calls.some(c => c.sql.includes(`/* ${tag} */`)), `must reach the named ${tag} fault`);
  assert.equal(f.state.commandRollbacks, 1); assert.equal(Object.keys(f.receipts()).length, 0);
});
test("browser source and genuine API reconcile lost COMMIT with same original command only", async t => {
  const f = ackFixture(); t.after(() => f.app.close()); let commands = 0;
  const source = createDriverAckSource({ currentWard: () => ids.tenant, currentSessionGeneration: () => "one", lifecycleSignal: new AbortController().signal,
    csrf: async () => f.headers["x-seats-csrf"], newCommandId: () => { commands++; return ids.command; },
    fetcher: async (url, init) => { const result = await f.app.inject({ method: init?.method === "POST" ? "POST" : "GET", url: String(url),
      headers: { ...f.headers, ...Object.fromEntries(new Headers(init?.headers).entries()) }, ...(init?.body ? { payload: String(init.body) } : {}) });
      return new Response(result.body, { status: result.statusCode, headers: { "content-type": "application/json" } }); } });
  const selected = { occurrenceId: ids.occurrence, assignmentId: ids.assignment, direction: "outbound" as const };
  const read = await source.load(selected); assert.equal(read.kind, "ready"); if (read.kind !== "ready") return;
  f.state.lostCommit = true; assert.equal((await source.acknowledge(read.view)).kind, "uncertain");
  assert.equal(f.inserts(), 1); f.state.lostCommit = false;
  assert.deepEqual(await source.retry(), { kind: "acknowledged", replay: true, alreadyAcknowledged: false }); assert.equal(f.inserts(), 1); assert.equal(commands, 1);
});
test("ack commands do not write progress, service-completion, message or attendance effects", async t => {
  const f = ackFixture(); t.after(() => f.app.close()); assert.equal((await f.post()).statusCode, 201);
  assert.ok(!f.calls.some(c => /INSERT INTO (driver_progress_observation|domain_outbox)|UPDATE\s+(request_leg|dispatch_assignment_leg)|attendance/i.test(c.sql)));
});
test("ACK receipt replay whitelists result fields and uses no UPDATE-dependent route row lock", async t => {
  const f = ackFixture(); t.after(() => f.app.close()); assert.equal((await f.post()).statusCode, 201);
  Object.assign(f.receipts()[ids.command]!.result, { phone: "private", otherHousehold: "private" });
  const replay = await f.post(); assert.equal(replay.statusCode, 200, replay.body); assert.equal(replay.json().replay, true);
  assert.ok(!replay.body.includes("private") && !replay.body.includes("phone"));
  const routeRead = f.calls.find(c => c.sql.includes("driver-ack:route-check")); assert.ok(routeRead);
  assert.doesNotMatch(routeRead.sql, /FOR\s+(SHARE|UPDATE)/i);
});

for (const fault of ["missing-start", "missing-factor", "malformed", "session", "user", "tenant", "principal"] as const)
test(`ACK refuses ${fault} member-session classification before store work`, async t => {
  // what_bug_this_catches: fixture positives must not become a blanket classification/auth bypass.
  const f = ackFixture(); t.after(() => f.app.close());
  const baseline = await f.get(); assert.equal(baseline.statusCode, 200, baseline.body);
  assert.ok(f.calls.some(c => c.sql.includes("/* driver-ack:source */")));
  f.calls.length = 0; f.state.memberFactorFault = fault;
  const response = await f.post(); assert.equal(response.statusCode, 403, response.body);
  assert.ok(f.calls.some(c => c.sql.includes("/* member-session:source-start */")));
  const factors = f.calls.filter(c => c.sql.includes("FROM public.seats_read_member_session_factor($1::uuid,$2::uuid,$3::uuid)"));
  assert.equal(factors.length, fault === "missing-start" ? 0 : 1);
  if (factors.length) assert.deepEqual(factors[0]!.args, [ids.session, ids.actor, ids.tenant]);
  assert.equal(f.calls.some(c => c.sql.includes("/* driver-ack:source */")), false);
  assert.equal(f.inserts(), 0); assert.equal(f.version(), 19); assert.equal(Object.keys(f.receipts()).length, 0);
  assert.equal(f.state.commandCommits, 1, "only the successful baseline read committed");
  assert.equal(f.state.commandRollbacks, 1);
});
