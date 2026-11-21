/**
 * One calendar read row. No database.
 * what_bug_this_catches: two rows, a number, or a Proxy accepted as one row.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarReadSingleRow } from "./store.ts";

test("null, a plain object, and an empty array each return null", () => {
  assert.equal(calendarReadSingleRow(null), null);
  assert.equal(calendarReadSingleRow({ code: "en" }), null);
  assert.equal(calendarReadSingleRow([]), null);
});

test("an array of two plain objects returns null", () => {
  assert.equal(calendarReadSingleRow([{ code: "en" }, { code: "es" }]), null);
});

test("one plain object returns a null-prototype copy", () => {
  const row = calendarReadSingleRow([{ code: "en" }]);
  assert.ok(row);
  assert.equal(row.code, "en");
  assert.equal(Object.getPrototypeOf(row), null);
});

test("one number and a Proxy around an array return null", () => {
  assert.equal(calendarReadSingleRow([1]), null);
  assert.equal(calendarReadSingleRow(new Proxy([], {})), null);
});
