// P6 endpoint access check on real PostgreSQL: a super-leader reads the ward outline; an ordinary
// member gets a neutral 403 with no map data.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { parseWardBoundary } from "../../../../../packages/geo/src/boundary.ts";
import { fixedClock } from "@seats/shared";
import { RIVERSIDE, openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { openTestApp, type TestApp } from "../people/test-app.ts";

let h: Harness;
let t: TestApp;

before(async () => {
  h = await openHarness();
  t = await openTestApp(h, fixedClock("2026-12-05T15:00:00.000Z"));
});
after(async () => {
  await t.close();
  await h.close();
});

test("GET /v1/ward/map answers a super-leader with the outline and refuses a member with no map data", async () => {
  const sample = parseWardBoundary(readFileSync(new URL("../../../../../packages/geo/fixtures/sample-ward-boundary.fake.geojson", import.meta.url), "utf8"));
  assert.equal(sample.ok, true);
  if (!sample.ok) return;
  await ownerRows(h, "INSERT INTO ward_boundary (tenant_id, outline, source_note) VALUES ($1::uuid, $2::jsonb, 'fictional test outline')", [RIVERSIDE, JSON.stringify(sample.outline)]);
  await seedMember(h, { givenName: "Lena", birthDate: "1980-04-12", phone: "+12025550141", capabilities: ["member", "super-leader"] });
  await seedMember(h, { givenName: "Mia", birthDate: "1990-02-02", phone: "+12025550142" });

  const leader = await t.call("GET", "/v1/ward/map", await t.signIn("+12025550141", RIVERSIDE));
  assert.equal(leader.status, 200);
  const value = leader.body.value as { meetinghouse: unknown; outline: unknown };
  assert.deepEqual(Object.keys(value).sort(), ["meetinghouse", "outline"], "only the meetinghouse point and the outline");
  assert.deepEqual(value.outline, sample.outline);

  const member = await t.call("GET", "/v1/ward/map", await t.signIn("+12025550142", RIVERSIDE));
  assert.equal(member.status, 403);
  assert.deepEqual(Object.keys(member.body).sort(), ["family", "message"]);
  assert.doesNotMatch(member.raw, /outline|coordinates|meetinghouse/);

  assert.equal((await t.call("GET", "/v1/ward/map", null)).status, 401, "signed out");
});
