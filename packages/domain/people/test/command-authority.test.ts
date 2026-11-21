/**
 * Command-path guardian end and household separation. Scripted SQL only.
 * what_bug_this_catches: an accepted guardian link still authorizing requests
 * after 18, or a separated household still authorizing an adult command.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tx } from "@seats/db";
import type { CommandEnvelope } from "@seats/shared";
import { commitFactUpdate, commitRequestFor } from "../src/command.ts";

const ADULT = "10000000-0000-4000-8000-000000000021";
const CHILD = "10000000-0000-4000-8000-000000000022";
const WARD = "10000000-0000-4000-8000-000000000001";
const actor = { actorId: ADULT, tenantId: WARD, capabilities: ["member"] };
const clock = { now: () => new Date("2026-10-11T15:00:00.000Z") };

interface Person {
  id: string;
  birth: string;
  account: "record" | "claimed";
  revision: number;
  household: string | null;
}

function harness() {
  const state = {
    version: 0,
    updates: 0,
    guardianAccepted: false,
    people: new Map<string, Person>([
      [ADULT, { id: ADULT, birth: "1980-01-01", account: "claimed", revision: 1, household: "house-a" }],
      [CHILD, { id: CHILD, birth: "2010-06-01", account: "record", revision: 1, household: "house-a" }],
    ]),
    receipts: new Map<string, { payload_digest: string; committed_version: number; result: unknown }>(),
  };
  let command = 1;
  const tx: Tx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    let rows: unknown[] = [];
    if (sql.startsWith("SAVEPOINT") || sql.startsWith("ROLLBACK") || sql.startsWith("RELEASE")) rows = [];
    else if (sql.includes("INSERT INTO tenant_stream")) rows = [];
    else if (sql.includes("UPDATE tenant_stream SET version")) {
      if (params[1] === state.version) {
        state.version += 1;
        rows = [{ version: state.version }];
      }
    } else if (sql.includes("SELECT version FROM tenant_stream")) rows = [{ version: state.version }];
    else if (sql.includes("INSERT INTO command_receipt")) {
      state.receipts.set(String(params[2]), {
        payload_digest: String(params[3]),
        committed_version: Number(params[5]),
        result: JSON.parse(String(params[4])),
      });
    } else if (sql.includes("FROM command_receipt")) {
      const prior = state.receipts.get(String(params[2]));
      rows = prior ? [prior] : [];
    } else if (sql.includes("SELECT timezone FROM tenant")) rows = [{ timezone: "America/New_York" }];
    else if (sql.includes("UPDATE people_profile")) {
      const person = state.people.get(String(params[0]));
      if (!person) return [] as T[];
      person.revision += 1;
      state.updates += 1;
    } else if (sql.includes("FROM people_profile")) {
      const person = state.people.get(String(params[0]));
      rows = person ? [{
        person_id: person.id, given_name: "Synthetic", birth_date: person.birth, sex: "female",
        car_seat_need: "none", account_state: person.account, message_language: "en",
        household_notices: true, created_by: ADULT, revision: person.revision,
      }] : [];
    } else if (sql.includes("FROM household_member")) {
      const person = state.people.get(String(params[0]));
      rows = person?.household ? [{ household_id: person.household }] : [];
    } else if (sql.includes("count(*)") && sql.includes("FROM guardian_link")) {
      rows = [{ n: state.guardianAccepted && params[0] === CHILD ? 1 : 0 }];
    } else if (sql.includes("FROM guardian_link")) {
      rows = state.guardianAccepted && params[0] === ADULT && params[1] === CHILD
        ? [{ link_id: "10000000-0000-4000-8000-000000000099", notices_on: true }] : [];
    } else throw new Error(`Unexpected SQL: ${sql}`);
    return rows as T[];
  } };
  function envelope(payload: unknown): CommandEnvelope {
    return {
      command_id: `10000000-0000-4000-8000-${String(command++).padStart(12, "0")}`,
      expected_version: state.version,
      tenant_context: WARD,
      payload,
    };
  }
  return { state, tx, envelope };
}

test("household separation removes request and fact-update authority", async () => {
  const h = harness();
  const child = h.state.people.get(CHILD)!;
  const requested = await commitRequestFor(h.tx, actor, h.envelope({ personId: CHILD }), clock, CHILD);
  assert.equal(requested.family, "committed");
  const saved = await commitFactUpdate(h.tx, actor, h.envelope({ personId: CHILD }), clock, CHILD, 1, { sex: "female" });
  assert.equal(saved.family, "committed");
  assert.equal(h.state.updates, 1);
  child.household = null;
  const requestAfter = await commitRequestFor(h.tx, actor, h.envelope({ personId: CHILD }), clock, CHILD);
  const saveAfter = await commitFactUpdate(h.tx, actor, h.envelope({ personId: CHILD }), clock, CHILD, child.revision, { sex: "male" });
  assert.equal(requestAfter.family, "not_found");
  assert.equal(saveAfter.family, "not_found");
  assert.equal(h.state.updates, 1);
  assert.equal(child.revision, 2);
});

test("an accepted guardian loses command authority at 18, including after household separation", async () => {
  const h = harness();
  const child = h.state.people.get(CHILD)!;
  child.birth = "2008-10-11";
  child.household = null;
  h.state.guardianAccepted = true;
  const requested = await commitRequestFor(h.tx, actor, h.envelope({ personId: CHILD }), clock, CHILD);
  const saved = await commitFactUpdate(h.tx, actor, h.envelope({ personId: CHILD }), clock, CHILD, 1, { sex: "female" });
  assert.equal(requested.family, "not_found");
  assert.equal(saved.family, "not_found");
  assert.equal(h.state.updates, 0);
  child.household = "house-a";
  const householdRequest = await commitRequestFor(h.tx, actor, h.envelope({ personId: CHILD }), clock, CHILD);
  const stillNoManage = await commitFactUpdate(h.tx, actor, h.envelope({ personId: CHILD }), clock, CHILD, 1, { sex: "female" });
  assert.equal(householdRequest.family, "committed");
  assert.equal(stillNoManage.family, "not_found");
  assert.equal(h.state.updates, 0);
});
