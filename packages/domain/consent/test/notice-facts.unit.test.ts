import assert from "node:assert/strict";
import { test } from "node:test";
import { planNotices, planNoticesFromFacts, type NoticePlanningFacts, type TextConsentState } from "../src/text-consent.ts";
import { noticeFacts, profileChange, noticeTx, rider, guardian, otherAdult } from "./notice-facts-fixture.ts";
const row = (facts: NoticePlanningFacts, id: string) => planNoticesFromFacts(facts)?.find(p => p.personId === id);

test("one canonical plan retains own first, guardian-off before household, and separate recipient/about pairs", () => {
 const result = planNoticesFromFacts(noticeFacts()); assert.ok(result);
 assert.deepEqual(result.map(p => [p.personId, p.channel, p.about, p.status]), [
  [rider, "own", rider, "receiving"], [guardian, "guardian", rider, "guardian notice off"], [otherAdult, "household", rider, "receiving"],
 ]);
 assert.equal(new Set(result.map(p => `${p.personId}:${p.about}`)).size, 3);
});
test("one recipient keeps distinct about-person decisions across two scoped subjects", () => {
 const facts = noticeFacts(), second = "10000000-0000-4000-8000-000000000005";
 const scoped: NoticePlanningFacts = {...facts, riderIds: [rider, second], scope: {kind: "selected-recipient", personId: guardian},
  profiles: [...facts.profiles, {...facts.profiles[0]!, personId: second}],
  subjects: [...facts.subjects, {...facts.subjects[0]!, personId: second, guardians: [{adultId: guardian, noticesOn: true}]}]};
 const result = planNoticesFromFacts(scoped); assert.ok(result);
 assert.deepEqual(result.map(p => [p.personId, p.about, p.status]), [
  [guardian, rider, "guardian notice off"], [guardian, second, "receiving"],
 ]);
});
for (const on of ["2026-10-19", "2026-10-20", "2026-10-21"]) test(`former accepted guardian birthday behavior stays canonical on ${on}`, () => {
 const facts = {...noticeFacts(), on}, result = planNoticesFromFacts(facts); assert.ok(result);
 assert.equal(result.some(p => p.personId === guardian), on === "2026-10-19");
 assert.equal(result.some(p => p.personId === otherAdult), true);
});
test("unknown birth date keeps claimed own notice and legacy accepted-only guardian-history rule", () => {
 const facts = profileChange(noticeFacts(), rider, {birthDate: null});
 assert.equal(row(facts, rider)?.channel, "own");
 assert.equal(row(facts, guardian)?.channel, "household", "past-only accepted history is not silently widened for unknown age");
 const accepted = {...facts, subjects: facts.subjects.map(s => ({...s, householdMembers: s.householdMembers.map(m => m.personId === guardian
  ? {...m, guardianHistory: {accepted: true, pastAcceptance: false}} : m)}))};
 assert.equal(row(accepted, guardian), undefined);
});
for (const age of [13, 14]) test(`claimed own notice respects the existing ${age}-year-old boundary`, () => {
 const facts = profileChange(noticeFacts(), rider, {birthDate: `${2026 - age}-10-19`});
 assert.equal(row(facts, rider)?.channel, age < 14 ? undefined : "own");
});
for (const [consent, expected] of [["absent", "consent absent"], ["stopped", "opted out"], ["disputed", "consent disputed"], ["given", "receiving"]] as const)
 test(`current exact-number consent ${consent} has unchanged status`, () => {
  const facts = noticeFacts();
  assert.equal(row({...facts, texts: facts.texts.map(t => t.personId === rider ? {...t, consent} : t)}, rider)?.status, expected);
 });
test("absent current phone, missing language and muted household stay distinct", () => {
 const facts = noticeFacts();
 assert.equal(row({...facts, texts: facts.texts.map(t => t.personId === rider ? {...t, phone: null, consent: "absent" as TextConsentState} : t)}, rider)?.phone, null);
 assert.equal(row(profileChange(facts, rider, {messageLanguage: null}), rider)?.status, "language needed");
 assert.equal(row(profileChange(facts, otherAdult, {householdNotices: false}), otherAdult)?.status, "household notices muted");
});
for (const language of ["en", "es", "pt-BR"] as const) test(`each recipient retains their ${language} language`, () => {
 assert.equal(row(profileChange(noticeFacts(), rider, {messageLanguage: language}), rider)?.language, language);
});
test("selected worker DATA projection evaluates only actual recipient and supplied subjects without a directory", () => {
 const all = noticeFacts();
 const scoped: NoticePlanningFacts = {...all, scope: {kind: "selected-recipient", personId: guardian},
  profiles: all.profiles.filter(p => p.personId !== otherAdult), texts: all.texts.filter(t => t.personId === guardian),
  subjects: all.subjects.map(s => ({...s, householdMembers: s.householdMembers.filter(m => m.personId === guardian)}))};
 const result = planNoticesFromFacts(scoped); assert.equal(result?.length, 1);
 assert.equal(result?.[0]?.personId, guardian); assert.equal(result?.[0]?.status, "guardian notice off");
 assert.doesNotMatch(JSON.stringify(result), /Synthetic teen|Synthetic household adult/);
});
for (const missing of ["subject", "target profile", "rider profile", "contact", "history"]) test(`selected projection missing ${missing} holds null rather than inventing facts`, () => {
 let facts: NoticePlanningFacts = {...noticeFacts(), on: "2026-10-20", scope: {kind: "selected-recipient", personId: guardian}};
 if (missing === "subject") facts = {...facts, subjects: []};
 if (missing === "target profile") facts = {...facts, profiles: facts.profiles.filter(p => p.personId !== guardian)};
 if (missing === "rider profile") facts = {...facts, profiles: facts.profiles.filter(p => p.personId !== rider)};
 if (missing === "contact") { facts = {...facts, on: "2026-10-19", texts: []}; }
 if (missing === "history") facts = {...facts, subjects: facts.subjects.map(s => ({...s, householdMembers: s.householdMembers.map(m => ({...m, guardianHistory: null}))}))};
 assert.equal(planNoticesFromFacts(facts), null);
});
test("duplicate or malformed source facts hold, while a complete no-recipient projection may be empty", () => {
 const facts = noticeFacts();
 assert.equal(planNoticesFromFacts({...facts, profiles: [...facts.profiles, facts.profiles[0]!]}), null);
 assert.equal(planNoticesFromFacts({...facts, texts: [...facts.texts, facts.texts[0]!]}), null);
 assert.equal(planNoticesFromFacts({...facts, on: "2026-02-30"}), null);
 const complete = {...facts, scope: {kind: "selected-recipient" as const, personId: otherAdult},
  subjects: facts.subjects.map(s => ({...s, householdMembers: []}))};
 assert.deepEqual(planNoticesFromFacts(complete), []);
});
for (const field of ["guardians", "householdMembers"] as const) test(`malformed null ${field} row holds instead of becoming a default fact`, () => {
 const facts = noticeFacts();
 const subject = {...facts.subjects[0]!, [field]: [null]};
 assert.equal(planNoticesFromFacts({...facts, subjects: [subject]} as unknown as NoticePlanningFacts), null);
});
for (const on of ["2026-10-19", "2026-10-20"]) test(`actual SQL wrapper delegates the same pure decision after source reads on ${on}`, async () => {
 const facts = {...noticeFacts(), on}, script = noticeTx(facts);
 const result = await planNotices(script.tx, facts.riderIds, facts.on);
 assert.deepEqual(result, planNoticesFromFacts(facts));
 assert.ok(script.queries.some(q => q.includes("FROM contact_point")));
 if (on === "2026-10-20") assert.ok(script.queries.some(q => q.includes("accepted_once")));
});
test("pure result is detached and calculation does not mutate supplied facts", () => {
 const facts = noticeFacts(), before = JSON.stringify(facts), result = planNoticesFromFacts(facts); assert.ok(result);
 result[0]!.name = "Changed output";
 assert.equal(JSON.stringify(facts), before); assert.equal(row(facts, rider)?.name, "Synthetic teen");
});
