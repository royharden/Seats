/** Ward-local zone conversion and contact hashing. No send and no database. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { contactHash, partsInZone, zonedToUtc } from "../src/support.ts";

const zone = "America/New_York";
const tenant = "riverside";

test("New York instants convert both ways", () => {
  // what_bug_this_catches: 21:00 or 07:30 local shifted an hour away from the given UTC instant.
  const evening = new Date("2026-10-23T01:00:00Z");
  const eveningLocal = { year: 2026, month: 10, day: 22, hour: 21, minute: 0 };
  assert.deepEqual(partsInZone(evening, zone), eveningLocal);
  assert.equal(zonedToUtc(eveningLocal, zone).toISOString(), "2026-10-23T01:00:00.000Z");

  const morning = new Date("2026-10-23T11:30:00Z");
  const morningLocal = { year: 2026, month: 10, day: 23, hour: 7, minute: 30 };
  assert.deepEqual(partsInZone(morning, zone), morningLocal);
  assert.equal(zonedToUtc(morningLocal, zone).toISOString(), "2026-10-23T11:30:00.000Z");
});

test("contactHash keeps plus and digits and separates tenants", () => {
  // what_bug_this_catches: punctuation left in the phone, or two wards sharing one digest.
  const stripped = "+15550100000";
  const expected = createHash("sha256").update(`${tenant}:${stripped}`).digest("hex");
  assert.equal(contactHash(tenant, "+1 (555) 010-0000"), expected);
  assert.equal(contactHash(tenant, stripped), expected);
  assert.notEqual(contactHash("other-ward", stripped), expected);
});
