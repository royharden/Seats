/**
 * mayRequestFor self age gate. Scripted SQL only.
 * what_bug_this_catches: a same-person request succeeding under 14.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import { mayRequestFor } from "../src/household.ts";

const ID = "10000000-0000-4000-8000-000000000031";
const actor = { actorId: ID, tenantId: "10000000-0000-4000-8000-000000000001", capabilities: ["member"] };
const on = "2026-10-11";

function tx(birth: string): Tx {
  return { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    assert.match(sql, /FROM people_profile/);
    assert.equal(params[0], ID);
    const rows: Record<string, unknown>[] = [{
      person_id: ID, given_name: "Synthetic", birth_date: birth, sex: "female", car_seat_need: "none",
      account_state: "claimed", message_language: "en", household_notices: true, created_by: ID, revision: 1,
    }];
    // The asserted profile query above defines this generic SQL double's row shape.
    return rows as T[];
  } };
}

test("a same-person request under 14 returns false", async () => {
  assert.equal(await mayRequestFor(tx("2014-01-01"), actor, ID, on), false);
});

test("an adult same-person request returns true", async () => {
  assert.equal(await mayRequestFor(tx("1988-05-02"), actor, ID, on), true);
});

test("an independent teen same-person request stays true", async () => {
  // what_bug_this_catches: treating every minor as unable to request for themselves.
  assert.equal(await mayRequestFor(tx("2012-10-11"), actor, ID, on), true);
});
