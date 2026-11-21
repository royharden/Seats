/** Current-fact planner and SQL-protocol doubles only; no PostgreSQL, RLS or delivery proof. */
import assert from "node:assert/strict";
import {test} from "node:test";
import type {Tx} from "@seats/db";
import {planNotices, planNoticesFromFacts, type NoticePlanningFacts} from "../src/text-consent.ts";
import {noticeFacts, profileChange, noticeTx, rider, guardian, otherAdult} from "./notice-facts-fixture.ts";

function activeFacts(): NoticePlanningFacts {
 const facts = profileChange(noticeFacts(), rider, {birthDate: "2011-01-01"});
 return {...facts, subjects: facts.subjects.map(s => ({...s,
  guardians: s.guardians.map(g => ({...g, noticesOn: true}))}))};
}
function selected(facts: NoticePlanningFacts, personId = guardian): NoticePlanningFacts {
 return {...facts, scope: {kind: "selected-recipient", personId}};
}

for (const birthDate of ["2016-10-19", null, "2030-01-01"] as const) {
 test(`accepted edge with current guardian DOB ${birthDate} cannot create a guardian notice or starve other recipients`, () => {
  // what_bug_this_catches: a historical accepted link bypasses current adult eligibility or holds the whole plan.
  const facts = profileChange(activeFacts(), guardian, {birthDate});
  const plan = planNoticesFromFacts(facts); assert.ok(plan);
  assert.deepEqual(plan.map(p => [p.personId, p.channel, p.status]), [
   [rider, "own", "receiving"], [otherAdult, "household", "receiving"],
  ]);
  assert.deepEqual(planNoticesFromFacts(selected(facts)), []);
  assert.equal(planNoticesFromFacts(selected(facts, otherAdult))?.[0]?.status, "receiving");
 });
}

test("correcting a guardian's current DOB retracts only their about-child route even with the same accepted edge and consent", () => {
 // what_bug_this_catches: a previously eligible guardian remains eligible from a stale plan or edge alone.
 const before = activeFacts(), after = profileChange(before, guardian, {birthDate: "2016-10-19"});
 assert.deepEqual(planNoticesFromFacts(selected(before))?.map(p => [p.channel, p.about, p.status]), [["guardian", rider, "receiving"]]);
 assert.deepEqual(after.subjects, before.subjects); assert.deepEqual(after.texts, before.texts);
 assert.deepEqual(planNoticesFromFacts(selected(after)), []);
 assert.equal(planNoticesFromFacts(before)?.length, 3, "the earlier input was not mutated");
});

for (const [on, eligible] of [["2026-10-19", false], ["2026-10-20", true], ["2026-10-21", true]] as const) {
 test(`guardian reaches 18 on the supplied local calendar date ${on}`, () => {
  // what_bug_this_catches: UTC/current-wall-clock age or an off-by-one birthday grants guardian notices early.
  const facts = {...profileChange(activeFacts(), guardian, {birthDate: "2008-10-20"}), on};
  const plan = planNoticesFromFacts(selected(facts)); assert.ok(plan);
  assert.deepEqual(plan.map(p => [p.channel, p.about, p.status]), eligible ? [["guardian", rider, "receiving"]] : []);
 });
}

test("malformed current DOB and malformed planning date preserve the existing whole-projection hold", () => {
 // what_bug_this_catches: malformed supplied facts are silently treated as a known adult or an empty authoritative plan.
 for (const birthDate of ["2008-02-30", "", "not-a-date"]) {
  assert.equal(planNoticesFromFacts(profileChange(activeFacts(), guardian, {birthDate})), null);
 }
 assert.equal(planNoticesFromFacts({...activeFacts(), on: "2026-02-30"}), null);
 const facts = activeFacts();
 assert.equal(planNoticesFromFacts({...selected(facts), profiles: facts.profiles.filter(p => p.personId !== guardian)}), null);
});

for (const messageLanguage of ["en", "es", "pt-BR"] as const) {
 test(`known adult guardian still receives in their own ${messageLanguage} language`, () => {
  // what_bug_this_catches: the current-age repair becomes a blanket guardian/SMS ban or borrows the rider's language.
  const facts = profileChange(activeFacts(), guardian, {messageLanguage, householdNotices: false});
  const row = planNoticesFromFacts(selected(facts))?.[0];
  assert.equal(row?.channel, "guardian"); assert.equal(row?.status, "receiving");
  assert.equal(row?.language, messageLanguage); assert.equal(row?.phone, facts.texts.find(t => t.personId === guardian)?.phone);
 });
}

test("one stale guardian edge leaves another independently eligible guardian in the all-recipient plan", () => {
 // what_bug_this_catches: one stale relationship prevents valid guardian routes for a different recipient.
 const facts = profileChange(activeFacts(), guardian, {birthDate: null});
 const more = {...facts, subjects: facts.subjects.map(s => ({...s,
  guardians: [...s.guardians, {adultId: otherAdult, noticesOn: true}]}))};
 assert.deepEqual(planNoticesFromFacts(more)?.map(p => [p.personId, p.channel, p.status]), [
  [rider, "own", "receiving"], [otherAdult, "guardian", "receiving"],
 ]);
});

test("a current underage guardian's independently eligible own ride still receives", () => {
 // what_bug_this_catches: removing a guardian route accidentally removes the same person's legitimate own route.
 const facts = profileChange(activeFacts(), guardian, {birthDate: "2009-01-01"});
 const own = {...facts, riderIds: [rider, guardian], subjects: [...facts.subjects,
  {personId: guardian, guardians: [], householdMembers: []}]};
 assert.deepEqual(planNoticesFromFacts(selected(own))?.map(p => [p.personId, p.channel, p.about, p.status]), [
  [guardian, "own", guardian, "receiving"],
 ]);
 const unknownOwn = profileChange(own, guardian, {birthDate: null});
 assert.deepEqual(planNoticesFromFacts(selected(unknownOwn))?.map(p => [p.channel, p.about]), [["own", guardian]],
  "existing claimed-own unknown-DOB behavior remains unchanged");
});

test("valid adult guardian notice-off keeps precedence over an otherwise live household route", () => {
 // what_bug_this_catches: a muted guardian is accidentally re-added by household fallback after eligibility changes.
 const facts = activeFacts();
 const off = {...facts, subjects: facts.subjects.map(s => ({...s, guardians: s.guardians.map(g => ({...g, noticesOn: false}))}))};
 assert.deepEqual(planNoticesFromFacts(selected(off))?.map(p => [p.channel, p.status]), [["guardian", "guardian notice off"]]);
});

for (const [consent, status] of [["absent", "consent absent"], ["stopped", "opted out"], ["disputed", "consent disputed"]] as const) {
 test(`valid adult guardian still respects current exact-number ${consent}`, () => {
  // what_bug_this_catches: adult/link eligibility substitutes for the recipient's own current consent.
  const facts = activeFacts(), changed = {...facts, texts: facts.texts.map(t => t.personId === guardian ? {...t, consent} : t)};
  assert.equal(planNoticesFromFacts(selected(changed))?.[0]?.status, status);
  assert.equal(planNoticesFromFacts(changed)?.find(p => p.personId === rider)?.status, "receiving");
 });
}

test("current missing guardian language and muted household remain distinct gates", () => {
 // what_bug_this_catches: repairing guardian age erases independent language/household settings.
 const facts = profileChange(profileChange(activeFacts(), guardian, {messageLanguage: null}), otherAdult, {householdNotices: false});
 const plan = planNoticesFromFacts(facts); assert.ok(plan);
 assert.equal(plan.find(p => p.personId === guardian)?.status, "language needed");
 assert.equal(plan.find(p => p.personId === otherAdult)?.status, "household notices muted");
 assert.equal(plan.find(p => p.personId === rider)?.status, "receiving");
});

for (const birthDate of ["1980-01-01", "2016-10-19", null] as const) {
 test(`SQL wrapper delegates to this same current-DOB plan with guardian DOB ${birthDate}`, async () => {
  // what_bug_this_catches: the actual wrapper keeps using accepted-link-only eligibility after the pure planner is fixed.
  const facts = profileChange(activeFacts(), guardian, {birthDate}), script = noticeTx(facts), contactReads: unknown[] = [];
  const tx: Tx = {async query(sql, params = []) {
   if (sql.includes("FROM contact_point")) contactReads.push(params[0]);
   return script.tx.query(sql, params);
  }};
  assert.deepEqual(await planNotices(tx, facts.riderIds, facts.on), planNoticesFromFacts(facts));
  assert.equal(contactReads.includes(guardian), birthDate === "1980-01-01");
  assert.equal(contactReads.includes(rider), true); assert.equal(contactReads.includes(otherAdult), true);
 });
}
