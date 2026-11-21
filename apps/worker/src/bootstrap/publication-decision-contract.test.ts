import assert from "node:assert/strict";
import test from "node:test";
import { publicationDecisionFrame } from "./publication-decision-contract.ts";

const unavailable = { message: "Publication proof framing unavailable." };
const denseFields = (): string[] => Array.from({length:18},(_,i)=>String(i + 1));

test("recipient frame rejects wholly sparse eighteen-field input (WIRE-001)", () => {
  // what_bug_this_catches: array length alone allowed a domain-only frame.
  assert.throws(() => publicationDecisionFrame(new Array<string>(18)), unavailable);
});

test("recipient frame rejects holes at the start, middle and end (WIRE-001)", () => {
  // what_bug_this_catches: some/flatMap skipped missing fields and their prefixes.
  for (const index of [0, 8, 17]) {
    const fields = denseFields();
    delete fields[index];
    assert.throws(() => publicationDecisionFrame(fields), unavailable);
  }
});

test("recipient frame rejects an inherited field index (WIRE-001)", () => {
  // what_bug_this_catches: inherited array values cannot fill an absent own field.
  const fields = denseFields();
  delete fields[8];
  const prototype: object = Object.create(Array.prototype);
  Object.defineProperty(prototype, "8", {value:"inherited", enumerable:true});
  Object.setPrototypeOf(fields, prototype);
  Object.defineProperty(fields, "extra", {value:"key-count-mask", enumerable:true});
  assert.equal(Object.keys(fields).length, 18);
  assert.equal(fields[8], "inherited");
  assert.equal(Object.hasOwn(fields, 8), false);
  assert.throws(() => publicationDecisionFrame(fields), unavailable);
});

test("recipient frame retains the v1 domain and eighteen UTF8 uint32BE fields", () => {
  const fields = ["\u00e9", "\ud83d\udeb2", "\u6f22", "a\0b",
    "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16", "17", "18"];
  // Literal oracle: multibyte characters and an embedded NUL count UTF8 bytes.
  const expected = Buffer.concat([
    Buffer.from("Seats/publication/recipient-decision/v1\0", "utf8"),
    Buffer.from(
      "00000002c3a900000004f09f9ab200000003e6bca200000003610062" +
      "00000001350000000136000000013700000001380000000139" +
      "000000023130000000023131000000023132000000023133000000023134" +
      "000000023135000000023136000000023137000000023138", "hex"),
  ]);
  assert.deepEqual(publicationDecisionFrame(fields), expected);
});

test("recipient frame requires exactly eighteen closed fields", () => {
  assert.throws(() => publicationDecisionFrame(denseFields().slice(1)), unavailable);
  assert.throws(() => publicationDecisionFrame([...denseFields(), "19"]), unavailable);
  assert.throws(() => publicationDecisionFrame(Object.assign(denseFields(), {extra:"value"})), unavailable);
});

test("recipient frame preserves nonempty string and UTF8 byte bounds", () => {
  for (const invalid of ["", 1, undefined, "\u00e9".repeat(501)]) {
    const fields = denseFields();
    fields[8] = invalid as string;
    assert.throws(() => publicationDecisionFrame(fields), unavailable);
  }
  const fields = denseFields();
  fields[8] = "\u00e9".repeat(500);
  const framed = publicationDecisionFrame(fields);
  const offset = Buffer.byteLength("Seats/publication/recipient-decision/v1\0") + 8 * 5;
  assert.equal(framed.readUInt32BE(offset), 1000);
});
