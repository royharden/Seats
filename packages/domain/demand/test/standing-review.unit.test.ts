/** Static-constructed ScriptTx cases. No actual DB, RLS, send or concurrency proof.
 * Execute only after INT authorizes the exact read-only dependency loader. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { bookStandingForSunday, confirmStandingChange, contactStandingAction, enrollStanding, screenStandingMessage } from "../src/standing-rides.ts";
import {
  StandingReviewTx, SQL, actionPayload, assertNoParticipantAddressed, chase, clock,
  command, contact, coordinator, enrollPayload, fixedClock, id, ids, worker,
} from "./standing-review.fixture.ts";

const received = new Date("2026-10-16T14:30:00.000Z");
const book = (tx: StandingReviewTx, occurrenceId = ids.sunday) => bookStandingForSunday(tx, worker, occurrenceId, clock, tx.deps);

// what_bug_this_catches: an accepting-any-SQL mock or prototype query could hide
// missing effects and bypass actual calendar own-DATA method/row custody.
test("fixture owns DATA query, refuses unknown SQL/arity, and returns detached rows", async () => {
  const tx = new StandingReviewTx();
  const descriptor = Object.getOwnPropertyDescriptor(tx, "query");
  assert.ok(descriptor && Object.hasOwn(descriptor, "value") && typeof descriptor.value === "function");
  const before = tx.domainState();
  await assert.rejects(tx.query("DELETE FROM standing_ride"), /Unrecognized standing fixture SQL/);
  await assert.rejects(tx.query(SQL.standing, [ids.tenant]), /exact bind arity/);
  const rows = await tx.query(SQL.standing, [ids.tenant, ids.standing]);
  rows[0]!.review_due = "2099-01-01";
  assert.deepEqual(tx.domainState(), before);
});

for (const [since, due] of [["2026-08-16", "2026-10-11"], ["2026-10-11", "2026-12-06"]]) {
  // what_bug_this_catches: eight civil weeks must not become eight days/months
  // or 56*24 UTC hours that shift the local date across the November DST change.
  test(`enrollment since ${since} records the independent 56-civil-day date ${due}`, async () => {
    const tx = new StandingReviewTx(false);
    const result = await enrollStanding(tx, coordinator, command(1, enrollPayload(since), 0), clock, tx.deps);
    assert.equal(result.family, "committed");
    assert.equal(tx.standings.size, 1); assert.equal(tx.receipts.size, 1);
    const stored = [...tx.standings.values()][0]!;
    assert.equal(stored.review_due, due); assert.equal(stored.since, since);
    assert.equal(stored.participant_id, ids.participant); assert.equal(stored.contact_id, ids.contact);
    assert.equal(stored.enrolled_by, ids.coordinator); assert.equal(stored.version, 1);
    assert.equal(tx.reviews.length, 0); assert.equal(tx.requests.size, 0); assert.equal(tx.outbox.length, 0);
    assert.deepEqual(tx.factsReads, [{ tenant: ids.tenant, people: [ids.participant, ids.contact], on: since }]);
    assertNoParticipantAddressed(tx);
  });
}

// what_bug_this_catches: random generated ids or stale expected_version must not
// make an exact command retry create a second enrollment or overwrite a receipt.
test("enrollment retry has one stored outcome and conflicting payload cannot reapply", async () => {
  const tx = new StandingReviewTx(false), envelope = command(2, enrollPayload(), 0);
  const first = await enrollStanding(tx, coordinator, envelope, clock, tx.deps);
  assert.equal(first.family, "committed"); const before = tx.domainState();
  const replay = await enrollStanding(tx, coordinator, envelope, clock, tx.deps);
  assert.deepEqual(replay, { family: "already_applied", commandId: envelope.command_id, committedVersion: 1 });
  assert.equal((await enrollStanding(tx, coordinator, { ...envelope, payload: { ...enrollPayload(), address_line: "Different fictional pickup" } }, clock, tx.deps)).family, "idempotency_conflict");
  assert.deepEqual(tx.domainState(), before); assert.equal(tx.receipts.size, 1); assert.equal(tx.factsReads.length, 1);
});

// what_bug_this_catches: a phoned answer must retain the contact as confirmer,
// the actual chase actor as recorder and the received instant, without impersonation.
test("review records named contact, actual phoned recorder, time and one effect across retry/conflict", async () => {
  const tx = new StandingReviewTx();
  const payload = { ...actionPayload("confirm_review"), source: "phoned", on_behalf_of: ids.contact };
  const envelope = command(3, payload);
  const first = await contactStandingAction(tx, chase, envelope, clock, received);
  assert.equal(first.family, "committed");
  assert.deepEqual(tx.reviews, [{ standingId: ids.standing, confirmedBy: ids.contact, recordedBy: ids.chase, source: "phoned", confirmedAt: received.toISOString(), previousDue: "2026-10-11", nextDue: "2026-12-11" }]);
  assert.equal(tx.standings.get(ids.standing)!.review_due, "2026-12-11");
  assert.equal(tx.standings.get(ids.standing)!.version, 2);
  const before = tx.domainState();
  assert.equal((await contactStandingAction(tx, chase, envelope, clock, received)).family, "already_applied");
  assert.equal((await contactStandingAction(tx, chase, { ...envelope, payload: { ...payload, action: "stop" } }, clock, received)).family, "idempotency_conflict");
  assert.deepEqual(tx.domainState(), before); assert.equal(tx.receipts.size, 1);
});

// Current SOURCE DEFAULT, not a new Roy decision: extension starts from the
// later of today's ward-local date and the existing future review due date.
test("current source default extends an already-future review due by 56 civil days", async () => {
  const tx = new StandingReviewTx(); tx.seedStanding({ review_due: "2026-11-01" });
  const result = await contactStandingAction(tx, contact, command(4, actionPayload("confirm_review")), clock, received);
  assert.equal(result.family, "committed"); assert.equal(tx.reviews[0]!.previousDue, "2026-11-01");
  assert.equal(tx.reviews[0]!.nextDue, "2026-12-27"); assert.equal(tx.reviews[0]!.recordedBy, ids.contact);
});

// what_bug_this_catches: lapse must retain the record and create a call item,
// rather than silently book, delete the rider or repeat a booking decision.
test("lapsed review records one unconfirmed standing decision/call and no request", async () => {
  const tx = new StandingReviewTx(), original = structuredClone(tx.standings.get(ids.standing));
  assert.deepEqual(await book(tx), { family: "committed", outcomes: [{ standingId: ids.standing, outcome: "unconfirmed_standing", requestId: null }] });
  assert.deepEqual(tx.standings.get(ids.standing), original); assert.equal(tx.requests.size, 0);
  assert.deepEqual([...tx.callItems.values()], [{ occurrenceId: ids.sunday, personId: ids.participant, reason: "unconfirmed_standing" }]);
  assert.equal(tx.booking(ids.sunday)!.outcome, "unconfirmed_standing");
  assert.equal(tx.occurrences.get(ids.sunday)!.input_version, 3);
  const before = tx.domainState(); assert.deepEqual(await book(tx), { family: "committed", outcomes: [] });
  assert.deepEqual(tx.domainState(), before); assertNoParticipantAddressed(tx);
});

// what_bug_this_catches: a no-phone rider must be confirmed via standing, not
// personally texted; explicitly declined return never becomes an active return leg.
test("current review books required legs once with pickup snapshot and no participant outbox", async () => {
  const tx = new StandingReviewTx(); tx.seedStanding({ review_due: "2026-11-01", return_leg: "declined" });
  const result = await book(tx); assert.equal(result.family, "committed");
  assert.equal(tx.requests.size, 1); assert.equal(tx.pickups.length, 1); assert.equal(tx.persons.length, 1);
  const request = [...tx.requests.values()][0]!;
  assert.equal(request.phase, "standing"); assert.equal(request.requestedBy, ids.participant);
  assert.deepEqual(tx.legs, [
    { requestId: request.requestId, leg: "outbound", intent: "required", state: "confirmed" },
    { requestId: request.requestId, leg: "return", intent: "declined", state: null },
  ]);
  assert.deepEqual(tx.riderLegs, [{ requestId: request.requestId, personId: ids.participant, leg: "outbound", occurrenceId: ids.sunday, active: true }]);
  assert.equal(tx.pickups[0]!.snapshotId, request.snapshotId); assert.equal(tx.pickups[0]!.address, "Fictional pickup");
  assert.equal(tx.occurrences.get(ids.sunday)!.input_version, 4); assert.equal(tx.bookings.size, 1);
  const before = tx.domainState(); assert.deepEqual(await book(tx), { family: "committed", outcomes: [] });
  assert.deepEqual(tx.domainState(), before); assert.equal(tx.outbox.length, 0); assertNoParticipantAddressed(tx);
});

// Current SOURCE DEFAULT, not a new Roy decision: Sunday date equal to review_due
// remains current; only a strictly later Sunday takes the lapsed-review branch.
test("current source default books on due-date equality", async () => {
  const tx = new StandingReviewTx(); tx.seedStanding({ review_due: "2026-10-11" });
  const result = await bookStandingForSunday(tx, worker, ids.due, fixedClock("2026-10-09T15:00:00.000Z"), tx.deps);
  assert.equal(result.family, "committed"); assert.equal(tx.booking(ids.due)!.outcome, "booked");
  assert.equal(tx.callItems.size, 0); assert.equal(tx.requests.size, 1);
});

// what_bug_this_catches: leaving out one Sunday must cancel that request's active
// legs, preserve the other Sunday, and bump only the affected occurrence/request.
test("leave-out withdraws only the selected future booking with a durable outcome", async () => {
  const tx = new StandingReviewTx(); tx.seedStanding({ review_due: "2026-11-01" });
  await book(tx); await book(tx, ids.next);
  const selected = tx.booking(ids.sunday)!.requestId!, other = tx.booking(ids.next)!.requestId!;
  const otherBefore = structuredClone([tx.requests.get(other), tx.booking(ids.next), tx.legs.filter(l => l.requestId === other), tx.occurrences.get(ids.next)]);
  const start = tx.log.length;
  const envelope = command(5, { ...actionPayload("leave_out"), local_date: "2026-10-18" });
  assert.equal((await contactStandingAction(tx, contact, envelope, clock, received)).family, "committed");
  assert.equal(tx.exclusions.size, 1); assert.equal(tx.booking(ids.sunday)!.outcome, "excluded");
  assert.equal(tx.booking(ids.sunday)!.requestId, null); assert.equal(tx.requests.get(selected)!.version, 2);
  assert.ok(tx.legs.filter(l => l.requestId === selected).every(l => l.state === "cancelled" && l.reason === "withdrawn"));
  assert.ok(tx.riderLegs.filter(l => l.requestId === selected).every(l => !l.active));
  assert.deepEqual([tx.requests.get(other), tx.booking(ids.next), tx.legs.filter(l => l.requestId === other), tx.occurrences.get(ids.next)], otherBefore);
  assert.equal(tx.standings.get(ids.standing)!.stopped_at, null); assert.equal(tx.outbox.length, 1);
  assert.deepEqual(tx.outbox[0]!.payload, { standing_id: ids.standing, local_date: "2026-10-18", withdrawn_requests: [selected] });
  const sequence = tx.log.slice(start).map(q => q.statement);
  assert.ok(sequence.indexOf("occurrence") < sequence.indexOf("standing"), "calendar lock precedes standing lock");
  const before = tx.domainState(); assert.equal((await contactStandingAction(tx, contact, envelope, clock, received)).family, "already_applied");
  assert.deepEqual(tx.domainState(), before); assertNoParticipantAddressed(tx);
});

// what_bug_this_catches: an exclusion created before booking must not stop the
// standing series or make the following Sunday inherit the exclusion.
test("leave-out before booking excludes one occurrence and leaves the next bookable", async () => {
  const tx = new StandingReviewTx(); tx.seedStanding({ review_due: "2026-11-01" });
  await contactStandingAction(tx, contact, command(6, { ...actionPayload("leave_out"), local_date: "2026-10-18" }), clock, received);
  await book(tx); await book(tx, ids.next);
  assert.equal(tx.booking(ids.sunday)!.outcome, "excluded"); assert.equal(tx.booking(ids.next)!.outcome, "booked");
  assert.equal(tx.requests.size, 1); assert.equal([...tx.requests.values()][0]!.occurrenceId, ids.next);
  assertNoParticipantAddressed(tx);
});

// what_bug_this_catches: stopping future bookings must retain old standing and
// past ride history, withdraw future legs, and never silently rebook later dates.
test("stop preserves past history and the standing record while releasing future booking", async () => {
  const tx = new StandingReviewTx(); tx.seedStanding({ review_due: "2026-11-01" });
  const past = tx.seedPastBooking(); await book(tx);
  const old = structuredClone([tx.requests.get(past), tx.booking(ids.past), tx.legs.filter(l => l.requestId === past), tx.riderLegs.filter(l => l.requestId === past)]);
  const future = tx.booking(ids.sunday)!.requestId!;
  assert.equal((await contactStandingAction(tx, contact, command(7, actionPayload("stop")), clock, received)).family, "committed");
  assert.equal(tx.standings.size, 1); assert.equal(tx.standings.get(ids.standing)!.stopped_at!.toISOString(), received.toISOString());
  assert.deepEqual([tx.requests.get(past), tx.booking(ids.past), tx.legs.filter(l => l.requestId === past), tx.riderLegs.filter(l => l.requestId === past)], old);
  assert.equal(tx.booking(ids.sunday)!.outcome, "stopped"); assert.equal(tx.booking(ids.sunday)!.requestId, null);
  assert.ok(tx.riderLegs.filter(l => l.requestId === future).every(l => !l.active));
  assert.equal(tx.outbox.length, 1); assert.equal(tx.outbox[0]!.intent, "demand.standing_stopped");
  assert.deepEqual(tx.outbox[0]!.payload, { standing_id: ids.standing, withdrawn_requests: [future] });
  await book(tx, ids.later); assert.equal(tx.booking(ids.later)!.outcome, "stopped");
  assert.equal(tx.requests.size, 2); assertNoParticipantAddressed(tx);
});

for (const [label, sender] of [["unknown", ids.outsider], ["no sender", null], ["participant", ids.participant]] as const) {
  // what_bug_this_catches: an inbound name/number cannot become contact authority.
  test(`${label} sender is neutral, changes nothing and never becomes the contact`, async () => {
    const tx = new StandingReviewTx(), before = tx.domainState();
    const result = await screenStandingMessage(tx, worker, command(8, { standing_id: ids.standing, sender_person_id: sender, intent: "confirm_review" }));
    assert.deepEqual(result, { family: "ignored", reply: "neutral" });
    assert.deepEqual(tx.domainState(), before); assert.equal(tx.receipts.size, 0);
  });
}

// what_bug_this_catches: guards that fail only after mutation, or missing facts
// defaulted to adults/consent, could enroll or book someone without current facts.
for (const [label, missing] of [["participant", ids.participant], ["contact", ids.contact]]) {
  test(`missing ${label} facts refuse enrollment with only a durable refusal receipt`, async () => {
    const tx = new StandingReviewTx(false); tx.missingFacts.add(missing!); const before = tx.domainState();
    assert.deepEqual(await enrollStanding(tx, coordinator, command(9, enrollPayload(), 0), clock, tx.deps), { family: "missing_fact", fact: "member_facts" });
    assert.deepEqual(tx.domainState(), before); assert.equal(tx.receipts.size, 1);
    assert.equal([...tx.receipts.values()][0]!.committed_version, 0);
  });
}

test("foreign tenant and missing enrollment capability cannot create domain effects", async () => {
  for (const denied of ["tenant", "capability"]) {
    const tx = new StandingReviewTx(false), before = tx.domainState();
    const actor = denied === "capability" ? { ...coordinator, capabilities: [] } : coordinator;
    const envelope = command(10, enrollPayload(), 0, denied === "tenant" ? id(99) : ids.tenant);
    assert.deepEqual(await enrollStanding(tx, actor, envelope, clock, tx.deps), { family: "forbidden" });
    assert.deepEqual(tx.domainState(), before); assert.equal(tx.receipts.size, 1); assert.equal(tx.factsReads.length, 0);
  }
});

test("screen/booking capability and tenant/facts guards have no business effects", async () => {
  const tx = new StandingReviewTx(), before = tx.domainState();
  assert.deepEqual(await screenStandingMessage(tx, { ...worker, capabilities: [] }, command(11, {})), { family: "forbidden" });
  assert.deepEqual(await screenStandingMessage(tx, worker, command(12, {}, 1, id(99))), { family: "forbidden" });
  assert.deepEqual(await bookStandingForSunday(tx, { ...worker, capabilities: [] }, ids.sunday, clock, tx.deps), { family: "forbidden" });
  assert.equal(tx.log.length, 0);
  assert.deepEqual(await bookStandingForSunday(tx, { ...worker, tenantId: id(99) }, ids.sunday, clock, tx.deps), { family: "committed", outcomes: [] });
  tx.missingFacts.add(ids.participant);
  assert.deepEqual(await book(tx), { family: "missing_fact", fact: "member_facts" });
  assert.deepEqual(tx.domainState(), before); assert.equal(tx.receipts.size, 0);
});

for (const actorId of [ids.participant, ids.outsider]) {
  test(`noncontact ${actorId} cannot confirm review or stop the standing record`, async () => {
    for (const action of ["confirm_review", "stop"] as const) {
      const tx = new StandingReviewTx(), before = tx.domainState();
      assert.deepEqual(await contactStandingAction(tx, { ...contact, actorId }, command(13, actionPayload(action)), clock, received), { family: "forbidden" });
      assert.deepEqual(tx.domainState(), before); assert.equal(tx.receipts.size, 1);
    }
  });
}

// what_bug_this_catches: G1 change confirmation belongs to the named contact,
// including after a missed close; participant/unknown actor cannot clear its flag.
test("only the named contact confirms a moved standing booking, with replay isolation", async () => {
  const tx = new StandingReviewTx(); tx.seedStanding({ review_due: "2026-11-01" }); await book(tx);
  tx.booking(ids.sunday)!.changeStatus = "not_confirmed";
  const payload = { standing_id: ids.standing, occurrence_id: ids.sunday };
  const before = tx.domainState();
  assert.deepEqual(await confirmStandingChange(tx, { ...contact, actorId: ids.participant }, command(14, payload), clock), { family: "forbidden" });
  assert.deepEqual(tx.domainState(), before);
  const envelope = command(15, payload);
  assert.deepEqual(await confirmStandingChange(tx, contact, envelope, clock), { family: "committed", changeStatus: "confirmed" });
  assert.equal(tx.booking(ids.sunday)!.changeStatus, "confirmed");
  const after = tx.domainState(); assert.equal((await confirmStandingChange(tx, contact, envelope, clock)).family, "already_applied");
  assert.deepEqual(tx.domainState(), after); assertNoParticipantAddressed(tx);
});

// what_bug_this_catches: no-text assertions must inspect a nonempty outbox and
// the assertion itself must reject an explicitly addressed no-phone participant.
test("participant-address guard rejects a deliberately unsafe addressed outbox control", () => {
  const tx = new StandingReviewTx();
  tx.outbox.push({ commandId: id(90), intent: "synthetic.guard.negative", payload: { to_person_id: ids.participant }, createdAt: clock.now().toISOString() });
  assert.throws(() => assertNoParticipantAddressed(tx), /no personal recipient/);
});
