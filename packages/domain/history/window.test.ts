import assert from "node:assert/strict";
import test from "node:test";
import { INITIAL_RETENTION, type RetentionConfig, type RetentionWindow } from "../privacy/retention.ts";
import { historyWindow, retainedSunday, retentionExpiresOn } from "./window.ts";
import { blockPicker } from "./picker.ts";

const monthWindow: RetentionWindow = { id: "weekly-rows", workingValue: "13 calendar months", calendarMonths: 13, authority: "provisional-r2-24" };
const config: RetentionConfig = { ...INITIAL_RETENTION, windows: INITIAL_RETENTION.windows.map(window => window.id === "weekly-rows" ? monthWindow : window) };

test("weekly history expires at13 calendar months rather than a396day approximation", () => {
  // what_bug_this_catches: retaining a February Sunday for three extra days because13months was approximated as396days.
  const before = historyWindow("2026-03-22", config)!;
  const atExpiry = historyWindow("2026-03-23", config)!;
  assert.equal(retainedSunday("2025-02-23", before), true);
  assert.equal(retainedSunday("2025-02-23", atExpiry), false);
  assert.equal(retentionExpiresOn("2025-02-23", monthWindow), "2026-03-23");
});

test("month end and leap year use a clamped anniversary and expire on that native date", () => {
  // what_bug_this_catches: overflow rolling March31 toMay1 or leap January31 past February29.
  assert.equal(retentionExpiresOn("2024-03-31", monthWindow), "2025-04-30");
  assert.equal(retainedSunday("2024-03-31", historyWindow("2025-04-29", config)!), true);
  assert.equal(retainedSunday("2024-03-31", historyWindow("2025-04-30", config)!), false);
  assert.equal(retentionExpiresOn("2016-01-31", { ...monthWindow, calendarMonths: 1 }), "2016-02-29");
  assert.equal(retentionExpiresOn("2015-01-31", { ...monthWindow, calendarMonths: 1 }), "2015-02-28");
});

test("ambiguous/invalid units never silently fall back to days or another duration", () => {
  // what_bug_this_catches: treating a malformed current edition as the legacy registry or inventing a unit conversion.
  for (const window of [{ ...monthWindow, days: 396 }, { ...monthWindow, hours: 3 }, { ...monthWindow, calendarMonths: -1 }, { ...monthWindow, calendarMonths: Number.MAX_SAFE_INTEGER }]) {
    assert.equal(retentionExpiresOn("2026-10-26", window), null);
    assert.equal(historyWindow("2026-10-26", { ...config, windows: config.windows.map(item => item.id === "weekly-rows" ? window : item) }), null);
  }
});

test("default weekly registry expires on the 13-month anniversary, not 396 days later", () => {
  // what_bug_this_catches: INITIAL_RETENTION still keeping a February Sunday through 2026-03-25.
  const weekly = INITIAL_RETENTION.windows.find((item) => item.id === "weekly-rows");
  assert.equal(weekly?.calendarMonths, 13);
  assert.equal(weekly?.days, undefined);
  const before = historyWindow("2026-03-22")!;
  const atExpiry = historyWindow("2026-03-23")!;
  assert.equal(retainedSunday("2025-02-23", before), true);
  assert.equal(retainedSunday("2025-02-23", atExpiry), false);
  assert.equal(retentionExpiresOn("2025-02-23", weekly!), "2026-03-23");
});

test("retained picker uses the exact same calendar-month expiry as weekly history", () => {
  // what_bug_this_catches: a person becoming selectable after their only pairing expired from retained history.
  const input = { reader: { id: "rider", subjectId: "rider", kind: "rider" as const }, config,
    announced: [{ pairingId: "past-pair", subjectId: "rider", personId: "driver", firstName: "Carl", role: "driver" as const, sunday: "2025-02-23", householdId: "driver-home", published: true, noticeSent: true }] };
  const authority = { mayPickFor: () => true };
  assert.equal(blockPicker({ ...input, viewedOn: "2026-03-22" }, authority).state, "list");
  assert.equal(blockPicker({ ...input, viewedOn: "2026-03-23" }, authority).state, "empty");
});
