/** Real buildApp/session/current-purpose/store/confirmed transaction composition.
 * Only external SDK/PG wire/storage are scripted. No real PG/browser/journey proof. */
import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "./routes.ts";
import { ackFixture, ids } from "./driver-ack-runtime.fixture.ts";

async function mounted(direction: "outbound" | "return" = "outbound") {
  const f = ackFixture(direction);
  await f.app.close();
  const app = await buildApp(f.serverOptions);
  await app.ready();
  const get = (extra: Record<string, string> = {}, target = `${f.url}?direction=${direction}`) =>
    app.inject({ url: target, headers: { ...f.headers, ...extra } });
  const post = (body = f.body(), extra: Record<string, string> = {}, target = f.url) =>
    app.inject({ method: "POST", url: target, headers: { ...f.headers, ...extra }, payload: body });
  return { ...f, app, get, post };
}

test("buildApp registers both ACK methods once and preserves existing route mounts", async t => {
  // what_bug_this_catches: standalone ACK plugin tests pass while the actual app returns 404.
  const f = await mounted(); t.after(() => f.app.close());
  for (const method of ["GET", "POST"] as const)
    assert.equal(f.app.hasRoute({ method, url: "/v1/dispatch/occurrences/:occurrenceId/assignments/:assignmentId/ack" }), true);
  for (const url of ["/v1/health", "/v1/dispatch/occurrences/:occurrenceId", "/v1/dispatch/occurrences/:occurrenceId/driver-plan"])
    assert.equal(f.app.hasRoute({ method: "GET", url }), true);
  assert.equal((await f.app.inject({ url: "/v1/health" })).statusCode, 200);
  // This mount does not activate the separate, unresolved publication-write composition.
  assert.equal(f.app.hasRoute({ method: "POST", url: "/v1/dispatch/occurrences/:occurrenceId/publish" }), false);
  assert.equal((await f.app.inject({ method: "POST", url: "/v1/auth/verify", payload: {} })).statusCode, 403);
});

for (const direction of ["outbound", "return"] as const) test(`mounted ${direction} read is passive; original driver POST acknowledges once`, async t => {
  // what_bug_this_catches: mounting with the SDK instead of app.seatsAuth, another pool, or a read that writes an ACK.
  const f = await mounted(direction); t.after(() => f.app.close());
  const read = await f.get(); assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().acknowledged, false); assert.equal(f.inserts(), 0); assert.equal(f.version(), 19);
  const first = await f.post(); assert.equal(first.statusCode, 201, first.body);
  assert.equal(first.json().direction, direction); assert.equal(f.inserts(), 1); assert.equal(f.version(), 20);
  const replay = await f.post(); assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().replay, true); assert.equal(replay.json().acknowledgedAt, first.json().acknowledgedAt);
  assert.equal(f.inserts(), 1); assert.equal(f.version(), 20);
  const current = await f.get(); assert.equal(current.statusCode, 200, current.body);
  assert.equal(current.json().acknowledged, true); assert.equal(current.headers["cache-control"], "no-store");
  assert.ok(!current.body.includes("synthetic-original") && !current.body.includes(ids.actor));
  assert.ok(f.calls.some(c => c.sql.includes("session:current")));
  assert.ok(f.calls.some(c => c.sql.includes("driver-ack:source") && c.args[4] === ids.actor));
  assert.ok(!f.calls.some(c => /INSERT INTO (driver_progress_observation|domain_outbox)|UPDATE\s+(request_leg|dispatch_assignment_leg)|attendance/i.test(c.sql)));
});

for (const problem of ["anonymous", "csrf", "origin", "foreign-tenant", "foreign-assignment", "withdrawn", "stale-plan"] as const)
test(`mounted root and command boundaries refuse ${problem} without effects`, async t => {
  // what_bug_this_catches: a mount bypasses root CSRF/current identity, tenant selection or the existing ACK currentness store.
  const f = await mounted(); t.after(() => f.app.close());
  const baseline = await f.get(); assert.equal(baseline.statusCode, 200, baseline.body);
  f.calls.length = 0;
  const body = f.body(), headers: Record<string, string> = {}; let url = f.url;
  if (problem === "anonymous") f.state.anonymous = true;
  if (problem === "csrf") headers["x-seats-csrf"] = "wrong";
  if (problem === "origin") headers.origin = "https://foreign.test";
  if (problem === "foreign-tenant") { body.tenant_context = ids.otherRequest; headers["x-seats-ward"] = ids.otherRequest; }
  if (problem === "foreign-assignment") url = url.replace(ids.assignment, ids.otherAssignment);
  if (problem === "withdrawn") { f.state.legState = "cancelled"; f.state.currentPeople = []; }
  if (problem === "stale-plan") body.payload.plan_revision++;
  const result = await f.post(body, headers, url);
  assert.ok([401, 403, 409].includes(result.statusCode), result.body);
  assert.equal(f.calls.some(c => c.sql.includes("/* driver-ack:source */")),
    ["foreign-assignment", "withdrawn", "stale-plan"].includes(problem), `${problem} must reach its intended boundary`);
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal(f.inserts(), 0); assert.equal(f.version(), 19); assert.equal(Object.keys(f.receipts()).length, 0);
});

test("mounted receipt conflict and lost COMMIT preserve the original command outcome", async t => {
  // what_bug_this_catches: composition turns uncertain commit into success or a changed replay into a replacement command.
  const f = await mounted(); t.after(() => f.app.close());
  f.state.lostCommit = true;
  const unknown = await f.post(); assert.equal(unknown.statusCode, 503, unknown.body);
  assert.equal(f.inserts(), 1); assert.equal(f.version(), 20); assert.ok(f.state.discarded > 0);
  f.state.lostCommit = false;
  const replay = await f.post(); assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().replay, true); assert.equal(f.inserts(), 1);
  const changed = f.body(); changed.expected_version = 20;
  const conflict = await f.post(changed); assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal(conflict.json().family, "idempotency_conflict"); assert.equal(f.inserts(), 1);
});

test("mounted success waits for COMMIT confirmation", { timeout: 10_000 }, async t => {
  // what_bug_this_catches: root composition exposes a successful command before its transaction owner's confirmation.
  const f = await mounted(); t.after(() => f.app.close());
  let release!: () => void, entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const atCommit = new Promise<void>(resolve => { entered = resolve; });
  f.hook(async sql => { if (sql === "COMMIT" && f.state.commandCommits > 0) { entered(); await held; } });
  let settled = false;
  // Observe both settlements immediately, so early refusal/rejection cannot
  // leave an unhandled request or an unresolvable COMMIT-entry wait.
  const request = new AbortController();
  const pending = f.app.inject({ method: "POST", url: f.url, headers: f.headers, payload: f.body(), signal: request.signal }).then(
    response => { settled = true; return { kind: "response" as const, response }; },
    error => { settled = true; return { kind: "error" as const, error }; },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort!: () => void;
  const stopped = new Promise<{ kind: "aborted" | "timeout" }>(resolve => {
    onAbort = () => { resolve({ kind: "aborted" }); request.abort(); };
    t.signal.addEventListener("abort", onAbort, { once: true });
    if (t.signal.aborted) onAbort();
    timer = setTimeout(() => { resolve({ kind: "timeout" }); request.abort(); }, 2_000);
  });
  try {
    const entry = await Promise.race([atCommit.then(() => ({ kind: "commit" as const })), pending, stopped]);
    const detail = entry.kind === "response" ? `early HTTP ${entry.response.statusCode}: ${entry.response.body}`
      : entry.kind === "error" ? `early rejection: ${String(entry.error)}` : entry.kind;
    assert.equal(entry.kind, "commit", `COMMIT entry required; ${detail}`);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, "HTTP must remain pending while COMMIT is held");
  } finally {
    release(); // Release our only request hold before draining even on timeout/abort.
    clearTimeout(timer); t.signal.removeEventListener("abort", onAbort);
    await pending;
  }
  const outcome = await pending;
  if (outcome.kind === "error") throw outcome.error;
  assert.equal(outcome.response.statusCode, 201, outcome.response.body);
  assert.equal(f.inserts(), 1); assert.equal(f.version(), 20);
});
