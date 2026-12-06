// P6 exit 1: the fake sample outline is accepted and each bad file is refused with its own message.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseWardBoundary } from "../src/boundary.ts";

const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");

test("the fake sample ward outline is accepted and stored as a bare polygon", () => {
  const parsed = parseWardBoundary(fixture("sample-ward-boundary.fake.geojson"));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.outline.type, "Polygon");
  assert.deepEqual({ polygons: parsed.polygons, vertices: parsed.vertices }, { polygons: 1, vertices: 5 });
  assert.deepEqual(Object.keys(parsed.outline).sort(), ["coordinates", "type"]);
});

for (const [name, expected] of [
  ["bad-ward-boundary-open-ring.fake.geojson", /Polygon 1, ring 1 is not closed: its last point must equal its first point\./],
  ["bad-ward-boundary-out-of-range.fake.geojson", /Polygon 1, ring 1, point 1 is out of range: \[39\.98, -175\.03\]\. Longitude must be -180 to 180 and latitude -90 to 90/],
  ["bad-ward-boundary-wrong-type.fake.geojson", /Unsupported geometry type "LineString": the ward outline must be a Polygon or a MultiPolygon\./],
] as const) {
  test(`${name} is refused with a specific message`, () => {
    const parsed = parseWardBoundary(fixture(name));
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.match(parsed.message, expected);
  });
}
