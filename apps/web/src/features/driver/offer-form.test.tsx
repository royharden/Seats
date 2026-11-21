import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DriverOffer, offerSubmitInput, type DriverOfferProps } from "./offer-form.tsx";
const props: DriverOfferProps = { occurrence: { id: "sunday", label: "Ordinary Sunday", localDate: "2026-10-11", startLocal: "11:00", timezone: "America/New_York", destination: "Synthetic hall" },
  vehicles: [{ id: "own-car", label: "Own minivan", outboundRiderSeats: 3, returnRiderSeats: 1 }], rideAlongPeople: [], occupancySnapshot: "current-own-fixture-v1", readiness: { kind: "ready" }, expectedVersion: 0,
  source: { submit: async () => ({ kind: "uncertain" }), hasUncertainIntent: () => false }, onSaved() {} };
test("driver form shows independent legs/capacity, explicit YES and default-off phone sharing", () => {
  const html = renderToStaticMarkup(createElement(DriverOffer, props));
  for (const text of ["Offer outbound", "Offer return", "Outbound rider seats: 3; return rider seats: 1", "Earliest leave", "Save offer", "Sunday only"])
    assert.ok(html.includes(text), text);
  const choices = html.match(/<input[^>]*type="radio"[^>]*>/g) ?? [];
  assert.equal(choices.length, 4);
  for (const choice of choices) assert.doesNotMatch(choice, /checked/);
  assert.doesNotMatch(html, /checked=""[^>]*>Show my phone/);
  assert.match(html, /Saving an offer does not mean a rider has been assigned/);
});
test("driver denial removes occurrence, vehicle and command controls", () => {
  const html = renderToStaticMarkup(createElement(DriverOffer, { ...props, readiness: { kind: "denied" } }));
  assert.doesNotMatch(html, /Own minivan|Synthetic hall|Save offer|2026-10-11/); assert.match(html, /not available/);
});
test("every offered leg starts with unchecked complete-list affirmation; unavailable picker is distinct from known empty", () => {
  const empty = renderToStaticMarkup(createElement(DriverOffer, props));
  assert.match(empty, /Outbound ride-alongs/); assert.match(empty, /Return ride-alongs/);
  assert.match(empty, /including nobody if empty/); assert.match(empty, /No other household people are available/);
  const confirmations = empty.match(/<label><input[^>]+\/>I confirm[^<]+/g) ?? [];
  assert.equal(confirmations.length, 2); for (const text of confirmations) assert.doesNotMatch(text, /checked/);
  const unknown = renderToStaticMarkup(createElement(DriverOffer, { ...props, rideAlongPeople: null }));
  assert.match(unknown, /Current household ride-alongs are unavailable/); assert.doesNotMatch(unknown, /No other household people are available/);
});
test("both commitment ends are sent, and an empty end does not invent a window", () => {
  const html = renderToStaticMarkup(createElement(DriverOffer, props));
  assert.match(html, /Commitment start \(local time\)/);
  assert.match(html, /Commitment end \(local time\)/);
  const base = {
    occurrenceId: props.occurrence.id, vehicleId: "own-car", outbound: true, return: false,
    startPoint: "Fictional home", earliestLeave: "09:30", showPhoneOnDay: false,
    rideAlongs: { outbound: { confirmed: true as const, personIds: [] } }, occurrence: props.occurrence,
  };
  const both = offerSubmitInput({ ...base, windowStart: "09:30", windowEnd: "11:00" });
  assert.deepEqual(both.commitmentWindow, { from: "2026-10-11T13:30:00.000Z", to: "2026-10-11T15:00:00.000Z" });
  assert.equal(both.earliestLeave, "09:30");
  const open = offerSubmitInput({ ...base, windowStart: "09:30", windowEnd: "" });
  assert.equal("commitmentWindow" in open, false);
  assert.equal(JSON.stringify(both).includes("restraint"), false);
  assert.equal(JSON.stringify(both).includes("seat"), false);
});
test("picker renders only supplied scoped household names, not an identity entry box", () => {
  const html = renderToStaticMarkup(createElement(DriverOffer, { ...props, rideAlongPeople: [{ personId: "self-scoped-child", displayName: "Synthetic household child" }] }));
  assert.equal(html.split("Synthetic household child").length - 1, 2, "one scoped choice for each leg");
  assert.doesNotMatch(html, /Enter person ID|Search community|all members/);
});
