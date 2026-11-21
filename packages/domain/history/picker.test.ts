import assert from "node:assert/strict";
import test from "node:test";
import { ASK_LEADERS, blockPicker, resolveListedPairing, type AnnouncedPairing, type CurrentPickerAuthority, type PickerInput } from "./picker.ts";

const row = (patch: Partial<AnnouncedPairing> = {}): AnnouncedPairing => ({ pairingId: "pair-tomas", subjectId: "priya", personId: "tomas", firstName: "Tomas", role: "driver", sunday: "2026-10-11", householdId: "brandt", published: true, noticeSent: true, ...patch });
const authority: CurrentPickerAuthority = { mayPickFor: (reader) => reader.id === "priya" && reader.subjectId === "priya" && reader.kind === "rider" };
const input: PickerInput = { reader: { id: "priya", subjectId: "priya", kind: "rider" }, viewedOn: "2026-10-12T04:00:00Z", announced: [row()] };

test("BL-068 picker requires announced, notice sent, retained past Sunday and opposite role", () => {
  // what_bug_this_catches: planned/unnotified/current/future/expired/unrelated/fellow-rider facts becoming a directory.
  const excluded = [
    row({ pairingId: "unpublished", published: false }), row({ pairingId: "unsent", noticeSent: false }),
    row({ pairingId: "future", sunday: "2026-10-18" }), row({ pairingId: "old", sunday: "2025-08-31" }),
    row({ pairingId: "other-subject", subjectId: "gareth" }), row({ pairingId: "fellow-rider", role: "rider" }),
  ];
  const picker = blockPicker({ ...input, announced: [...excluded, row({ phone: "PHONE-PRIVATE", address: "ADDRESS-PRIVATE" } as Partial<AnnouncedPairing>)] }, authority);
  assert.deepEqual(picker, { state: "list", people: [{ pairingId: "pair-tomas", label: "Tomas, driver", sunday: "2026-10-11", role: "driver" }], search: false, directory: false, absentPersonDisclosed: false, leaderRoute: ASK_LEADERS });
  assert.equal(JSON.stringify(picker).includes("brandt"), false); assert.equal(JSON.stringify(picker).includes("PRIVATE"), false);
  for (const excludedRow of excluded) assert.equal(resolveListedPairing({ ...input, announced: [excludedRow] }, excludedRow.pairingId, authority), null);
  const today = blockPicker({ ...input, viewedOn: "2026-10-12T03:59:59Z" }, authority);
  assert.equal(today.state, "empty");
});

test("BL-068 list and confirmation recheck current authority and return no graph mutation", () => {
  // what_bug_this_catches: confirming an old list after claim/separation/removal, or inventing block persistence in a picker.
  let current = true;
  const currentAuthority = { mayPickFor: () => current };
  const before = JSON.stringify(input);
  assert.equal(blockPicker(input).state, "refused");
  assert.deepEqual(resolveListedPairing(input, "pair-tomas", currentAuthority), { pairingId: "pair-tomas", subjectId: "priya", personId: "tomas", householdId: "brandt", role: "driver", sunday: "2026-10-11" });
  assert.equal(resolveListedPairing(input, "unknown-token", currentAuthority), null);
  current = false;
  assert.deepEqual(blockPicker(input, currentAuthority), { state: "refused" });
  assert.equal(resolveListedPairing(input, "pair-tomas", currentAuthority), null);
  assert.equal(JSON.stringify(input), before);
});

test("BL-068 driver sees retained rider first name; assisted owner/teen can select only drivers", () => {
  // what_bug_this_catches: offering other drivers to drivers, fellow riders to teens or an unowned assisted caseload.
  for (const kind of ["driver", "teen", "companionship"] as const) {
    const query: PickerInput = { ...input, reader: { id: kind === "companionship" ? "c-north" : "priya", subjectId: "priya", kind }, announced: [row(), row({ pairingId: "pair-noor", personId: "noor", firstName: "Noor", role: "rider" })] };
    const list = blockPicker(query, { mayPickFor: () => true });
    assert.equal(list.state, "list"); if (list.state !== "list") continue;
    assert.equal(list.people.length, 1); assert.equal(list.people[0]?.role, kind === "driver" ? "rider" : "driver");
  }
});

test("BL-068 no pairings gives the same leader route without search; repeat pairing uses latest Sunday", () => {
  // what_bug_this_catches: an empty list revealing account existence, or hidden old rows being selectable after deduplication.
  const empty = blockPicker({ ...input, announced: [] }, authority);
  assert.deepEqual(empty, { state: "empty", text: "nobody is available yet", search: false, directory: false, leaderRoute: ASK_LEADERS });
  const query = { ...input, announced: [row({ pairingId: "older", sunday: "2026-10-04" }), row()] };
  const list = blockPicker(query, authority);
  assert.equal(list.state === "list" && list.people.length, 1);
  assert.equal(resolveListedPairing(query, "older", authority), null);
});

test("an ambiguous pairing token cannot confirm a different person from the visible choice", () => {
  // what_bug_this_catches: two source rows sharing a token selecting the wrong block endpoint.
  const query = { ...input, announced: [row(), row({ personId: "another-driver", firstName: "Another" })] };
  assert.equal(blockPicker(query, authority).state, "empty");
  assert.equal(resolveListedPairing(query, "pair-tomas", authority), null);
});

test("a picker denial is only refused and does not say why", () => {
  // what_bug_this_catches: telling a caller that authority, the clock, or the role caused the refusal.
  const outsider = { ...input.reader, kind: "outsider" as "rider" };
  for (const picker of [blockPicker(input), blockPicker({ ...input, viewedOn: "not-a-date" }, authority), blockPicker({ ...input, reader: outsider }, authority)]) {
    assert.deepEqual(picker, { state: "refused" });
    assert.equal(JSON.stringify(picker).includes("reason"), false);
  }
  assert.equal(resolveListedPairing(input, "pair-tomas"), null);
});
