/**
 * Ordinary date edges. No database.
 * what_bug_this_catches: a non-leap 29 February accepted, an empty authorized
 * set querying the database, or bound dates swapped.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { ordinaryDateRange, readOrdinaryOccurrences } from "./ordinary-picker.ts";

const actor = {
  actorId: "10000000-0000-4000-8000-000000000061",
  tenantId: "10000000-0000-4000-8000-000000000001",
  capabilities: ["member"],
};

test("same-day, order, and February edges", () => {
  assert.equal(ordinaryDateRange("2026-10-25", "2026-10-25"), true);
  assert.equal(ordinaryDateRange("2026-10-26", "2026-10-25"), false);
  assert.equal(ordinaryDateRange("2026-02-30", "2026-02-30"), false);
  assert.equal(ordinaryDateRange("2026-02-29", "2026-02-29"), false);
  assert.equal(ordinaryDateRange("2024-02-29", "2024-02-29"), true);
  assert.equal(ordinaryDateRange("2028-02-29", "2028-02-29"), true);
});

test("rejected shapes and the outer calendar bounds", () => {
  assert.equal(ordinaryDateRange("0000-01-01", "0000-01-01"), false);
  assert.equal(ordinaryDateRange("2026-13-01", "2026-13-01"), false);
  assert.equal(ordinaryDateRange("2026-00-10", "2026-00-10"), false);
  assert.equal(ordinaryDateRange("2026-10-1", "2026-10-1"), false);
  assert.equal(ordinaryDateRange(" 2026-10-01", "2026-10-01"), false);
  assert.equal(ordinaryDateRange(20261001, "2026-10-01"), false);
  assert.equal(ordinaryDateRange("2026-10-01", "2026-10-31"), true);
  assert.equal(ordinaryDateRange("9999-12-31", "9999-12-31"), true);
  assert.equal(ordinaryDateRange("10000-01-01", "10000-01-01"), false);
});

test("an empty authorized-id list returns [] and does not query", async () => {
  let called = false;
  const tx = { async query(): Promise<never> { called = true; throw new Error("query"); } } as unknown as Tx;
  assert.deepEqual(await readOrdinaryOccurrences(tx, actor, "2026-10-01", "2026-10-31", []), []);
  assert.equal(called, false);
});

test("a rejected range throws and does not query", async () => {
  let called = false;
  const tx = { async query(): Promise<never> { called = true; throw new Error("query"); } } as unknown as Tx;
  await assert.rejects(
    () => readOrdinaryOccurrences(tx, actor, "2026-02-30", "2026-02-30", ["occ-1"]),
    { message: "Invalid ordinary occurrence date range." },
  );
  assert.equal(called, false);
});

test("one authorized id queries once with the picker SQL and the bound dates", async () => {
  let calls = 0;
  let sql = "";
  let bound: readonly unknown[] = [];
  const tx = { async query(text: string, params: readonly unknown[] = []): Promise<never[]> {
    calls += 1;
    sql = text;
    bound = params;
    return [];
  } } as unknown as Tx;
  const rows = await readOrdinaryOccurrences(tx, actor, "2026-10-01", "2026-10-31", ["occ-1"]);
  assert.equal(calls, 1);
  assert.match(sql, /calendar:ordinary-picker/);
  assert.match(sql, /occurrence_id=ANY/);
  assert.match(sql, /kind='sunday'/);
  assert.equal(bound[2], "2026-10-01");
  assert.equal(bound[3], "2026-10-31");
  assert.deepEqual(rows, []);
});
