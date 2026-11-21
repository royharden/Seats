/**
 * Calendar query custody. No database. Does not call readOccurrence,
 * lockOccurrence, or query.
 * what_bug_this_catches: a Proxy or a getter accepted as the captured query.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { calendarReadQueryIsCurrent, captureCalendarReadQuery } from "./store.ts";

const query = async () => [];

test("null, a number, and an object with no query return null", () => {
  assert.equal(captureCalendarReadQuery(null as never), null);
  assert.equal(captureCalendarReadQuery(1 as never), null);
  assert.equal(captureCalendarReadQuery({} as never), null);
});

test("a plain query function is returned as the same function", () => {
  assert.equal(captureCalendarReadQuery({ query } as never), query);
});

test("a Proxy and a getter query return null", () => {
  const proxied = new Proxy({ query }, {});
  assert.equal(captureCalendarReadQuery(proxied as never), null);
  const holder: { query?: typeof query } = {};
  Object.defineProperty(holder, "query", { get: () => query });
  assert.equal(captureCalendarReadQuery(holder as never), null);
});

test("calendarReadQueryIsCurrent follows the captured function", () => {
  const holder = { query };
  const captured = captureCalendarReadQuery(holder as never);
  assert.equal(calendarReadQueryIsCurrent(holder as never, captured as never), true);
  holder.query = async () => [];
  assert.equal(calendarReadQueryIsCurrent(holder as never, captured as never), false);
});
