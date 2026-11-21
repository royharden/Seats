/** Reproduction only: a missing/nonfinite age cannot justify allowed:true.
 * what_bug_this_catches: NaN disappears from both age filters, or infinite age
 * is used as a real supporter/minor. No stranded-ID policy is chosen here.
 * Pure helper and literal expected outcomes; no DB, send, target or identity inference.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { remainingSupport, type Occupant } from "./day-of.ts";

const person = (personId: string, age: number): Occupant => ({ personId, age, ownAnswerKeepsSeat: false });
const counterexamples: { label: string; occupants: Occupant[]; expectedAllowed: false }[] = [
  { label: "NaN alone", occupants: [person("unknown", NaN)], expectedAllowed: false },
  { label: "+Infinity alone", occupants: [person("unknown", Infinity)], expectedAllowed: false },
  { label: "-Infinity alone", occupants: [person("unknown", -Infinity)], expectedAllowed: false },
  { label: "known 12 with NaN", occupants: [person("child", 12), person("unknown", NaN)], expectedAllowed: false },
  { label: "known 12 with +Infinity", occupants: [person("child", 12), person("unknown", Infinity)], expectedAllowed: false },
  { label: "known 12 with -Infinity", occupants: [person("child", 12), person("unknown", -Infinity)], expectedAllowed: false },
  { label: "known 13 with NaN", occupants: [person("supporter", 13), person("unknown", NaN)], expectedAllowed: false },
  { label: "known 13 with +Infinity", occupants: [person("supporter", 13), person("unknown", Infinity)], expectedAllowed: false },
  { label: "known 13 with -Infinity", occupants: [person("supporter", 13), person("unknown", -Infinity)], expectedAllowed: false },
];

for (const scenario of counterexamples) test(`nonfinite support boundary: ${scenario.label}`, () => {
  const actual = remainingSupport(scenario.occupants);
  // String labels preserve NaN/infinity evidence instead of JSON's null coercion.
  console.log("SUPPORT_ORACLE " + JSON.stringify({
    label: scenario.label,
    ages: scenario.occupants.map(p => ({ personId: p.personId, age: String(p.age) })),
    expectedAllowed: scenario.expectedAllowed,
    actual,
  }));
  assert.equal(actual.allowed, scenario.expectedAllowed);
});

const controls: { label: string; occupants: Occupant[]; expected: { allowed: boolean; strandedPersonIds: string[] } }[] = [
  { label: "declared empty party", occupants: [], expected: { allowed: true, strandedPersonIds: [] } },
  { label: "known 12 alone", occupants: [person("child", 12)], expected: { allowed: false, strandedPersonIds: ["child"] } },
  { label: "known 13 alone", occupants: [person("supporter", 13)], expected: { allowed: true, strandedPersonIds: [] } },
  { label: "known 12 with known 13", occupants: [person("child", 12), person("supporter", 13)], expected: { allowed: true, strandedPersonIds: [] } },
  { label: "known minor with known adult", occupants: [person("child", 12), person("adult", 30)], expected: { allowed: true, strandedPersonIds: [] } },
];

for (const scenario of controls) test(`known support control: ${scenario.label}`, () => {
  const actual = remainingSupport(scenario.occupants);
  console.log("SUPPORT_ORACLE " + JSON.stringify({
    label: scenario.label,
    ages: scenario.occupants.map(p => ({ personId: p.personId, age: String(p.age) })),
    expectedAllowed: scenario.expected.allowed,
    actual,
  }));
  assert.deepEqual(actual, scenario.expected);
});
