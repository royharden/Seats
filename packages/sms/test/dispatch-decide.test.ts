/** Dispatch decisions and callbacks. No network and no Twilio. */
import assert from "node:assert/strict";
import test from "node:test";
import { applyCallback, decideSend, type OutboundIntent } from "../src/dispatch.ts";
import { nextQuietOpening } from "../src/quiet.ts";

const zone = "America/New_York";
const day = new Date("2026-10-23T16:00:00Z");
const night = new Date("2026-10-23T02:00:00Z");
const revisions = { occurrence: 1, plan: 1, contact: 1, template: 1 };

function intent(patch: Partial<OutboundIntent> = {}): OutboundIntent {
  return {
    id: "intent",
    purpose: "ride",
    quietClass: "routine",
    userInitiatedOtp: false,
    rideConsent: true,
    stopAll: false,
    carrierBlocked: false,
    pinned: revisions,
    current: revisions,
    expiresAt: null,
    priorAttempt: "none",
    ...patch,
  };
}

test("item 1 suppresses, expires, reconciles, and leaves carrier confirmation to the provider", () => {
  // what_bug_this_catches: a stopped, blocked, stale, or already settled ride still being sent.
  const carrierPurpose = decideSend(intent({ purpose: "carrier_opt_out_confirmation" }), day, zone);
  const carrierClass = decideSend(intent({ quietClass: "carrier_opt_out_confirmation" }), day, zone);
  assert.equal(carrierPurpose.effect, "provider_owned");
  assert.equal(carrierClass.effect, "provider_owned");
  assert.equal(decideSend(intent({ priorAttempt: "uncertain" }), day, zone).effect, "reconcile");
  assert.equal(decideSend(intent({ priorAttempt: "uncertain" }), day, zone).callAction, true);
  assert.equal(decideSend(intent({ priorAttempt: "delivered" }), day, zone).effect, "already_settled");
  assert.equal(decideSend(intent({ priorAttempt: "mock_accepted" }), day, zone).effect, "already_settled");
  assert.equal(decideSend(intent({ stopAll: true }), day, zone).reason, "stop_all");
  assert.equal(decideSend(intent({ carrierBlocked: true }), day, zone).reason, "carrier_block");
  assert.equal(decideSend(intent({ rideConsent: false }), day, zone).reason, "no_ride_consent");
  const otp = decideSend(intent({ purpose: "user_otp" }), day, zone);
  assert.equal(otp.reason, "otp_not_user_initiated");
  assert.equal(otp.callAction, false);
  assert.equal(decideSend(intent({ pinned: { ...revisions, plan: 2 } }), day, zone).reason, "stale_revision");
  assert.equal(decideSend(intent({ expiresAt: "2026-10-23T16:00:00.000Z" }), day, zone).effect, "expire");
});

test("item 2 holds routine and first assignment during quiet hours and lets urgent classes through", () => {
  // what_bug_this_catches: a cancellation held overnight, or a routine ride sent at 22:00 New York.
  const routine = decideSend(intent(), night, zone);
  assert.equal(routine.effect, "hold");
  assert.equal(routine.callAction, false);
  assert.equal(routine.reopenAt, nextQuietOpening(night, zone).toISOString());
  const first = decideSend(intent({ quietClass: "first_assignment" }), night, zone);
  assert.equal(first.effect, "hold");
  assert.equal(first.callAction, true);
  assert.equal(decideSend(intent({ quietClass: "cancellation" }), night, zone).effect, "mock_submit");
  assert.equal(decideSend(intent({ quietClass: "changed_pickup" }), night, zone).effect, "mock_submit");
});

test("item 3 keeps delivery final and labels every mock mode as mock delivery", () => {
  // what_bug_this_catches: a later failure downgrading delivered, or a mock receipt labeled as a carrier send.
  const failed = { kind: "failed" as const, observedAt: "2026-10-23T16:05:00Z" };
  assert.equal(applyCallback("delivered", failed), "delivered");
  for (const state of ["uncertain", "mock_accepted", "definite_reject", "delivered"] as const) {
    assert.equal(applyCallback(state, { kind: "delivered", observedAt: "2026-10-23T16:05:00Z" }), "delivered");
  }
  assert.equal(applyCallback("uncertain", failed), "definite_reject");
  assert.equal(applyCallback("mock_accepted", { kind: "undelivered", observedAt: "2026-10-23T16:05:00Z" }), "definite_reject");
  assert.equal(applyCallback("definite_reject", failed), "definite_reject");
  for (const mode of ["accept", "definite_reject", "timeout_after_possible_accept"] as const) {
    const decision = decideSend(intent(), day, zone, mode);
    assert.equal(decision.effect, "mock_submit");
    assert.equal(decision.mock?.label, "mock delivery");
  }
});
