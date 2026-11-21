/**
 * Rider words for a leg state. No database.
 * what_bug_this_catches: a leg state shown to a rider under the wrong word,
 * or an unmet leg called "with leaders" when no leader plan is in effect.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { riderWords } from "../src/request-words.ts";

test("a null state returns null", () => {
  assert.equal(riderWords(null), null);
});

test("awaiting, confirmed, and late pending return requested", () => {
  assert.equal(riderWords("awaiting_confirmation"), "requested");
  assert.equal(riderWords("confirmed"), "requested");
  assert.equal(riderWords("late_pending"), "requested");
});

test("assigned, excluded, and cancelled keep their own words", () => {
  assert.equal(riderWords("assigned"), "assigned");
  assert.equal(riderWords("excluded_no_reply"), "not on this week's plan");
  assert.equal(riderWords("cancelled"), "cancelled");
});

test("unmet returns not arranged yet unless withLeaders is true", () => {
  assert.equal(riderWords("unmet"), "not arranged yet");
  assert.equal(riderWords("unmet", false), "not arranged yet");
  assert.equal(riderWords("unmet", true), "with leaders");
});
