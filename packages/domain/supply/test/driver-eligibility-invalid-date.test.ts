import assert from "node:assert/strict";
import { test } from "node:test";
import type { PersonFacts } from "../src/placeholders.ts";
import { driverIneligibility, INELIGIBILITY_TEXT, type DriverSetup } from "../src/rules.ts";

const facts: PersonFacts = {
  personId: "driver", householdId: "household", birthDate: "1990-01-01",
  fullTimeMissionary: false, messageLanguage: "en", restraintNeed: "none",
};
const setup: DriverSetup = {
  personId: "driver", volunteering: "driving", licenseAttested: true,
  tier: "every_week", restSwitch: false, drivingVehicleId: "car",
  defaultStartPoint: null, defaultEarliestLeave: null,
};

test("malformed and impossible birth dates cannot pass the offer eligibility gate", () => {
  for (const birthDate of ["not-a-date", "", "2000-1-01", "2000-01-01extra", "2000-00-01",
    "2000-13-01", "2000-01-00", "2000-04-31", "2001-02-29", "1900-02-29",
    "2000-02-30", "2000-01-01T00:00:00Z"]) {
    const reasons = driverIneligibility({ ...facts, birthDate }, setup, "2026-11-08");
    assert.deepEqual(reasons, ["missing_date"], birthDate);
    // A caller using a nonempty-reasons gate refuses the offer and can display every reason.
    assert.equal(reasons.length > 0, true);
    assert.equal(typeof INELIGIBILITY_TEXT[reasons[0]!], "string");
  }
});

test("an invalid occurrence date cannot approve an otherwise eligible driver", () => {
  for (const sunday of ["not-a-date", "", "2026-2-08", "2026-02-29", "2026-04-31",
    "2026-13-01", "2026-11-08T00:00:00Z"]) {
    assert.deepEqual(driverIneligibility(facts, setup, sunday), ["missing_date"], sunday);
  }
});

test("future birth dates remain missing facts rather than known underage drivers", () => {
  for (const birthDate of ["2026-11-09", "2027-01-01", "9999-12-31"]) {
    assert.deepEqual(driverIneligibility({ ...facts, birthDate }, setup, "2026-11-08"), ["missing_date"]);
  }
});

test("the actual eighteenth birthday is eligible, while the day before and seventeenth are not", () => {
  for (const [birthDate, sunday, expected] of [
    ["2008-11-08", "2026-11-07", ["under_18"]],
    ["2008-11-08", "2026-11-08", []],
    ["2008-11-08", "2026-11-09", []],
    ["2009-11-08", "2026-11-08", ["under_18"]],
    ["2008-12-31", "2026-12-30", ["under_18"]],
    ["2008-12-31", "2026-12-31", []],
  ] as const) {
    assert.deepEqual(driverIneligibility({ ...facts, birthDate }, setup, sunday), expected);
  }
});

test("leap-day births follow the existing birthday rule across leap and common years", () => {
  for (const [birthDate, sunday, expected] of [
    ["2008-02-29", "2026-02-28", ["under_18"]],
    ["2008-02-29", "2026-03-01", []],
    ["2004-02-29", "2024-02-29", []],
    ["2000-02-29", "2026-11-08", []],
  ] as const) {
    assert.deepEqual(driverIneligibility({ ...facts, birthDate }, setup, sunday), expected);
  }
});

test("missing dates preserve all independent denials and do not claim the driver is underage", () => {
  assert.deepEqual(driverIneligibility({ ...facts, birthDate: "not-a-date", fullTimeMissionary: true }, null,
    "2026-11-08"), ["full_time_missionary", "missing_date", "license_not_attested", "not_volunteering"]);
  assert.deepEqual(driverIneligibility({ ...facts, birthDate: "2009-11-08", fullTimeMissionary: true },
    { ...setup, licenseAttested: false, volunteering: "not_volunteering" }, "2026-11-08"),
  ["full_time_missionary", "under_18", "license_not_attested", "not_volunteering"]);
});
