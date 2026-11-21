// Six finite direct canonical JSON/UTF8 digest cases; no real log/provider/data policy effects.
import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, sha256Hex } from "../src/requests.ts";

// Root a/z are already sorted; the first oracle specifically requires sorting nested z/a and b/a.
function fixture() { return { a: { z: null, a: "雪" }, z: [3, { b: "café", a: true }] }; }
const canonical = '{"a":{"a":"雪","z":null},"z":[3,{"a":true,"b":"café"}]}';
const fixedDigest = "1eb9343fe2497cb0b3e2a14a3e0d0a23fb93ecb496d94a87da5921c0e8852dd2";
const unicodeDigest = "b4fc7b69bf285cd1e8c09a95c041f9c5f79067188c0cb411fb650ea5f6a5bc95";

// what_bug_this_catches: recursion sorts only root keys or mutates nested caller objects.
test("nested object keys sort recursively to literal canonical bytes without input mutation", t => {
  t.diagnostic(JSON.stringify({ runtime: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  const input = fixture(), before = structuredClone(input);
  assert.equal(canonicalJson(input), canonical);
  assert.deepEqual(input, before);
  assert.equal(canonicalJson({ z: input.z, a: input.a }), canonical);
});

// what_bug_this_catches: canonicalization sorts arrays or fails to sort object keys inside them.
test("arrays retain declared order while contained object keys sort", () => {
  const input = [{ z: 1, a: 2 }, 3, 1], before = structuredClone(input);
  assert.equal(canonicalJson(input), '[{"a":2,"z":1},3,1]');
  assert.equal(canonicalJson([1, 3, { z: 1, a: 2 }]), '[1,3,{"a":2,"z":1}]');
  assert.deepEqual(input, before);
});

// what_bug_this_catches: supported literal values lose JSON spelling, escape syntax or Unicode characters.
test("escaped Unicode strings null booleans and finite numbers have explicit literal JSON", () => {
  const escaped = 'quote" slash\\ line\n tab\t café 雪';
  const escapedJson = '"quote\\" slash\\\\ line\\n tab\\t café 雪"';
  const cases: readonly (readonly [unknown, string])[] = [
    [escaped, escapedJson], [null, "null"], [true, "true"], [false, "false"], [0, "0"], [-0, "0"], [1.25, "1.25"], [-2, "-2"],
  ];
  for (const [input, expected] of cases) assert.equal(canonicalJson(input), expected);
});

// what_bug_this_catches: digests use wrong bytes/encoding or noncanonical nested key order.
test("UTF8 SHA256 matches fixed independent literal digests", () => {
  assert.equal(sha256Hex(canonical), fixedDigest);
  assert.equal(sha256Hex(canonicalJson(fixture())), fixedDigest);
  assert.equal(sha256Hex("café 雪"), unicodeDigest);
});

// what_bug_this_catches: nonfinite values become null or survive inside nested object/array positions.
test("NaN and both infinities are refused at root object and array positions without mutation", () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    for (const input of [value, { outer: { value } }, [0, [value]]]) {
      const before = structuredClone(input);
      assert.throws(() => canonicalJson(input), { name: "Error", message: "canonical JSON refuses non-finite numbers" });
      assert.deepEqual(input, before);
    }
  }
});

// what_bug_this_catches: undefined/unsupported primitives are dropped, coerced or silently serialized in a container.
test("undefined bigint and symbol are refused at root object and array positions", () => {
  for (const value of [undefined, 1n, Symbol("synthetic")]) {
    const object = { value }, array = [value];
    const error = { name: "Error", message: `canonical JSON refuses ${typeof value}` };
    assert.throws(() => canonicalJson(value), error);
    assert.throws(() => canonicalJson(object), error);
    assert.throws(() => canonicalJson(array), error);
    assert.equal(object.value, value); assert.equal(array[0], value);
  }
});
