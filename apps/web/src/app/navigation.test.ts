import assert from "node:assert/strict";
import { test } from "node:test";
import { createNavigationCoordinator } from "./navigation.ts";
import { createRequestEntrySource } from "../features/request/request-entry-source.ts";
import { createOfferSource, type OfferInput } from "../features/driver/offer-source.ts";
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
for (const kind of ["request", "offer"] as const) test(`${kind}: lost actual POST holds ordinary navigation and preserves exact retry body`, async () => {
  const sent: string[] = []; let disposed = 0, clears = 0, factories = 0;
  const abort = new AbortController();
  const transport = { currentWard: () => id(1), currentSessionGeneration: () => "g1", lifecycleSignal: abort.signal,
    csrf: async () => "csrf", newCommandId: () => id(5), fetcher: async (_input: unknown, init?: RequestInit) => {
      sent.push(String(init?.body));
      if (sent.length === 1) throw new Error("response lost after possible commit");
      return Response.json({ family: "already_applied", requestId: id(6), offerId: id(6), committedVersion: 7 });
    } };
  const request = createRequestEntrySource(transport), offer = createOfferSource(transport);
  const offerInput: OfferInput = { occurrenceId: id(2), vehicleId: id(3), outbound: true, return: false, startPoint: "Fictional pickup",
    earliestLeave: "09:00", showPhoneOnDay: false, rideAlongs: { outbound: { confirmed: true, personIds: [] } } };
  const submit = () => kind === "request" ? request.submit({ occurrenceId: id(2), riderIds: [id(4)], outbound: "required", return: "declined",
    pickup: { source: "entered", addressLine: "Fictional pickup" } }) : offer.submit(offerInput, 6);
  const source = kind === "request" ? request : offer;
  const navigation = createNavigationCoordinator(() => clears++);
  navigation.navigate(() => ({ hasUncertainIntent: source.hasUncertainIntent, dispose() { disposed++; abort.abort(); } }));
  const epoch = navigation.epoch;
  const pending = submit(); assert.equal(navigation.held(), true, "CSRF wait already owns original intent");
  assert.equal(navigation.navigate(() => { factories++; return { dispose() {} }; }), "held");
  assert.equal((await pending).kind, "uncertain");
  assert.equal(navigation.navigate(() => { factories++; return { dispose() {} }; }), "held");
  assert.equal(disposed, 0); assert.equal(factories, 0); assert.equal(navigation.isCurrent(epoch), true);
  assert.equal((await submit()).kind, kind === "request" ? "committed" : "saved");
  assert.equal(sent.length, 2); assert.equal(sent[0], sent[1], "same command ID, body and original expected version");
  assert.equal(navigation.navigate(() => ({ dispose() {} })), "mounted"); assert.equal(disposed, 1); assert.equal(clears, 2);
});

test("security clear bypasses an unknown command and invalidates its old lease even when clear throws", () => {
  let erased = 0, disposed = 0;
  const navigation = createNavigationCoordinator(() => erased++);
  navigation.navigate(() => ({ hasUncertainIntent: () => true, clear() { throw Error("clear failed"); }, dispose() { disposed++; } }));
  const old = navigation.epoch;
  navigation.securityClear(); assert.equal(navigation.isCurrent(old), false); assert.equal(disposed, 1); assert.equal(erased, 2);
  assert.equal(navigation.held(), false);
});
