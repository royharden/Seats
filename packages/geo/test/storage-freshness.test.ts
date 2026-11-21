// Pure recovered fictional fixtures: current helper behavior, not vendor terms, retention rights or live policy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  admitProviderRecord,
  isRoutingProvider,
  recordedMatrixEntries,
  refreshDue,
  routeFreshness,
  sameRouteContext,
  type ProviderDestination,
  type RecordedMatrixFixture,
} from "../src/index.ts";

const STORES: ProviderDestination[] = ["geoapify_cache", "audit_json", "queue", "log", "maplibre", "app_commitment"];

// what_bug_this_catches: Google output is persisted anywhere, even when a result claims persistence is allowed.
test("Google output is transient only, whatever it claims", () => {
  for (const destination of STORES) {
    for (const persistenceAllowed of [true, false]) {
      assert.deepEqual(admitProviderRecord({ provider: "google", derived: true, destination, persistenceAllowed }), {
        admitted: false,
        reason: "google_transient_only",
      });
    }
  }
  assert.deepEqual(admitProviderRecord({ provider: "google", derived: true, destination: "transient" }), { admitted: true, reason: "ok" });
});

// what_bug_this_catches: a foreign provider row lands in the Geoapify cache.
test("only Geoapify enters the Geoapify cache", () => {
  assert.deepEqual(admitProviderRecord({ provider: "opencage", derived: true, destination: "geoapify_cache", use: "geocode" }), { admitted: false, reason: "opencage_not_routing_cache" });
  assert.deepEqual(admitProviderRecord({ provider: "google", derived: true, destination: "geoapify_cache" }), { admitted: false, reason: "google_transient_only" });
  assert.deepEqual(admitProviderRecord({ provider: "geoapify", derived: true, destination: "geoapify_cache", persistenceAllowed: true }), {
    admitted: true,
    reason: "ok",
  });
});

// what_bug_this_catches: OpenCage is used as a routing or matrix source.
test("OpenCage is a geocoding fallback only", () => {
  for (const use of ["routing", "matrix", "tiles"] as const) {
    assert.deepEqual(admitProviderRecord({ provider: "opencage", derived: true, destination: "transient", use }), {
      admitted: false,
      reason: "opencage_geocoding_only",
    });
  }
  assert.equal(admitProviderRecord({ provider: "opencage", derived: true, destination: "transient", use: "geocode" }).admitted, true);
  assert.equal(isRoutingProvider("opencage"), false);
  assert.equal(isRoutingProvider("geoapify"), true);
});

// what_bug_this_catches: derived provider data (durations, coordinates) is laundered as an app-authored commitment.
test("derived provider data is never an app-authored commitment", () => {
  assert.deepEqual(admitProviderRecord({ provider: "geoapify", derived: true, destination: "app_commitment", persistenceAllowed: true }), {
    admitted: false,
    reason: "derived_not_app_authored",
  });
  assert.equal(admitProviderRecord({ provider: "geoapify", derived: false, destination: "app_commitment" }).admitted, true);
});

// what_bug_this_catches: a result whose storage policy forbids persistence is written to a store.
test("persistence_allowed false keeps a record transient", () => {
  for (const destination of STORES) {
    assert.deepEqual(admitProviderRecord({ provider: "geoapify", derived: false, destination, persistenceAllowed: false }), { admitted: false, reason: "persistence_not_allowed" });
  }
  assert.equal(admitProviderRecord({ provider: "geoapify", derived: true, destination: "transient", persistenceAllowed: false }).admitted, true);
});

// what_bug_this_catches: storage permission and freshness are conflated (stale rows deleted as unstorable, or fresh rows assumed storable).
test("storage permission and route freshness are separate flags", () => {
  const fixture = JSON.parse(readFileSync(new URL("../fixtures/matrix-riverside.json", import.meta.url), "utf8")) as RecordedMatrixFixture;
  const entries = recordedMatrixEntries(fixture);
  const stale = entries.find((e) => e.from.placeId === "pl_tomas01");
  assert.ok(stale);
  assert.equal(stale.result.persistence_allowed, true);
  assert.equal(routeFreshness(stale.result, "2026-10-10T18:00:00Z"), "stale");
  assert.equal(admitProviderRecord({ provider: "geoapify", derived: true, destination: "geoapify_cache", persistenceAllowed: stale.result.persistence_allowed }).admitted, true);

  const freshGoogle = { ...stale.result, provider: "google" as const, persistence_allowed: false, freshness_expires_at: "2026-10-10T19:00:00Z" };
  assert.equal(routeFreshness(freshGoogle, "2026-10-10T18:00:00Z"), "fresh");
  assert.equal(admitProviderRecord({ provider: "google", derived: true, destination: "log", persistenceAllowed: freshGoogle.persistence_allowed }).admitted, false);
});

// what_bug_this_catches: the inherited T1 label check is dropped and an unknown label slips through.
test("a record carrying a label other than the inherited stub label is refused", () => {
  assert.throws(() => admitProviderRecord({ label: "live", provider: "geoapify", derived: true, destination: "transient" } as never), /labeled stub/);
});

const base = {
  lastRefreshedAt: "2026-10-04T12:00:00Z",
  now: "2026-10-10T12:00:00Z",
  storedCoordinateRevision: 4,
  currentCoordinateRevision: 4,
  storedProfile: "drive",
  currentProfile: "drive",
};

// what_bug_this_catches: cells are refreshed less often than weekly.
test("refresh is due at least weekly", () => {
  assert.deepEqual(refreshDue(base), { due: false, reason: "not_due", weeklyDueAt: "2026-10-11T12:00:00.000Z" });
  assert.equal(refreshDue({ ...base, now: "2026-10-11T12:00:00Z" }).reason, "weekly_refresh");
  assert.throws(() => refreshDue({ ...base, maxAgeDays: 10 }), /at least weekly/);
  assert.throws(() => refreshDue({ ...base, maxAgeDays: 0 }), /at most 7/);
});

// what_bug_this_catches: changed coordinates, profile or an invalidation wait for the weekly refresh.
test("refresh is due immediately on changed coordinates, profile or an invalidation", () => {
  assert.deepEqual(refreshDue({ ...base, currentCoordinateRevision: 5 }).reason, "coordinates_changed");
  assert.deepEqual(refreshDue({ ...base, currentProfile: "drive_accessible" }).reason, "profile_changed");
  assert.equal(refreshDue({ ...base, invalidations: [{ kind: "reported_closure", at: "2026-10-09T08:00:00Z" }] }).reason, "reported_closure");
  assert.equal(refreshDue({ ...base, invalidations: [{ kind: "invalidation", at: "2026-10-09T08:00:00Z" }] }).due, true);
  assert.equal(refreshDue({ ...base, invalidations: [{ kind: "invalidation", at: "2026-10-03T08:00:00Z" }] }).due, false);
});

// what_bug_this_catches: mixing backup-provider or changed-profile cells into one route context.
// Selectively recovered from saved evals/matching/provider-cache.test.ts; no second suite.
test("provider and profile mismatches do not share a route context", () => {
  const geoapify = { label: "stub" as const, provider: "geoapify" as const, profile: "drive" };
  const google = { label: "stub" as const, provider: "google" as const, profile: "drive" };
  assert.equal(sameRouteContext(geoapify, google), false);
  assert.equal(sameRouteContext(geoapify, { ...geoapify, profile: "walk" }), false);
  assert.equal(sameRouteContext(geoapify, { ...geoapify }), true);
});

// M1-2245-006: independent storage/freshness oracles; all dates and results are synthetic.
// what_bug_this_catches: freshness equality is accepted as fresh, or persistence grants freshness.
test("M1-2245-006 expiry -1ms/equality/+1ms is independent of storage admission", () => {
  const expiry = "2026-10-11T12:00:00.000Z";
  for (const persistence_allowed of [true, false]) {
    const result = { provider: "geoapify" as const, product_version: "synthetic-v1", coordinate_revision: 4,
      profile: "drive", departure_bucket: null, generated_at: "2026-10-10T12:00:00.000Z",
      freshness_expires_at: expiry, storage_policy_id: "synthetic-only", persistence_allowed,
      attribution: "fictional boundary fixture", result: { seconds: 600, measured: true } };
    const admission = () => admitProviderRecord({ provider: result.provider, derived: true,
      destination: "geoapify_cache", persistenceAllowed: result.persistence_allowed });
    const expectedAdmission = persistence_allowed ? { admitted: true, reason: "ok" }
      : { admitted: false, reason: "persistence_not_allowed" };
    for (const [now, expected] of [
      ["2026-10-11T11:59:59.999Z", "fresh"], [expiry, "stale"], ["2026-10-11T12:00:00.001Z", "stale"],
    ] as const) {
      assert.equal(routeFreshness(result, now), expected);
      assert.deepEqual(admission(), expectedAdmission, "only freshness changed, storage admission must not");
      assert.equal(routeFreshness({ ...result, persistence_allowed: !persistence_allowed }, now), expected,
        "only persistence flag changed, freshness must not");
    }
  }
});

// what_bug_this_catches: a refresh runs late at equality, fractional days are rounded, or defaults exceed a week.
test("M1-2245-006 weekly and shorter fractional intervals refresh exactly at threshold", () => {
  const lastRefreshedAt = "2026-10-04T12:00:00.000Z";
  const last = Date.parse(lastRefreshedAt);
  // Quarter-day multiples give exact millisecond instants without selecting a new product default.
  for (const maxAgeDays of [undefined, ...Array.from({ length: 28 }, (_, i) => (i + 1) / 4)]) {
    const hours = maxAgeDays === undefined ? 168 : maxAgeDays * 24;
    const threshold = last + hours * 3_600_000;
    for (const offset of [-1, 0, 1]) {
      const input = { ...base, lastRefreshedAt, now: new Date(threshold + offset).toISOString(),
        ...(maxAgeDays === undefined ? {} : { maxAgeDays }) };
      assert.deepEqual(refreshDue(input), { due: offset !== -1, reason: offset === -1 ? "not_due" : "weekly_refresh",
        weeklyDueAt: new Date(threshold).toISOString() }, `interval ${maxAgeDays ?? "default"}, offset ${offset}`);
    }
  }
});

// what_bug_this_catches: invalidation equality re-invalidates a refreshed record, or either kind is ignored just after refresh.
test("M1-2245-006 both invalidation kinds compare strictly after last refresh", () => {
  for (const kind of ["reported_closure", "invalidation"] as const) {
    for (const [at, due] of [
      ["2026-10-04T11:59:59.999Z", false], ["2026-10-04T12:00:00.000Z", false],
      ["2026-10-04T12:00:00.001Z", true],
    ] as const) {
      assert.deepEqual(refreshDue({ ...base, invalidations: [{ kind, at }] }), {
        due, reason: due ? kind : "not_due", weeklyDueAt: "2026-10-11T12:00:00.000Z",
      });
    }
  }
});

// what_bug_this_catches: a configuration admits >7 days or nonfinite/nonpositive intervals.
test("M1-2245-006 interval configuration refuses outside the positive seven-day bound", () => {
  for (const maxAgeDays of [7 + 1 / 86_400_000, 7.25, 8, NaN, Infinity, -Infinity, 0, -0, -0.25, -7]) {
    assert.throws(() => refreshDue({ ...base, maxAgeDays }), /maxAgeDays must be greater than 0 and at most 7/,
      `refuse ${maxAgeDays}`);
  }
  // Exact maximum is accepted (the preceding threshold table also exercises equality and either side).
  assert.equal(refreshDue({ ...base, maxAgeDays: 7 }).weeklyDueAt, "2026-10-11T12:00:00.000Z");
});
