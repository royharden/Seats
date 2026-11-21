import assert from "node:assert/strict";
import { test } from "node:test";
import { createDriverRefreshController } from "./refresh-controller.ts";
import { createOfferSource, type OfferInput } from "./offer-source.ts";
import { pinOfferAttempt } from "./ride-along-draft.ts";
import type { DriverSelfState } from "./self-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const input: OfferInput = { occurrenceId: id(1), vehicleId: id(2), outbound: true, return: false, startPoint: "Synthetic origin",
  earliestLeave: "09:00", showPhoneOnDay: false, rideAlongs: { outbound: { confirmed: true, personIds: [] } } };
test("review C1: uncertain POST then empty/withdrawn refresh cannot unmount attempt or replace its key/body", async () => {
  for (const offers of [[], [{ offerId: id(8), vehicleId: id(2), status: "withdrawn" as const, legs: ["outbound" as const], rideAlongs: null }]]) {
    let gets = 0, loadingUnmounts = 0, keyCount = 0; const bodies: string[] = []; let pinned = pinOfferAttempt(input, 7);
    const source = createOfferSource({ currentWard: () => id(3), currentSessionGeneration: () => "own", lifecycleSignal: new AbortController().signal,
      csrf: async () => "csrf", newCommandId: () => { keyCount++; return id(4); }, fetcher: async (_url, options) => {
        bodies.push(String(options?.body)); if (bodies.length === 1) throw Error("possible commit");
        return Response.json({ family: "already_applied", offerId: id(5), committedVersion: 8 });
      } });
    const controller = createDriverRefreshController(source, { loading() { loadingUnmounts++; pinned = pinOfferAttempt(input, 99); },
      load: async () => { gets++; return { kind: "ready", view: { occurrenceId: id(1), inputVersion: "2", tenantVersion: 99, readiness: "ready",
        rideAlongPeople: [], vehicle: null, offers } }; }, apply() {} });
    assert.equal((await source.submit(pinned.input, pinned.expectedVersion)).kind, "uncertain");
    assert.equal(await controller.refresh(), "held"); assert.equal(gets, 0); assert.equal(loadingUnmounts, 0); assert.equal(pinned.expectedVersion, 7);
    assert.equal((await source.submit(pinned.input, pinned.expectedVersion)).kind, "saved");
    assert.equal(bodies[0], bodies[1]); assert.equal(keyCount, 1);
    assert.equal(await controller.refresh(), "rendered"); assert.equal(gets, 1); assert.equal(loadingUnmounts, 1);
  }
});
test("review C1: refresh during CSRF/pending dispatch is held before form unmount", async () => {
  let release!: (value: string) => void, gets = 0, unmounts = 0;
  const source = createOfferSource({ currentWard: () => id(3), currentSessionGeneration: () => "own", lifecycleSignal: new AbortController().signal,
    csrf: () => new Promise(resolve => { release = resolve; }), newCommandId: () => id(4),
    fetcher: async () => Response.json({ family: "committed", offerId: id(5), committedVersion: 8 }) });
  const controller = createDriverRefreshController(source, { loading() { unmounts++; }, load: async () => { gets++; return { kind: "unavailable" }; }, apply() {} });
  const pending = source.submit(input, 7); assert.equal(await controller.refresh(), "held"); assert.equal(unmounts, 0); assert.equal(gets, 0);
  release("csrf"); assert.equal((await pending).kind, "saved");
});
test("lifecycle invalidation/disposal rejects late GET even if ordinary refresh would be held", async () => {
  let resolve!: (result: DriverSelfState) => void; const applied: DriverSelfState[] = [];
  const controller = createDriverRefreshController({ hasUncertainIntent: () => false }, {
    loading() {}, load: () => new Promise(r => { resolve = r; }), apply(result) { applied.push(result); },
  });
  const pending = controller.refresh(); controller.invalidate(); resolve({ kind: "ready", view: {
    occurrenceId: id(1), inputVersion: "2", tenantVersion: 7, readiness: "ready", rideAlongPeople: [], vehicle: null, offers: [],
  } });
  assert.equal(await pending, "stale"); assert.deepEqual(applied, []);
  controller.dispose(); assert.equal(await controller.refresh(), "held");
});
