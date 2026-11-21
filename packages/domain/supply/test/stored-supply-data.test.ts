/** Pure stored-supply guards. No database and no Geoapify. */
import assert from "node:assert/strict";
import test from "node:test";
import { declaration, driverEndpoint, kind, natural, record, revision, text, time, uuid } from "../src/stored-supply-data.ts";

const personId = "00000000-0000-4000-8000-000000000001";
const instant = "2026-10-23T15:00:00Z";

test("text accepts a non-blank string and rejects a blank string and a number", () => {
  assert.equal(text("Sam"), true);
  assert.equal(text("  "), false);
  assert.equal(text(""), false);
  assert.equal(text(1), false);
});

test("uuid accepts the fixture id and rejects nope", () => {
  assert.equal(uuid(personId), true);
  assert.equal(uuid("nope"), false);
});

test("natural accepts 0 and rejects -1 and 1.5", () => {
  assert.equal(natural(0), true);
  assert.equal(natural(-1), false);
  assert.equal(natural(1.5), false);
});

test("revision accepts 1 and rejects 0 and 01", () => {
  assert.equal(revision("1"), true);
  assert.equal(revision("0"), false);
  assert.equal(revision("01"), false);
});

test("kind accepts the three seats and rejects none", () => {
  assert.equal(kind("infant_seat"), true);
  assert.equal(kind("convertible_seat"), true);
  assert.equal(kind("booster_seat"), true);
  assert.equal(kind("none"), false);
});

test("record accepts a plain object and rejects null and an array", () => {
  assert.equal(record({ placeId: "hall" }), true);
  assert.equal(record(null), false);
  assert.equal(record([]), false);
});

test("driverEndpoint reads the direction's place and rejects a blank id or a negative revision", () => {
  const row = {
    origin_place_id: "origin-hall",
    origin_place_revision: 3,
    destination_place_id: "dest-hall",
    destination_place_revision: 4,
  };
  assert.deepEqual(driverEndpoint("outbound", row), { placeId: "origin-hall", revision: 3 });
  assert.deepEqual(driverEndpoint("return", row), { placeId: "dest-hall", revision: 4 });
  assert.equal(driverEndpoint("outbound", { ...row, origin_place_id: "  " }), null);
  assert.equal(driverEndpoint("return", { ...row, destination_place_revision: -1 }), null);
});

test("declaration accepts the parsed instant and rejects a person outside the allowed ids", () => {
  assert.equal(Number.isNaN(time(instant)), false);
  const raw = { declared_by: "driver-1", declared_at: instant, person_ids: [personId], count: 1 };
  assert.deepEqual(declaration(raw, "driver-1", instant, [personId]), [personId]);
  assert.equal(declaration(raw, "driver-1", instant, []), null);
});
