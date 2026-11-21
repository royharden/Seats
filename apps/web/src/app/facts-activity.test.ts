import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccountClient, type FactPatch, type PersonFacts } from "../features/account/client.ts";
import { createFactsController } from "../features/household/controller.ts";
import { createNavigationCoordinator } from "./navigation.ts";
import { guardFactsActivity } from "./facts-activity.ts";
const personId = "10000000-0000-4000-8000-000000000001", wardId = "10000000-0000-4000-8000-000000000002";
const patch: FactPatch = { birthDate: "1980-01-01", sex: null, carSeatNeed: "not-sure" };
const before: PersonFacts = { personId, birthDate: null, sex: "female", carSeatNeed: "none", revision: 4 };
const after: PersonFacts = { personId, ...patch, sex: "unspecified", carSeatNeed: "unknown", revision: 5 };
function harness(sendPatch: () => Promise<Response>, readFacts: () => Promise<Response> = async () => Response.json({ value: before }), csrf = true) {
  let patches = 0, disposed = 0, latestBody = "";
  const base = createAccountClient({ wardId, fetch: async (path, init) => {
    if (path === "/v1/auth/csrf") return csrf ? Response.json({ csrfToken: "csrf" }) : new Response("", { status: 503 });
    assert.equal(path, `/v1/people/${personId}/facts`);
    if (init?.method === "PATCH") { guard.markDispatched(); patches++; latestBody = String(init.body); return sendPatch(); }
    return readFacts();
  } });
  const guard = guardFactsActivity(base), controller = createFactsController(guard.client, personId, () => {});
  const navigation = createNavigationCoordinator(() => {});
  navigation.navigate(() => ({ hasUncertainIntent: guard.hasUncertainIntent, clear() { guard.clear(); controller.clear(); },
    dispose() { disposed++; guard.clear(); controller.dispose(); } }));
  return { guard, controller, navigation, patches: () => patches, disposed: () => disposed, body: () => latestBody };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("actual account client/controller holds through PATCH headers, JSON body and full post-save read", async () => {
  let headers!: (value: Response) => void, body!: (value: unknown) => void, finishRead!: (value: Response) => void, reads = 0;
  const h = harness(() => new Promise(resolve => { headers = resolve; }), async () => {
    if (++reads === 1) return Response.json({ value: before });
    return new Promise(resolve => { finishRead = resolve; });
  });
  await h.controller.refresh(); const saving = h.controller.save(patch); await tick();
  const changed = { ...patch, birthDate: "1990-01-01" }; assert.notDeepEqual(changed, h.guard.originalAttempt()!.patch);
  assert.equal(h.navigation.navigate(() => ({ dispose() {} })), "held"); assert.equal(h.disposed(), 0);
  headers({ ok: true, json: () => new Promise(resolve => { body = resolve; }) } as Response); await tick();
  assert.equal(h.guard.hasUncertainIntent(), true, "fetch resolved, body remains pending");
  assert.equal(h.navigation.navigate(() => ({ dispose() {} })), "held");
  body({ value: { revision: 5 } }); await tick();
  assert.equal(h.guard.hasUncertainIntent(), true, "post-save facts read remains pending");
  assert.equal(h.navigation.navigate(() => ({ dispose() {} })), "held");
  finishRead(Response.json({ value: after })); await saving;
  assert.equal(h.guard.hasUncertainIntent(), false); assert.equal(h.guard.originalAttempt(), null);
  assert.equal(h.controller.state.facts?.revision, 5); assert.equal(h.patches(), 1);
  assert.deepEqual(JSON.parse(h.body()), { expectedRevision: 4, patch });
});
for (const loss of ["network", "json", "malformed-success"] as const) test(`possible-commit ${loss} retains exact facts attempt and forbids a second intent`, async () => {
  const h = harness(async () => {
    if (loss === "network") throw Error("response lost");
    if (loss === "json") return new Response("{invalid", { status: 200 });
    return Response.json({ value: { revision: "5" } });
  });
  await h.controller.refresh(); await h.controller.save(patch);
  assert.equal(h.guard.isUncertain(), true); assert.equal(h.navigation.navigate(() => ({ dispose() {} })), "held");
  assert.deepEqual(h.guard.originalAttempt(), { personId, expectedRevision: 4, patch });
  await h.controller.refresh(); await h.controller.save({ ...patch, birthDate: "1990-01-01" });
  assert.equal(h.patches(), 1); assert.deepEqual(h.guard.originalAttempt(), { personId, expectedRevision: 4, patch });
  assert.equal(await h.guard.reconcile(), "unresolved", "old revision cannot prove a pending write did not commit");
  assert.equal(h.guard.hasUncertainIntent(), true);
  h.navigation.securityClear(); assert.equal(h.guard.originalAttempt(), null); assert.equal(h.guard.hasUncertainIntent(), false); assert.equal(h.disposed(), 1);
});
test("only explicit later-revision matching current facts resolve unknown state; ordinary GET does not attribute a receipt", async () => {
  let facts = before;
  const h = harness(async () => { throw Error("response lost"); }, async () => Response.json({ value: facts }));
  await h.controller.refresh(); await h.controller.save(patch);
  facts = after; await h.controller.refresh(); assert.equal(h.guard.isUncertain(), true);
  assert.equal(await h.guard.reconcile(), "matched"); assert.equal(h.guard.originalAttempt(), null); assert.equal(h.patches(), 1);
  assert.equal(h.navigation.navigate(() => ({ dispose() {} })), "mounted");
});
test("unavailable CSRF before dispatch and definite revision refusal do not become possible commits", async () => {
  for (const csrf of [true, false]) {
    const h = harness(async () => new Response("", { status: 409 }), undefined, csrf);
    await h.controller.refresh(); await h.controller.save(patch);
    assert.equal(h.guard.hasUncertainIntent(), false); assert.equal(h.guard.originalAttempt(), null); assert.equal(h.patches(), csrf ? 1 : 0);
  }
});
test("security clear while facts PATCH is pending erases original and late completion cannot restore it", async () => {
  let complete!: (value: Response) => void;
  const h = harness(() => new Promise(resolve => { complete = resolve; }));
  await h.controller.refresh(); const saving = h.controller.save(patch); await tick();
  h.navigation.securityClear(); assert.equal(h.guard.originalAttempt(), null);
  complete(Response.json({ value: { revision: 5 } })); await saving;
  assert.equal(h.guard.originalAttempt(), null); assert.equal(h.guard.hasUncertainIntent(), false); assert.equal(h.controller.state.facts, undefined);
});
test("definite saved revision followed by an older read displays unavailable, never stale facts as current saved state", async () => {
  const h = harness(async () => Response.json({ value: { revision: 5 } }));
  await h.controller.refresh(); await h.controller.save(patch);
  assert.equal(h.controller.state.facts, undefined); assert.equal(h.guard.hasUncertainIntent(), false, "write receipt was definite");
  assert.equal(h.guard.originalAttempt(), null);
});
