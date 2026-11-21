import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Tx } from "@seats/db";
import type { MemberFactSource } from "../src/member-facts-placeholder.ts";
import { canonicalMemberFacts, peopleMemberFacts, peopleRiderAgeFacts } from "../src/people-adapter.ts";
import type { AssistanceStatusSource } from "../src/residual-providers.ts";

const tenant = "10000000-0000-4000-8000-000000000001";
const person = "10000000-0000-4000-8000-000000000002";
const message = "occurrence-local date required for traveler age";

function throwingQuery(): Tx {
  return {
    async query(): Promise<never> {
      throw new Error("query must not run");
    },
  } as Tx;
}

const remaining: MemberFactSource = {
  async read(): Promise<never> {
    throw new Error("remaining facts must not run");
  },
};

const assistance: AssistanceStatusSource = {
  async read(): Promise<never> {
    throw new Error("assistance must not run");
  },
};

async function rejectsWithoutQuery(run: () => Promise<unknown>): Promise<void> {
  await assert.rejects(run, (error: unknown) => error instanceof Error && error.message === message);
}

test("peopleMemberFacts without a date throws before any query", async () => {
  await rejectsWithoutQuery(() => peopleMemberFacts(remaining).read(throwingQuery(), tenant, [person]));
});

test("canonicalMemberFacts rejects a missing date and three spaces before any query", async () => {
  const facts = canonicalMemberFacts(assistance);
  const tx = throwingQuery();
  await rejectsWithoutQuery(() => facts.read(tx, tenant, [person]));
  await rejectsWithoutQuery(() => facts.read(tx, tenant, [person], "   "));
});

test("peopleRiderAgeFacts without a date throws before any query", async () => {
  // Deliberately omit the required runtime argument without weakening its production signature.
  await rejectsWithoutQuery(() => Reflect.apply(peopleRiderAgeFacts.read, peopleRiderAgeFacts, [throwingQuery(), tenant, [person]]));
});

test("matching demand SQL keeps the tenant, actor, and one-off event reads", () => {
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/matching-demand-sql.ts"), "utf8");
  assert.ok(sql.includes("o.tenant_id=NULLIF(current_setting('seats.tenant_id',true),'')::uuid"));
  assert.ok(sql.includes("m.person_id=NULLIF(current_setting('seats.actor_id',true),'')::uuid"));
  assert.ok(sql.includes("FROM one_off_event e"));
  assert.ok(sql.includes("e.timezone AS event_timezone"));
});
