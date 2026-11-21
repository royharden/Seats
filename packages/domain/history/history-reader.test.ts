/** Who may read one subject's history. No database. */
import assert from "node:assert/strict";
import test from "node:test";
import { canReadSubjectHistory, type HistoryReader } from "./projection.ts";

const subjectId = "subject";
const householdId = "house";

function reader(kind: HistoryReader["kind"], patch: Partial<HistoryReader> = {}): HistoryReader {
  return { id: "reader", kind, householdId, subjectAgeYears: null, ...patch };
}

function allow(value: boolean) {
  return { mayReadFor: () => value };
}

test("roles without a subject relationship cannot read history", () => {
  // what_bug_this_catches: a site role or a driver reading someone else's history by title alone.
  for (const kind of ["site-admin", "leader", "driver", "other"] as const) {
    assert.equal(canReadSubjectHistory(reader(kind), subjectId, householdId, allow(true)), false);
  }
});

test("a subject reads only their own history", () => {
  // what_bug_this_catches: a subject id opening another person's history.
  assert.equal(canReadSubjectHistory(reader("subject", { id: subjectId }), subjectId, householdId), true);
  assert.equal(canReadSubjectHistory(reader("subject", { id: "someone-else" }), subjectId, householdId, allow(true)), false);
});

test("a household adult needs the same household and a current grant", () => {
  // what_bug_this_catches: a matching household label, or a missing adapter, counted as authority.
  const adult = reader("household-adult");
  assert.equal(canReadSubjectHistory(adult, subjectId, "other-house", allow(true)), false);
  assert.equal(canReadSubjectHistory(adult, subjectId, householdId), false);
  assert.equal(canReadSubjectHistory(adult, subjectId, householdId, allow(true)), true);
});

test("a guardian of an adult or an unknown age is refused", () => {
  // what_bug_this_catches: a guardian still reading history at 18, or when age is missing or negative.
  for (const subjectAgeYears of [18, null, -1]) {
    assert.equal(canReadSubjectHistory(reader("guardian", { subjectAgeYears }), subjectId, householdId, allow(true)), false);
  }
  const minor = reader("guardian", { subjectAgeYears: 17 });
  assert.equal(canReadSubjectHistory(minor, subjectId, householdId, allow(false)), false);
  assert.equal(canReadSubjectHistory(minor, subjectId, householdId, allow(true)), true);
});

test("a named contact is refused when the current grant is false", () => {
  // what_bug_this_catches: a named contact reading history after the adapter denies it.
  assert.equal(canReadSubjectHistory(reader("named-contact"), subjectId, householdId, allow(false)), false);
});
