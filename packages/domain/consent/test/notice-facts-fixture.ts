/** Synthetic fact/query protocol only; not PostgreSQL, RLS or worker authority. */
import assert from "node:assert/strict";
import type { Tx } from "@seats/db";
import type { NoticePlanningFacts, NoticeProfileFacts } from "../src/text-consent.ts";
export const rider = "10000000-0000-4000-8000-000000000001";
export const guardian = "10000000-0000-4000-8000-000000000002";
export const otherAdult = "10000000-0000-4000-8000-000000000003";
export const household = "10000000-0000-4000-8000-000000000004";
export function noticeFacts(): NoticePlanningFacts {
 const profile = (personId: string, birthDate: string, givenName: string): NoticeProfileFacts => ({personId, birthDate, givenName,
  accountState: "claimed", messageLanguage: "en", householdNotices: true});
 return {on: "2026-10-19", riderIds: [rider], scope: {kind: "all"},
  profiles: [profile(rider, "2008-10-20", "Synthetic teen"), profile(guardian, "1980-01-01", "Synthetic guardian"), profile(otherAdult, "1982-01-01", "Synthetic household adult")],
  subjects: [{personId: rider, guardians: [{adultId: guardian, noticesOn: false}],
   householdMembers: [{personId: guardian, guardianHistory: {accepted: false, pastAcceptance: true}},
    {personId: otherAdult, guardianHistory: {accepted: false, pastAcceptance: false}}]}],
  texts: [rider, guardian, otherAdult].map((personId, i) => ({personId, phone: `+1555012900${i}`, consent: "given"}))};
}
export function profileChange(facts: NoticePlanningFacts, id: string, patch: Partial<NoticeProfileFacts>): NoticePlanningFacts {
 return {...facts, profiles: facts.profiles.map(p => p.personId === id ? {...p, ...patch} : p)};
}
/** Understand both the preserved old planner and the extracted wrapper protocol.
 * Unrecognized statements fail; no contact-selection SQL semantics are modeled. */
export function noticeTx(facts: NoticePlanningFacts): {tx: Tx; queries: string[]} {
 const queries: string[] = [];
 const tx: Tx = {async query(sql, params = []) {
  queries.push(sql); assert.match(sql, /seats\.tenant_id/);
  let rows: unknown[];
  if (sql.includes("FROM people_profile")) {
   const ids = params[0] as string[];
   rows = facts.profiles.filter(p => ids.includes(p.personId)).map(p => ({person_id: p.personId, given_name: p.givenName,
    birth_date: p.birthDate, sex: "unspecified", car_seat_need: "none", account_state: p.accountState,
    message_language: p.messageLanguage, household_notices: p.householdNotices, created_by: p.personId, revision: 1}));
  } else if (sql.includes("FROM guardian_link") && sql.includes("adult_id = $1")) {
   const subject = facts.subjects.find(s => s.personId === params[1]);
   const history = subject?.householdMembers.find(m => m.personId === params[0])?.guardianHistory;
   if (sql.includes("count(*)")) rows = [{n: history && (history.accepted || (params[2] === true && history.pastAcceptance)) ? 1 : 0}];
   else rows = history?.accepted ? [{state: "accepted", accepted_once: true}]
    : history?.pastAcceptance ? [{state: "removed", accepted_once: true}] : [];
  } else if (sql.includes("FROM guardian_link")) {
   rows = (facts.subjects.find(s => s.personId === params[0])?.guardians ?? []).map(g => ({adult_id: g.adultId, notices_on: g.noticesOn}));
  } else if (sql.includes("FROM household_member") && sql.includes("SELECT household_id")) {
   rows = facts.subjects.some(s => s.personId === params[0] && s.householdMembers.length) ? [{household_id: household}] : [];
  } else if (sql.includes("FROM household_member")) {
   rows = params[0] === household ? (facts.subjects[0]?.householdMembers ?? []).map(m => ({person_id: m.personId})) : [];
  } else if (sql.includes("FROM contact_point")) {
   const text = facts.texts.find(t => t.personId === params[0]);
   rows = text?.phone ? [{value: text.phone, state: "verified"}] : [];
  } else if (sql.includes("FROM text_consent")) {
   const text = facts.texts.find(t => t.personId === params[0] && t.phone === params[1]);
   rows = text && text.consent !== "absent" ? [{state: text.consent, route: "web", recorded_by: text.personId}] : [];
  } else throw new Error("Unknown notice fixture statement");
  return rows as never;
 }};
 return {tx, queries};
}
