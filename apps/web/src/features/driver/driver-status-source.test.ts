import { test } from "node:test";
import assert from "node:assert/strict";
import { saveDriverStatus } from "./driver-status-source.ts";
import { driverEligibility } from "../../../../../packages/domain/supply/src/offer-facts.ts";
import type { OfferFacts } from "../../../../../packages/domain/supply/src/offer-facts.ts";

for (const answer of ["yes", "no"] as const) {
  test("new adult explicitly answers " + answer + " before vehicle setup", async () => {
    const facts = { account_state: "claimed", birth_date: "1990-01-01", full_time_missionary: null,
      missionary_recorded_at: null, missionary_recorded_by: null } as OfferFacts;
    const day = "2026-11-22", actor = "driver";
    assert.equal(driverEligibility(facts, day, actor), "missing_fact");
    const result = await saveDriverStatus({ currentWard: () => "ward", currentSessionGeneration: () => "1",
      lifecycleSignal: new AbortController().signal, csrf: async () => "synthetic",
      fetcher: async (url, init) => {
        assert.equal(url, "/v1/account-entry/driver-facts");
        assert.equal(init?.method, "PATCH");
        assert.deepEqual(JSON.parse(String(init?.body)), { expectedRevision: 4, fullTimeMissionary: answer === "yes" });
        facts.full_time_missionary = JSON.parse(String(init?.body)).fullTimeMissionary;
        facts.missionary_recorded_at = "2026-11-20T12:30:00Z";
        facts.missionary_recorded_by = actor;
        return Response.json({ value: { revision: 5 } });
      } }, 4, answer);
    assert.equal(result, "reload");
    assert.equal(driverEligibility(facts, day, actor), answer === "yes" ? "known_policy_denial" : "ready");
  });
}
