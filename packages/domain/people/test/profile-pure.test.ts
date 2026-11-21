/**
 * Pure profile checks. No database connection.
 * what_bug_this_catches: an unsupported message language accepted, a token
 * digest that is not SHA-256, or a member treated as able to read the roster.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isMessageLanguage } from "../src/languages.ts";
import { tokenDigest } from "../src/links.ts";
import { has, readsRoster } from "../src/records.ts";

const actor = (capabilities: string[]) => ({
  actorId: "10000000-0000-4000-8000-000000000041",
  tenantId: "10000000-0000-4000-8000-000000000001",
  capabilities,
});

const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

test("isMessageLanguage accepts en, es, and pt-BR, and rejects the others", () => {
  assert.equal(isMessageLanguage("en"), true);
  assert.equal(isMessageLanguage("es"), true);
  assert.equal(isMessageLanguage("pt-BR"), true);
  assert.equal(isMessageLanguage("EN"), false);
  assert.equal(isMessageLanguage("en-US"), false);
  assert.equal(isMessageLanguage(""), false);
  assert.equal(isMessageLanguage("french"), false);
});

test("tokenDigest is SHA-256 of the token, and a different token differs", () => {
  assert.equal(tokenDigest("abc"), ABC);
  assert.notEqual(tokenDigest("abd"), ABC);
});

test("has is true only when the capability list contains that string", () => {
  assert.equal(has(actor(["member", "clerk"]), "clerk"), true);
  assert.equal(has(actor(["member"]), "clerk"), false);
  assert.equal(has(actor([]), "member"), false);
});

test("readsRoster is true for the five roster seats and false for member and assignment-editor", () => {
  for (const capability of ["super-leader", "bishop", "clerk", "roster-viewer", "enrollment-coordinator"]) {
    assert.equal(readsRoster(actor([capability])), true, capability);
  }
  assert.equal(readsRoster(actor(["member"])), false);
  assert.equal(readsRoster(actor(["assignment-editor"])), false);
});
