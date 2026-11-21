/**
 * Pure profile and household authority. No database and no browser.
 * what_bug_this_catches: a household link, a separated household, or a guardian
 * link that ended at 18 being treated as current parent authority; a teen acting
 * for another household member.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ageYears,
  guardianApplies,
  memberFactPowers,
  parentFact,
  requestAuthority,
  sameHousehold,
} from "../src/profile-authority.ts";

const adult = 40;
const teen = 16;
const child = 8;

test("adult and independent-teen fact powers stay distinct", () => {
  assert.deepEqual(memberFactPowers(18), {
    band: "adult", mayRequestForSelf: true, mayDrive: true, mayActForHouseholdMember: true,
  });
  assert.deepEqual(memberFactPowers(14), {
    band: "independent-teen", mayRequestForSelf: true, mayDrive: false, mayActForHouseholdMember: false,
  });
  assert.equal(memberFactPowers(13).band, "child");
  assert.equal(memberFactPowers(13).mayRequestForSelf, false);
  assert.equal(memberFactPowers(null).band, "undated");
  assert.equal(ageYears("2030-01-01", "2026-10-11"), null);
  assert.equal(ageYears("2026-02-31", "2026-10-11"), null);
  assert.equal(ageYears("2008-10-11", "2026-10-11"), 18);
});

test("accepted guardian is separate from a household link and ends at 18", () => {
  const outsideHousehold = guardianApplies({
    principalAge: adult,
    subjectAgeOnAuthorityDate: child,
    subjectAgeOnOccurrence: child,
    guardianAccepted: true,
  });
  assert.equal(outsideHousehold, true);
  assert.equal(sameHousehold(null, null), false);
  assert.equal(requestAuthority({ samePerson: false, guardian: true, householdAdult: false }), "guardian");
  assert.equal(parentFact({ guardianAccepted: true, subjectAge: child }), "recorded");

  const turnedEighteen = guardianApplies({
    principalAge: adult,
    subjectAgeOnAuthorityDate: 17,
    subjectAgeOnOccurrence: 18,
    guardianAccepted: true,
  });
  assert.equal(turnedEighteen, false);
  assert.equal(parentFact({ guardianAccepted: true, subjectAge: 18 }), "ended at 18");
  assert.equal(requestAuthority({
    samePerson: false,
    guardian: false,
    householdAdult: sameHousehold("house-a", "house-a") && adult >= 18,
  }), "household-adult");
});

test("shared household never invents a parent; separation removes household authority", () => {
  assert.equal(parentFact({ guardianAccepted: false, subjectAge: child }), "missing fact");
  assert.equal(sameHousehold("house-a", "house-a"), true);
  assert.equal(requestAuthority({ samePerson: false, guardian: false, householdAdult: true }), "household-adult");
  assert.equal(sameHousehold("house-a", "house-b"), false);
  assert.equal(sameHousehold("house-a", null), false);
  assert.equal(requestAuthority({ samePerson: false, guardian: false, householdAdult: false }), null);
});

test("an independent teen keeps self only and cannot use a household link for someone else", () => {
  assert.equal(memberFactPowers(teen).mayActForHouseholdMember, false);
  assert.equal(requestAuthority({ samePerson: true, guardian: false, householdAdult: false }), "self");
  assert.equal(guardianApplies({
    principalAge: teen,
    subjectAgeOnAuthorityDate: child,
    subjectAgeOnOccurrence: child,
    guardianAccepted: true,
  }), false);
  assert.equal(requestAuthority({ samePerson: false, guardian: false, householdAdult: false }), null);
});
