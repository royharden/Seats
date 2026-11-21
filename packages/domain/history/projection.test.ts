import assert from "node:assert/strict";
import test from "node:test";
import { INITIAL_RETENTION } from "../privacy/retention.ts";
import { projectDriverHistory, projectHistory, type CurrentHistoryAuthority, type HistoryLeg, type HistoryReader } from "./projection.ts";

const ana: HistoryReader = { id: "ana", kind: "subject", householdId: "ana-home", subjectAgeYears: 40 };
const leg = (patch: Partial<HistoryLeg> = {}): HistoryLeg => ({
  id: "oct", subjectId: "ana", householdId: "ana-home", sunday: "2026-10-25", direction: "to the meeting",
  lastShownAt: "2026-10-25T15:00:00Z", driverFirstName: "Carl", vehicle: "silver minivan", pickupAddress: "10 Oak",
  annotation: "assigned", requestedById: "lucia", requestedByFirstName: "Lucia", phone: "PHONE-PRIVATE", otherRiderNames: ["OTHER-RIDER-PRIVATE"], note: "NOTE-PRIVATE", ...patch,
});
const input = { reader: ana, subjectId: "ana", householdId: "ana-home", viewedOn: "2026-10-26" };
const dates = Array.from({ length: 9 }, (_, index) => new Date(Date.UTC(2026, 9, 25 - index * 7)).toISOString().slice(0, 10));

test("BL-066 eight Sundays includes both legs, without a ninth Sunday or duplicate claimed row", () => {
  // what_bug_this_catches: limiting eight rows silently omits home legs and four service Sundays.
  const many = dates.flatMap((sunday) => [leg({ id: `${sunday}-out`, sunday }), leg({ id: `${sunday}-home`, sunday, direction: "home" })]);
  const duplicate = many[0]!;
  const limited = projectHistory({ ...input, legs: [...many, duplicate, leg({ id: "other", subjectId: "stranger" })] });
  const earlier = projectHistory({ ...input, legs: many, showEarlier: true });
  assert.equal(limited.outcome, "allowed"); assert.equal(earlier.outcome, "allowed");
  if (limited.outcome !== "allowed" || earlier.outcome !== "allowed") return;
  assert.equal(limited.value.length, 16); assert.equal(earlier.value.length, 18);
  assert.deepEqual([...new Set(limited.value.map((row) => row.sunday))], dates.slice(0, 8));
});

test("BL-066 current Sunday appears only at midnight ending Sunday in New York, including DST", () => {
  // what_bug_this_catches: UTC midnight or the start of Sunday revealing today's assignment as history.
  for (const [sunday, before, after] of [
    ["2026-10-25", "2026-10-26T03:59:59Z", "2026-10-26T04:00:00Z"],
    ["2026-11-01", "2026-11-02T04:59:59Z", "2026-11-02T05:00:00Z"],
    ["2026-03-08", "2026-03-09T03:59:59Z", "2026-03-09T04:00:00Z"],
  ]) {
    const row = leg({ sunday });
    const hidden = projectHistory({ ...input, viewedOn: before!, legs: [row] });
    const shown = projectHistory({ ...input, viewedOn: after!, legs: [row] });
    assert.equal(hidden.outcome, "allowed"); assert.equal(shown.outcome, "allowed");
    if (hidden.outcome === "allowed" && shown.outcome === "allowed") {
      assert.equal(hidden.value.length, 0); assert.equal(shown.value.length, 1);
    }
  }
  const invalid = projectHistory({ ...input, viewedOn: "not-a-date", legs: [leg()] });
  assert.equal(invalid.outcome, "refused");
});

test("BL-066 retained snapshots minimize private data and unmet facts never expose former driver", () => {
  // what_bug_this_catches: phones/other riders/notes leaking via a spread or stale unmet assignment.
  const decision = projectHistory({ ...input, legs: [leg(), leg({ id: "old-pickup", sunday: "2026-07-05" }), leg({ id: "purged", sunday: "2025-08-31" }), leg({ id: "unmet", annotation: "with leaders" })] });
  assert.equal(decision.outcome, "allowed"); if (decision.outcome !== "allowed") return;
  assert.equal(decision.value.length, 3);
  assert.equal(decision.value.find((row) => row.id === "old-pickup")?.pickupAddress, null);
  assert.equal(decision.value.find((row) => row.id === "oct")?.state, "assigned");
  assert.equal(decision.value.find((row) => row.id === "oct")?.requestedByName, "Lucia");
  const unmet = decision.value.find((row) => row.id === "unmet");
  assert.equal(unmet?.driverFirstName, ""); assert.equal(unmet?.vehicle, ""); assert.equal(unmet?.pickupAddress, null);
  for (const sentinel of ["PHONE-PRIVATE", "OTHER-RIDER-PRIVATE", "NOTE-PRIVATE", "completed"]) assert.equal(JSON.stringify(decision).includes(sentinel), false);
  const missingConfig = { ...INITIAL_RETENTION, windows: INITIAL_RETENTION.windows.filter((item) => item.id !== "weekly-rows") };
  assert.equal(projectHistory({ ...input, legs: [leg()], config: missingConfig }).outcome, "refused");
});

test("BL-066 present authority controls guardian, separated household, named contact and assisted reads", () => {
  // what_bug_this_catches: stale household labels, old requester IDs or a companionship role surviving removal/claim.
  for (const kind of ["guardian", "household-adult", "named-contact", "companionship"] as const) {
    let current = true;
    const reader: HistoryReader = { id: "lucia", kind, householdId: "ana-home", subjectAgeYears: 17 };
    const authority: CurrentHistoryAuthority = { mayReadFor: (query) => current && query.subjectId === "ana" && query.householdId === "ana-home" && query.readerId === "lucia" && query.kind === kind };
    const request = { ...input, reader, legs: [leg()] };
    assert.equal(projectHistory(request).outcome, "refused");
    assert.equal(projectHistory({ ...request, authority }).outcome, "allowed");
    current = false;
    assert.equal(projectHistory({ ...request, authority }).outcome, "refused");
  }
  const approve: CurrentHistoryAuthority = { mayReadFor: () => true };
  for (const age of [18, null, Number.NaN, -1]) {
    assert.equal(projectHistory({ ...input, reader: { id: "lucia", kind: "guardian", householdId: "ana-home", subjectAgeYears: age }, authority: approve, legs: [leg()] }).outcome, "refused");
  }
  assert.equal(projectHistory({ ...input, reader: { id: "lucia", kind: "household-adult", householdId: "separated", subjectAgeYears: 40 }, authority: approve, legs: [leg()] }).outcome, "refused");
  for (const kind of ["driver", "leader", "site-admin", "other"] as const) {
    assert.equal(projectHistory({ ...input, reader: { ...ana, kind }, authority: approve, legs: [leg()] }).outcome, "refused");
  }
});

test("history honors configured expiry exactly and denies invalid duration/clock inputs", () => {
  // what_bug_this_catches: an extra retention day or hardcoded durations after configuration changes.
  const config = { ...INITIAL_RETENTION, windows: INITIAL_RETENTION.windows.map((item) => item.id === "pickup-snapshots" ? { ...item, days: 1 } : item) };
  const expiredAddress = projectHistory({ ...input, config, legs: [leg()] });
  assert.equal(expiredAddress.outcome === "allowed" && expiredAddress.value[0]?.pickupAddress, null);
  const dayWindow = (days: number) => config.windows.map((item) => item.id === "weekly-rows" ? { id: item.id, workingValue: item.workingValue, authority: item.authority, days } : item);
  const expiredRows = projectHistory({ ...input, config: { ...config, windows: dayWindow(1) }, legs: [leg()] });
  assert.equal(expiredRows.outcome === "allowed" && expiredRows.value.length, 0);
  for (const days of [-1, Number.NaN, Number.MAX_SAFE_INTEGER]) {
    assert.equal(projectHistory({ ...input, config: { ...config, windows: dayWindow(days) }, legs: [leg()] }).outcome, "refused");
  }
  assert.equal(projectHistory({ ...input, viewedOn: "2026-02-30T12:00:00Z", legs: [leg()] }).outcome, "refused");
});

test("BL-067 driver history checks owner, clock, retention and count-only Sundays", () => {
  // what_bug_this_catches: per-driver analytics accessible by ID, NO rows, names or today's/future Sunday.
  const sundays = dates.map((sunday) => ({ sunday, basis: "counted" as const, partyCount: 3, declined: false, riderNames: ["RIDER-PRIVATE"], riderAddress: "ADDRESS-PRIVATE" }));
  const request = { readerId: "hana", driverId: "hana", viewedOn: "2026-10-26T04:00:00Z", sundays: [...sundays, { ...sundays[0]!, sunday: "2026-11-01" }, { ...sundays[0]!, sunday: "2025-08-31" }, { ...sundays[0]!, sunday: "2026-10-18", declined: true }] };
  const limited = projectDriverHistory(request); const earlier = projectDriverHistory({ ...request, showEarlier: true });
  assert.equal(limited.outcome, "allowed"); assert.equal(earlier.outcome, "allowed");
  if (limited.outcome !== "allowed" || earlier.outcome !== "allowed") return;
  assert.equal(limited.value.length, 8); assert.equal(earlier.value.length, 9);
  assert.equal(JSON.stringify(limited).includes("PRIVATE"), false);
  assert.equal(projectDriverHistory({ ...request, readerId: "leader" }).outcome, "refused");
  const before = projectDriverHistory({ ...request, viewedOn: "2026-10-26T03:59:59Z" });
  if (before.outcome === "allowed") assert.equal(before.value.some((row) => row.sunday === "2026-10-25"), false);
});

test("BL-067 unreported and no-show annotations coexist with basis without exposing another person's reason", () => {
  // what_bug_this_catches: confusing unreported with the service-count result or leaking a rider block reason.
  const result = projectDriverHistory({ readerId: "hana", driverId: "hana", viewedOn: "2026-10-26", sundays: [
    { sunday: "2026-10-25", basis: "counted", partyCount: 3, declined: false, annotations: ["unreported", "driver no-show reported"] },
    { sunday: "2026-10-18", basis: "did-not-count", partyCount: 1, declined: false },
    { sunday: "2026-10-11", basis: "did-not-count", partyCount: 2, declined: false, releasedByDriver: true },
  ] });
  assert.equal(result.outcome, "allowed"); if (result.outcome !== "allowed") return;
  assert.equal(result.value[0]?.basis, "counted");
  assert.deepEqual(result.value[0]?.annotations, ["unreported", "driver no-show reported"]);
  assert.equal(result.value[1]?.releasedByDriver, false); assert.equal(result.value[2]?.releasedByDriver, true);
});

test("history denials share one shape and do not name the blocked reason", () => {
  // what_bug_this_catches: a refused read telling the caller whether the clock, role, or authority failed.
  const denied = [
    projectHistory({ ...input, reader: { ...ana, kind: "leader" }, legs: [leg()] }),
    projectHistory({ ...input, viewedOn: "not-a-date", legs: [leg()] }),
    projectHistory({ ...input, config: { ...INITIAL_RETENTION, windows: [] }, legs: [leg()] }),
    projectDriverHistory({ readerId: "leader", driverId: "hana", viewedOn: "2026-10-26", sundays: [] }),
    projectDriverHistory({ readerId: "hana", driverId: "hana", viewedOn: "not-a-date", sundays: [] }),
  ];
  for (const decision of denied) {
    assert.equal(decision.outcome, "refused");
    assert.deepEqual(Object.keys(decision).sort(), ["audit", "outcome"]);
    assert.deepEqual(Object.keys(decision.audit).sort(), ["action", "actorId", "at", "outcome"]);
    assert.equal(decision.audit.outcome, "refused");
    assert.equal(JSON.stringify(decision).includes("reason"), false);
  }
});
