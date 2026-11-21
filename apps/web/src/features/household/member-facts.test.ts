/**
 * Household fact lines. Not a browser journey.
 * what_bug_this_catches: a household link drawn as a parent record, or a
 * separated household still described as household authority.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { memberFactLine } from "./index.ts";

test("adult and independent-teen lines keep household links off the parent record", () => {
  assert.equal(
    memberFactLine({ ageBand: "adult", household: "linked", parentRecord: null }),
    "Adult in this household. A household link is not a parent record.",
  );
  assert.equal(
    memberFactLine({ ageBand: "independent-teen", household: "linked", parentRecord: null }),
    "Independent teen. They request rides for themselves. A household link is not a parent record.",
  );
  assert.match(
    memberFactLine({ ageBand: "independent-teen", household: "linked", parentRecord: "recorded" }),
    /separate from the household link/,
  );
});

test("guardian separation and an ended record do not borrow household membership", () => {
  assert.equal(
    memberFactLine({ ageBand: "adult", household: "separate", parentRecord: "recorded" }),
    "Not in this household. A separated household grants no household authority.",
  );
  assert.equal(
    memberFactLine({ ageBand: "adult", household: "linked", parentRecord: "ended at 18" }),
    "Parent or guardian record ended at 18. The household link does not restore it.",
  );
  assert.match(
    memberFactLine({ ageBand: "child", household: "linked", parentRecord: "missing fact" }),
    /No parent or guardian record/,
  );
  assert.match(
    memberFactLine({ ageBand: "undated", household: "linked", parentRecord: null }),
    /No parent record is inferred/,
  );
});
