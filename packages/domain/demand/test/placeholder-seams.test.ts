import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { householdPlaceholder } from "../src/household-placeholder.ts";
import { integratedAgeFacts } from "../src/people-adapter.ts";
import { recentRidesPlaceholder } from "../src/recent-rides-placeholder.ts";
import { unavailableAssistance, unavailableRecentRides } from "../src/residual-providers.ts";

const tenant = "10000000-0000-4000-8000-000000000001";
const person = "10000000-0000-4000-8000-000000000002";
const other = "10000000-0000-4000-8000-000000000003";
const sunday = "2026-10-25";

function scripted(rows: Array<Record<string, unknown>> = []) {
  const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
  const tx = {
    async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]> {
      calls.push({ sql, params });
      return rows as unknown as T[];
    },
  } as Tx;
  return { tx, calls };
}

function throwing(): Tx {
  return {
    async query(): Promise<never> {
      throw new Error("query must not run");
    },
  } as Tx;
}

test("the same person is in scope without a household query", async () => {
  const db = scripted([{ found: 1 }]);
  assert.equal(await householdPlaceholder.mayName(db.tx, tenant, person, person, sunday), true);
  assert.equal(await householdPlaceholder.sameHousehold(db.tx, tenant, person, person), true);
  assert.equal(db.calls.length, 0);
});

test("different people follow the placeholder row count and the household SQL", async () => {
  const found = scripted([{ found: 1 }]);
  assert.equal(await householdPlaceholder.mayName(found.tx, tenant, person, other, sunday), true);
  assert.equal(await householdPlaceholder.sameHousehold(found.tx, tenant, person, other), true);
  const none = scripted([]);
  assert.equal(await householdPlaceholder.mayName(none.tx, tenant, person, other, sunday), false);
  assert.equal(await householdPlaceholder.sameHousehold(none.tx, tenant, person, other), false);
  assert.ok(found.calls.every((call) => call.sql.includes("household_member_placeholder")));
  assert.ok(none.calls.every((call) => call.sql.includes("household_member_placeholder")));
});

test("recent rides return the fake person ids in order and bind the Sunday", async () => {
  const db = scripted([{ person_id: other }, { person_id: person }]);
  const result = await recentRidesPlaceholder.ridersInFourWeeksBefore(db.tx, tenant, sunday);
  assert.deepEqual(result, { kind: "known", personIds: [other, person] });
  assert.equal(db.calls.length, 1);
  const call = db.calls[0]!;
  assert.ok(call.sql.includes("recent_ride_placeholder"));
  assert.ok(call.sql.includes("local_date >="));
  assert.ok(call.sql.includes("local_date <"));
  assert.deepEqual(call.params, [tenant, sunday]);
});

test("unavailable seams do not query, and age facts need a real occurrence date", async () => {
  const tx = throwing();
  assert.deepEqual(await unavailableAssistance.read(tx, tenant, [person], sunday), { kind: "unavailable" });
  assert.deepEqual(await unavailableRecentRides.ridersInFourWeeksBefore(tx, tenant, sunday), { kind: "unavailable" });
  assert.deepEqual(await integratedAgeFacts.read(tx, tenant, [person], sunday), new Map());
  await assert.rejects(
    () => integratedAgeFacts.read(tx, tenant, [person], " "),
    (error: unknown) => error instanceof Error && error.message === "occurrence-local date required for traveler age",
  );
});
