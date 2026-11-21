import assert from "node:assert/strict";
import { test } from "node:test";
import { DemandPayloadError } from "../src/results.ts";
import { checkStandingPayload } from "../src/standing-rides.ts";

const seriesId = "00000000-0000-4000-8000-000000000001";
const contactId = "00000000-0000-4000-8000-000000000002";

function enroll(since: string) {
  return {
    series_id: seriesId,
    participant_id: seriesId,
    contact_id: contactId,
    since,
    address_line: "Hall",
    outbound: "required" as const,
    return: "declined" as const,
  };
}

function rejects(run: () => void, issue?: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof DemandPayloadError);
    if (issue) assert.ok(error.issues.includes(issue));
    return true;
  });
}

test("enroll accepts 2026-10-25 and 2026-10-23", () => {
  assert.doesNotThrow(() => checkStandingPayload.enroll(enroll("2026-10-25")));
  assert.doesNotThrow(() => checkStandingPayload.enroll(enroll("2026-10-23")));
});

test("enroll rejects the same person as contact, two declined legs, a blank address, a slash date, and an extra key", () => {
  rejects(() => checkStandingPayload.enroll({ ...enroll("2026-10-25"), contact_id: seriesId }),
    "contact_id: the contact is another person");
  rejects(() => checkStandingPayload.enroll({ ...enroll("2026-10-25"), outbound: "declined" }),
    "legs: at least one leg is required");
  rejects(() => checkStandingPayload.enroll({ ...enroll("2026-10-25"), address_line: " " }));
  rejects(() => checkStandingPayload.enroll({ ...enroll("2026-10-25"), since: "10/25/2026" }));
  rejects(() => checkStandingPayload.enroll({ ...enroll("2026-10-25"), extra: true }));
});

test("contactAction accepts stop without a date and leave_out with 2026-10-25", () => {
  assert.doesNotThrow(() => checkStandingPayload.contactAction({
    standing_id: seriesId, action: "stop", source: "web",
  }));
  assert.doesNotThrow(() => checkStandingPayload.contactAction({
    standing_id: seriesId, action: "leave_out", local_date: "2026-10-25", source: "web",
  }));
});

test("leave_out without local_date and an unknown action are rejected", () => {
  rejects(() => checkStandingPayload.contactAction({
    standing_id: seriesId, action: "leave_out", source: "web",
  }), "local_date: required to leave out a Sunday");
  rejects(() => checkStandingPayload.contactAction({
    standing_id: seriesId, action: "unknown", source: "web",
  }));
});

test("confirmChange accepts the two uuids and rejects an extra key and a non-uuid", () => {
  assert.doesNotThrow(() => checkStandingPayload.confirmChange({
    standing_id: seriesId, occurrence_id: contactId,
  }));
  rejects(() => checkStandingPayload.confirmChange({
    standing_id: seriesId, occurrence_id: contactId, extra: true,
  }));
  rejects(() => checkStandingPayload.confirmChange({
    standing_id: seriesId, occurrence_id: "not-a-uuid",
  }));
});
