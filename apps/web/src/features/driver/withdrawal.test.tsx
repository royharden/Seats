import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DriverWithdrawal } from "./withdrawal.tsx";
import type { WithdrawalState } from "./withdrawal-controller.ts";
const choice = { offerId: "10000000-0000-4000-8000-000000000002", occurrenceId: "10000000-0000-4000-8000-000000000001",
  expectedVersion: 7, legs: ["outbound", "return"] as const };
const render = (state: WithdrawalState) => renderToStaticMarkup(createElement(DriverWithdrawal, { state, choices: [choice], withdraw() {}, retry() {}, refresh() {} }));
test("current own choices have distinct leg labels, explicit buttons and no fabricated command on render", () => {
  const html = render({ kind: "idle" }); assert.match(html, /Withdraw saved offer 1 \(outbound and return\)/);
  assert.match(html, /type="button"/); assert.match(html, /server checks/); assert.doesNotMatch(html, /10000000|name="|value="/);
});
test("unknown outcome exposes only exact retry, no other target, success or notice-delivery claim", () => {
  const html = render({ kind: "uncertain" }); assert.match(html, /Retry the same withdrawal/); assert.match(html, /Keep this screen open/);
  assert.doesNotMatch(html, /Withdraw saved offer|Refresh current offers|Offer withdrawn|riders have been|notice sent|10000000/);
});
test("pending/denied/saved/refused states never leave an active withdrawal choice", () => {
  for (const state of [{ kind: "pending" }, { kind: "denied" }, { kind: "saved" }, { kind: "refused", family: "version_conflict" }] as const)
    assert.doesNotMatch(render(state), /Withdraw saved offer|Retry the same withdrawal|10000000/);
  assert.match(render({ kind: "refused", family: "version_conflict" }), /Refresh current offers/);
  assert.match(render({ kind: "refused", family: "missing_fact" }), /ask your community coordinator/);
  assert.doesNotMatch(render({ kind: "refused", family: "private secret" }), /private secret/);
});
