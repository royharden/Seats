import assert from "node:assert/strict";
import { test } from "node:test";
import { createMembershipGate } from "./membership.ts";
const profile = { personId: "10000000-0000-4000-8000-000000000001", givenName: "Synthetic" };
test("local community/phone-code progress creates no membership; only a fresh valid me result admits", async () => {
  let admissions = 0, refusals = 0;
  const gate = createMembershipGate({ sessionGeneration: () => 1, contextCurrent: () => true,
    verified() { admissions++; }, unavailable() { refusals++; } });
  assert.equal(admissions, 0);
  await gate.check(async () => ({ personId: "code-requested" })); assert.equal(admissions, 0); assert.equal(refusals, 1);
  await gate.check(async () => { throw Error("403"); }); assert.equal(admissions, 0); assert.equal(refusals, 2);
  await gate.check(async () => profile); assert.equal(admissions, 1);
});
for (const change of ["session", "context", "invalidate", "dispose"] as const) test(`late me cannot admit after ${change}`, async () => {
  let generation = 1, context = true, admitted = 0, denied = 0, finish!: (p: typeof profile) => void;
  const gate = createMembershipGate({ sessionGeneration: () => generation, contextCurrent: () => context,
    verified() { admitted++; }, unavailable() { denied++; } });
  const reading = gate.check(() => new Promise(resolve => { finish = resolve; }));
  if (change === "session") generation++; if (change === "context") context = false;
  if (change === "invalidate") gate.invalidate(); if (change === "dispose") gate.dispose();
  finish(profile); await reading; assert.equal(admitted, 0); assert.equal(denied, 0);
});
