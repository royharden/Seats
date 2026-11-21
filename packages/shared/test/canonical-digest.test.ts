// Canonical digest order. Opens no database connection.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../src/digest.ts";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

test("object key order does not change the digest", () => {
  assert.equal(canonicalDigest({ b: 1, a: 2 }), canonicalDigest({ a: 2, b: 1 }));
  assert.notEqual(canonicalDigest({ b: 1, a: 2 }), canonicalDigest({ a: 1, b: 2 }));
});

test("array order changes the digest", () => {
  assert.notEqual(canonicalDigest([1, 2]), canonicalDigest([2, 1]));
});

test("null digests the UTF-8 bytes null", () => {
  assert.equal(canonicalDigest(null), sha256("null"));
});

test("a string digests its quoted JSON spelling", () => {
  assert.equal(canonicalDigest("seats"), sha256('"seats"'));
});
