/**
 * Regression tests for review RV0137 of slice A, findings F6 (PLACEHOLDER seats-d02-command-runner
 * honoring expected_version, rulings decisions.T2-004 items 2 and 3) and F8 (every app-writable table
 * has ENABLE and FORCE row-level security), on real PostgreSQL. Each check has a control.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { PLACEHOLDER_COMMAND_RUNNER, ok, refuse, runCommand } from "../src/index.ts";
import { asActor, openHarness, ownerRows, seedMember, type Harness } from "./harness.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let actor: AuthorizedContext;

before(async () => {
  h = await openHarness();
  actor = await seedMember(h, { givenName: "Ivo", birthDate: "1972-02-02", sex: "male" });
});

after(async () => {
  await h.close();
});

const WRITABLE_WITHOUT_FORCE = `
  SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r'
    AND (has_table_privilege('seats_app', c.oid, 'INSERT') OR has_table_privilege('seats_app', c.oid, 'UPDATE')
         OR has_table_privilege('seats_app', c.oid, 'DELETE'))
    AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
  ORDER BY c.relname`;

test("F8: every table seats_app may write has ENABLE and FORCE row-level security", async () => {
  await ownerRows(h, "CREATE TABLE f8_control (tenant_id uuid)");
  await ownerRows(h, "ALTER TABLE f8_control ENABLE ROW LEVEL SECURITY");
  await ownerRows(h, "GRANT INSERT ON f8_control TO seats_app");
  assert.deepEqual(await ownerRows(h, WRITABLE_WITHOUT_FORCE), [{ relname: "f8_control" }], "control: ENABLE without FORCE is detected");
  await ownerRows(h, "DROP TABLE f8_control");
  assert.deepEqual(await ownerRows(h, WRITABLE_WITHOUT_FORCE), []);
  const writable = await ownerRows<{ n: number }>(
    h,
    `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND has_table_privilege('seats_app', c.oid, 'INSERT')`,
  );
  assert.ok((writable[0]?.n ?? 0) >= 20, "the check covered the WP-02 and foundation tables");
});

test("F6: the command runner is a labelled placeholder", () => {
  assert.equal(PLACEHOLDER_COMMAND_RUNNER, "seats-d02-command-runner");
});

test("F6: a stale expected_version is a version_conflict, stored and replayed without running the handler", async () => {
  let calls = 0;
  const handler = async () => {
    calls += 1;
    return ok("done");
  };
  const first = await asActor(h, actor, (tx) =>
    runCommand(tx, actor, { command_id: "90000000-0000-4000-8000-000000000001", expected_version: 0, tenant_context: actor.tenantId, payload: { n: 1 } }, clock, handler),
  );
  assert.equal(first.family, "committed");
  const stale = { command_id: "90000000-0000-4000-8000-000000000002", expected_version: 0, tenant_context: actor.tenantId, payload: { n: 2 } };
  const conflict = await asActor(h, actor, (tx) => runCommand(tx, actor, stale, clock, handler));
  assert.deepEqual(conflict, { family: "version_conflict", currentVersion: 1 });
  const replay = await asActor(h, actor, (tx) => runCommand(tx, actor, stale, clock, handler));
  assert.deepEqual(replay, { family: "version_conflict", currentVersion: 1 });
  assert.equal(calls, 1, "the handler ran only for the committed command");
  const fresh = await asActor(h, actor, (tx) =>
    runCommand(tx, actor, { command_id: "90000000-0000-4000-8000-000000000003", expected_version: 1, tenant_context: actor.tenantId, payload: { n: 3 } }, clock, handler),
  );
  assert.equal(fresh.family === "committed" ? fresh.committedVersion : -1, 2, "control: the current version commits and advances");
});

test("F6: a refused command stores its refusal and a retry replays it without re-evaluating", async () => {
  let calls = 0;
  const handler = async () => {
    calls += 1;
    return calls === 1 ? refuse("forbidden", "seat", "No.") : ok("would now succeed");
  };
  const version = (await ownerRows<{ version: number }>(h, "SELECT version FROM tenant_stream WHERE tenant_id = $1::uuid", [actor.tenantId]))[0]?.version ?? 0;
  const envelope = { command_id: "90000000-0000-4000-8000-000000000004", expected_version: version, tenant_context: actor.tenantId, payload: { n: 4 } };
  const first = await asActor(h, actor, (tx) => runCommand(tx, actor, envelope, clock, handler));
  const second = await asActor(h, actor, (tx) => runCommand(tx, actor, envelope, clock, handler));
  assert.equal(first.family, "forbidden");
  assert.deepEqual(second, first);
  assert.equal(calls, 1);
});

test("F6: two concurrent runs of one command id give one commit and one already_applied, never an abort", async () => {
  const version = (await ownerRows<{ version: number }>(h, "SELECT version FROM tenant_stream WHERE tenant_id = $1::uuid", [actor.tenantId]))[0]?.version ?? 0;
  const envelope = { command_id: "90000000-0000-4000-8000-000000000005", expected_version: version, tenant_context: actor.tenantId, payload: { n: 5 } };
  let calls = 0;
  const run = () =>
    asActor(h, actor, (tx) =>
      runCommand(tx, actor, envelope, clock, async () => {
        calls += 1;
        await tx.query("SELECT pg_sleep(0.2)");
        return ok("once");
      }),
    );
  const outcomes = (await Promise.all([run(), run()])).map((outcome) => outcome.family).sort();
  assert.deepEqual(outcomes, ["already_applied", "committed"]);
  assert.equal(calls, 1);
});
