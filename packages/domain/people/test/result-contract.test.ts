/**
 * Result contract. No database.
 * what_bug_this_catches: a refusal that drops its family, or must returning
 * a refusal instead of throwing the stated error.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { must, ok, refuse } from "../src/result.ts";

test("ok returns the value and must reads it back", () => {
  const result = ok({ name: "Ada" });
  assert.deepEqual(result, { ok: true, value: { name: "Ada" } });
  assert.deepEqual(must(result), { name: "Ada" });
});

test("refuse returns each family with its reason and message", () => {
  for (const family of [
    "forbidden",
    "missing_fact",
    "known_policy_denial",
    "version_conflict",
    "not_found",
    "invalid",
  ] as const) {
    assert.deepEqual(refuse(family, "fact", "Shown to the actor."), {
      ok: false,
      family,
      reason: "fact",
      message: "Shown to the actor.",
    });
  }
});

test("must throws forbidden/adult: Only an adult.", () => {
  assert.throws(
    () => must(refuse("forbidden", "adult", "Only an adult.")),
    { message: "forbidden/adult: Only an adult." },
  );
});
