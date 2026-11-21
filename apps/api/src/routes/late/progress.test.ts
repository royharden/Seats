import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { registerProgressRoutes } from "./progress.ts";
import type { ProgressActions } from "../../bootstrap/progress-runtime.ts";
import { ids } from "../../../../../packages/domain/late/src/postgres.fixture.ts";

// Parsing/HTTP boundary tests only. Stub actions below prove NO authentication;
// genuine-module authority/injection tests live in progress-runtime.test.ts.
const url = `/v1/late/occurrences/${ids.occurrence}/assignments/${ids.assignment}/progress`;
const body = () => ({ command_id: ids.command, expected_version: 19, tenant_context: ids.tenant,
  payload: { direction: "outbound", occurrence_revision: 4, input_version: 7, progress_version: 2, plan_revision: 1,
    action: { kind: "arrived", stopPosition: 0 } as Record<string, unknown> } });
for (const malformed of ["navigation", "timer", "extra-authority", "person-missing", "fractional-stop", "huge-stop", "wrong-direction", "bad-command", "negative-version"] as const) {
  test(`HTTP rejects ${malformed} before invoking actions`, async t => {
    const app = Fastify(); t.after(() => app.close()); let invoked = false;
    const actions: ProgressActions = { async read() { invoked = true; return null; }, async record() { invoked = true; return { code: "forbidden" }; } };
    registerProgressRoutes(app, actions); const input = body();
    if (["navigation", "timer"].includes(malformed)) input.payload.action.kind = malformed;
    if (malformed === "extra-authority") input.payload.action.actorId = ids.actor;
    if (malformed === "person-missing") input.payload.action.kind = "boarded";
    if (malformed === "fractional-stop") input.payload.action.stopPosition = 0.5;
    if (malformed === "huge-stop") input.payload.action.stopPosition = 2147483647;
    if (malformed === "wrong-direction") input.payload.direction = "sideways";
    if (malformed === "bad-command") input.command_id = "not-uuid";
    if (malformed === "negative-version") input.expected_version = -1;
    const result = await app.inject({ method: "POST", url, payload: input });
    assert.equal(result.statusCode, 422); assert.equal(result.headers["cache-control"], "no-store"); assert.equal(invoked, false);
  });
}

for (const query of ["?direction=outbound&actorId=someone", "?direction=sideways", ""]) {
  test(`current read rejects malformed query ${query || "missing"}`, async t => {
    const app = Fastify(); t.after(() => app.close()); let invoked = false;
    registerProgressRoutes(app, { async read() { invoked = true; return null; }, async record() { return { code: "forbidden" }; } });
    const response = await app.inject({ url: url + query, headers: { "x-seats-ward": ids.tenant } });
    assert.equal(response.statusCode, 422); assert.equal(invoked, false); assert.equal(response.headers["cache-control"], "no-store");
  });
}

test("uncertain action error becomes neutral no-store 503 with no new command", async t => {
  const app = Fastify(); t.after(() => app.close());
  registerProgressRoutes(app, { async read() { throw new Error("synthetic sensitive details"); }, async record() { throw new Error("synthetic sensitive details"); } });
  const result = await app.inject({ method: "POST", url, payload: body() });
  assert.equal(result.statusCode, 503); assert.deepEqual(result.json(), { family: "temporarily_unavailable" });
  assert.equal(result.headers["cache-control"], "no-store"); assert.ok(!result.body.includes("sensitive"));
});

// what_bug_this_catches: Fastify parses before the handler, so setting headers
// only in safe(handler) misses syntax/parser refusals and default error detail.
test("malformed JSON is neutral and no-store before the handler can run", async t => {
  const app = Fastify(); t.after(() => app.close()); let invoked = false;
  registerProgressRoutes(app, { async read() { invoked = true; return null; }, async record() { invoked = true; return { code: "forbidden" }; } });
  const response = await app.inject({ method: "POST", url, headers: { "content-type": "application/json" }, payload: '{"private-driver-report":broken}' });
  assert.equal(response.statusCode, 400); assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.json(), { error: "invalid_request" }); assert.equal(invoked, false);
});

for (const failure of ["unsupported media", "body too large"] as const) {
  test(`${failure} parser refusal is neutral and no-store`, async t => {
    const app = Fastify({ bodyLimit: 128 }); t.after(() => app.close()); let invoked = false;
    registerProgressRoutes(app, { async read() { invoked = true; return null; }, async record() { invoked = true; return { code: "forbidden" }; } });
    const response = await app.inject({ method: "POST", url,
      headers: { "content-type": failure === "unsupported media" ? "application/octet-stream" : "application/json" },
      payload: failure === "unsupported media" ? "private synthetic report" : JSON.stringify({ report: "x".repeat(256) }) });
    assert.equal(response.statusCode, failure === "unsupported media" ? 415 : 413);
    assert.equal(response.headers["cache-control"], "no-store"); assert.deepEqual(response.json(), { error: "invalid_request" });
    assert.equal(invoked, false);
  });
}
