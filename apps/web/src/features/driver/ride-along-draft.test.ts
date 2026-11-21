import assert from "node:assert/strict";
import { test } from "node:test";
import { bindRideAlongSnapshot, chooseRideAlong, declaredRideAlongs, newRideAlongDraft, pinOfferAttempt, resetRideAlongConfirmation, rideAlongSnapshotKey } from "./ride-along-draft.ts";
import { createOfferSource, type OfferInput } from "./offer-source.ts";
test("new blank lists are not declarations, even when the current permitted household is explicitly empty", () => {
  const draft = newRideAlongDraft();
  assert.equal(declaredRideAlongs(draft, ["outbound", "return"], []), null);
  assert.equal(declaredRideAlongs(draft, ["outbound"], []), null);
});
test("driver can affirm nobody per offered leg; nonoffered leg has no phantom declaration", () => {
  const draft = newRideAlongDraft(); draft.outbound.confirmed = true;
  assert.deepEqual(declaredRideAlongs(draft, ["outbound"], []), { outbound: { confirmed: true, personIds: [] } });
  assert.equal(declaredRideAlongs(draft, ["outbound", "return"], []), null);
});
test("independent named outbound/return lists are preserved after each driver affirmation", () => {
  let draft = chooseRideAlong(newRideAlongDraft(), "outbound", "child", true, ["child", "adult"]);
  draft = chooseRideAlong(draft, "return", "adult", true, ["child", "adult"]);
  draft.outbound.confirmed = true; draft.return.confirmed = true;
  assert.deepEqual(declaredRideAlongs(draft, ["outbound", "return"], ["child", "adult"]), {
    outbound: { confirmed: true, personIds: ["child"] }, return: { confirmed: true, personIds: ["adult"] },
  });
});
test("changing a named rider invalidates that affirmation and cannot duplicate a seat", () => {
  let draft = newRideAlongDraft(); draft.outbound.confirmed = true; draft.return.confirmed = true;
  draft = chooseRideAlong(draft, "outbound", "child", true, ["child"]);
  assert.equal(draft.outbound.confirmed, false); assert.equal(draft.return.confirmed, true);
  draft = chooseRideAlong(draft, "outbound", "child", true, ["child"]);
  assert.deepEqual(draft.outbound.personIds, ["child"]);
  assert.equal(declaredRideAlongs(draft, ["outbound"], ["child"]), null);
});
test("changing vehicle/leg selection clears affirmation without quietly removing declared people", () => {
  const draft = newRideAlongDraft(); draft.outbound = { personIds: ["child"], confirmed: true }; draft.return.confirmed = true;
  const changed = resetRideAlongConfirmation(draft);
  assert.equal(changed.outbound.confirmed, false); assert.equal(changed.return.confirmed, false);
  assert.deepEqual(changed.outbound.personIds, ["child"]); assert.equal(draft.outbound.confirmed, true);
});
test("unavailable or revoked household picker cannot become an empty or foreign-person declaration", () => {
  let draft = newRideAlongDraft(); draft.outbound.confirmed = true;
  assert.equal(declaredRideAlongs(draft, ["outbound"], null), null);
  draft = chooseRideAlong(draft, "outbound", "foreign-person", true, ["own-person"]);
  assert.deepEqual(draft.outbound.personIds, []); assert.equal(draft.outbound.confirmed, false);
  draft.outbound = { personIds: ["previously-authorized"], confirmed: true };
  assert.equal(declaredRideAlongs(draft, ["outbound"], ["own-person"]), null);
});
test("review D1: confirmed empty list becomes unconfirmed when current picker adds a household child", () => {
  let draft = bindRideAlongSnapshot(newRideAlongDraft(), rideAlongSnapshotKey(7, [], "facts-v1"));
  draft.outbound.confirmed = true;
  assert.deepEqual(declaredRideAlongs(draft, ["outbound"], []), { outbound: { confirmed: true, personIds: [] } });
  draft = bindRideAlongSnapshot(draft, rideAlongSnapshotKey(8, [{ personId: "child", displayName: "Synthetic child" }], "facts-v2"));
  assert.equal(draft.outbound.confirmed, false); assert.equal(declaredRideAlongs(draft, ["outbound"], ["child"]), null);
});
test("review D1: unavailable then restored picker cannot resurrect earlier empty affirmation", () => {
  let draft = bindRideAlongSnapshot(newRideAlongDraft(), rideAlongSnapshotKey(7, [], "facts-v1")); draft.outbound.confirmed = true;
  draft = bindRideAlongSnapshot(draft, rideAlongSnapshotKey(7, null, "facts-v1"));
  assert.equal(declaredRideAlongs(draft, ["outbound"], null), null);
  draft = bindRideAlongSnapshot(draft, rideAlongSnapshotKey(7, [], "facts-v1"));
  assert.equal(draft.outbound.confirmed, false); assert.equal(declaredRideAlongs(draft, ["outbound"], []), null);
});
test("review D1: version or current name changes invalidate affirmation; display order alone does not", () => {
  const people = [{ personId: "adult", displayName: "Synthetic adult" }, { personId: "child", displayName: "Synthetic child" }];
  const key = rideAlongSnapshotKey(7, people, "facts-v1"); assert.equal(key, rideAlongSnapshotKey(7, [...people].reverse(), "facts-v1"));
  for (const changed of [rideAlongSnapshotKey(8, people, "facts-v1"), rideAlongSnapshotKey(7, [{ ...people[0]!, displayName: "Corrected name" }, people[1]!], "facts-v1")]) {
    const draft = bindRideAlongSnapshot(newRideAlongDraft(), key); draft.outbound.confirmed = true;
    assert.equal(bindRideAlongSnapshot(draft, changed).outbound.confirmed, false);
  }
});
test("review D1: refreshed input/vehicle/full-picker facts invalidate even unchanged visible names and tenant version", () => {
  const people = [{ personId: "adult", displayName: "Synthetic adult" }];
  const draft = bindRideAlongSnapshot(newRideAlongDraft(), rideAlongSnapshotKey(7, people, "actual-source-facts-v1"));
  draft.outbound.confirmed = true;
  const refreshed = bindRideAlongSnapshot(draft, rideAlongSnapshotKey(7, people, "actual-source-facts-v2"));
  assert.equal(refreshed.outbound.confirmed, false); assert.equal(declaredRideAlongs(refreshed, ["outbound"], ["adult"]), null);
});
test("review D2: refreshed host version cannot change pinned uncertain attempt key/body/version", async () => {
  const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const input: OfferInput = { occurrenceId: id(1), vehicleId: id(2), outbound: true, return: false, startPoint: "Synthetic origin",
    earliestLeave: "09:00", showPhoneOnDay: false, rideAlongs: { outbound: { confirmed: true, personIds: [id(3)] } } };
  let hostExpectedVersion = 7, keys = 0; const bodies: string[] = [];
  const pinned = pinOfferAttempt(input, hostExpectedVersion);
  const source = createOfferSource({ currentWard: () => id(4), currentSessionGeneration: () => "current", lifecycleSignal: new AbortController().signal,
    csrf: async () => "csrf", newCommandId: () => { keys++; return id(5); }, fetcher: async (_url, options) => {
      bodies.push(String(options?.body)); if (bodies.length === 1) throw Error("commit response uncertain");
      return Response.json({ family: "already_applied", offerId: id(6), committedVersion: 8 });
    } });
  assert.equal((await source.submit(pinned.input, pinned.expectedVersion)).kind, "uncertain");
  hostExpectedVersion = 8;
  assert.notEqual(hostExpectedVersion, pinned.expectedVersion);
  assert.equal((await source.submit(pinned.input, pinned.expectedVersion)).kind, "saved");
  assert.equal(keys, 1); assert.equal(bodies[0], bodies[1]); assert.equal(JSON.parse(bodies[1]!).expected_version, 7);
  input.rideAlongs.outbound!.personIds = [];
  assert.deepEqual(pinned.input.rideAlongs.outbound!.personIds, [id(3)]);
});
