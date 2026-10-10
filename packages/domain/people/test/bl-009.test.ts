/**
 * BL-009 v1 domain contract checks on real PostgreSQL as seats_app under RLS. Fixture: Mrs. Dorothy Hale
 * holds an invitation link handed to her in person; Sister Nolan holds the enrollment coordinator seat
 * (or nobody does); Ned is a neighbor with no recorded authority. Sunday 2026-10-11 at 11:00.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import {
  arrangementActive,
  createInvitation,
  must,
  noPhoneHelpForLink,
  recordNoPhoneArrangement,
  requestNoPhoneEntry,
  viewPerson,
} from "../src/index.ts";
import { OTHER_WARD, anonymous, asActor, openHarness, ownerRows, seedMember, type Harness } from "./harness.ts";

const clock = fixedClock("2026-10-08T15:00:00.000Z");
let h: Harness;
let inviter: AuthorizedContext;
let nolan: AuthorizedContext;
let ned: AuthorizedContext;
let hale = "";

before(async () => {
  h = await openHarness();
  inviter = await seedMember(h, { givenName: "Ruth", birthDate: "1960-06-06", sex: "female" });
  nolan = await seedMember(h, { givenName: "Nolan", birthDate: "1968-08-08", sex: "female", capabilities: ["member", "enrollment-coordinator"] });
  ned = await seedMember(h, { givenName: "Ned", birthDate: "1955-05-05", sex: "male", phone: "+15550109009" });
});

after(async () => {
  await h.close();
});

test("BL-009.A1 'I can't receive texts' explains the enrollment coordinator seat and how to reach it, with no code and no call center", async () => {
  const link = must(await asActor(h, inviter, (tx) => createInvitation(tx, inviter, clock, "membership", null)));
  const help = must(await anonymous(h, (tx) => noPhoneHelpForLink(tx, clock, link.token)));
  assert.equal(help.signInCode, false);
  assert.equal(help.seatFilled, true);
  assert.match(help.text, /enrollment coordinator can set up a standing ride/);
  assert.match(help.text, /Ask Nolan/);
  assert.doesNotMatch(help.text, /call (center|centre)|hotline|24\/7/i);
});

test("BL-009.A2 the coordinator records the standing arrangement under her name; no sign-in, credential, consent or text; active only now", async () => {
  const link = must(await asActor(h, inviter, (tx) => createInvitation(tx, inviter, clock, "membership", null)));
  const entry = must(await anonymous(h, (tx) => requestNoPhoneEntry(tx, clock, { token: link.token, givenName: "Dorothy" })));
  assert.equal(entry.status, "pending");
  hale = (await ownerRows<{ person_id: string }>(h, "SELECT person_id::text FROM people_profile WHERE given_name = 'Dorothy'"))[0]?.person_id ?? "";
  assert.equal(await asActor(h, nolan, (tx) => arrangementActive(tx, hale)), false, "not active before it is recorded");
  const recorded = must(
    await asActor(h, nolan, (tx) =>
      recordNoPhoneArrangement(tx, nolan, clock, { personId: hale, legs: "both", namedContact: "Her son, Tom Hale", contactMethod: "Tom phones her on Saturday", startsOn: "2026-10-11" }),
    ),
  );
  const stored = await ownerRows<{ recorded_by: string; agreement: string; legs: string }>(
    h,
    "SELECT recorded_by::text, agreement, legs FROM no_phone_arrangement WHERE arrangement_id = $1::uuid",
    [recorded.arrangementId],
  );
  assert.deepEqual(stored, [{ recorded_by: nolan.actorId, agreement: "spoken-recorded", legs: "both" }]);
  assert.equal(await asActor(h, nolan, (tx) => arrangementActive(tx, hale)), true);
  for (const [table, column] of [
    ["contact_point", "person_id"],
    ["text_consent", "person_id"],
    ["consent_event", "person_id"],
  ] as const) {
    assert.equal((await ownerRows(h, `SELECT 1 FROM ${table} WHERE ${column} = $1::uuid`, [hale])).length, 0, `no ${table}`);
  }
  assert.equal((await ownerRows(h, "SELECT 1 FROM person_auth_link WHERE person_id = $1::uuid", [hale])).length, 0, "no sign-in identity is linked to her");
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE $1", [`%${hale}%`])).length, 0, "nothing texted to her");
  assert.deepEqual(await ownerRows(h, "SELECT capabilities FROM membership WHERE person_id = $1::uuid", [hale]), [{ capabilities: ["member"] }]);
});

test("BL-009.A3 a neighbor without authority gets general guidance; the private action and her details are refused", async () => {
  const refused = await asActor(h, ned, (tx) =>
    recordNoPhoneArrangement(tx, ned, clock, { personId: hale, legs: "outbound", namedContact: "Ned", contactMethod: "I tell her", startsOn: "2026-10-11" }),
  );
  assert.equal(refused.ok ? "" : refused.family, "forbidden");
  const view = await asActor(h, ned, (tx) => viewPerson(tx, ned, hale));
  assert.equal(view.ok ? "" : view.message, "For help with someone else's rides, ask an enrollment coordinator.");
  assert.equal((await asActor(h, nolan, (tx) => viewPerson(tx, nolan, hale))).ok, true, "control: the recording coordinator can read it");
  const arrangements = await ownerRows(h, "SELECT 1 FROM no_phone_arrangement WHERE person_id = $1::uuid", [hale]);
  assert.equal(arrangements.length, 1, "Ned's attempt created nothing");
});

test("BL-009.A4 with nobody in the coordinator seat the entry reads 'Needs coordinator', leaders get an item, and nothing shows active", async () => {
  const lone = await seedMember(h, { givenName: "Lea", birthDate: "1970-01-01", sex: "female", tenantId: OTHER_WARD });
  const link = must(await asActor(h, lone, (tx) => createInvitation(tx, lone, clock, "membership", null)));
  const help = must(await anonymous(h, (tx) => noPhoneHelpForLink(tx, clock, link.token)));
  assert.equal(help.seatFilled, false);
  assert.match(help.text, /not filled yet/);
  const entry = must(await anonymous(h, (tx) => requestNoPhoneEntry(tx, clock, { token: link.token, givenName: "Agnes" })));
  assert.equal(entry.status, "needs-coordinator");
  const agnes = (await ownerRows<{ person_id: string }>(h, "SELECT person_id::text FROM people_profile WHERE given_name = 'Agnes'"))[0]?.person_id ?? "";
  assert.deepEqual(await ownerRows(h, "SELECT kind FROM people_leader_item WHERE subject_person_id = $1::uuid", [agnes]), [{ kind: "needs-coordinator" }]);
  assert.equal(await asActor(h, lone, (tx) => arrangementActive(tx, agnes)), false);
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [agnes])).length, 0);
});
