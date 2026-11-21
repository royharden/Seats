import assert from "node:assert/strict";
import { test } from "node:test";
import { DemandPayloadError } from "../src/results.ts";
import { checkSundayPayload } from "../src/sunday.ts";

const occurrenceId = "00000000-0000-4000-8000-000000000001";
const digest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const preview = { occurrence_id: occurrenceId, start_local: "09:30", venue: "Hall" };
const series = { series_id: occurrenceId, effective_from: "2026-10-25", start_local: "09:30", venue: "Hall" };

function rejects(run: () => void): void {
  assert.throws(run, DemandPayloadError);
}

test("preview accepts the named body", () => {
  assert.doesNotThrow(() => checkSundayPayload.preview(preview));
});

test("preview rejects 9:30, 24:00, a blank venue, and an extra key", () => {
  rejects(() => checkSundayPayload.preview({ ...preview, start_local: "9:30" }));
  rejects(() => checkSundayPayload.preview({ ...preview, start_local: "24:00" }));
  rejects(() => checkSundayPayload.preview({ ...preview, venue: " " }));
  rejects(() => checkSundayPayload.preview({ ...preview, extra: true }));
});

test("revise accepts the preview plus a 64-hex digest and rejects a short digest", () => {
  assert.doesNotThrow(() => checkSundayPayload.revise({ ...preview, preview_digest: digest }));
  rejects(() => checkSundayPayload.revise({ ...preview, preview_digest: digest.slice(0, 63) }));
});

test("occurrence accepts only that occurrence_id", () => {
  assert.doesNotThrow(() => checkSundayPayload.occurrence({ occurrence_id: occurrenceId }));
  rejects(() => checkSundayPayload.occurrence({ occurrence_id: occurrenceId, extra: true }));
  rejects(() => checkSundayPayload.occurrence({}));
});

test("series accepts the named Sunday body and rejects 10/25/2026", () => {
  assert.doesNotThrow(() => checkSundayPayload.series(series));
  rejects(() => checkSundayPayload.series({ ...series, effective_from: "10/25/2026" }));
});
