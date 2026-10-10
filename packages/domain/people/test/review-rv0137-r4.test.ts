/**
 * Review RV0137 at f8a9542, F23: the database 'no-phone' membership rule's coordinator check is tested on
 * its own. An arrangement recorded by someone without the enrollment-coordinator seat, for a person who
 * asked (entry 'recorded'), is an adult and has no phone, grants nothing; the same row recorded by the
 * coordinator grants (control). Real PostgreSQL.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { insertPerson } from "../src/index.ts";
import { asActor, openHarness, ownerRows, seedMember, type Harness } from "./harness.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let nolan: AuthorizedContext;
let ned: AuthorizedContext;

before(async () => {
  h = await openHarness();
  nolan = await seedMember(h, { givenName: "Nolan", birthDate: "1968-08-08", sex: "female", capabilities: ["member", "enrollment-coordinator"] });
  ned = await seedMember(h, { givenName: "Ned", birthDate: "1955-05-05", sex: "male" });
});

after(async () => {
  await h.close();
});

async function arrangement(recordedBy: string, personId: string): Promise<string> {
  return (
    await ownerRows<{ id: string }>(
      h,
      `INSERT INTO no_phone_arrangement (tenant_id, arrangement_id, person_id, recorded_by, legs, named_contact, contact_method, agreement, starts_on, created_at)
       VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3::uuid, 'both', 'Tom', 'Tom phones', 'spoken-recorded', '2026-10-11', now()) RETURNING arrangement_id::text AS id`,
      [nolan.tenantId, personId, recordedBy],
    )
  )[0]?.id ?? "";
}

test("F23: a no-phone arrangement recorded by a non-coordinator grants no membership; the coordinator's does", async () => {
  const people: string[] = [];
  for (const name of ["Agnes", "Beryl"]) {
    const personId = await asActor(h, nolan, (tx) =>
      insertPerson(tx, nolan.tenantId, nolan.actorId, clock, { givenName: name, birthDate: "1941-01-01", sex: "female", carSeatNeed: "unknown", accountState: "record" }),
    );
    await ownerRows(
      h,
      `INSERT INTO enrollment_entry (tenant_id, entry_id, subject_person_id, preparer_id, kind, state, created_at)
       VALUES ($1::uuid, gen_random_uuid(), $2::uuid, $3::uuid, 'no-phone', 'recorded', now())`,
      [nolan.tenantId, personId, nolan.actorId],
    );
    people.push(personId);
  }
  const [agnes, beryl] = people as [string, string];
  const byNed = await arrangement(ned.actorId, agnes);
  const grantedByNed = await asActor(h, ned, (tx) =>
    tx.query<{ granted: boolean }>("SELECT seats_people_grant_membership($1::uuid, 'no-phone', $2::uuid) AS granted", [agnes, byNed]),
  );
  assert.deepEqual(grantedByNed, [{ granted: false }]);
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [agnes])).length, 0);
  const byNolan = await arrangement(nolan.actorId, beryl);
  const grantedByNolan = await asActor(h, nolan, (tx) =>
    tx.query<{ granted: boolean }>("SELECT seats_people_grant_membership($1::uuid, 'no-phone', $2::uuid) AS granted", [beryl, byNolan]),
  );
  assert.deepEqual(grantedByNolan, [{ granted: true }], "control: the same conditions with the coordinator as recorder");
});
