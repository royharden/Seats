import assert from "node:assert/strict";
import test from "node:test";
import { createDriverProgressSource, type DriverProgressView, type ProgressSelection } from "./progress-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const selected: ProgressSelection = { occurrenceId: id(1), assignmentId: id(2), direction: "outbound" };
const body = (direction = "outbound") => ({ assignmentId: id(2), direction, progressVersion: 2,
  context: { tenantId: id(3), occurrenceId: id(1), tenantVersion: 19, occurrenceRevision: 4, inputVersion: 7, planRevision: 1, stopPositions: [0, 1] },
  people: [{ personId: id(4), latest: "unknown", eventId: null }], location: null, events: [], qualification: "unqualified", qualifiedBounds: null });
function fixture(send: typeof fetch) {
  const state = { ward: id(3), generation: "one", ids: 0 }, life = new AbortController();
  const source = createDriverProgressSource({ currentWard: () => state.ward, currentSessionGeneration: () => state.generation,
    lifecycleSignal: life.signal, csrf: async () => "synthetic-csrf", newCommandId: () => { state.ids++; return id(5); }, fetcher: send });
  const load = async () => { const result = await source.load(selected); assert.equal(result.kind, "ready");
    if (result.kind !== "ready") throw Error("Expected actual source decoding"); return result.view; };
  return { source, state, life, load };
}
const recorded = (direction = "outbound") => Response.json({ family: "recorded", code: "recorded", commandId: id(5), assignmentId: id(2), direction,
  progressVersion: 3, replay: true, requiresRemainingRouteRecheck: true });

for (const direction of ["outbound", "return"] as const) test(`current ${direction} read pins actual scope and command revisions with no cache`, async () => {
  let posts = 0;
  const f = fixture(async (url, init) => {
    assert.equal(init?.cache, "no-store"); assert.equal(init?.credentials, "same-origin"); assert.equal(init?.redirect, "error");
    if (init?.method !== "POST") { assert.match(String(url), new RegExp(`direction=${direction}$`)); return Response.json(body(direction)); }
    posts++; const envelope = JSON.parse(String(init.body)); assert.equal(envelope.tenant_context, id(3)); assert.equal(envelope.expected_version, 19);
    assert.deepEqual(envelope.payload, { direction, occurrence_revision: 4, input_version: 7, progress_version: 2, plan_revision: 1, action: { kind: "arrived", stopPosition: 1 } });
    assert.equal((init.headers as Record<string, string>)["x-seats-csrf"], "synthetic-csrf"); return recorded(direction);
  });
  const result = await f.source.load({ ...selected, direction }); assert.equal(result.kind, "ready"); if (result.kind !== "ready") return;
  assert.equal((await f.source.record(result.view, { kind: "arrived", stopPosition: 1 })).kind, "recorded"); assert.equal(posts, 1);
});

test("lost POST preserves exact envelope; explicit retry only, never replacement intent or new id", async () => {
  // what_bug_this_catches: a lost COMMIT creates a second progress event on retry.
  const sent: string[] = []; let attempts = 0;
  const f = fixture(async (_url, init) => {
    if (init?.method !== "POST") return Response.json(body());
    sent.push(String(init.body)); if (++attempts === 1) throw Error("reply lost"); return recorded();
  });
  const view = await f.load(); assert.deepEqual(await f.source.record(view, { kind: "arrived", stopPosition: 0 }), { kind: "uncertain" });
  assert.deepEqual(await f.source.record(view, { kind: "arrived", stopPosition: 1 }), { kind: "uncertain" }); assert.equal(sent.length, 1);
  assert.deepEqual(await f.source.retry(), { kind: "recorded", replay: true }); assert.equal(sent[0], sent[1]); assert.equal(f.state.ids, 1);
  assert.equal(f.source.hasUncertainIntent(), false);
});
test("known409 is conflict;409 following uncertainty never discards unknown original", async () => {
  for (const lost of [false, true]) {
    let attempts = 0; const f = fixture(async (_url, init) => {
      if (init?.method !== "POST") return Response.json(body());
      if (lost && ++attempts === 1) throw Error("reply lost"); return Response.json({ family: "version_conflict", code: "version_conflict" }, { status: 409 });
    });
    const view = await f.load(); assert.equal((await f.source.record(view, { kind: "arrived", stopPosition: 0 })).kind, lost ? "uncertain" : "conflict");
    if (lost) assert.equal((await f.source.retry()).kind, "uncertain"); assert.equal(f.source.hasUncertainIntent(), lost);
  }
});
test("foreign/malformed versions, positions, identities, qualification and extra disclosure fail closed", async () => {
  const b = body();
  for (const raw of [null, { ...b, phone: "private" }, { ...b, assignmentId: id(8) }, { ...b, direction: "return" },
    { ...b, context: { ...b.context, tenantId: id(8) } }, { ...b, context: { ...b.context, occurrenceId: id(8) } },
    { ...b, context: { ...b.context, tenantVersion: -1 } }, { ...b, context: { ...b.context, occurrenceRevision: 0 } },
    { ...b, context: { ...b.context, stopPositions: [1, 1] } }, { ...b, context: { ...b.context, stopPositions: [] } },
    { ...b, people: [...b.people, ...b.people] }, { ...b, qualification: "qualified" },
    { ...b, location: { stopPosition: 9, eventId: id(7) } }]) {
    const f = fixture(async () => Response.json(raw)); assert.deepEqual(await f.source.load(selected), { kind: "unavailable" });
  }
});
test("current-only read and write clear on generation/tenant/abort or authority denial, including late JSON", async () => {
  for (const change of ["generation", "tenant", "abort"] as const) {
    let f!: ReturnType<typeof fixture>;
    f = fixture(async () => { const response = Response.json(body()); response.json = async () => {
      if (change === "generation") f.state.generation = "two"; if (change === "tenant") f.state.ward = id(8); if (change === "abort") f.life.abort(); return body(); }; return response; });
    assert.deepEqual(await f.source.load(selected), { kind: "denied" });
  }
  for (const status of [401, 403, 404, 503]) {
    const f = fixture(async () => Response.json({}, { status })); assert.equal((await f.source.load(selected)).kind, status === 503 ? "unavailable" : "denied");
  }
  let posts = 0; const f = fixture(async (_url, init) => { if (init?.method === "POST") posts++; return Response.json(body()); });
  const view = await f.load(); f.state.generation = "two";
  assert.equal((await f.source.record(view, { kind: "arrived", stopPosition: 0 })).kind, "denied"); assert.equal(posts, 0);
});
test("copied view has no current read provenance and caller mutations cannot alter checked tuple", async () => {
  let sent: Record<string, unknown> | null = null;
  const f = fixture(async (_url, init) => { if (init?.method !== "POST") return Response.json(body()); sent = JSON.parse(String(init.body)); return recorded(); });
  const view = await f.load(); assert.equal((await f.source.record({ ...view }, { kind: "arrived", stopPosition: 0 })).kind, "denied");
  view.context.tenantVersion = 99; view.context.inputVersion = 88;
  assert.equal((await f.source.record(view, { kind: "arrived", stopPosition: 0 })).kind, "recorded");
  assert.equal((sent as Record<string, unknown> | null)?.expected_version, 19);
});
test("concurrent clicks and foreign person/stop never mint extra commands", async () => {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); let posts = 0;
  const f = fixture(async (_url, init) => { if (init?.method !== "POST") return Response.json(body()); posts++; await gate; return recorded(); });
  const view = await f.load(); assert.equal((await f.source.record(view, { kind: "boarded", stopPosition: 0, personId: id(9) })).kind, "refused");
  assert.equal((await f.source.record(view, { kind: "arrived", stopPosition: 99 })).kind, "refused");
  const first = f.source.record(view, { kind: "arrived", stopPosition: 0 });
  assert.equal((await f.source.record(view, { kind: "arrived", stopPosition: 1 })).kind, "pending"); release(); await first;
  assert.equal(posts, 1); assert.equal(f.state.ids, 1);
});
