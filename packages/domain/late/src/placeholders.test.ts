import assert from "node:assert/strict";
import { test } from "node:test";
import { settleYes, type InsertionOffer, type InsertionState, type YesCommand } from "./insertion.ts";
import { placeholderWp05, placeholderWp06, placeholderWp07, WP05_PLACEHOLDER, WP06_PLACEHOLDER, WP07_PLACEHOLDER } from "./placeholders.ts";
import { tick } from "../../../../apps/worker/src/timers/src/tick.ts";
import { returnAfterNotBoarded } from "../../travel/src/day-of.ts";

const offer: InsertionOffer = {
  offerId: "o-daniel",
  requestId: "ana",
  driverId: "daniel",
  promptId: "prompt-ana",
  version: 3,
  status: "targeted",
  targetedAt: "2026-10-11T09:40:00-04:00",
  waitUntil: "2026-10-11T09:55:00-04:00",
};

const yes: YesCommand = {
  commandId: "c1",
  actorId: "daniel",
  offerId: "o-daniel",
  promptId: "prompt-ana",
  payloadDigest: "digest-c1",
  receiptAt: "2026-10-11T09:50:00-04:00",
  expectedOfferVersion: 3,
  expectedInputVersion: 7,
  expectedProgressVersion: 2,
};

function stateFrom(route: ReturnType<typeof placeholderWp05>, now: string): InsertionState {
  return {
    now,
    lateClose: "2026-10-11T10:15:00-04:00",
    inputVersion: 7,
    progressVersion: 2,
    progress: route.progress,
    departed: route.departed,
    routeOrigin: route.routeOrigin,
    routeVerdict: route.verdict === "missing_fact" ? "missing_fact" : route.verdict,
    announcedCommitmentsUnchanged: true,
    offers: [offer],
    commitments: [],
    receipts: {},
    noticesPending: [],
  };
}

test("PLACEHOLDER WP-05 unknown progress blocks the YES", () => {
  const route = placeholderWp05({
    progress: "unknown",
    departed: true,
    routeOrigin: "remaining",
    supportAllows: true,
  });
  assert.equal(route.source, WP05_PLACEHOLDER);
  const settled = settleYes(stateFrom(route, "2026-10-11T09:50:00-04:00"), [yes]);
  assert.equal(settled.commitments.length, 0);
  assert.equal(settled.receipts.c1?.result.code, "time_unverified");
});

test("PLACEHOLDER WP-05 allows a known remaining route", () => {
  const route = placeholderWp05({
    progress: "known",
    departed: true,
    routeOrigin: "remaining",
    supportAllows: true,
  });
  const settled = settleYes(stateFrom(route, "2026-10-11T09:50:00-04:00"), [yes]);
  assert.equal(settled.commitments.length, 1);
});

test("PLACEHOLDER WP-06 defers a quiet-hours farm-out", () => {
  const clock = placeholderWp06("2026-10-11T10:00:00-04:00", {
    start: "2026-10-11T09:00:00-04:00",
    end: "2026-10-11T10:30:00-04:00",
  });
  assert.equal(clock.source, WP06_PLACEHOLDER);
  assert.equal(clock.duringQuiet, true);
  const result = tick(clock.now, [offer], 0, clock.quiet);
  assert.deepEqual(result.deferredOfferIds, ["o-daniel"]);
  assert.deepEqual(result.farmOutOfferIds, []);
});

test("PLACEHOLDER WP-07 keeps the return assigned after not boarded", () => {
  const assignment = placeholderWp07({
    requestId: "ana",
    assignedDriverId: "daniel",
    returnAssigned: true,
  });
  assert.equal(assignment.source, WP07_PLACEHOLDER);
  const after = returnAfterNotBoarded();
  assert.equal(assignment.returnAssigned, true);
  assert.equal(after.returnAssigned, true);
  assert.equal(after.completed, false);
});
