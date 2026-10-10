/**
 * BL-007 v1 domain contract checks on real PostgreSQL as seats_app under RLS. Fixture: Brother Alvarez
 * (clerk) prepares Priya Anand's entry on Friday 2026-10-09; Priya opens it at 17:30; leader Ivo's seat
 * only edits assignments. Codes go to a mock delivery sink. Fictional data.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { FakeVerifySink, NUMBER_TAKEN, completeInvitedJoin, startInvitedJoin, type Issued } from "@seats/auth";
import { ASK_COORDINATOR, entryForPreparer, must, prepareEntry } from "@seats/people";
import { OTHER_WARD, anonymous, asActor, openHarness, ownerRows, seedMember, type Harness } from "@seats/people/test-harness";
import { fixedClock, type AuthorizedContext } from "@seats/shared";
import { consentRecordFor, giveWebConsent, recordVerbalOk } from "../src/index.ts";

const friday = fixedClock("2026-10-09T16:00:00.000Z");
const fridayEvening = fixedClock("2026-10-09T21:30:00.000Z");
const sink = new FakeVerifySink();

let h: Harness;
let alvarez: AuthorizedContext;
let ivo: AuthorizedContext;
let priyaEntry: { entryId: string; personId: string; token: string } = { entryId: "", personId: "", token: "" };

async function deliver(issued: Issued): Promise<void> {
  if (issued.delivery) await sink.deliver(issued.delivery);
}

before(async () => {
  h = await openHarness();
  alvarez = await seedMember(h, { givenName: "Alvarez", birthDate: "1965-03-03", sex: "male", capabilities: ["member", "clerk"] });
  ivo = await seedMember(h, { givenName: "Ivo", birthDate: "1972-02-02", sex: "male", capabilities: ["member", "assignment-editor"] });
});

after(async () => {
  await h.close();
});

test("BL-007.A1 a prepared entry reads 'entry pending' with its preparer; no account, consent, request or text exists", async () => {
  const prepared = must(await asActor(h, alvarez, (tx) => prepareEntry(tx, alvarez, friday, { givenName: "Priya", birthDate: "1984-04-04", sex: "female" })));
  priyaEntry = prepared;
  const view = must(await asActor(h, alvarez, (tx) => entryForPreparer(tx, alvarez, prepared.entryId)));
  assert.deepEqual(view, { givenName: "Priya", status: "entry pending", possibleDuplicate: false });
  const stored = await ownerRows<{ preparer_id: string; state: string }>(h, "SELECT preparer_id::text, state FROM enrollment_entry WHERE entry_id = $1::uuid", [prepared.entryId]);
  assert.deepEqual(stored, [{ preparer_id: alvarez.actorId, state: "pending" }]);
  assert.deepEqual(await ownerRows(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [prepared.personId]), [{ account_state: "record" }]);
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [prepared.personId])).length, 0);
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [prepared.personId])).length, 0);
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE $1", [`%${prepared.personId}%`])).length, 0, "he hands her the link himself");
  assert.ok(prepared.token.length > 20);
});

test("BL-007.A2 Priya accepts membership and agrees to texts as her own acts; the clerk then reads only 'entry accepted'", async () => {
  const started = must(await anonymous(h, (tx) => startInvitedJoin(tx, fridayEvening, { token: priyaEntry.token, phone: "+15550107001" })));
  await deliver(started);
  const joined = must(
    await anonymous(h, (tx) =>
      completeInvitedJoin(tx, fridayEvening, { token: priyaEntry.token, challengeId: started.challengeId, code: sink.lastCode("+15550107001") ?? "", roles: { rider: true, driver: false }, messageLanguage: "en" }),
    ),
  );
  assert.equal(joined.personId, priyaEntry.personId, "the person the clerk prepared");
  assert.equal((await ownerRows(h, "SELECT 1 FROM text_consent WHERE person_id = $1::uuid", [joined.personId])).length, 0, "membership and consent are separate acts");
  const priya = { tenantId: alvarez.tenantId, actorId: joined.personId, capabilities: ["member"] };
  must(await asActor(h, priya, (tx) => giveWebConsent(tx, priya, fridayEvening)));
  const consent = await asActor(h, priya, (tx) => consentRecordFor(tx, priya));
  assert.deepEqual(consent, [{ phone: "+15550107001", state: "given", route: "web", recordedBy: joined.personId }]);
  const at = await ownerRows<{ recorded_at: string }>(h, "SELECT recorded_at::text FROM text_consent WHERE person_id = $1::uuid", [joined.personId]);
  assert.ok(at[0]?.recorded_at.startsWith("2026-10-09 21:30:00"), at[0]?.recorded_at ?? "missing");
  const view = must(await asActor(h, alvarez, (tx) => entryForPreparer(tx, alvarez, priyaEntry.entryId)));
  assert.deepEqual(Object.keys(view).sort(), ["givenName", "possibleDuplicate", "status"], "no address or ride status");
  assert.equal(view.status, "entry accepted");
});

test("BL-007.A3 an assignment-edit leader cannot create a membership or mark consent; nothing is created or sent", async () => {
  const people = (await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile"))[0]?.n;
  const prepared = await asActor(h, ivo, (tx) => prepareEntry(tx, ivo, friday, { givenName: "Raj", birthDate: "1980-01-01", sex: "male" }));
  assert.equal(prepared.ok ? "" : prepared.message, ASK_COORDINATOR);
  const consent = await asActor(h, ivo, (tx) => recordVerbalOk(tx, ivo, friday, { personId: priyaEntry.personId, phone: "+15550107001" }));
  assert.equal(consent.ok ? "" : consent.family, "forbidden");
  assert.equal((await ownerRows<{ n: number }>(h, "SELECT count(*)::int AS n FROM people_profile"))[0]?.n, people);
});

test("BL-007.A4 a suspected duplicate shows only a flag, never another community's person; an unresolved match stays pending and merges nobody", async () => {
  const meera = await seedMember(h, { givenName: "Meera", birthDate: "1979-07-07", sex: "female", phone: "+15550107020" });
  await seedMember(h, { givenName: "Kiran", birthDate: "1982-02-02", sex: "female", tenantId: OTHER_WARD });
  const lakesideOnly = must(await asActor(h, alvarez, (tx) => prepareEntry(tx, alvarez, friday, { givenName: "Kiran", birthDate: "1982-02-02", sex: "female" })));
  assert.equal(lakesideOnly.possibleDuplicate, false, "nothing from another community is matched or shown");
  const prepared = must(await asActor(h, alvarez, (tx) => prepareEntry(tx, alvarez, friday, { givenName: "Meera", birthDate: "1979-07-07", sex: "female" })));
  assert.equal(prepared.possibleDuplicate, true);
  const view = must(await asActor(h, alvarez, (tx) => entryForPreparer(tx, alvarez, prepared.entryId)));
  assert.equal(JSON.stringify(view).includes(meera.actorId), false, "the flag names nobody");
  // Meera proves who she is the ordinary way: her number already signs in her own account.
  const started = must(await anonymous(h, (tx) => startInvitedJoin(tx, fridayEvening, { token: prepared.token, phone: "+15550107020" })));
  await deliver(started);
  const tried = await anonymous(h, (tx) =>
    completeInvitedJoin(tx, fridayEvening, { token: prepared.token, challengeId: started.challengeId, code: sink.lastCode("+15550107020") ?? "", roles: { rider: true, driver: false } }),
  );
  assert.equal(tried.ok ? "" : tried.message, NUMBER_TAKEN);
  assert.deepEqual(await ownerRows(h, "SELECT state FROM enrollment_entry WHERE entry_id = $1::uuid", [prepared.entryId]), [{ state: "pending" }]);
  assert.deepEqual(
    await ownerRows(h, "SELECT state FROM identity_link WHERE record_person_id = $1::uuid AND account_person_id = $2::uuid", [prepared.personId, meera.actorId]),
    [{ state: "proposed" }],
    "a candidate for both sides, not a merge",
  );
  assert.deepEqual(await ownerRows(h, "SELECT account_state FROM people_profile WHERE person_id = $1::uuid", [prepared.personId]), [{ account_state: "record" }]);
});

test("BL-007.G1 (WP-02 part) before acceptance the prepared family has no membership, so no weekly ask can reach them", async () => {
  const prepared = must(await asActor(h, alvarez, (tx) => prepareEntry(tx, alvarez, friday, { givenName: "Anand", birthDate: "1982-08-08", sex: "male" })));
  assert.equal((await ownerRows(h, "SELECT 1 FROM membership WHERE person_id = $1::uuid", [prepared.personId])).length, 0);
  assert.equal((await ownerRows(h, "SELECT 1 FROM domain_outbox WHERE payload::text LIKE $1", [`%${prepared.personId}%`])).length, 0);
});
