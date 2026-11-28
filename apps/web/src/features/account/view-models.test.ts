/**
 * Unit tests for the WP-02 web view models (pure functions). These are not browser journeys and satisfy
 * no `web` required check; they keep the view logic honest until the foundation's web runner exists.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { householdScreen } from "../household/index.ts";
import { PARTICIPATION_NOTICE, accountScreen, noPhoneEntry } from "./index.ts";

test("account: under 14 or undated gets the invite path only; a teen may request but not drive; an adult has no age refusal", () => {
  assert.equal(accountScreen({ signedIn: false, birthDate: "2013-01-01", on: "2026-10-11" }).signIn, "invite-only");
  assert.equal(accountScreen({ signedIn: false, birthDate: null, on: "2026-10-11" }).signIn, "invite-only");
  const teen = accountScreen({ signedIn: true, birthDate: "2012-10-07", on: "2026-10-11" });
  assert.equal(teen.title, "Teen home screen");
  assert.deepEqual(teen.mayNot, ["Drive. Drivers must be 18 or older."]);
  assert.deepEqual(accountScreen({ signedIn: true, birthDate: "1990-01-01", on: "2026-10-11" }).mayNot, []);
  assert.doesNotMatch(PARTICIPATION_NOTICE, /\b(verified|screened|safe driver)\b/i);
});

test("household: statuses map to receiving, muted, consent-pending, opted-out and guardian notice off, never 'delivered'", () => {
  const rows = householdScreen([
    { personId: "a", name: "Rafael", status: "receiving" },
    { personId: "b", name: "Carla", status: "consent absent", parentRecord: "missing fact" },
    { personId: "c", name: "Beatriz", status: "guardian notice off" },
    { personId: "d", name: "Dora", status: "opted out" },
    { personId: "e", name: "Eva", status: "household notices muted" },
  ]);
  assert.deepEqual(
    rows.map((row) => row.notice),
    ["receiving", "consent-pending", "guardian notice off", "opted-out", "muted"],
  );
  assert.equal(rows[1]?.line, "Carla will not get texts until they agree.");
  assert.equal(rows[1]?.parentRecord, "missing fact");
  assert.ok(!JSON.stringify(rows).includes("delivered"));
  assert.deepEqual(noPhoneEntry({ seatFilled: false, text: "x" }).status, "Needs coordinator");
});
