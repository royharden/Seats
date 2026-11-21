// Normal-choice qualification guards. Opens no database connection.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MESSAGING_INGRESS_ROLE,
  NORMAL_CHOICE_ROLE,
  NormalChoiceTransactionHeld,
  normalChoiceQualification,
  readNativeServiceTargetIdentity,
  WORKER_ROLE,
} from "../src/normal-choice-transaction.ts";

test("normalChoiceQualification refuses a Proxy and a plain object", () => {
  const proxy = new Proxy({}, {});
  assert.equal(normalChoiceQualification(proxy as never), null);
  assert.equal(normalChoiceQualification({} as never), null);
});

test("fixed role names stay locked", () => {
  assert.equal(NORMAL_CHOICE_ROLE, "seats_choice_reconciler");
  assert.equal(MESSAGING_INGRESS_ROLE, "seats_messaging_ingress");
  assert.equal(WORKER_ROLE, "seats_worker");
});

test("readNativeServiceTargetIdentity holds null, a Proxy, and a plain object", async () => {
  const proxy = new Proxy({}, {});
  await assert.rejects(readNativeServiceTargetIdentity(null as never), NormalChoiceTransactionHeld);
  await assert.rejects(readNativeServiceTargetIdentity(proxy as never), NormalChoiceTransactionHeld);
  await assert.rejects(readNativeServiceTargetIdentity({} as never), NormalChoiceTransactionHeld);
});
