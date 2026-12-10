/** Canonical consent routing with scripted current SQL; display/disclosure are
 * typed provisional adapters. No real PostgreSQL/worker/sink acceptance. */
import test from "node:test";
import assert from "node:assert/strict";
import { createSqlInitialPublicationRecipientEffects, type PublicationDisplaySource } from "../src/recipient-effects.ts";
import type { PersistedAssignment, PublicationTx } from "../src/publication-sql.ts";
import type { PlanWrite } from "../src/sunday-publication.ts";
const rider = "synthetic-rider", driver = "synthetic-driver";
function setup() {
  const state = { stopped: false, epoch: true, output: {} as Record<string, string>, displays: [] as Array<{ audience: string; recipient: string; about: readonly string[] }>, queries: [] as string[] };
  const profile = (personId: string) => ({ person_id: personId, given_name: "Synthetic", birth_date: "1980-01-01", sex: "male", car_seat_need: "none", account_state: "claimed", message_language: "en", household_notices: false, created_by: personId, revision: 1 });
  const tx: PublicationTx = { async query<T extends Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
    state.queries.push(sql); let rows: unknown[];
    if (sql.includes("AS occurrence_date")) rows = [{ occurrence_date: "2026-10-18" }];
    else if (sql.includes("FROM people_profile")) rows = (params[0] as string[]).map(profile);
    else if (sql.includes("c.revision::text")) rows = state.epoch ? [{ contact_revision: "3", consent_revision: "4", authority_revision: "5" }] : [];
    else if (sql.includes("FROM contact_point")) rows = [{ value: params[0] === rider ? "+12025550101" : "+12025550102", state: "verified" }];
    else if (sql.includes("FROM text_consent")) rows = [{ state: state.stopped && params[0] === rider ? "stopped" : "given", route: "self", recorded_by: params[0] }];
    else if (sql.includes("FROM household_member")) rows = [];
    else throw Error(`Unexpected scripted SQL: ${sql}`);
    return rows as T[];
  } };
  const assignments: PersistedAssignment[] = [{ assignmentId: "a1", routeId: "route1", requestId: "request1", direction: "outbound", driverId: driver, personIds: [rider] }];
  const plan = { tenantId: "ward", occurrenceId: "sunday", revisions: { occurrence: "1", plan: "0" } } as PlanWrite;
  const display: PublicationDisplaySource = { async read(actual, input) { assert.equal(actual, tx); state.displays.push({ audience: input.audience, recipient: input.recipientPersonId, about: [...input.aboutPersonIds] }); return { template: input.audience === "driver" ? "driver-assignment.v1" : "rider-assignment.v1", templateVersion: "1", displayedSubjectIds:[...input.aboutPersonIds],params: { ...(input.audience === "driver" ? { firstNames: JSON.stringify(["Synthetic"]), stops: JSON.stringify([{label:"Synthetic",time:"09:00–09:10"}]), signInUrl:"http://seats.test/app",leg:input.direction } : {driverFirstName:"Synthetic",vehicle:"Silver van",readyWindow:"09:00–09:10",leg:input.direction}), ...state.output } }; },
    async disclosure() { return [{ assignmentId: "a1", subjectPersonId: rider, driverPersonId: driver, contactRevision: "3", authorityRevision: "5", expiresAt: "2026-10-18T20:00:00Z" }]; } };
  return { state, plan, tx, assignments, display, run: () => createSqlInitialPublicationRecipientEffects(display,"http://seats.test/")(tx, plan, "plan1", "1", assignments) };
}
test("recipient versus about-subject axes stay distinct in actual canonical consent producer", async () => {
  const f = setup(); const effects = await f.run(); assert.ok(effects); assert.equal(effects.notices.length, 2);
  assert.deepEqual(f.state.displays, [{ audience: "requester", recipient: rider, about: [rider] }, { audience: "driver", recipient: driver, about: [rider] }]);
  for (const n of effects.notices) { assert.deepEqual(n.aboutPersonIds, [rider]); assert.deepEqual(n.assignmentIds, ["a1"]); assert.equal(n.expiresAt, null); assert.equal(n.planRevision, "1"); assert.doesNotMatch(JSON.stringify(n), /1202555|address|entryCode/); }
});
test("stopped rider is absent from notices and cannot be texted via driver notice", async () => {
  const f = setup(); f.state.stopped = true; const effects = await f.run(); assert.ok(effects);
  assert.deepEqual(effects.notices.map(n => n.recipientPersonId), [driver]); assert.deepEqual(effects.notices[0]!.aboutPersonIds, [rider]);
});
test("missing epochs, unproved disclosure, sensitive display fields and tokenized URLs hold publication", async () => {
  for (const kind of ["epochs", "disclosure", "address", "link", "foreign-origin"] as const) {
    const f = setup();
    if (kind === "epochs") f.state.epoch = false;
    if (kind === "disclosure") f.display.disclosure = async () => null;
    if (kind === "address") f.state.output.address = "fictional forbidden address";
    if (kind === "link") f.state.output.signInUrl = "http://seats.test/app?person=secret";
    if (kind === "foreign-origin") f.state.output.signInUrl = "http://unrelated.test/app";
    await assert.rejects(f.run);
  }
});
test("R2: a rider or driver first name with a digit publishes; a number carried in a name holds publication", async () => {
  // what_bug_this_catches: a member named "Ann 2" silently blocked that Sunday's publish.
  // Puts `name` into the display params of the chosen audiences, as the profile's given_name would be.
  const withName = (name: string, audiences: readonly string[]) => {
    const f = setup(); const read = f.display.read;
    f.display.read = async (tx, input) => { const r = (await read(tx, input))!;
      if (!audiences.includes(input.audience)) return r;
      return { ...r, params: { ...r.params, ...(input.audience === "driver"
        ? { firstNames: JSON.stringify([name]), stops: JSON.stringify([{ label: name, time: "09:00–09:10" }]) } : { driverFirstName: name }) } }; };
    return f;
  };
  const effects = await withName("Ann 2", ["driver", "requester"]).run(); assert.ok(effects); assert.equal(effects.notices.length, 2);
  assert.match(JSON.stringify(effects.notices.map(n => n.params)), /Ann 2.*Ann 2/);
  for (const bad of ["Ann 5551234567", "Ann 555 123 4567"]) for (const audience of ["driver", "requester"])
    await assert.rejects(withName(bad, [audience]).run, `${audience} ${bad}`);
});
test("initial producer cannot masquerade as changed pickup or cancellation diff producer", async () => {
  const f = setup(); f.plan.revisions.plan = "1"; await assert.rejects(f.run); assert.equal(f.state.queries.length, 0);
});
test("both directions produce distinct notices with exact per-leg assignment links", async () => {
  const f = setup(); f.assignments.push({ ...f.assignments[0]!, assignmentId: "a2", routeId: "route2", direction: "return" });
  const effects = await f.run(); assert.ok(effects); assert.equal(effects.notices.length, 4);
  assert.equal(new Set(effects.notices.map(n => n.logicalKey)).size, 4);
  for (const n of effects.notices) {
    const direction = n.logicalKey.endsWith("/return") ? "return" : "outbound";
    assert.deepEqual(n.assignmentIds, [direction === "return" ? "a2" : "a1"]);
    if (n.recipientAudience === "requester") assert.equal(n.params.leg, direction);
  }
});
