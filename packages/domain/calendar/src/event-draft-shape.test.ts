import assert from "node:assert/strict";
import { test } from "node:test";
import { EventInputError, parseOneOffEventDraft } from "./one-off-event.ts";

const body = {
  label: "Picnic",
  localDate: "2026-10-25",
  startLocal: "11:00",
  timezone: "America/New_York",
  durationMinutes: 90,
  destination: { label: "Hall", placeId: "hall", revision: 1 },
  deadlines: {
    requestOpensAt: "t",
    confirmationClosesAt: "t",
    publishAt: "t",
    requestClosesAt: "t",
  },
  driverOfferWindow: { opensAt: "t", closesAt: "t" },
  insertionWindow: null,
};

test("null draft throws explicit event body required", () => {
  assert.throws(() => parseOneOffEventDraft(null), (error: unknown) => {
    assert.ok(error instanceof EventInputError);
    assert.equal(error.message, "explicit event body required");
    return true;
  });
});

test("an exact body with a null insertion window is returned", () => {
  assert.deepEqual(parseOneOffEventDraft(body), body);
});

test("a partial insertion window throws explicit insertion window required", () => {
  assert.throws(
    () => parseOneOffEventDraft({ ...body, insertionWindow: { opensAt: "x" } }),
    (error: unknown) => {
      assert.ok(error instanceof EventInputError);
      assert.equal(error.message, "explicit insertion window required");
      return true;
    },
  );
});
