import assert from "node:assert/strict";
import { test } from "node:test";
import {
  intakeNewRequest,
  noteOfferReply,
  orderOpenRequests,
  riderYesBeforeResolve,
  settleYes,
  waitUntilFor,
  type InsertionOffer,
  type InsertionState,
  type YesCommand,
} from "./insertion.ts";
import { dispatchDecision, offerWaitMs, phaseAt, type LateBounds } from "./phase.ts";

const bounds: LateBounds = {
  ordinaryClose: "2026-10-10T16:00:00-04:00",
  reSolveCutoff: "2026-10-11T08:30:00-04:00",
  lateClose: "2026-10-11T10:15:00-04:00",
  requestCutoff: "2026-10-11T10:30:00-04:00",
  meetingStart: "2026-10-11T11:00:00-04:00",
};

function offer(partial: Partial<InsertionOffer> & Pick<InsertionOffer, "offerId" | "driverId">): InsertionOffer {
  return {
    requestId: "ana",
    promptId: "prompt-ana",
    version: 3,
    status: "targeted",
    targetedAt: "2026-10-11T09:10:00-04:00",
    waitUntil: null,
    ...partial,
  };
}

function state(partial: Partial<InsertionState> = {}): InsertionState {
  return {
    now: "2026-10-11T09:14:00-04:00",
    lateClose: bounds.lateClose,
    inputVersion: 7,
    progressVersion: 2,
    progress: "known",
    departed: true,
    routeOrigin: "remaining",
    routeVerdict: "allow",
    announcedCommitmentsUnchanged: true,
    offers: [],
    commitments: [],
    receipts: {},
    noticesPending: [],
    ...partial,
  };
}

function yes(partial: Partial<YesCommand> & Pick<YesCommand, "commandId" | "actorId" | "offerId">): YesCommand {
  return {
    promptId: "prompt-ana",
    payloadDigest: `digest-${partial.commandId}`,
    receiptAt: "2026-10-11T09:14:00-04:00",
    expectedOfferVersion: 3,
    expectedInputVersion: 7,
    expectedProgressVersion: 2,
    ...partial,
  };
}

test("BL-027 A1 targeted YES commits one assignment", () => {
  const settled = settleYes(state({ offers: [offer({ offerId: "o-daniel", driverId: "daniel" })] }), [
    yes({ commandId: "c1", actorId: "daniel", offerId: "o-daniel", receiptAt: "2026-10-11T09:14:00-04:00" }),
  ]);
  assert.equal(settled.commitments.length, 1);
  assert.equal(settled.commitments[0]?.driverId, "daniel");
  assert.equal(settled.receipts.c1?.result.visible.requesterStatus, "assigned");
});

test("BL-027 A2 NO farms out immediately and silence waits", () => {
  const targeted = offer({ offerId: "o-daniel", driverId: "daniel", targetedAt: "2026-10-11T09:40:00-04:00" });
  const waitUntil = waitUntilFor("2026-10-11T09:40:00-04:00", bounds.lateClose);
  const open = { ...targeted, waitUntil };
  const no = noteOfferReply(open, "NO", "2026-10-11T09:41:00-04:00");
  assert.equal(no.farmOutNow, true);
  assert.equal(no.refusal, false);
  const silent = noteOfferReply(open, "silence", "2026-10-11T09:41:00-04:00");
  assert.equal(silent.farmOutNow, false);
  assert.equal(silent.offer.status, "targeted");
  const expired = noteOfferReply(open, "silence", "2026-10-11T09:56:00-04:00");
  assert.equal(expired.farmOutNow, true);
  assert.equal(expired.refusal, false);
});

test("BL-027 A3 one YES wins and the other sees covered without contact facts", () => {
  const settled = settleYes(
    state({
      now: "2026-10-11T09:50:00-04:00",
      offers: [
        offer({ offerId: "o-ruth", driverId: "ruth", targetedAt: "2026-10-11T09:40:00-04:00" }),
        offer({ offerId: "o-samir", driverId: "samir", targetedAt: "2026-10-11T09:40:00-04:00" }),
      ],
    }),
    [
      yes({ commandId: "ruth-yes", actorId: "ruth", offerId: "o-ruth", receiptAt: "2026-10-11T09:50:01-04:00" }),
      yes({ commandId: "samir-yes", actorId: "samir", offerId: "o-samir", receiptAt: "2026-10-11T09:50:00-04:00" }),
    ],
  );
  assert.equal(settled.commitments.length, 1);
  assert.equal(settled.commitments[0]?.driverId, "samir");
  const loser = settled.receipts["ruth-yes"]?.result;
  assert.equal(loser?.code, "already_covered");
  assert.equal(loser?.visible.driverText, "covered");
  assert.equal(JSON.stringify(loser?.visible).includes("ruth"), false);
  assert.equal(JSON.stringify(loser?.visible).includes("phone"), false);
  assert.equal(JSON.stringify(loser?.visible).includes("address"), false);
  assert.equal(settled.noticesPending.length, 1);
  const resumed = settleYes(settled, []);
  assert.equal(resumed.commitments.length, 1);
});

test("BL-027 A4 a changed offer commits nothing", () => {
  const settled = settleYes(state({ offers: [offer({ offerId: "o-daniel", driverId: "daniel", version: 4 })] }), [
    yes({ commandId: "stale", actorId: "daniel", offerId: "o-daniel" }),
  ]);
  assert.equal(settled.commitments.length, 0);
  assert.equal(settled.receipts.stale?.result.code, "version_conflict");
  assert.equal(settled.receipts.stale?.result.visible.leaderText, "changed or unavailable");
});

test("BL-027 A5 lock-time cutoff is strict", () => {
  const open = state({
    now: "2026-10-11T10:14:59-04:00",
    offers: [offer({ offerId: "o-daniel", driverId: "daniel" })],
  });
  const accepted = settleYes(open, [yes({ commandId: "in-time", actorId: "daniel", offerId: "o-daniel", receiptAt: "2026-10-11T10:14:59-04:00" })]);
  assert.equal(accepted.commitments.length, 1);
  const lateClock = state({
    now: "2026-10-11T10:15:00-04:00",
    offers: [offer({ offerId: "o-ruth", driverId: "ruth" })],
  });
  const refused = settleYes(lateClock, [
    yes({ commandId: "late-receipt", actorId: "ruth", offerId: "o-ruth", receiptAt: "2026-10-11T10:14:00-04:00" }),
  ]);
  assert.equal(refused.commitments.length, 0);
  assert.equal(refused.receipts["late-receipt"]?.result.code, "cutoff_closed");
  assert.equal(refused.receipts["late-receipt"]?.result.visible.driverText, "expired");
  assert.equal(refused.offers[0]?.status, "expired");
});

test("BL-027 A6 leaders then refusal", () => {
  const first = intakeNewRequest("2026-10-11T10:20:00-04:00", bounds.lateClose, bounds.requestCutoff);
  assert.deepEqual(first, { code: "with_leaders", politeReply: true, created: true });
  const second = intakeNewRequest("2026-10-11T10:35:00-04:00", bounds.lateClose, bounds.requestCutoff);
  assert.deepEqual(second, { code: "refused", created: false, leaderContact: true });
});

test("BL-027 A5 unreadable post-lock time or cutoff cannot commit a YES", () => {
  // Regression: NaN >= cutoff (or time >= NaN) was false, allowing a commitment.
  for (const clock of [
    { now: "unavailable" },
    { now: "" },
    { lateClose: "unavailable" },
    { lateClose: "" },
  ]) {
    const initial = state({
      ...clock,
      offers: [offer({ offerId: "o-daniel", driverId: "daniel" })],
    });
    const settled = settleYes(initial, [
      yes({ commandId: "unverified-clock", actorId: "daniel", offerId: "o-daniel" }),
    ]);
    assert.equal(settled.receipts["unverified-clock"]?.result.code, "time_unverified");
    assert.equal(settled.receipts["unverified-clock"]?.result.visible.driverText, "unverified");
    assert.deepEqual(settled.commitments, []);
    assert.deepEqual(settled.noticesPending, []);
    assert.deepEqual(settled.offers, initial.offers);
    assert.deepEqual(initial.receipts, {});
  }
});

test("BL-027 G1 unknown progress and morning origin do not commit", () => {
  const unknown = settleYes(
    state({ progress: "unknown", offers: [offer({ offerId: "o-daniel", driverId: "daniel" })] }),
    [yes({ commandId: "unknown", actorId: "daniel", offerId: "o-daniel" })],
  );
  assert.equal(unknown.receipts.unknown?.result.code, "time_unverified");
  const morning = settleYes(
    state({ routeOrigin: "morning", offers: [offer({ offerId: "o-daniel", driverId: "daniel" })] }),
    [yes({ commandId: "morning", actorId: "daniel", offerId: "o-daniel" })],
  );
  assert.equal(morning.receipts.morning?.result.code, "known_policy_denial");
  assert.equal(morning.commitments.length, 0);
});

test("BL-027 G3 and G4 only an open flagged request is first, with no extra wait", () => {
  const ordered = orderOpenRequests([
    { requestId: "silent", status: "silent", flagged: true, openedAt: "2026-10-11T09:00:00-04:00" },
    { requestId: "plain", status: "open", flagged: false, openedAt: "2026-10-11T09:01:00-04:00" },
    { requestId: "flagged", status: "open", flagged: true, openedAt: "2026-10-11T09:05:00-04:00" },
    { requestId: "withdrawn", status: "withdrawn", flagged: true, openedAt: "2026-10-11T08:00:00-04:00" },
  ]);
  assert.deepEqual(ordered.map((item) => item.requestId), ["flagged", "plain"]);
  assert.equal(offerWaitMs("2026-10-11T09:00:00-04:00", bounds.lateClose), 15 * 60 * 1000);
});

test("BL-027 G5 short wait and quiet-hours leaders", () => {
  assert.equal(offerWaitMs("2026-10-11T10:05:00-04:00", bounds.lateClose), 5 * 60 * 1000);
  const quiet = { start: "2026-10-11T07:00:00-04:00", end: "2026-10-11T10:20:00-04:00" };
  assert.equal(dispatchDecision("2026-10-11T09:00:00-04:00", "2026-10-11T08:30:00-04:00", bounds.lateClose, quiet), "leaders_only");
});

test("BL-027 G6 a YES before the re-solve cutoff needs no driver opt-in", () => {
  assert.equal(phaseAt("2026-10-11T08:29:59-04:00", bounds), "late_demand");
  assert.equal(phaseAt("2026-10-11T08:30:00-04:00", bounds), "insertion");
  const joined = riderYesBeforeResolve("2026-10-11T08:00:00-04:00", bounds.ordinaryClose, bounds.reSolveCutoff);
  assert.deepEqual(joined, { code: "joins_resolve", driverOptInRequired: false });
});

test("an exact command retry returns the original receipt", () => {
  const initial = state({ offers: [offer({ offerId: "o-daniel", driverId: "daniel" })] });
  const command = yes({ commandId: "c1", actorId: "daniel", offerId: "o-daniel" });
  const once = settleYes(initial, [command]);
  const twice = settleYes(once, [command]);
  assert.equal(twice.commitments.length, 1);
  assert.equal(twice.receipts.c1?.result.code, "already_applied");
  const changed = settleYes(once, [{ ...command, payloadDigest: "other" }]);
  assert.equal(changed.receipts.c1?.result.code, "idempotency_conflict");
});

for (const context of [
  { name: "missing", promptId: undefined },
  { name: "empty", promptId: "" },
  { name: "unrelated", promptId: "weekly-confirmation" },
  { name: "another offer", promptId: "prompt-return" },
]) {
  test(`BL-027 addressed YES refuses ${context.name} prompt without effects or identifying facts`, () => {
    // Regression: an offerId alone used to commit even when YES belonged to another context.
    const initial = state({
      offers: [
        offer({ offerId: "o-outbound", driverId: "daniel", promptId: "prompt-outbound" }),
        offer({ offerId: "o-return", driverId: "daniel", requestId: "ana-return", promptId: "prompt-return" }),
      ],
    });
    const command = yes({
      commandId: "wrong-context",
      actorId: "daniel",
      offerId: "o-outbound",
      promptId: context.promptId,
    });
    if (context.promptId === undefined) delete command.promptId;
    const settled = settleYes(initial, [command]);
    assert.equal(settled.receipts[command.commandId]?.result.code, "offer_no_longer_available");
    assert.equal(settled.receipts[command.commandId]?.result.requestId, null);
    assert.deepEqual(settled.receipts[command.commandId]?.result.visible, { driverText: "offer changed" });
    assert.deepEqual(settled.commitments, []);
    assert.deepEqual(settled.noticesPending, []);
    assert.deepEqual(settled.offers, initial.offers);
    assert.deepEqual(initial.receipts, {});
  });
}

test("BL-027 exact addressed YES chooses only that offer among the driver's open contexts", () => {
  const settled = settleYes(state({
    offers: [
      offer({ offerId: "o-outbound", driverId: "daniel", promptId: "prompt-outbound" }),
      offer({ offerId: "o-return", driverId: "daniel", requestId: "ana-return", promptId: "prompt-return" }),
    ],
  }), [yes({ commandId: "addressed", actorId: "daniel", offerId: "o-outbound", promptId: "prompt-outbound" })]);
  assert.equal(settled.receipts.addressed?.result.code, "committed");
  assert.equal(settled.commitments.length, 1);
  assert.equal(settled.commitments[0]?.offerId, "o-outbound");
  assert.deepEqual(settled.noticesPending, ["commitment:ana:o-outbound"]);
  assert.equal(settled.offers.find((item) => item.offerId === "o-return")?.status, "targeted");
});

test("BL-027 refused prompt replay and digest conflict never turn the same intent into a commitment", () => {
  const initial = state({ offers: [offer({ offerId: "o-daniel", driverId: "daniel" })] });
  const command = yes({ commandId: "refused", actorId: "daniel", offerId: "o-daniel", promptId: "unrelated" });
  const refused = settleYes(initial, [command]);
  assert.equal(refused.receipts.refused?.result.code, "offer_no_longer_available");
  const replay = settleYes(refused, [command]);
  assert.equal(replay.receipts.refused?.result.code, "already_applied");
  assert.deepEqual(replay.receipts.refused?.result.visible, { driverText: "offer changed" });
  const conflict = settleYes(replay, [{ ...command, promptId: "prompt-ana", payloadDigest: "corrected-context" }]);
  assert.equal(conflict.receipts.refused?.result.code, "idempotency_conflict");
  assert.deepEqual(conflict.commitments, []);
  assert.deepEqual(conflict.noticesPending, []);
  const fresh = settleYes(conflict, [yes({ commandId: "new-intent", actorId: "daniel", offerId: "o-daniel" })]);
  assert.equal(fresh.receipts["new-intent"]?.result.code, "committed");
  assert.equal(fresh.commitments.length, 1);
  assert.equal(fresh.noticesPending.length, 1);
});
