import assert from "node:assert/strict";
import test from "node:test";
import { createDriverAckSource, type AckSelection } from "./ack-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const key: AckSelection = { occurrenceId: id(1), assignmentId: id(2), direction: "outbound" };
const body = (direction = "outbound") => ({ assignmentId: id(2), direction, acknowledged: false, acknowledgedAt: null,
  context: { tenantId: id(3), occurrenceId: id(1), tenantVersion: 19, occurrenceRevision: 4, inputVersion: 7, planRevision: 1 } });
const result = (direction = "outbound") => Response.json({ code: "acknowledged", family: "acknowledged", commandId: id(5), assignmentId: id(2), direction,
  acknowledgedAt: "2026-10-18T12:00:00Z", committedVersion: 20, alreadyAcknowledged: false, replay: false });
function fixture(fetcher: typeof fetch) {
  const state = { ward: id(3), generation: "one", commands: 0 }, lifecycle = new AbortController();
  const source = createDriverAckSource({ currentWard: () => state.ward, currentSessionGeneration: () => state.generation, lifecycleSignal: lifecycle.signal,
    csrf: async () => "csrf", newCommandId: () => { state.commands++; return id(5); }, fetcher });
  const load = async () => { const r = await source.load(key); assert.equal(r.kind, "ready"); if (r.kind !== "ready") throw Error("read failed"); return r.view; };
  return { state, lifecycle, source, load };
}
for (const direction of ["outbound", "return"] as const) test(`ack ${direction} uses separately checked current revisions and sends only on explicit action`, async () => {
  let posts = 0;
  const f = fixture(async (_url, init) => {
    assert.equal(init?.cache, "no-store"); assert.equal(init?.credentials, "same-origin"); assert.equal(init?.redirect, "error");
    if (init?.method !== "POST") return Response.json(body(direction));
    posts++; const sent = JSON.parse(String(init.body)); assert.equal(sent.expected_version, 19); assert.equal(sent.tenant_context, id(3));
    assert.deepEqual(sent.payload, { direction, occurrence_revision: 4, input_version: 7, plan_revision: 1 });
    assert.equal((init.headers as Record<string, string>)["x-seats-csrf"], "csrf"); return result(direction);
  });
  const read = await f.source.load({ ...key, direction }); assert.equal(read.kind, "ready"); assert.equal(posts, 0);
  if (read.kind === "ready") assert.equal((await f.source.acknowledge(read.view)).kind, "acknowledged"); assert.equal(posts, 1);
});
test("lost ACK response retains exact envelope and command until explicit same retry", async () => {
  // what_bug_this_catches: a UI retry after lost COMMIT issues a replacement acknowledgment event.
  const sent: string[] = []; const f = fixture(async (_url, init) => {
    if (init?.method !== "POST") return Response.json(body()); sent.push(String(init.body));
    if (sent.length === 1) throw Error("reply lost"); return result();
  });
  const view = await f.load(); assert.equal((await f.source.acknowledge(view)).kind, "uncertain");
  assert.equal((await f.source.acknowledge(view)).kind, "uncertain"); assert.equal(sent.length, 1);
  assert.equal((await f.source.retry()).kind, "acknowledged"); assert.equal(sent[0], sent[1]); assert.equal(f.state.commands, 1);
});
test("metadata/copy cannot become a checked ACK view; session switch and caller mutation cannot forge current tuple", async () => {
  let posted: Record<string, unknown> | null = null;
  const f = fixture(async (_url, init) => { if (init?.method !== "POST") return Response.json(body()); posted = JSON.parse(String(init.body)); return result(); });
  const view = await f.load(); assert.equal((await f.source.acknowledge({ ...view })).kind, "denied");
  view.context.tenantVersion = 999; assert.equal((await f.source.acknowledge(view)).kind, "acknowledged");
  assert.equal((posted as Record<string, unknown> | null)?.expected_version, 19);
  const later = await f.load(); f.state.generation = "two"; assert.equal((await f.source.acknowledge(later)).kind, "denied");
});
test("malformed, foreign, stale/extra disclosure reads never display ACK authority", async () => {
  const good = body();
  for (const value of [null, {}, { ...good, assignmentId: id(8) }, { ...good, direction: "return" }, { ...good, phone: "private" },
    { ...good, acknowledged: true }, { ...good, context: { ...good.context, tenantId: id(8) } },
    { ...good, context: { ...good.context, occurrenceId: id(8) } }, { ...good, context: { ...good.context, planRevision: 0 } }]) {
    const f = fixture(async () => Response.json(value)); assert.equal((await f.source.load(key)).kind, "unavailable");
  }
});
test("authority loss, abort and late JSON clear old read; known409 differs from unresolved retry409", async () => {
  for (const status of [401, 403, 404, 503]) { const f = fixture(async () => Response.json({}, { status }));
    assert.equal((await f.source.load(key)).kind, status === 503 ? "unavailable" : "denied"); }
  let f!: ReturnType<typeof fixture>; f = fixture(async () => { const r = Response.json(body()); r.json = async () => { f.state.generation = "two"; return body(); }; return r; });
  assert.equal((await f.source.load(key)).kind, "denied");
  for (const lost of [false, true]) {
    let attempt = 0; const g = fixture(async (_url, init) => { if (init?.method !== "POST") return Response.json(body());
      if (lost && ++attempt === 1) throw Error("lost"); return Response.json({ family: "version_conflict" }, { status: 409 }); });
    assert.equal((await g.source.acknowledge(await g.load())).kind, lost ? "uncertain" : "conflict");
    if (lost) assert.equal((await g.source.retry()).kind, "uncertain"); assert.equal(g.source.hasUncertainIntent(), lost);
  }
});
