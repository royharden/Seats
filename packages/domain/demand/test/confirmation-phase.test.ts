import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmationPhaseAt } from "../src/submit.ts";

const riderAsk = new Date("2026-10-17T10:00:00.000Z");
const close = new Date("2026-10-17T12:00:00.000Z");
const resolveCutoff = new Date("2026-10-17T18:00:00.000Z");
const newRequestClose = new Date("2026-10-17T20:00:00.000Z");
const marks = { riderAsk, close, resolveCutoff, newRequestClose };
const earlier = (at: Date) => new Date(at.getTime() - 1);

test("an instant at newRequestClose returns closed", () => {
  assert.equal(confirmationPhaseAt(newRequestClose, marks), "closed");
});

test("one millisecond before newRequestClose returns after_resolve_cutoff", () => {
  assert.equal(confirmationPhaseAt(earlier(newRequestClose), marks), "after_resolve_cutoff");
});

test("an instant at resolveCutoff returns after_resolve_cutoff", () => {
  assert.equal(confirmationPhaseAt(resolveCutoff, marks), "after_resolve_cutoff");
});

test("one millisecond before resolveCutoff returns after_close", () => {
  assert.equal(confirmationPhaseAt(earlier(resolveCutoff), marks), "after_close");
});

test("an instant at close returns after_close", () => {
  assert.equal(confirmationPhaseAt(close, marks), "after_close");
});

test("one millisecond before close returns in_window", () => {
  assert.equal(confirmationPhaseAt(earlier(close), marks), "in_window");
});

test("an instant at riderAsk returns in_window", () => {
  assert.equal(confirmationPhaseAt(riderAsk, marks), "in_window");
});

test("one millisecond before riderAsk returns before_ask", () => {
  assert.equal(confirmationPhaseAt(earlier(riderAsk), marks), "before_ask");
});
