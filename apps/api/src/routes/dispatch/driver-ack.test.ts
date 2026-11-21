import assert from "node:assert/strict";
import test from "node:test";
import { ackFixture } from "../../bootstrap/driver-ack-runtime.fixture.ts";
for (const mode of ["extra-action", "extra-actor", "zero-plan", "bad-direction", "huge-version", "bad-command", "extra-query", "parser"] as const)
test(`ack HTTP rejects ${mode} before any protected acknowledgment source/effect`, async t => {
  const f = ackFixture(); t.after(() => f.app.close()); const body = f.body();
  if (mode === "extra-action") Object.assign(body.payload, { action: "viewed" });
  if (mode === "extra-actor") Object.assign(body, { actorId: "private" });
  if (mode === "zero-plan") body.payload.plan_revision = 0;
  if (mode === "bad-direction") body.payload.direction = "both";
  if (mode === "huge-version") body.expected_version = 2147483647;
  if (mode === "bad-command") body.command_id = "not-command";
  const response = mode === "extra-query" ? await f.get({}, `${f.url}?direction=outbound&actorId=private`)
    : mode === "parser" ? await f.app.inject({ method: "POST", url: f.url, headers: { ...f.headers, "content-type": "application/json" }, payload: '{"secret":broken}' }) : await f.post(body);
  assert.ok([400, 422].includes(response.statusCode), response.body); assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(f.inserts(), 0); assert.ok(!f.calls.some(c => c.sql.includes("driver-ack:source"))); assert.ok(!response.body.includes("private"));
});
