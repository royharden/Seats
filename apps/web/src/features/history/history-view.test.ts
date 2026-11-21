import assert from "node:assert/strict";
import test from "node:test";
import { historyLines, riderHistoryLine } from "./history-view.ts";

test("history text keeps assigned facts/address removal and no driver for an unmet leg", () => {
  // what_bug_this_catches: inferring completion or exposing a stale driver on a with-leaders row.
  const row = { id: "ride", sunday: "2026-10-11", direction: "home" as const, state: "assigned" as const, lastShownAt: "2026-10-11T18:00:00Z", driverFirstName: "Carl", vehicle: "silver minivan", pickupAddress: null, requestedByName: null };
  assert.equal(riderHistoryLine(row).includes("address removed"), true);
  assert.equal(riderHistoryLine({ ...row, state: "with leaders" }).includes("Carl"), false);
  assert.deepEqual(historyLines({ kind: "driver", hasEarlier: false, rows: [{ sunday: "2026-10-11", basis: "did-not-count", partyCount: 3 }] }), ["2026-10-11 did not count; 3 parties"]);
  assert.deepEqual(historyLines({ kind: "driver", hasEarlier: false, rows: [{ sunday: "2026-10-11", basis: "did-not-count", partyCount: 3, releasedByDriver: true, annotations: ["driver no-show reported"] }] }), ["2026-10-11 did not count: you released it; 3 parties; driver no-show reported"]);
});
