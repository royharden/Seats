import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DriverCurrentPlan, createDriverPlanController } from "./current-plan.tsx";
import { createDriverPlanSource, type DriverPlanState } from "./current-plan-source.ts";
import { createDriverFetchBoundary } from "./mount.ts";
import { currentSession, sessionGeneration, signIn, signOut } from "../../shell/session.ts";
import { createDriverSelfSource, type DriverSelfView, type OwnOfferView } from "./self-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ready: DriverPlanState = { kind: "ready", view: { occurrenceId: id(1), plan: { kind: "published", planId: id(2), planRevision: "3", inputVersion: "7", legs: [
  { assignmentId: id(3), direction: "outbound", planRevision: "3", ackStatus: "not_acknowledged" },
] } } };
const render = (state: DriverPlanState) => renderToStaticMarkup(createElement(DriverCurrentPlan, { state, reload() {} }));

test("driver summary renders independent legs and never infers confirmation from plan publication", () => {
  const html = render(ready);
  assert.match(html, /Plan revision 3/); assert.match(html, /Outbound assignments/); assert.match(html, /Return assignments/);
  assert.match(html, /Assigned; not acknowledged/); assert.match(html, /No assignment for you on this leg/);
  assert.match(html, /Viewing this plan records no acknowledgement or travel/);
  assert.doesNotMatch(html, /10000000|confirmed driver|completed|Acknowledge this|href=/);
});

test("unpublished, unavailable, denied and loading views have honest distinct wording and no prior metadata", () => {
  assert.match(render({ kind: "ready", view: { occurrenceId: id(1), plan: { kind: "no_plan", planRevision: "0", inputVersion: "7" } } }), /No published plan yet/);
  for (const kind of ["unavailable", "denied", "loading"] as const) {
    const html = render({ kind }); assert.doesNotMatch(html, /Plan revision|Assignment 1|10000000/);
    if (kind === "denied") assert.doesNotMatch(html, /Reload my published plan/);
    if (kind === "loading") assert.match(html, /disabled/);
  }
});

test("refresh clears old content and a newer occurrence read wins over an older pending read", async () => {
  const changes: DriverPlanState[] = [], resolves: ((state: DriverPlanState) => void)[] = [];
  const controller = createDriverPlanController(() => new Promise(resolve => resolves.push(resolve)), state => changes.push(state));
  const first = controller.refresh(), second = controller.refresh();
  resolves[1]!({ kind: "unavailable" }); await second; resolves[0]!(ready); await first;
  assert.deepEqual(changes, [{ kind: "loading" }, { kind: "loading" }, { kind: "unavailable" }]); controller.dispose();
});

test("clear and disposal invalidate in-flight private metadata even when the transport ignores abort", async () => {
  for (const action of ["clear", "dispose"] as const) {
    const changes: DriverPlanState[] = []; let finish!: (state: DriverPlanState) => void;
    const controller = createDriverPlanController(() => new Promise(resolve => { finish = resolve; }), state => changes.push(state));
    const pending = controller.refresh(); controller[action](); finish(ready); await pending;
    assert.deepEqual(changes, action === "clear" ? [{ kind: "loading" }, { kind: "denied" }] : [{ kind: "loading" }]); controller.dispose();
  }
});

test("actual mount shared fetcher preserves session, saved-offer clear boundary and lifecycle on plan503; retry succeeds", async () => {
  // what_bug_this_catches: a plan-source-only test misses the shared mount
  // fetcher's403->clear/onAuthorityLost path. Exercise that exact production
  // boundary with the real in-memory session module and both read consumers.
  signIn(id(4)); const lifecycle = new AbortController(), generation = sessionGeneration();
  let cleared = 0, authorityLoss = 0, planReads = 0;
  const savedOffer: OwnOfferView = { offerId: id(8), vehicleId: id(9), status: "confirmed", legs: ["outbound"],
    rideAlongs: { outbound: { confirmed: true, personIds: [] } } };
  const selfView: DriverSelfView = { occurrenceId: id(1), inputVersion: "7", tenantVersion: 5, readiness: "ready", rideAlongPeople: [],
    vehicle: { vehicleId: id(9), label: "Synthetic own vehicle", seatCount: 5, restraintPositions: 0, revision: 1, retired: false }, offers: [savedOffer] };
  let displayedOffer: OwnOfferView | null = null;
  const fetcher = createDriverFetchBoundary({ signal: lifecycle.signal, active: () => true,
    clear() { cleared++; displayedOffer = null; lifecycle.abort(); },
    onAuthorityLost() { authorityLoss++; signOut(); },
    fetcher: async path => {
      if (String(path).endsWith("/driver-plan")) return ++planReads === 1 ? Response.json({ family: "temporarily_unavailable" }, { status: 503 }) : Response.json(ready.kind === "ready" ? ready.view : null);
      return Response.json(selfView);
    },
  });
  const transport = { currentWard: () => { const session = currentSession(); return session.signedIn ? session.tenantId : null; },
    currentSessionGeneration: () => String(sessionGeneration()), lifecycleSignal: lifecycle.signal, fetcher };
  const source = createDriverPlanSource(transport), own = createDriverSelfSource(transport);
  try {
    const before = await own.load(id(1)); assert.equal(before.kind, "ready");
    if (before.kind !== "ready") throw Error("Synthetic saved offer did not load");
    displayedOffer = before.view.offers[0] ?? null;
    assert.deepEqual(await source.load(id(1)), { kind: "unavailable" });
    assert.deepEqual(currentSession(), { signedIn: true, tenantId: id(4) }); assert.equal(sessionGeneration(), generation);
    assert.equal(cleared, 0); assert.equal(authorityLoss, 0); assert.equal(lifecycle.signal.aborted, false); assert.deepEqual(displayedOffer, savedOffer);
    assert.deepEqual(await own.load(id(1)), { kind: "ready", view: selfView }, "actual other read consumer remains usable after plan503");
    assert.deepEqual(await source.load(id(1)), ready, "same lifecycle can retry successfully");
  } finally { signOut(); }
});

test("actual shared fetcher still invokes private clearing/app signout callback on current401/403, not stale generations", async () => {
  for (const status of [401, 403]) {
    signIn(id(4)); const lifecycle = new AbortController(); let cleared = 0;
    const fetcher = createDriverFetchBoundary({ signal: lifecycle.signal, active: () => true,
      clear() { cleared++; lifecycle.abort(); }, onAuthorityLost: signOut,
      fetcher: async () => Response.json({ family: "forbidden" }, { status }) });
    await fetcher("/v1/dispatch/occurrences/driver-plan");
    assert.equal(cleared, 1); assert.equal(lifecycle.signal.aborted, true); assert.deepEqual(currentSession(), { signedIn: false });
  }
  signIn(id(4)); let cleared = false;
  const fetcher = createDriverFetchBoundary({ signal: new AbortController().signal, active: () => true,
    clear() { cleared = true; }, onAuthorityLost: signOut, fetcher: async () => { signIn(id(9)); return Response.json({}, { status: 403 }); } });
  try { await fetcher("/v1/supply/self"); assert.equal(cleared, false); assert.deepEqual(currentSession(), { signedIn: true, tenantId: id(9) }); }
  finally { signOut(); }
});
