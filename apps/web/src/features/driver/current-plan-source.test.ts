import assert from "node:assert/strict";
import test from "node:test";
import { createDriverPlanSource, type DriverPlan } from "./current-plan-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const view: DriverPlan = { occurrenceId: id(1), plan: { kind: "published", planId: id(2), planRevision: "3", inputVersion: "7", legs: [
  { assignmentId: id(3), direction: "outbound", planRevision: "3", ackStatus: "not_acknowledged" },
] } };
const source = (fetcher: typeof fetch) => createDriverPlanSource({ currentWard: () => id(4), currentSessionGeneration: () => "one",
  lifecycleSignal: new AbortController().signal, fetcher });

test("same-origin no-store read accepts only own metadata contract, keeping legs and acknowledgement separate", async () => {
  const s = source(async (path, options) => {
    assert.equal(path, `/v1/dispatch/occurrences/${id(1)}/driver-plan`); assert.equal(options?.credentials, "same-origin");
    assert.equal(options?.cache, "no-store"); assert.equal(options?.redirect, "error");
    assert.deepEqual(options?.headers, { accept: "application/json", "x-seats-ward": id(4) }); return Response.json(view);
  });
  assert.deepEqual(await s.load(id(1)), { kind: "ready", view });
});

test("malformed, foreign occurrence, duplicate or mismatched revisions and privileged fields cannot display", async () => {
  const plan = view.plan; assert.equal(plan.kind, "published"); if (plan.kind !== "published") return;
  for (const body of [null, {}, { ...view, occurrenceId: id(9) }, { ...view, phone: "forbidden" },
    { ...view, plan: { ...plan, planRevision: "0" } }, { ...view, plan: { ...plan, inputVersion: "9007199254740992" } },
    { ...view, plan: { ...plan, unmet: [] } }, { ...view, plan: { ...plan, legs: [...plan.legs, ...plan.legs] } },
    { ...view, plan: { ...plan, legs: [{ ...plan.legs[0], planRevision: "2" }] } },
    { ...view, plan: { ...plan, legs: [{ ...plan.legs[0], direction: "both" }] } },
    { ...view, plan: { ...plan, legs: [{ ...plan.legs[0], ackStatus: "delivered" }] } },
    { ...view, plan: { ...plan, legs: [{ ...plan.legs[0], driverPersonId: id(9) }] } }])
    assert.deepEqual(await source(async () => Response.json(body)).load(id(1)), { kind: "unavailable" });
});

test("legitimate empty and unpublished plans differ from denied/storage failure", async () => {
  for (const plan of [{ kind: "no_plan", planRevision: "0", inputVersion: "7" }, { kind: "published", planId: id(2), planRevision: "3", inputVersion: "7", legs: [] }]) {
    const body = { occurrenceId: id(1), plan };
    assert.deepEqual(await source(async () => Response.json(body)).load(id(1)), { kind: "ready", view: body });
  }
  for (const status of [401, 403, 404, 503]) assert.deepEqual(await source(async () => Response.json({}, { status })).load(id(1)), { kind: status === 503 ? "unavailable" : "denied" });
});

test("session/ward loss, abort during JSON and invalid selectors reject old private metadata", async () => {
  for (const change of ["session", "ward", "abort"] as const) {
    let ward = id(4), generation = "one"; const lifecycle = new AbortController();
    const s = createDriverPlanSource({ currentWard: () => ward, currentSessionGeneration: () => generation,
      lifecycleSignal: lifecycle.signal, fetcher: async () => {
        const response = Response.json(view);
        response.json = async () => { if (change === "session") generation = "two"; if (change === "ward") ward = id(8); if (change === "abort") lifecycle.abort(); return view; };
        return response;
      } });
    assert.deepEqual(await s.load(id(1)), { kind: "denied" });
  }
  let sent = 0; assert.deepEqual(await source(async () => { sent++; return Response.json(view); }).load("invalid"), { kind: "denied" }); assert.equal(sent, 0);
});
